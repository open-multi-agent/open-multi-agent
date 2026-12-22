import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { loadTemplate, memoryName, ProjectMemory, RunManager, savePlanAndBriefs, templateToPlan, worklineBranch, type ProjectRun } from '../src/index.js'
import { harness, readyAgents, sleep, task, waitFor, type Harness } from './runs-helpers.js'

let h: Harness
afterEach(async () => {
  await h?.cleanup()
})

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

async function userRepo(base: string): Promise<string> {
  const repo = join(base, 'repo')
  await mkdir(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'dev@example.com')
  git(repo, 'config', 'user.name', 'Dev')
  // Compare file contents byte for byte on Windows too.
  git(repo, 'config', 'core.autocrlf', 'false')
  await writeFile(join(repo, 'app.txt'), 'v1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'checkout', '-q', '-b', 'feature/mine')
  // Uncommitted work the run must leave alone.
  await writeFile(join(repo, 'app.txt'), 'v1 plus my edit\n')
  await writeFile(join(repo, 'scratch.txt'), 'untracked\n')
  return repo
}

describe('code projects', () => {
  it('gives parallel worklines their own worktrees and branches and leaves the person\'s checkout alone', async () => {
    h = await harness([task('a'), task('b'), task('c', ['a'])])
    const repo = await userRepo(h.base)
    const before = { branch: git(repo, 'branch', '--show-current'), head: git(repo, 'rev-parse', 'HEAD'), status: git(repo, 'status', '--porcelain') }
    const run = await h.manager.project(h.projectId)
    await run.updateSettings({ workspace: { kind: 'git', repo } })
    await run.start()
    await waitFor(() => h.fake.runs.length === 2, 'a and b running')

    const cwdA = h.fake.last('a').options.cwd
    const cwdB = h.fake.last('b').options.cwd
    expect(cwdA).not.toBe(cwdB)
    expect(git(cwdA, 'branch', '--show-current')).toBe(worklineBranch(h.projectId, 'a'))
    expect(git(cwdB, 'branch', '--show-current')).toBe(worklineBranch(h.projectId, 'b'))
    // Both edit the same file at once, each in its own worktree.
    await writeFile(join(cwdA, 'app.txt'), 'changed by a\n')
    await writeFile(join(cwdB, 'app.txt'), 'changed by b\n')
    await writeFile(join(cwdA, 'a.txt'), 'new file from a\n')
    h.fake.last('a').finish()
    h.fake.last('b').finish()
    await waitFor(() => h.fake.of('c').length === 1, 'c started')

    // c depends only on a, so it starts from a's branch.
    const cwdC = h.fake.last('c').options.cwd
    expect(await readFile(join(cwdC, 'app.txt'), 'utf8')).toBe('changed by a\n')
    expect(await readFile(join(cwdC, 'a.txt'), 'utf8')).toBe('new file from a\n')
    expect(h.fake.last('c').options.prompt).toContain(`branch \`${worklineBranch(h.projectId, 'a')}\``)
    h.fake.last('c').finish()
    await waitFor(() => run.view().done, 'done')

    expect(git(repo, 'show', `${worklineBranch(h.projectId, 'b')}:app.txt`)).toBe('changed by b')
    expect(git(repo, 'show', `${worklineBranch(h.projectId, 'a')}:app.txt`)).toBe('changed by a')
    // The person's branch, commit, and uncommitted changes are as they were.
    expect({ branch: git(repo, 'branch', '--show-current'), head: git(repo, 'rev-parse', 'HEAD'), status: git(repo, 'status', '--porcelain') }).toEqual(before)
    expect(await readFile(join(repo, 'app.txt'), 'utf8')).toBe('v1 plus my edit\n')
  }, 30_000)

  it('leaves the person\'s other worktrees alone and recreates its own when the folder was deleted', async () => {
    h = await harness([task('a')])
    const repo = await userRepo(h.base)
    // A worktree of the person's whose folder is gone for now (an unmounted drive, say).
    const theirs = join(h.base, 'their-worktree')
    git(repo, 'worktree', 'add', '-q', '-b', 'theirs', theirs, 'main')
    await rename(theirs, `${theirs}-moved`)
    const run = await h.manager.project(h.projectId)
    await run.updateSettings({ workspace: { kind: 'git', repo } })
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a running')
    const first = h.fake.last('a').options.cwd
    h.fake.last('a').finish()
    await waitFor(() => run.view().done, 'done')
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('branch refs/heads/theirs')

    await rm(first, { recursive: true, force: true })
    await run.rerun('a')
    await waitFor(() => h.fake.runs.length === 2, 'a again')
    expect(git(h.fake.last('a').options.cwd, 'branch', '--show-current')).toBe(worklineBranch(h.projectId, 'a'))
    h.fake.last('a').finish()
    await waitFor(() => run.view().done, 'done again')
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('branch refs/heads/theirs')
  }, 30_000)

  it.skipIf(process.platform === 'win32')('keeps a stop that lands while the work is committed', async () => {
    let run!: ProjectRun
    let stopped: Promise<unknown> | undefined
    h = await harness([task('a'), task('b', ['a'])], {
      // Stop the workline just after review, while its work is being committed.
      review: async () => {
        setTimeout(() => (stopped = run.stop('a')), 50)
        return null
      },
    })
    const repo = await userRepo(h.base)
    // A clean filter that takes a second makes the commit slow enough to land in.
    git(repo, 'config', 'filter.slow.clean', 'sleep 1; cat')
    await writeFile(join(git(repo, 'rev-parse', '--git-common-dir').replace(/^(?!\/)/, `${repo}/`), 'info', 'attributes'), '*.txt filter=slow\n')
    run = await h.manager.project(h.projectId)
    await run.updateSettings({ workspace: { kind: 'git', repo } })
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a running')
    await writeFile(join(h.fake.last('a').options.cwd, 'work.txt'), 'done\n')
    h.fake.last('a').finish()
    await waitFor(() => stopped !== undefined, 'stop sent')
    await stopped
    // Wait until the commit has landed on the workline's branch.
    const branch = worklineBranch(h.projectId, 'a')
    await waitFor(() => git(repo, 'log', '-1', '--format=%s', branch) === 'Line a', 'committed', 15_000)
    await sleep(100)
    expect(run.view().worklines.map((w) => w.state)).toEqual(['stopped', 'queued'])
    expect(h.fake.of('b')).toHaveLength(0)
  }, 30_000)

  it('makes valid branch names from any workline id', () => {
    for (const id of ['a..b', 'x.lock', 'plain-id']) {
      expect(() => git('.', 'check-ref-format', '--branch', worklineBranch('0123456789', id))).not.toThrow()
    }
    expect(worklineBranch('0123456789', 'a..b.lock')).toBe('oma/01234567/a-b-lock')
  })

  it('refuses to start a code project whose folder is not a git repository', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.updateSettings({ workspace: { kind: 'git', repo: h.base } })
    await expect(run.start()).rejects.toMatchObject({ code: 'conflict' })
    expect(run.view().started).toBe(false)
  })
})

describe('templates', () => {
  const sampleDir = fileURLToPath(new URL('../sample-template', import.meta.url))

  it('installs the workline skills and stops a workline at its time limit', async () => {
    const template = await loadTemplate(sampleDir)
    h = await harness([task('placeholder')], { templateDirs: [join(sampleDir, '..')], msPerMinute: 4 })
    const plan = templateToPlan(template, { goal: 'Explain passkeys', projectDir: h.projectDir, assignees: { sources: 'codex', explainer: 'codex' } })
    await savePlanAndBriefs(h.projectDir, plan)
    const run = await h.manager.project(h.projectId)
    await run.updateSettings({ templateId: template.id })
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'sources running')
    expect(h.fake.runs[0].options.prompt).toContain('Finish within 15 minutes')
    // maxMinutes 15 at 4 ms per minute: stopped after 60 ms.
    await waitFor(async () => run.view().worklines[0].state === 'needs_you', 'time limit', 2_000)
    expect(run.view().worklines[0].attention).toMatchObject({ kind: 'error', code: 'time_limit' })
    expect(run.view().worklines[0].maxMinutes).toBe(15)

    // The explainer has the same limit; with 60 ms a slow machine would stop it before this test finishes it.
    Object.assign(h.manager, { msPerMinute: 60_000 })
    await run.close('sources')
    await waitFor(() => h.fake.runs.length === 2, 'explainer running')
    const workdir = h.fake.runs[1].options.cwd
    expect((await stat(join(workdir, '.claude', 'skills', 'plain-language', 'SKILL.md'))).isFile()).toBe(true)
    expect(h.fake.runs[1].options.trackFiles).toEqual({ ignore: ['.claude/skills', '.agents/skills', '.oma'] })
    h.fake.runs[1].finish()
    await waitFor(() => run.view().done, 'done')
    // Installed skills are not deliverables.
    const snaps = await run.coordinatorSnapshots()
    expect(snaps.find((s) => s.id === 'explainer')).toMatchObject({ status: 'done' })
    expect(snaps.find((s) => s.id === 'explainer')!.deliverables ?? []).toEqual([])
  }, 15_000)
})

describe('project memory', () => {
  it('keeps one file per entry with MEMORY.md as the index, and works as an OMA memory store', async () => {
    h = await harness([task('a')])
    const memory = new ProjectMemory(h.projectDir)
    await memory.add({ text: '# Prices in USD\nAll prices are in US dollars.' })
    await memory.set('team/style', 'Short sentences.')
    expect(await memory.index()).toBe('- [Prices-in-USD](Prices-in-USD.md) — Prices in USD\n- [team-style](team-style.md) — Short sentences.\n')
    expect((await memory.get('team/style'))?.value).toBe('Short sentences.\n')
    // An agent adds a file directly; the index catches up when a workline ends.
    await writeFile(join(memory.dir, 'from-agent.md'), 'Interviews were in March.\n')
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    expect(h.fake.runs[0].options.prompt).toContain(join(h.projectDir, 'memory', 'MEMORY.md'))
    h.fake.runs[0].finish()
    await waitFor(async () => (await memory.index()).includes('from-agent'), 'index rebuilt')
    expect(memoryName('CON')).toMatch(/^entry-/)
    expect(memoryName('nul.txt')).toMatch(/^entry-/)
    await memory.remove('Prices-in-USD')
    expect((await memory.files()).map((f) => f.name)).toEqual(['from-agent', 'team-style'])
  })
})

describe.skipIf(process.platform === 'win32')('with the real drivers', () => {
  it('runs three parallel worklines and a dependent one on the Codex stand-in', async () => {
    const fixtures = fileURLToPath(new URL('./fixtures/drivers/', import.meta.url))
    h = await harness([task('a'), task('b'), task('c'), task('d', ['a', 'b', 'c'])])
    const exe = join(h.base, 'codex')
    await writeFile(exe, `#!/bin/sh\nexec "${process.execPath}" "${join(fixtures, 'fake-codex.mjs')}" "$@"\n`)
    await chmod(exe, 0o755)
    const previous = process.env.FAKE_FIXTURE
    process.env.FAKE_FIXTURE = join(fixtures, 'codex-app-server.jsonl')
    try {
      const manager = new RunManager({ store: h.store, agents: { ...readyAgents, requireExecutable: async () => ({ path: exe, source: 'path', viaCmd: false }) } })
      const run = await manager.project(h.projectId)
      await run.start()
      await waitFor(() => run.view().done, 'done', 30_000)
      expect(run.view().counts.completed).toBe(4)
      for (const id of ['a', 'b', 'c', 'd']) {
        const { events } = await run.events(id)
        expect(events.at(-1)).toMatchObject({ type: 'done', ok: true })
        expect(events.some((e) => e.type === 'tool_start')).toBe(true)
      }
      const d = (await run.detail('d')).attemptLog[0]
      const lastOfDeps = Math.max(...(await Promise.all(['a', 'b', 'c'].map(async (id) => Date.parse((await run.detail(id)).attemptLog[0].endedAt!)))))
      expect(Date.parse(d.startedAt)).toBeGreaterThanOrEqual(lastOfDeps)
      await manager.close()
    } finally {
      if (previous === undefined) delete process.env.FAKE_FIXTURE
      else process.env.FAKE_FIXTURE = previous
    }
  }, 40_000)
})
