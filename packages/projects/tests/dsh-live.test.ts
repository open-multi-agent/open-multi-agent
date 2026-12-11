/**
 * The DSH driver against the real, pinned DSH runtime, with a scripted model
 * route instead of a model service: no network and no API key. Runs only
 * where `dsh-runtime/` is installed (`npm ci` in that folder); skipped
 * otherwise, as in CI.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AgentRegistry,
  answerText,
  dshRuntimeDir,
  DshRuntimes,
  loadDshHarnessFactory,
  savePlanAndBriefs,
  startServer,
  type WorklineEvent,
  type WorklineEventRecord,
  type WorklineRun,
} from '../src/index.js'

const installed = existsSync(join(dshRuntimeDir(), 'node_modules', '@deepseek-ai', 'dsh-sdk-client', 'package.json'))

/** Every process below `root`, from `ps`. */
function descendants(root: number): Map<number, string> {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }))
  // `ps` lists itself as a child of this process.
  const self = rows.filter((row) => row.ppid === process.pid && row.command.startsWith('ps -A')).map((row) => row.pid)
  const found = new Map<number, string>()
  for (let added = true; added; ) {
    added = false
    for (const row of rows) {
      if (!found.has(row.pid) && (row.ppid === root || found.has(row.ppid))) {
        found.set(row.pid, row.command)
        added = true
      }
    }
  }
  for (const pid of self) found.delete(pid)
  return found
}

/** Processes on this computer running `sleep <seconds>`, the scripted model's long commands. */
function sleeping(seconds: number): number[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' })
  return out
    .split('\n')
    .filter((line) => new RegExp(`\\bsleep ${seconds}\\b`).test(line))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
}

async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  for (const start = Date.now(); !(await check()); ) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting until ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe.skipIf(!installed)('DSH runtime, live', () => {
  let base: string
  let project: string
  let runtimes: DshRuntimes
  let newRuntimes: (idleCloseMs?: number) => DshRuntimes

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'oma-dsh-live-'))
    // The scripted model imports DSH's LLM package, so it sits next to a link to the runtime's node_modules.
    const plugin = join(base, 'plugin')
    await mkdir(plugin)
    await symlink(join(dshRuntimeDir(), 'node_modules'), join(plugin, 'node_modules'), 'junction')
    await copyFile(join(__dirname, 'fixtures', 'dsh', 'script-model.mjs'), join(plugin, 'script-model.mjs'))
    const patch = join(plugin, 'script.patch.yml')
    await writeFile(patch, `- insert:\n    - id: oma-test-script-model\n      name: ${JSON.stringify(join(plugin, 'script-model.mjs'))}\n`)
    project = join(base, 'project')
    await mkdir(project)
    newRuntimes = (idleCloseMs) =>
      new DshRuntimes({
        ...(idleCloseMs !== undefined ? { idleCloseMs } : {}),
        loadHarness: () => loadDshHarnessFactory(),
        dshHome: join(base, 'dsh-home'),
        provider: 'oma-script',
        model: 'script',
        extraPatches: [patch],
        env: { ...process.env, DSH_TELEMETRY_MODE: 'DISABLED' },
      })
    runtimes = newRuntimes()
  })

  afterAll(async () => {
    await runtimes?.close()
    if (base) await rm(base, { recursive: true, force: true })
  })

  async function launch(name: string, prompt: string, onEvent?: (run: WorklineRun, event: WorklineEventRecord) => void, where = { runtimes, project }) {
    const cwd = join(where.project, name)
    await mkdir(cwd, { recursive: true })
    const events: WorklineEvent[] = []
    const run: WorklineRun = where.runtimes.startWorkline({
      agent: 'dsh',
      prompt,
      cwd,
      projectDir: where.project,
      onEvent: (event) => {
        const { seq: _s, at: _a, ...rest } = event
        events.push(rest as WorklineEvent)
        onEvent?.(run, event)
      },
    })
    return { run, events, cwd }
  }

  async function workline(name: string, prompt: string, onEvent?: (run: WorklineRun, event: WorklineEventRecord) => void) {
    const line = await launch(name, prompt, onEvent)
    return { ...line, result: await line.run.done }
  }

  it('runs a workline: plan, file edits, shell, and the final answer', async () => {
    const { events, result } = await workline('write', 'SCRIPT:write')
    expect(result).toMatchObject({ ok: true, reason: 'completed', output: 'wrote hello.txt' })
    expect(result.filesChanged).toEqual([
      { path: 'hello.txt', kind: 'added' },
      { path: 'shell.txt', kind: 'added' },
    ])
    expect(events).toContainEqual({ type: 'session', sessionId: expect.any(String), model: 'script' })
    expect(events).toContainEqual({ type: 'step', title: 'Write hello', plan: [{ title: 'Write hello', status: 'in_progress' }, { title: 'Report', status: 'pending' }] })
    expect(events).toContainEqual({ type: 'tool_start', id: expect.any(String), tool: 'write', kind: 'edit', title: 'write hello.txt' })
    expect(events).toContainEqual({ type: 'file_change', source: 'agent', path: 'hello.txt', kind: 'added' })
    expect(events).toContainEqual({ type: 'tool_start', id: expect.any(String), tool: 'bash', kind: 'shell', title: 'echo shell-made > shell.txt' })
    expect(events.filter((e) => e.type === 'tool_end').every((e) => e.type === 'tool_end' && e.ok)).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'done', ok: true })
  }, 60_000)

  it('offers the model DSH in-process subagents but no plugin manager, external agents, or schedules', async () => {
    const { result } = await workline('tools', 'SCRIPT:tools')
    const tools = result.output.replace(/^tools: /, '').split(',')
    expect(tools).toEqual(expect.arrayContaining(['bash', 'write', 'subagent', 'subagent_fork', 'ask_user_question', 'job_list', 'job_kill']))
    expect(tools).not.toContain('plugin_manager')
    expect(tools.filter((t) => t.startsWith('subagent_') && t !== 'subagent_fork')).toEqual([])
    expect(tools.filter((t) => t.startsWith('schedule_'))).toEqual([])
  }, 60_000)

  it('stops one workline, ending with done and reason stopped, while another in the project waits out its background job and completes', async () => {
    const stopped = await launch('one-hang', 'SCRIPT:hang', (run, event) => {
      if (event.type === 'session') setTimeout(() => void run.stop(), 500)
    })
    const other = await launch('one-bg', 'SCRIPT:bgwait')
    expect(await stopped.run.done).toMatchObject({ ok: false, reason: 'stopped' })
    expect(stopped.events.at(-1)).toMatchObject({ type: 'done', ok: false, reason: 'stopped' })
    // The other workline went idle after "started" but finished only after the job and the follow-up turn.
    expect(await other.run.done).toMatchObject({ ok: true, reason: 'completed', output: 'job finished' })
    expect(await readFile(join(other.cwd, 'bg.txt'), 'utf8')).toBe('bg\n')
    expect(other.events.filter((e) => e.type === 'message').map((e) => e.type === 'message' && e.text)).toEqual(['started', 'job finished'])
    expect(other.events.some((e) => e.type === 'error')).toBe(false)
    expect(runtimes.size).toBe(1)
  }, 60_000)

  // A subagent's background job belongs to the subagent: DSH disposes a finished in-process subagent and,
  // with it, every job it owns (dsh-jobs-local cancels an owner's jobs when the owner's scope is disposed),
  // so nothing is left for the workline to end.
  it('leaves no background job of a finished subagent, whether the workline completes or is stopped', async () => {
    const completed = await workline('sub-bg-done', 'SCRIPT:subbgsleep')
    expect(completed.result).toMatchObject({ ok: true, reason: 'completed', output: 'parent done' })
    await until('the finished subagent leaves no job', () => sleeping(3019).length === 0, 5_000)

    const stopped = await launch('sub-bg-stop', 'SCRIPT:subbghang')
    await until('the subagent starts', () => stopped.events.some((e) => e.type === 'tool_end'))
    // Long enough for the subagent's two steps and its disposal.
    await new Promise((r) => setTimeout(r, 1_500))
    expect(stopped.events.some((e) => e.type === 'done')).toBe(false)
    expect(sleeping(3019)).toEqual([])
    await stopped.run.stop()
    expect(await stopped.run.done).toMatchObject({ ok: false, reason: 'stopped' })
    expect(sleeping(3019)).toEqual([])
  }, 60_000)

  it('stopping every workline of a project ends foreground, subagent, and background commands, and the idle runtime leaves no process behind', async () => {
    const before = descendants(process.pid)
    const where = { runtimes: newRuntimes(1_000), project: join(base, 'stop-all') }
    try {
      const lines = await Promise.all([launch('fg', 'SCRIPT:sleep', undefined, where), launch('sub', 'SCRIPT:subsleep', undefined, where), launch('bg', 'SCRIPT:bgsleep', undefined, where)])
      await until('the commands sleep', () => sleeping(3017).length >= 2 && sleeping(3019).length >= 1)
      // The background job keeps its workline running after the model's last reply.
      await until('the background workline replies', () => lines[2].events.some((e) => e.type === 'message'))
      expect(lines[2].events.some((e) => e.type === 'done')).toBe(false)
      const dsh = [...descendants(process.pid).keys()].filter((pid) => !before.has(pid))
      expect(dsh.length).toBeGreaterThan(0)

      await Promise.all(lines.map((line) => line.run.stop()))
      for (const line of lines) {
        expect(await line.run.done).toMatchObject({ ok: false, reason: 'stopped' })
        expect(line.events.at(-1)).toMatchObject({ type: 'done', reason: 'stopped' })
      }
      await until('no command sleeps', () => sleeping(3017).length === 0 && sleeping(3019).length === 0, 10_000)
      // The runtime closes once idle; nothing it started is left.
      await until('the runtime closes', () => where.runtimes.size === 0, 10_000)
      const left = () => [...descendants(process.pid)].filter(([pid]) => !before.has(pid)).map(([, command]) => command)
      await until('no new process remains', () => left().length === 0, 10_000).catch((error: Error) => {
        throw new Error(`${error.message}: ${left().join(' | ')}`)
      })
    } finally {
      await where.runtimes.close()
    }
  }, 90_000)

  it('asks a question and continues with the answer', async () => {
    const { events, result } = await workline('ask', 'SCRIPT:ask', (run, event) => {
      if (event.type === 'question') void run.interject(answerText(event.text, 'blue'))
    })
    expect(events).toContainEqual({ type: 'question', id: expect.stringMatching(/\/q1$/), text: 'Pick a color?', options: ['red', 'blue'] })
    expect(result).toMatchObject({ ok: true, reason: 'completed' })
    expect(result.output).toContain('\\"selected\\":[\\"blue\\"]')
  }, 60_000)

  it('stops a workline and a subagent it started, and the runtime keeps serving the project', async () => {
    const stopped = await workline('hang', 'SCRIPT:hang', (run, event) => {
      if (event.type === 'session') setTimeout(() => void run.stop(), 300)
    })
    expect(stopped.result).toMatchObject({ ok: false, reason: 'stopped' })
    const sub = await workline('sub', 'SCRIPT:sub', (run, event) => {
      if (event.type === 'tool_end') setTimeout(() => void run.stop(), 300)
    })
    expect(sub.result).toMatchObject({ ok: false, reason: 'stopped' })
    expect(runtimes.size).toBe(1)
    const after = await workline('after', 'SCRIPT:none')
    expect(after.result).toMatchObject({ ok: true, reason: 'completed' })
    expect(runtimes.size).toBe(1)
  }, 60_000)

  it('runs a plan through the service API: steps and files show up, and a workline can be stopped', async () => {
    const agents = new AgentRegistry({
      settingsFile: join(base, 'settings.json'),
      detect: async (id) => ({ id, executable: null, runnable: false, version: null, login: { state: 'unknown', method: null }, detail: 'not installed' }),
    })
    const own = newRuntimes()
    const service = await startServer({ port: 0, projectsRoot: join(base, 'projects'), settingsFile: join(base, 'settings.json'), agents, runtime: 'dsh', dsh: own })
    try {
      const api = async (path: string, init?: RequestInit): Promise<any> => {
        const response = await fetch(`${service.url}${path}`, { ...init, headers: { 'content-type': 'application/json' } })
        expect(response.status).toBeLessThan(300)
        return response.json()
      }
      const created = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'Live DSH', goal: 'Say hello', instructions: '' }) })
      // The task names Claude Code; on the DSH runtime it runs on DSH anyway.
      await savePlanAndBriefs(created.dir, {
        version: 1,
        goal: 'Say hello',
        tasks: [
          { id: 'hello', title: 'Hello', description: 'SCRIPT:write', assignee: 'claude' },
          { id: 'wait', title: 'Wait', description: 'SCRIPT:hang', assignee: 'codex' },
        ],
      })
      const base = `/api/projects/${created.project.id}`
      await api(`${base}/run/start`, { method: 'POST', body: '{}' })
      const line = async (id: string) => (await api(`${base}/run`)).worklines.find((w: { id: string }) => w.id === id)
      const until = async (check: () => Promise<boolean>) => {
        for (const start = Date.now(); !(await check()); ) {
          if (Date.now() - start > 30_000) throw new Error('timed out')
          await new Promise((r) => setTimeout(r, 100))
        }
      }
      await until(async () => (await line('hello')).state === 'completed')
      expect(await line('hello')).toMatchObject({ state: 'completed', agent: 'dsh' })
      const events = (await api(`${base}/worklines/hello/events`)).events as WorklineEvent[]
      expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['session', 'step', 'tool_start', 'file_change', 'message', 'done']))
      expect(events.find((e) => e.type === 'step')).toMatchObject({ title: 'Write hello' })

      await until(async () => (await line('wait')).state === 'running')
      await api(`${base}/worklines/wait/stop`, { method: 'POST', body: '{}' })
      expect(await line('wait')).toMatchObject({ state: 'stopped', agent: 'dsh' })
    } finally {
      await service.close()
    }
    // Closing the service closed the runtime it was given.
    expect(own.size).toBe(0)
  }, 90_000)

  it('reports a failed turn as a failed workline', async () => {
    const { events, result } = await workline('fail', 'SCRIPT:fail')
    expect(result).toMatchObject({ ok: false, reason: 'failed', error: 'scripted model failure' })
    expect(events).toContainEqual({ type: 'error', message: 'scripted model failure', retrying: false, category: 'unknown', next: 'view_details', code: 'UNKNOWN' })
  }, 60_000)
})
