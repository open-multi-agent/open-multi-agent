import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { composeReleaseBody } from '../src/apply-plan.js'
import { NodeCommandRunner, type CommandResult, type CommandRunner, type RunCommandOptions } from '../src/command.js'
import type { CreatePullRequestInput, CreateReleaseInput, GitHubClient, GitHubPullRequest, GitHubRelease } from '../src/github.js'
import { collectReleaseContributors, publishRelease } from '../src/publisher.js'
import type { RegistryClient, RegistryVersion } from '../src/registry.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('deterministic publisher', () => {
  it('publishes only missing versions in fixed order, then tags and releases', async () => {
    const root = await createFixture()
    const sha = 'b'.repeat(40)
    const registry = new FakeRegistry([
      { name: '@open-multi-agent/otel', version: '0.1.1' },
    ])
    const runner = new PublishRunner(sha, registry)
    const github = new PublishGitHub()

    const result = await publishRelease({
      repoRoot: root,
      expectedSha: sha,
      runner,
      registry,
      github,
      pollAttempts: 1,
      sleep: async () => {},
      preflightRuntime: async () => {},
    })

    expect(runner.publishedWorkspaces).toEqual([
      '@open-multi-agent/core',
      'create-oma-app',
    ])
    expect(result.packages).toEqual([
      { name: '@open-multi-agent/core', version: '1.15.0', action: 'published' },
      { name: '@open-multi-agent/otel', version: '0.1.1', action: 'already-published' },
      { name: 'create-oma-app', version: '0.8.0', action: 'published' },
    ])
    expect(result.tagAction).toBe('created')
    expect(result.releaseAction).toBe('created')
    expect(github.createdRelease).toMatchObject({
      tagName: 'v1.15.0',
      targetCommitish: sha,
    })
    const body = github.createdRelease?.body ?? ''
    expect(body).toContain('### Added')
    // A reader of the release page needs what shipped and how to install it,
    // neither of which the changelog section carries.
    expect(body).toContain('## Packages')
    expect(body).toContain('- `@open-multi-agent/core`: `1.15.0`')
    expect(body).toContain('- `create-oma-app`: `0.8.0`; generated starters pin core `1.15.0`')
    expect(body).toContain('- `@open-multi-agent/otel`: remains at `0.1.1` and is not republished')
    expect(body).toContain('## Install')
    expect(body).toContain('@open-multi-agent/core@1.15.0')
    // Outside contributors only: the maintainer and the bot are filtered out.
    expect(body).toContain('## Thanks')
    expect(body).toContain('- @green3sf: add a verify loop (#541)')
    expect(body).toContain('- @CHANGWOO-0725: extractJSON finds the object (#784)')
    expect(body).not.toContain('Jack Chen')
    expect(body).not.toContain('oma-release-bot')

    runner.publishedWorkspaces.length = 0
    const resumed = await publishRelease({
      repoRoot: root,
      expectedSha: sha,
      runner,
      registry,
      github,
      pollAttempts: 1,
      preflightRuntime: async () => {},
    })
    expect(runner.publishedWorkspaces).toEqual([])
    expect(resumed.tagAction).toBe('already-existed')
    expect(resumed.releaseAction).toBe('already-existed')
  })

  it('fails closed when a tag exists before every package is visible', async () => {
    const root = await createFixture()
    const sha = 'b'.repeat(40)
    const registry = new FakeRegistry([
      { name: '@open-multi-agent/otel', version: '0.1.1' },
    ])
    const runner = new PublishRunner(sha, registry)
    runner.tagSha = sha
    await expect(publishRelease({
      repoRoot: root,
      expectedSha: sha,
      runner,
      registry,
      github: new PublishGitHub(),
      preflightRuntime: async () => {},
    })).rejects.toThrow(/already exists while npm packages are missing/i)
  })

  it('waits out a registry lag of several minutes with the default window', async () => {
    const root = await createFixture()
    const sha = 'c'.repeat(40)
    const published = new FakeRegistry([
      { name: '@open-multi-agent/otel', version: '0.1.1' },
    ])
    // Thirty empty reads 10 seconds apart is five minutes, the gap v1.21.1 hit.
    const registry = new LaggingRegistry(published, 30)
    const runner = new PublishRunner(sha, published)
    const github = new PublishGitHub()
    const sleeps: number[] = []

    const result = await publishRelease({
      repoRoot: root,
      expectedSha: sha,
      runner,
      registry,
      github,
      sleep: async milliseconds => { sleeps.push(milliseconds) },
      preflightRuntime: async () => {},
    })

    expect(result.packages.map(item => item.action)).toEqual(['published', 'already-published', 'published'])
    expect(result.tagAction).toBe('created')
    expect(result.releaseAction).toBe('created')
    expect(sleeps).toEqual(Array(60).fill(10_000))
  })

  it('stops before tagging when a published version never resolves', async () => {
    const root = await createFixture()
    const sha = 'd'.repeat(40)
    const published = new FakeRegistry([
      { name: '@open-multi-agent/otel', version: '0.1.1' },
    ])
    const registry = new LaggingRegistry(published, Number.POSITIVE_INFINITY)
    const runner = new PublishRunner(sha, published)
    const github = new PublishGitHub()
    const sleeps: number[] = []

    await expect(publishRelease({
      repoRoot: root,
      expectedSha: sha,
      runner,
      registry,
      github,
      sleep: async milliseconds => { sleeps.push(milliseconds) },
      preflightRuntime: async () => {},
    })).rejects.toThrow('@open-multi-agent/core@1.15.0 did not appear in the npm registry after publication.')

    expect(runner.publishedWorkspaces).toEqual(['@open-multi-agent/core'])
    expect(runner.tagSha).toBeNull()
    expect(github.createdRelease).toBeUndefined()
    // Eight minutes per package keeps all three inside the 30-minute job limit.
    const waited = sleeps.reduce((total, milliseconds) => total + milliseconds, 0)
    expect(waited).toBe(470_000)
    expect(waited * 3).toBeLessThan(30 * 60_000)
  })
})

class FakeRegistry implements RegistryClient {
  private readonly versions = new Map<string, RegistryVersion>()

  constructor(initial: readonly RegistryVersion[]) {
    for (const version of initial) this.add(version.name, version.version)
  }

  async getVersion(packageName: string, version: string): Promise<RegistryVersion | null> {
    return this.versions.get(`${packageName}@${version}`) ?? null
  }

  add(name: string, version: string): void {
    this.versions.set(`${name}@${version}`, { name, version })
  }
}

/**
 * Withholds each version that was missing when first asked about for `lag`
 * further reads after it is published, as npm did after v1.21.1's publish.
 */
class LaggingRegistry implements RegistryClient {
  private readonly readsAfterPublish = new Map<string, number>()

  constructor(
    private readonly inner: FakeRegistry,
    private readonly lag: number,
  ) {}

  async getVersion(packageName: string, version: string): Promise<RegistryVersion | null> {
    const key = `${packageName}@${version}`
    const found = await this.inner.getVersion(packageName, version)
    if (found === null) {
      this.readsAfterPublish.set(key, 0)
      return null
    }
    const reads = this.readsAfterPublish.get(key)
    if (reads === undefined || reads >= this.lag) return found
    this.readsAfterPublish.set(key, reads + 1)
    return null
  }
}

class PublishRunner implements CommandRunner {
  readonly publishedWorkspaces: string[] = []
  tagSha: string | null = null

  constructor(
    private readonly sha: string,
    private readonly registry: FakeRegistry,
  ) {}

  async run(command: string, args: readonly string[] = [], _options?: RunCommandOptions): Promise<CommandResult> {
    if (command === 'git') return this.git(args)
    if (command === 'npm' && args[0] === 'publish' && args[1] === '--workspace') {
      const workspace = args[2]
      if (!workspace) throw new Error('missing workspace')
      this.publishedWorkspaces.push(workspace)
      const versions: Record<string, string> = {
        '@open-multi-agent/core': '1.15.0',
        '@open-multi-agent/otel': '0.1.1',
        'create-oma-app': '0.8.0',
      }
      this.registry.add(workspace, versions[workspace] ?? '')
      return success()
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
  }

  private git(args: readonly string[]): CommandResult {
    if (args[0] === 'status') return success('')
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return success(`${this.sha}\n`)
    if (args[0] === 'rev-parse' && args[1] === `${this.sha}^`) return success(`${'a'.repeat(40)}\n`)
    if (args[0] === 'show' && args[1]?.endsWith(':packages/core/package.json')) {
      return success('{"name":"@open-multi-agent/core","version":"1.14.0"}\n')
    }
    if (args[0] === 'show' && args[1]?.endsWith(':packages/create-oma-app/package.json')) {
      return success('{"name":"create-oma-app","version":"0.7.0"}\n')
    }
    // Unchanged across the release commit, so the body must report it as not republished.
    if (args[0] === 'show' && args[1]?.endsWith(':packages/otel/package.json')) {
      return success('{"name":"@open-multi-agent/otel","version":"0.1.1"}\n')
    }
    if (args[0] === 'describe' && args[args.length - 1] === `${this.sha}^`) {
      return success('v1.14.0\n')
    }
    if (args[0] === 'log' && args[2] === `v1.14.0..${this.sha}`) {
      // One outside contributor, the maintainer, a maintainer takeover whose
      // outside author survives only as a co-author, and the release bot itself.
      return success([
        `${'1'.repeat(40)}\u001fgreen3sf\u001f222944370+green3sf@users.noreply.github.com\u001ffeat(examples): add a verify loop (#541)\u001e`,
        `${'2'.repeat(40)}\u001fJack Chen\u001fchenkaijie01@gmail.com\u001ffix(core): export public config types (#533)\u001e`,
        `${'4'.repeat(40)}\u001fJack Chen\u001fjack@yuanasi.com\u001ffix(core): extractJSON finds the object (#784)\u001fchangyumeng <167682606+CHANGWOO-0725@users.noreply.github.com>\u001e`,
        `${'3'.repeat(40)}\u001foma-release-bot[bot]\u001f1+oma-release-bot[bot]@users.noreply.github.com\u001fchore: release core v1.15.0 (#543)\u001e`,
      ].join(''))
    }
    if (args[0] === 'rev-parse' && args[1] === 'refs/tags/v1.15.0^{commit}') {
      return this.tagSha ? success(`${this.tagSha}\n`) : { stdout: '', stderr: 'missing', exitCode: 128 }
    }
    if (args[0] === 'tag' && args[1] === 'v1.15.0') {
      this.tagSha = args[2] ?? null
      return success()
    }
    if (args[0] === 'push' && args[2] === 'refs/tags/v1.15.0') return success()
    throw new Error(`unexpected git command: ${args.join(' ')}`)
  }
}

class PublishGitHub implements GitHubClient {
  createdRelease?: CreateReleaseInput
  private release: GitHubRelease | null = null

  async listOpenPullRequests(): Promise<readonly GitHubPullRequest[]> { return [] }
  async getBranchSha(): Promise<string | null> { return null }
  async createPullRequest(_input: CreatePullRequestInput): Promise<GitHubPullRequest> { throw new Error('not used') }
  async getReleaseByTag(): Promise<GitHubRelease | null> { return this.release }
  async createRelease(input: CreateReleaseInput): Promise<GitHubRelease> {
    this.createdRelease = input
    this.release = { id: 1, htmlUrl: 'https://github.test/releases/v1.15.0', tagName: input.tagName }
    return this.release
  }

  async getCommitAuthorLogin(): Promise<string | null> { return null }
  async getCommitCoAuthorLogin(): Promise<string | null> { return null }
}

function success(stdout = ''): CommandResult {
  return { stdout, stderr: '', exitCode: 0 }
}

async function createFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'oma-release-publish-'))
  roots.push(root)
  await writeJson(root, 'packages/core/package.json', { name: '@open-multi-agent/core', version: '1.15.0' })
  await writeJson(root, 'packages/otel/package.json', { name: '@open-multi-agent/otel', version: '0.1.1' })
  await writeJson(root, 'packages/create-oma-app/package.json', { name: 'create-oma-app', version: '0.8.0' })
  for (const path of [
    'packages/create-oma-app/template/package.json',
    'packages/create-oma-app/templates/demo/package.json',
    'packages/create-oma-app/templates/pr-review/package.json',
    'packages/create-oma-app/templates/security/package.json',
  ]) {
    await writeJson(root, path, { dependencies: { '@open-multi-agent/core': '1.15.0' } })
  }
  await writeText(root, 'CHANGELOG.md', `# Changelog

## Unreleased

## 1.15.0 - 2026-08-10

### Added

- Durable recovery resumes interrupted turns.

## 1.14.0 - 2026-08-01

- Previous.
`)
  return root
}

async function writeJson(root: string, path: string, value: unknown): Promise<void> {
  await writeText(root, path, `${JSON.stringify(value, null, 2)}\n`)
}

async function writeText(root: string, path: string, value: string): Promise<void> {
  const absolute = join(root, path)
  await mkdir(dirname(absolute), { recursive: true })
  await writeFile(absolute, value)
}

describe('release contributor collection', () => {
  const runner = (log: string, tag = 'v1.14.0'): CommandRunner => ({
    run: async (command: string, args: readonly string[] = []): Promise<CommandResult> => {
      if (command === 'git' && args[0] === 'describe') return success(`${tag}\n`)
      if (command === 'git' && args[0] === 'log') return success(log)
      throw new Error(`unexpected: ${command} ${args.join(' ')}`)
    },
  })

  // Co-authors are joined the way git's %(trailers:...,separator=%x1d) prints them.
  const record = (author: string, email: string, subject: string, sha = 'a'.repeat(40), coAuthors: readonly string[] = []) =>
    `${sha}\u001f${author}\u001f${email}\u001f${subject}\u001f${coAuthors.join('\u001d')}\u001e`

  const lookup = (
    result: string | null | Error,
    calls: string[] = [],
    coAuthorLogins: Readonly<Record<string, string | null | Error>> = {},
    coAuthorCalls: string[] = [],
  ): GitHubClient => ({
    getCommitAuthorLogin: async (sha: string): Promise<string | null> => {
      calls.push(sha)
      if (result instanceof Error) throw result
      return result
    },
    getCommitCoAuthorLogin: async (sha: string, email: string): Promise<string | null> => {
      coAuthorCalls.push(`${sha} ${email}`)
      const login = coAuthorLogins[email] ?? null
      if (login instanceof Error) throw login
      return login
    },
  } as unknown as GitHubClient)

  it('groups a contributor and strips the conventional-commit prefix', async () => {
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      runner: runner([
        record('green3sf', '9+green3sf@users.noreply.github.com', 'feat(examples): add a verify loop (#541)'),
        record('green3sf', '9+green3sf@users.noreply.github.com', 'fix(orchestrator): refresh output (#536)'),
      ].join('')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'green3sf', isLogin: true, contributions: ['add a verify loop (#541)', 'refresh output (#536)'] },
    ])
  })

  it('resolves the login from GitHub when the address is not a noreply', async () => {
    // v1.17.0 credited `s4kura`, the commit's display name, for #549. The
    // author was `Iams4kura`, and `s4kura` is an unrelated real account.
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup('Iams4kura'),
      runner: runner(record('s4kura', 'someone@qq.com', 'fix(core): align required fields (#549)')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'Iams4kura', isLogin: true, contributions: ['align required fields (#549)'] },
    ])
  })

  it('does not look up a noreply address, which already carries the login', async () => {
    const calls: string[] = []
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup('wrong-login', calls),
      runner: runner(record('green3sf', '9+green3sf@users.noreply.github.com', 'fix(core): a fix (#1)')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(calls).toEqual([])
    expect(contributors).toEqual([{ name: 'green3sf', isLogin: true, contributions: ['a fix (#1)'] }])
  })

  it('falls back to the author name when no account claims the commit', async () => {
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup(null),
      runner: runner(record('Ada Lovelace', 'ada@example.com', 'fix(core): tighten a guard (#12)')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'Ada Lovelace', isLogin: false, contributions: ['tighten a guard (#12)'] },
    ])
  })

  it('falls back to the author name when the lookup fails', async () => {
    // A name lookup must not fail a publish that is otherwise complete.
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup(new Error('502 from GitHub')),
      runner: runner(record('Ada Lovelace', 'ada@example.com', 'fix(core): tighten a guard (#12)')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'Ada Lovelace', isLogin: false, contributions: ['tighten a guard (#12)'] },
    ])
  })

  it('falls back to the author name when there is no client to ask', async () => {
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      runner: runner(record('Ada Lovelace', 'ada@example.com', 'fix(core): tighten a guard (#12)')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'Ada Lovelace', isLogin: false, contributions: ['tighten a guard (#12)'] },
    ])
  })

  it('resolves one address once across several commits', async () => {
    const calls: string[] = []
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup('Iams4kura', calls),
      runner: runner([
        record('s4kura', 'someone@qq.com', 'fix(core): first (#1)', 'a'.repeat(40)),
        record('s4kura', 'someone@qq.com', 'fix(core): second (#2)', 'b'.repeat(40)),
      ].join('')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(calls).toEqual(['a'.repeat(40)])
    expect(contributors).toEqual([
      { name: 'Iams4kura', isLogin: true, contributions: ['first (#1)', 'second (#2)'] },
    ])
  })

  it('excludes the maintainer by the login a lookup resolves', async () => {
    // The default exclusion list carries both the display name and the login
    // precisely because either can be what this resolves to.
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup('JackChen-me'),
      runner: runner(record('Jack Chen', 'jack@yuanasi.com', 'fix(core): tighten a guard (#12)')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([])
  })

  it('honours an explicit exclusion list', async () => {
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      excludedContributors: ['Ada Lovelace'],
      runner: runner(record('Ada Lovelace', 'ada@example.com', 'fix(core): tighten a guard (#12)')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([])
  })

  it('credits the outside author of a maintainer takeover through its co-author trailer', async () => {
    // #784 landed CHANGWOO-0725's change from #779 under the maintainer's
    // authorship. Their only trace on main is the Co-authored-by trailer.
    const coAuthorCalls: string[] = []
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup('JackChen-me', [], {}, coAuthorCalls),
      runner: runner(record('Jack Chen', 'jack@yuanasi.com', 'fix(core): extractJSON finds the object (#784)', 'a'.repeat(40), [
        'changyumeng <167682606+CHANGWOO-0725@users.noreply.github.com>',
      ])),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'CHANGWOO-0725', isLogin: true, contributions: ['extractJSON finds the object (#784)'] },
    ])
    // The noreply address already carries the login.
    expect(coAuthorCalls).toEqual([])
  })

  it('resolves a co-author address through the co-author lookup, not the commit author', async () => {
    // GitHub links msingh@dealmeridian.com to `bardrop`; the display name is
    // not a handle. The commit-author lookup would answer for the maintainer.
    const calls: string[] = []
    const coAuthorCalls: string[] = []
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup('JackChen-me', calls, { 'msingh@dealmeridian.com': 'bardrop' }, coAuthorCalls),
      runner: runner(record('Jack Chen', 'jack@yuanasi.com', 'fix(create-oma-app): redact keys (#725)', 'a'.repeat(40), [
        'Mradul Singh <msingh@dealmeridian.com>',
      ])),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'bardrop', isLogin: true, contributions: ['redact keys (#725)'] },
    ])
    expect(calls).toEqual(['a'.repeat(40)])
    expect(coAuthorCalls).toEqual([`${'a'.repeat(40)} msingh@dealmeridian.com`])
  })

  it('credits an unresolved co-author by display name as plain text', async () => {
    for (const github of [lookup(null), lookup(null, [], { 'ada@example.com': new Error('502 from GitHub') }), undefined]) {
      const contributors = await collectReleaseContributors({
        repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
        github,
        runner: runner(record('Jack Chen', 'jack@yuanasi.com', 'fix(core): tighten a guard (#12)', 'a'.repeat(40), [
          'Ada Lovelace <ada@example.com>',
        ])),
      } as Parameters<typeof collectReleaseContributors>[0])

      expect(contributors).toEqual([
        { name: 'Ada Lovelace', isLogin: false, contributions: ['tighten a guard (#12)'] },
      ])
    }
  })

  it('skips coding agents and bots among co-authors without looking them up', async () => {
    const coAuthorCalls: string[] = []
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup(null, [], { 'claude@example.fr': null }, coAuthorCalls),
      runner: runner(record('green3sf', '9+green3sf@users.noreply.github.com', 'fix(core): a fix (#1)', 'a'.repeat(40), [
        'Claude Opus 5.5 <noreply@anthropic.com>',
        'Claude <noreply@anthropic.com>',
        'Claude Code <claude@example.com>',
        'Copilot App <223556219+Copilot@users.noreply.github.com>',
        'Copilot Autofix powered by AI <175728472+Copilot@users.noreply.github.com>',
        'Cursor Agent <cursoragent@cursor.com>',
        'dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>',
        // A person whose name starts with Claude is still a person.
        'Claude Dupont <claude@example.fr>',
      ])),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'green3sf', isLogin: true, contributions: ['a fix (#1)'] },
      { name: 'Claude Dupont', isLogin: false, contributions: ['a fix (#1)'] },
    ])
    expect(coAuthorCalls).toEqual([`${'a'.repeat(40)} claude@example.fr`])
  })

  it('applies the exclusion list to co-authors', async () => {
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      github: lookup(null, [], { 'chenkaijie01@gmail.com': 'JackChen-me' }),
      runner: runner(record('Ada Lovelace', 'ada@example.com', 'fix(core): tighten a guard (#12)', 'a'.repeat(40), [
        'Jack Chen <chenkaijie01@gmail.com>',
      ])),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'Ada Lovelace', isLogin: false, contributions: ['tighten a guard (#12)'] },
    ])
  })

  it('credits a person once per commit and keeps first-appearance order across commits', async () => {
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      runner: runner([
        record('green3sf', '9+green3sf@users.noreply.github.com', 'feat(core): newest (#3)', 'a'.repeat(40)),
        // Listed as both author and co-author of the same commit.
        record('octo-patch', '7+octo-patch@users.noreply.github.com', 'fix(core): middle (#2)', 'b'.repeat(40), [
          'octo-patch <7+octo-patch@users.noreply.github.com>',
          'green3sf <9+green3sf@users.noreply.github.com>',
        ]),
        record('Jack Chen', 'jack@yuanasi.com', 'fix(core): oldest (#1)', 'd'.repeat(40), [
          'octo-patch <7+octo-patch@users.noreply.github.com>',
        ]),
      ].join('')),
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'green3sf', isLogin: true, contributions: ['newest (#3)', 'middle (#2)'] },
      { name: 'octo-patch', isLogin: true, contributions: ['middle (#2)', 'oldest (#1)'] },
    ])
  })

  it('reads co-authors from the commit trailers git parses, not from the body', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oma-release-coauthors-'))
    roots.push(root)
    const git = new NodeCommandRunner()
    const commit = async (author: string, message: string): Promise<void> => {
      await git.run('git', ['commit', '--allow-empty', '--author', author, '-m', message], { cwd: root })
    }
    await git.run('git', ['init', '-b', 'main'], { cwd: root })
    await git.run('git', ['config', 'user.name', 'OMA Test'], { cwd: root })
    await git.run('git', ['config', 'user.email', 'oma-test@example.com'], { cwd: root })
    await git.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: root })
    await commit('OMA Test <oma-test@example.com>', 'chore: baseline')
    await git.run('git', ['tag', 'v1.0.0'], { cwd: root })
    await commit('Jack Chen <jack@yuanasi.com>', [
      'fix(core): extractJSON finds the object (#784)',
      // Mid-body, so not a trailer: crediting it would credit a stranger.
      'Co-authored-by: Not A Trailer <93+not-a-trailer@users.noreply.github.com>\nis quoted here.',
      // git matches the key case-insensitively.
      'co-authored-by: changyumeng <167682606+CHANGWOO-0725@users.noreply.github.com>\nCo-authored-by: Ada Lovelace <ada@example.com>\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>',
    ].join('\n\n'))
    await commit('OMA Test <oma-test@example.com>', 'chore: release core v1.1.0')
    const head = (await git.run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()

    const contributors = await collectReleaseContributors({
      repoRoot: root, expectedSha: head, runner: git,
      excludedContributors: ['Jack Chen', 'OMA Test'],
    } as Parameters<typeof collectReleaseContributors>[0])

    expect(contributors).toEqual([
      { name: 'CHANGWOO-0725', isLogin: true, contributions: ['extractJSON finds the object (#784)'] },
      { name: 'Ada Lovelace', isLogin: false, contributions: ['extractJSON finds the object (#784)'] },
    ])
  })

  it('keeps a tag named in a commit subject visible in the rendered Thanks line', async () => {
    // GitHub dropped the bare tag from v1.28.0's body, crediting #778 as
    // "skip leading  blocks when extracting JSON".
    const contributors = await collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      runner: runner([
        record('pcbeingused33', '7+pcbeingused33@users.noreply.github.com', 'fix(core): validate outputSchema in Agent.stream() (#769)'),
        record('pcbeingused33', '7+pcbeingused33@users.noreply.github.com', 'fix(core): skip leading <think> blocks when extracting JSON (#778)'),
      ].join('')),
    } as Parameters<typeof collectReleaseContributors>[0])
    const body = composeReleaseBody({
      notes: '### Fixed\n\n- Something.',
      coreVersion: '1.15.0',
      packages: [{ name: '@open-multi-agent/core', version: '1.15.0', changed: true }],
      contributors,
    })

    expect(body.split('\n').filter(line => line.startsWith('- @pcbeingused33'))).toEqual([
      '- @pcbeingused33: validate outputSchema in Agent.stream() (#769); skip leading `<think>` blocks when extracting JSON (#778)',
    ])
  })

  it('fails closed when no previous release tag resolves', async () => {
    // Silently returning an empty list here would drop every contributor from
    // a published release body without anything reporting it.
    await expect(collectReleaseContributors({
      repoRoot: '/tmp/unused', expectedSha: 'c'.repeat(40),
      runner: runner('', 'not-a-tag'),
    } as Parameters<typeof collectReleaseContributors>[0]))
      .rejects.toThrow(/Cannot resolve a previous release tag/)
  })
})
