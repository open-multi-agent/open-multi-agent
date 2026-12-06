import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { OpenMultiAgent } from '@open-multi-agent/core'
import { createProcessBackend } from '@open-multi-agent/core/process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  cleanAgentEnv,
  interjectWorkline,
  parseWorklineEvents,
  readWorklineEvents,
  worklineBackend,
  worklineRunnerArgs,
} from '../src/index.js'
import { diffWorkspace, relativeToCwd, snapshotWorkspace } from '../src/drivers/workspace.js'

const fixtures = join(import.meta.dirname, 'fixtures', 'drivers')
let dir: string

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma-workline-backend-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function fakeExecutable(name: 'fake-codex.mjs' | 'fake-claude.mjs'): Promise<string> {
  const file = join(dir, name.replace('.mjs', ''))
  await writeFile(file, `#!/bin/sh\nexec "${process.execPath}" "${join(fixtures, name)}" "$@"\n`)
  await chmod(file, 0o755)
  return file
}

describe('cleanAgentEnv', () => {
  it('inside a Claude Code session, drops its variables but keeps sign-in settings and explicit values', () => {
    const { env, removed } = cleanAgentEnv({
      PATH: '/bin',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
      CLAUDE_CODE_SIMPLE: '1',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_AGENT_SDK_VERSION: '1',
      CLAUDE_EFFORT: 'high',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:5555',
      CLAUDE_CONFIG_DIR: '/home/me/.claude',
    }, { EXTRA: 'x', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000' })
    expect(env).toEqual({
      PATH: '/bin', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CONFIG_DIR: '/home/me/.claude', EXTRA: 'x', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000',
    })
    expect(removed).toEqual([
      'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_EFFORT',
    ])
  })

  it("outside a Claude Code session, keeps the user's own settings untouched", () => {
    const base = { ANTHROPIC_BASE_URL: 'https://gateway.example', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000' }
    expect(cleanAgentEnv(base)).toEqual({ env: base, removed: [] })
  })

  it('drops the variable the desktop app sets to run its binary as Node, so agents can start Electron apps', () => {
    expect(cleanAgentEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' })).toEqual({ env: { PATH: '/bin' }, removed: ['ELECTRON_RUN_AS_NODE'] })
    expect(cleanAgentEnv({ ELECTRON_RUN_AS_NODE: '1' }, { ELECTRON_RUN_AS_NODE: '1' }).env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
  })
})

describe('workspace comparison', () => {
  it('reports added, modified, and deleted files and skips ignored folders', async () => {
    await mkdir(join(dir, 'src'))
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, 'state'))
    await writeFile(join(dir, 'src', 'keep.md'), 'same')
    await writeFile(join(dir, 'src', 'edit.md'), 'old')
    await writeFile(join(dir, 'gone.md'), 'x')
    const before = await snapshotWorkspace(dir, { ignore: ['state'] })
    await writeFile(join(dir, 'src', 'edit.md'), 'new content')
    await utimes(join(dir, 'src', 'edit.md'), new Date(), new Date(Date.now() + 5000))
    await rm(join(dir, 'gone.md'))
    await writeFile(join(dir, 'new.md'), 'y')
    await writeFile(join(dir, '.git', 'HEAD'), 'ref')
    await writeFile(join(dir, 'state', 'events.jsonl'), '{}')
    const after = await snapshotWorkspace(dir, { ignore: ['state'] })
    expect(diffWorkspace(before, after)).toEqual([
      { path: 'gone.md', kind: 'deleted' },
      { path: 'new.md', kind: 'added' },
      { path: 'src/edit.md', kind: 'modified' },
    ])
  })

  it('makes paths relative to the working directory and leaves outside paths absolute', () => {
    expect(relativeToCwd('/work', '/work/a/b.md')).toBe('a/b.md')
    expect(relativeToCwd('/work', 'c.md')).toBe('c.md')
    expect(relativeToCwd('/work', '/elsewhere/d.md')).toBe(resolve('/elsewhere/d.md').replace(/\\/g, '/'))
  })
})

describe('worklineBackend', () => {
  it('builds a process backend that runs the workline runner with the prompt on stdin', () => {
    const cwd = join(dir, 'line')
    const backend = worklineBackend({
      agent: 'codex',
      cwd,
      eventsFile: join(cwd, '.oma', 'events.jsonl'),
      inboxFile: join(cwd, '.oma', 'inbox.jsonl'),
      executable: '/opt/codex',
      effort: 'high',
      model: 'gpt-x',
      env: { A: 'b' },
      maxOutputBytes: 1024,
    })
    expect(backend).toMatchObject({ kind: 'process', command: process.execPath, cwd, input: 'stdin', env: { A: 'b' }, maxOutputBytes: 1024 })
    expect(backend.args?.some((a) => /runner\.(ts|js)$/.test(a))).toBe(true)
    expect(backend.args?.slice(-16)).toEqual([
      '--agent', 'codex',
      '--events', join(cwd, '.oma', 'events.jsonl'),
      '--inbox', join(cwd, '.oma', 'inbox.jsonl'),
      '--executable', '/opt/codex',
      '--effort', 'high',
      '--model', 'gpt-x',
      '--ignore', '.oma',
      '--keep-env', 'A',
    ])
  })

  it('keeps the event and inbox folders out of the file comparison, or turns it off', () => {
    expect(worklineRunnerArgs({ agent: 'claude-code', cwd: '/w', eventsFile: '/w/events.jsonl' })).toEqual([
      '--agent', 'claude-code', '--events', '/w/events.jsonl', '--ignore', 'events.jsonl',
    ])
    expect(worklineRunnerArgs({ agent: 'claude-code', cwd: '/w', eventsFile: '/state/e.jsonl', trackFiles: false })).toEqual([
      '--agent', 'claude-code', '--events', '/state/e.jsonl', '--no-track-files',
    ])
  })

  it('refuses relative paths, which the runner and the host would resolve differently', () => {
    expect(() => worklineBackend({ agent: 'codex', cwd: '/w', eventsFile: '.oma/events.jsonl' })).toThrow(RangeError)
    expect(() => worklineBackend({ agent: 'codex', cwd: 'w', eventsFile: '/w/e.jsonl' })).toThrow(/cwd must be an absolute path/)
  })
})

describe('events and inbox files', () => {
  it('parses complete event lines and skips a line still being written', () => {
    const text = `${JSON.stringify({ type: 'status', status: 'connecting', seq: 0, at: 1 })}\n{"type":"mess`
    expect(parseWorklineEvents(text)).toEqual([{ type: 'status', status: 'connecting', seq: 0, at: 1 }])
  })

  it('appends interjections as JSON lines and rejects empty ones', async () => {
    const inbox = join(dir, 'state', 'inbox.jsonl')
    await interjectWorkline(inbox, 'first')
    await interjectWorkline(inbox, 'second')
    const lines = (await readFile(inbox, 'utf8')).trim().split('\n').map((l) => JSON.parse(l).text)
    expect(lines).toEqual(['first', 'second'])
    await expect(interjectWorkline(inbox, '  ')).rejects.toBeInstanceOf(RangeError)
    expect(await readWorklineEvents(join(dir, 'missing.jsonl'))).toEqual([])
  })
})

describe.skipIf(process.platform === 'win32')('worklines in an OMA task graph', () => {
  it('runs dependent worklines on Codex and Claude Code, records their events, and passes output downstream', async () => {
    const codexExe = await fakeExecutable('fake-codex.mjs')
    const claudeExe = await fakeExecutable('fake-claude.mjs')
    const researchDir = join(dir, 'research')
    const memoDir = join(dir, 'memo')
    await mkdir(researchDir)
    await mkdir(memoDir)
    const researchEvents = join(researchDir, '.oma', 'events.jsonl')
    const memoEvents = join(memoDir, '.oma', 'events.jsonl')
    const claudeLog = join(dir, 'claude-log.jsonl')

    const oma = new OpenMultiAgent({ defaultModel: 'unused' })
    const team = oma.createTeam('worklines', {
      name: 'worklines',
      sharedMemory: true,
      agents: [
        {
          name: 'researcher',
          backend: worklineBackend({
            agent: 'codex',
            cwd: researchDir,
            eventsFile: researchEvents,
            executable: codexExe,
            effort: 'low',
            env: { FAKE_FIXTURE: join(fixtures, 'codex-app-server.jsonl'), FAKE_WRITE: 'count.txt' },
          }),
        },
        {
          name: 'writer',
          backend: worklineBackend({
            agent: 'claude-code',
            cwd: memoDir,
            eventsFile: memoEvents,
            executable: claudeExe,
            env: { FAKE_FIXTURE: join(fixtures, 'claude-code-stream.jsonl'), FAKE_LOG: claudeLog },
          }),
        },
      ],
    })

    const result = await oma.runTasks(team, [
      { title: 'Research', description: 'Count the lines', assignee: 'researcher' },
      { title: 'Memo', description: 'Write the memo', assignee: 'writer', dependsOn: ['Research'] },
    ])

    expect(result.success).toBe(true)
    expect(result.tasks?.map((t) => [t.title, t.status])).toEqual([['Research', 'completed'], ['Memo', 'completed']])
    expect(result.agentResults.get('researcher')?.output).toContain('`count.txt` contains')
    expect(result.agentResults.get('writer')?.output).toBe('notes.md has 3 lines; count.txt contains 3.')

    const research = await readWorklineEvents(researchEvents)
    expect(research[0]).toMatchObject({ type: 'status', status: 'connecting' })
    expect(research.at(-1)).toMatchObject({ type: 'done', ok: true, filesChanged: [{ path: 'count.txt', kind: 'added' }] })
    const memo = await readWorklineEvents(memoEvents)
    expect(memo.at(-1)).toMatchObject({ type: 'done', ok: true, filesChanged: [] })

    // The memo task's prompt carries the research output, as OMA hands it to dependents.
    const prompt = (await readFile(claudeLog, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .find((m) => m.message)?.message.message.content[0].text as string
    expect(prompt).toContain('Write the memo')
    expect(prompt).toContain('`count.txt` contains')
  }, 30_000)

  it('delivers an interjection from the inbox file to the running agent', async () => {
    const codexExe = await fakeExecutable('fake-codex.mjs')
    const cwd = join(dir, 'line')
    await mkdir(cwd)
    const eventsFile = join(cwd, '.oma', 'events.jsonl')
    const inboxFile = join(cwd, '.oma', 'inbox.jsonl')
    const log = join(dir, 'codex-log.jsonl')
    const oma = new OpenMultiAgent({ defaultModel: 'unused' })
    const team = oma.createTeam('one', {
      name: 'one',
      agents: [{
        name: 'worker',
        backend: worklineBackend({
          agent: 'codex',
          cwd,
          eventsFile,
          inboxFile,
          executable: codexExe,
          env: { FAKE_FIXTURE: join(fixtures, 'codex-app-server.jsonl'), FAKE_HOLD: '1', FAKE_LOG: log },
        }),
      }],
    })
    const running = oma.runTasks(team, [{ title: 'Work', description: 'Do it', assignee: 'worker' }])
    // Wait until the agent is mid-turn, then interject through the file.
    for (let i = 0; i < 100; i++) {
      if ((await readWorklineEvents(eventsFile)).some((e) => e.type === 'tool_start')) break
      await new Promise((r) => setTimeout(r, 100))
    }
    await interjectWorkline(inboxFile, 'Also write b.txt.')
    const result = await running
    expect(result.success).toBe(true)
    const events = await readWorklineEvents(eventsFile)
    expect(events.filter((e) => e.type === 'user_message')).toMatchObject([{ text: 'Also write b.txt.' }])
    const steer = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.method === 'turn/steer')
    expect(steer?.params.input).toEqual([{ type: 'text', text: 'Also write b.txt.', text_elements: [] }])
  }, 30_000)

  it('stopping the OMA run kills the runner, the agent, and what the agent started', async () => {
    const codexExe = await fakeExecutable('fake-codex.mjs')
    const cwd = join(dir, 'line')
    await mkdir(cwd)
    const eventsFile = join(cwd, '.oma', 'events.jsonl')
    const log = join(dir, 'codex-log.jsonl')
    const config = worklineBackend({
      agent: 'codex', cwd, eventsFile, executable: codexExe,
      env: { FAKE_FIXTURE: join(fixtures, 'codex-app-server.jsonl'), FAKE_HOLD: '1', FAKE_GRANDCHILD: '1', FAKE_LOG: log },
    })
    const backend = createProcessBackend({ ...config, args: config.args ? [...config.args] : [] })
    const abort = new AbortController()
    const running = backend.run([{ role: 'user', content: [{ type: 'text', text: 'Do it' }] }], { abortSignal: abort.signal })
    for (let i = 0; i < 100; i++) {
      if ((await readWorklineEvents(eventsFile)).some((e) => e.type === 'tool_start')) break
      await new Promise((r) => setTimeout(r, 100))
    }
    const records = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const pids = [records.find((m) => m.pid)?.pid, records.find((m) => m.grandchild)?.grandchild] as number[]
    expect(pids.every((pid) => Number.isInteger(pid) && isAlive(pid))).toBe(true)
    abort.abort()
    await running.catch(() => undefined)
    await new Promise((r) => setTimeout(r, 300))
    expect(pids.filter(isAlive)).toEqual([])
  }, 30_000)

  it('passes values given in the backend env to the agent even inside a Claude Code session', async () => {
    const codexExe = await fakeExecutable('fake-codex.mjs')
    const cwd = join(dir, 'line')
    await mkdir(cwd)
    const log = join(dir, 'codex-log.jsonl')
    process.env.CLAUDECODE = '1'
    try {
      const oma = new OpenMultiAgent({ defaultModel: 'unused' })
      const team = oma.createTeam('env', {
        name: 'env',
        agents: [{
          name: 'worker',
          backend: worklineBackend({
            agent: 'codex', cwd, eventsFile: join(cwd, '.oma', 'events.jsonl'), executable: codexExe,
            env: { FAKE_FIXTURE: join(fixtures, 'codex-app-server.jsonl'), FAKE_LOG: log, CLAUDE_CODE_PASSED: 'yes' },
          }),
        }],
      })
      expect((await oma.runTasks(team, [{ title: 'Work', description: 'Do it', assignee: 'worker' }])).success).toBe(true)
    } finally {
      delete process.env.CLAUDECODE
    }
    const env = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.env)?.env
    expect(env).toMatchObject({ CLAUDECODE: null, CLAUDE_CODE_PASSED: 'yes' })
  }, 30_000)

  it('fails the task, and skips its dependents, when the agent fails', async () => {
    const codexExe = await fakeExecutable('fake-codex.mjs')
    const cwd = join(dir, 'line')
    await mkdir(cwd)
    const oma = new OpenMultiAgent({ defaultModel: 'unused' })
    const team = oma.createTeam('fail', {
      name: 'fail',
      agents: [
        {
          name: 'worker',
          backend: worklineBackend({
            agent: 'codex', cwd, eventsFile: join(cwd, '.oma', 'events.jsonl'), executable: codexExe,
            env: { FAKE_FIXTURE: join(fixtures, 'codex-signed-out.jsonl') },
          }),
        },
        { name: 'next', backend: { kind: 'process', command: process.execPath, args: ['-e', 'process.stdout.write("ran")'] } },
      ],
    })
    const result = await oma.runTasks(team, [
      { title: 'Work', description: 'Do it', assignee: 'worker' },
      { title: 'After', description: 'Then this', assignee: 'next', dependsOn: ['Work'] },
    ])
    expect(result.success).toBe(false)
    expect(result.tasks?.map((t) => t.status)).toEqual(['failed', 'failed'])
    expect(result.agentResults.get('worker')?.output).toMatch(/401 Unauthorized/)
    expect(result.agentResults.has('next')).toBe(false)
  }, 30_000)
})
