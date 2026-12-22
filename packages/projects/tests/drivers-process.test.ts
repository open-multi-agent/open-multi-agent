// Runs the drivers against stand-in agents (tests/fixtures/drivers/fake-*.mjs)
// that replay recorded output over stdio. The stand-ins start the way an
// installed CLI does: through a shell script on POSIX and an npm-style `.cmd`
// shim on Windows, from a folder whose path has a space in it.
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WorklineInterjectError,
  startWorkline,
  stopAllProcesses,
  type StartWorklineOptions,
  type WorklineEventRecord,
  type WorklineRun,
} from '../src/index.js'

const fixtures = join(import.meta.dirname, 'fixtures', 'drivers')
let dir: string
let work: string
let logFile: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma drivers-'))
  work = join(dir, 'work')
  await import('node:fs/promises').then((fs) => fs.mkdir(work))
  logFile = join(dir, 'agent-log.jsonl')
})

afterEach(async () => {
  delete process.env.CLAUDECODE
  await rm(dir, { recursive: true, force: true })
})

const IS_WINDOWS = process.platform === 'win32'
// The first start on a Windows runner (cmd.exe, node, a PowerShell process-table read) can take over 5 s.
if (IS_WINDOWS) vi.setConfig({ testTimeout: 30_000 })

/** A launcher that starts a stand-in agent, as an installed CLI would be started. */
async function fakeExecutable(name: 'fake-codex.mjs' | 'fake-claude.mjs'): Promise<string> {
  const base = join(dir, name.replace('.mjs', ''))
  if (IS_WINDOWS) {
    // The shape npm gives a CLI on Windows.
    const file = `${base}.cmd`
    await writeFile(file, `@echo off\r\n"${process.execPath}" "${join(fixtures, name)}" %*\r\n`)
    return file
  }
  await writeFile(base, `#!/bin/sh\nexec "${process.execPath}" "${join(fixtures, name)}" "$@"\n`)
  await chmod(base, 0o755)
  return base
}

async function agentLog(): Promise<Array<Record<string, any>>> {
  try {
    return (await readFile(logFile, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

async function collect(run: WorklineRun): Promise<WorklineEventRecord[]> {
  const events: WorklineEventRecord[] = []
  for await (const event of run.events) events.push(event)
  return events
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function codex(extra: Partial<StartWorklineOptions> & { env?: Record<string, string> } = {}): Promise<WorklineRun> {
  return startWorkline({
    agent: 'codex',
    prompt: 'Create notes.md and count its lines.',
    cwd: work,
    executable: await fakeExecutable('fake-codex.mjs'),
    effort: 'high',
    ...extra,
    env: { FAKE_FIXTURE: join(fixtures, 'codex-app-server.jsonl'), FAKE_LOG: logFile, ...extra.env },
  })
}

async function claude(extra: Partial<StartWorklineOptions> & { env?: Record<string, string> } = {}): Promise<WorklineRun> {
  return startWorkline({
    agent: 'claude-code',
    prompt: 'Create notes.md and count its lines.',
    cwd: work,
    executable: await fakeExecutable('fake-claude.mjs'),
    effort: 'max',
    ...extra,
    env: { FAKE_FIXTURE: join(fixtures, 'claude-code-stream.jsonl'), FAKE_LOG: logFile, ...extra.env },
  })
}

describe('Codex driver over app-server', () => {
  it('starts a never-asking, full-access thread and sends the effort with the turn', async () => {
    const run = await codex()
    await run.done
    const sent = (await agentLog()).filter((m) => m.method)
    expect(sent.map((m) => m.method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start'])
    expect(sent[2].params).toMatchObject({ cwd: work, approvalPolicy: 'never', sandbox: 'danger-full-access' })
    expect(sent[3].params).toMatchObject({
      effort: 'high',
      input: [{ type: 'text', text: 'Create notes.md and count its lines.' }],
    })
  })

  it('emits connecting, then running, then the run, and ends with done', async () => {
    const run = await codex({ env: { FAKE_WRITE: 'count.txt,notes.md' } })
    const events = await collect(run)
    const result = await run.done
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i))
    expect(events[0]).toMatchObject({ type: 'status', status: 'connecting' })
    expect(events[1]).toMatchObject({ type: 'session', sessionId: '01a24b67-2a1d-7ef3-8902-60ca6d1d418c' })
    expect(events[2]).toMatchObject({ type: 'status', status: 'running' })
    expect(events.at(-1)).toMatchObject({ type: 'done', ok: true, reason: 'completed' })
    expect(result.ok).toBe(true)
    expect(result.output).toContain('`count.txt` contains')
    expect(result.usage).toEqual({ inputTokens: 254056, outputTokens: 463, cachedInputTokens: 215040, reasoningTokens: 0 })
  })

  it('finds files written by shell commands by comparing the working directory', async () => {
    await writeFile(join(work, 'old.md'), 'before\n')
    const run = await codex({ env: { FAKE_WRITE: 'count.txt,notes.md' } })
    const events = await collect(run)
    const result = await run.done
    expect(result.filesChanged).toEqual([{ path: 'count.txt', kind: 'added' }, { path: 'notes.md', kind: 'added' }])
    const workspace = events.filter((e) => e.type === 'file_change' && e.source === 'workspace')
    expect(workspace.map((e) => (e as { path: string }).path)).toEqual(['count.txt', 'notes.md'])
    const agent = events.filter((e) => e.type === 'file_change' && e.source === 'agent')
    // The recording names its own working directory (/work), which is outside this one, so the path stays
    // absolute (on Windows, resolved onto the drive of the working directory).
    const outside = IS_WINDOWS ? resolve(work, '/work/notes.md').replace(/\\/g, '/') : '/work/notes.md'
    expect(agent.map((e) => (e as { path: string }).path)).toEqual([outside])
  })

  it('starts the agent without the host Claude Code session variables', async () => {
    process.env.CLAUDECODE = '1'
    const run = await codex({ env: { KEEP_ME: 'yes' } })
    await run.done
    const env = (await agentLog()).find((m) => m.env)?.env
    expect(env).toEqual({ CLAUDECODE: null, KEEP_ME: 'yes', CLAUDE_CODE_PASSED: null })
  })

  it('steers the running turn with an interjection', async () => {
    const run = await codex({ env: { FAKE_HOLD: '1' } })
    const events: WorklineEventRecord[] = []
    let interjected = false
    for await (const event of run.events) {
      events.push(event)
      if (event.type === 'tool_start' && !interjected) {
        interjected = true
        await run.interject('Also write b.txt.')
      }
    }
    expect((await run.done).ok).toBe(true)
    const steer = (await agentLog()).find((m) => m.method === 'turn/steer')
    expect(steer?.params).toMatchObject({
      threadId: '01a24b67-2a1d-7ef3-8902-60ca6d1d418c',
      expectedTurnId: '01a24b67-3c7e-7e70-8b41-3da8de641fe0',
      input: [{ type: 'text', text: 'Also write b.txt.' }],
    })
    expect(events.filter((e) => e.type === 'user_message')).toMatchObject([{ text: 'Also write b.txt.' }])
    await expect(run.interject('too late')).rejects.toBeInstanceOf(WorklineInterjectError)
  })

  // A Node parent on Windows takes its children with it unless they are detached; a native agent does not.
  // `detached` is therefore the case that shows whether the driver finds what the agent leaves behind.
  it.each(['attached', 'detached'])('stops by interrupting the turn, closes open tools, and leaves no process behind (%s child)', async (grandchild) => {
    const run = await codex({ env: { FAKE_HOLD: '1', FAKE_GRANDCHILD: grandchild } })
    const events: WorklineEventRecord[] = []
    for await (const event of run.events) {
      events.push(event)
      if (event.type === 'tool_start' && event.tool === 'apply_patch') void run.stop()
    }
    const result = await run.done
    expect(result).toMatchObject({ ok: false, reason: 'stopped' })
    const log = await agentLog()
    expect(log.some((m) => m.method === 'turn/interrupt')).toBe(true)
    const started = events.filter((e) => e.type === 'tool_start').map((e) => (e as { id: string }).id)
    const ended = events.filter((e) => e.type === 'tool_end').map((e) => (e as { id: string }).id)
    expect(ended.sort()).toEqual(started.sort())
    const pids = [log.find((m) => m.pid)?.pid, log.find((m) => m.grandchild)?.grandchild] as number[]
    expect(pids.every(Number.isInteger)).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    expect(pids.filter(isAlive)).toEqual([])
  })

  it('clears what the agent left in its process group after a normal finish', async () => {
    const run = await codex({ env: { FAKE_GRANDCHILD: 'attached' } })
    expect((await run.done).ok).toBe(true)
    const grandchild = (await agentLog()).find((m) => m.grandchild)?.grandchild as number
    await new Promise((r) => setTimeout(r, 200))
    expect(isAlive(grandchild)).toBe(false)
  })

  it('clears a child the agent moved to a process group of its own, after the agent exits', async () => {
    // Codex runs shell commands in groups of their own; killing the agent's group misses them.
    const run = await codex({ env: { FAKE_GRANDCHILD: 'detached' } })
    expect((await run.done).ok).toBe(true)
    const grandchild = (await agentLog()).find((m) => m.grandchild)?.grandchild as number
    await new Promise((r) => setTimeout(r, 200))
    expect(isAlive(grandchild)).toBe(false)
  })

  it('keeps reporting connecting while a signed-out Codex retries, then fails with its error', async () => {
    const run = await codex({ env: { FAKE_FIXTURE: join(fixtures, 'codex-signed-out.jsonl') } })
    const events = await collect(run)
    const result = await run.done
    expect(events.filter((e) => e.type === 'status').every((e) => (e as { status: string }).status === 'connecting')).toBe(true)
    expect(events.filter((e) => e.type === 'status')).toHaveLength(10)
    expect(events.filter((e) => e.type === 'error' && !e.retrying)).toHaveLength(1)
    expect(result).toMatchObject({ ok: false, reason: 'failed' })
    expect(result.error).toMatch(/401 Unauthorized/)
    expect(events.filter((e) => e.type === 'error').every((e) => e.type === 'error' && e.category === 'signed_out' && e.next === 'sign_in')).toBe(true)
  })

  it('fails a model the account cannot use as a setting to change', async () => {
    const run = await codex({ env: { FAKE_FIXTURE: join(fixtures, 'codex-model-not-found.jsonl') } })
    const events = await collect(run)
    expect(events.filter((e) => e.type === 'error')).toMatchObject([{ retrying: false, category: 'bad_config', next: 'change_settings' }])
    expect((await run.done).reason).toBe('failed')
  })

  it('reports a stall after the configured silence, without stopping the run', async () => {
    const run = await codex({ stallAfterMs: 400, env: { FAKE_HOLD: '1' } })
    const events: WorklineEventRecord[] = []
    for await (const event of run.events) {
      events.push(event)
      if (event.type === 'stalled') void run.stop()
    }
    const stalled = events.find((e) => e.type === 'stalled') as { silentMs: number } | undefined
    expect(stalled?.silentMs).toBeGreaterThanOrEqual(400)
    expect((await run.done).reason).toBe('stopped')
  })

  it('fails with a clear error when the executable does not exist', async () => {
    const run = startWorkline({ agent: 'codex', prompt: 'x', cwd: work, executable: join(dir, 'no-such-codex') })
    const result = await run.done
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('failed')
    expect(result.error).toMatch(/Could not start .*no-such-codex: spawn .*ENOENT/)
    const errors = (await collect(run)).filter((e) => e.type === 'error')
    expect(errors).toMatchObject([{ category: 'not_installed', next: 'install' }])
  })

  it('stops every agent and what it started when the host shuts down', async () => {
    const run = await codex({ env: { FAKE_HOLD: '1', FAKE_GRANDCHILD: 'detached' } })
    for await (const event of run.events) {
      if (event.type === 'tool_start') break
    }
    await stopAllProcesses()
    await run.done
    const log = await agentLog()
    const pids = [log.find((m) => m.pid)?.pid, log.find((m) => m.grandchild)?.grandchild] as number[]
    expect(pids.every(Number.isInteger)).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    expect(pids.filter(isAlive)).toEqual([])
  })
})

describe('Claude Code driver over stream-json', () => {
  it('starts headless with bypassPermissions and the per-call effort, and sends the prompt as stream-json', async () => {
    const run = await claude()
    const result = await run.done
    expect(result.ok).toBe(true)
    const log = await agentLog()
    const argv = log.find((m) => m.argv)?.argv as string[]
    expect(argv).toEqual([
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'bypassPermissions', '--no-session-persistence', '--effort', 'max',
    ])
    expect(log.filter((m) => m.message).map((m) => m.message)).toEqual([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Create notes.md and count its lines.' }] } },
    ])
  })

  it('emits the full event sequence and the result as output', async () => {
    const run = await claude()
    const events = await collect(run)
    const result = await run.done
    const types = events.map((e) => e.type)
    expect(types.slice(0, 3)).toEqual(['status', 'session', 'status'])
    expect(types).toEqual(expect.arrayContaining(['thinking', 'step', 'tool_start', 'tool_end', 'file_change', 'question', 'message', 'usage']))
    expect(types.at(-1)).toBe('done')
    expect(result.output).toBe('notes.md has 3 lines; count.txt contains 3.')
    expect(result.usage?.costUsd).toBe(0.0412)
  })

  it('clears a detached child the agent left behind after a normal finish', async () => {
    const run = await claude({ env: { FAKE_GRANDCHILD: 'detached' } })
    expect((await run.done).ok).toBe(true)
    const grandchild = (await agentLog()).find((m) => m.grandchild)?.grandchild as number
    expect(Number.isInteger(grandchild)).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    expect(isAlive(grandchild)).toBe(false)
  })

  it('sends an interjection as another user message and waits for its result before exiting', async () => {
    const run = await claude({ env: { FAKE_DELAY_MS: '20' } })
    let interjected = false
    for await (const event of run.events) {
      if (event.type === 'tool_start' && !interjected) {
        interjected = true
        await run.interject('Use British spelling.')
      }
    }
    const result = await run.done
    expect(result.ok).toBe(true)
    expect(result.output).toBe('Noted message 2.')
    const messages = (await agentLog()).filter((m) => m.message).map((m) => m.message.message.content[0].text)
    expect(messages).toEqual(['Create notes.md and count its lines.', 'Use British spelling.'])
  })

  it('starts claude without the host session variables that hide the user login', async () => {
    process.env.CLAUDECODE = '1'
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    try {
      await (await claude()).done
    } finally {
      delete process.env.CLAUDE_CODE_ENTRYPOINT
    }
    expect((await agentLog()).find((m) => m.env)?.env).toEqual({ CLAUDECODE: null, CLAUDE_CODE_ENTRYPOINT: null })
  })

  it('fails a signed-out run with the CLI message, reported once', async () => {
    const run = await claude({ env: { FAKE_FIXTURE: join(fixtures, 'claude-code-signed-out.jsonl') } })
    const events = await collect(run)
    const result = await run.done
    expect(result).toMatchObject({ ok: false, reason: 'failed' })
    expect(result.error).toContain('Not logged in · Please run /login')
    expect(events.filter((e) => e.type === 'error')).toMatchObject([{ category: 'signed_out', next: 'sign_in' }])
  })

  it('passes arguments through unchanged, even with spaces and characters cmd.exe expands', async () => {
    const model = 'C:\\Users\\First Last\\100% done %PATH% & more'
    await (await claude({ model })).done
    const argv = (await agentLog()).find((m) => m.argv)?.argv as string[]
    expect(argv.slice(-2)).toEqual(['--model', model])
  })

  it.skipIf(IS_WINDOWS)('finishes when the CLI exits even if something it started still holds its output', async () => {
    const wrapper = join(dir, 'claude-with-background-child')
    await writeFile(wrapper, `#!/bin/sh\nsleep 8 &\nexec "${process.execPath}" "${join(fixtures, 'fake-claude.mjs')}" "$@"\n`)
    await chmod(wrapper, 0o755)
    const started = Date.now()
    const run = await claude({ executable: wrapper })
    expect((await run.done).ok).toBe(true)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('reports a failure to start instead of crashing the host', async () => {
    const run = await claude({ model: 'bad\u0000model' })
    const result = await run.done
    expect(result).toMatchObject({ ok: false, reason: 'failed' })
    // Node's own spawn check words it "null bytes"; a Windows .cmd shim is refused before that.
    expect(result.error).toMatch(/null bytes|line break or NUL/)
    await expect(run.interject('x')).rejects.toBeInstanceOf(WorklineInterjectError)
  })

  it.runIf(IS_WINDOWS)('refuses a line break in a .cmd shim argument, so cmd.exe never runs what follows it', async () => {
    const marker = join(dir, 'injected.txt')
    const run = await claude({ model: `m\r\necho injected> "${marker}"` })
    const result = await run.done
    expect(result).toMatchObject({ ok: false, reason: 'failed' })
    expect(result.error).toMatch(/line break or NUL/)
    expect(existsSync(marker)).toBe(false)
    expect((await agentLog()).some((m) => m.argv)).toBe(false)
  })

  it('stops a running session', async () => {
    const run = await claude({ env: { FAKE_DELAY_MS: '300' } })
    for await (const event of run.events) {
      if (event.type === 'session') void run.stop()
    }
    expect(await run.done).toMatchObject({ ok: false, reason: 'stopped' })
    const pid = (await agentLog()).find((m) => m.argv)?.pid as number
    expect(Number.isInteger(pid)).toBe(true)
    expect(isAlive(pid)).toBe(false)
  })
})
