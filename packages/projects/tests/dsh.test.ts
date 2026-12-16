/**
 * The DSH runtime driver against a stand-in SDK client. The stand-in mounts
 * the real OMA Projects plugin (`dsh-plugin/`) from the patch the service
 * writes, the way DSH would, on a stand-in plugin context, so stopping and
 * activity checks go through the real control channel and plugin code. Event
 * shapes follow what DSH 0.2.3-alpha.4 sends (recorded from a live runtime).
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import {
  answerText,
  classifyFailure,
  DISABLED_ROWS,
  DshControlError,
  DshEventMapper,
  DshRuntimeError,
  DshRuntimes,
  DSH_VERSION,
  dshPluginPath,
  dshRuntimeDir,
  endSessions,
  isForbiddenTool,
  loadDshHarnessFactory,
  newControlEndpoint,
  OMA_PLUGIN_ID,
  patchFiles,
  patchFor,
  PERMISSION_ENV,
  pingControl,
  prepareDshHome,
  sessionActivity,
  startFailureMessage,
  type DshHarness,
  type DshHarnessOptions,
  type DshNotification,
  type DshQuestionResult,
  type WorklineEvent,
  type WorklineEventRecord,
  type WorklineRun,
} from '../src/index.js'
import { harness as runHarness, task, waitFor } from './runs-helpers.js'

const ROOT = 'root-session'

function sessionEvent(sessionId: string, type: string, data: Record<string, unknown> = {}): DshNotification {
  return { method: 'session.event', params: { sessionId, event: { type, seq: 0, time: 0, data } } }
}
function status(sessionId: string, value: 'running' | 'idle'): DshNotification {
  return { method: 'session.status', params: { sessionId, status: value } }
}
function strip(events: readonly WorklineEvent[]): WorklineEvent[] {
  return events.map((e) => {
    const { seq: _s, at: _a, ...rest } = e as WorklineEventRecord
    return rest as WorklineEvent
  })
}

describe('classifyFailure with DSH error codes', () => {
  it('maps each code DSH reports to a category and next step', () => {
    expect(classifyFailure({ dshErrorCode: 'AUTH', text: '401 Unauthorized' })).toMatchObject({ category: 'signed_out', next: 'sign_in', matched: 'AUTH' })
    expect(classifyFailure({ dshErrorCode: 'MISSING_CREDENTIAL' })).toMatchObject({ category: 'signed_out', next: 'sign_in' })
    expect(classifyFailure({ dshErrorCode: 'RATE_LIMIT' })).toMatchObject({ category: 'rate_limited', next: 'auto_retry' })
    expect(classifyFailure({ dshErrorCode: 'SERVER' })).toMatchObject({ category: 'upstream', next: 'retry' })
    expect(classifyFailure({ dshErrorCode: 'TRANSPORT' })).toMatchObject({ category: 'upstream', next: 'retry' })
    expect(classifyFailure({ dshErrorCode: 'INVALID_REQUEST' })).toMatchObject({ category: 'bad_config', next: 'change_settings' })
    expect(classifyFailure({ dshErrorCode: 'ACCOUNT_SIGN_IN_REQUIRED' })).toMatchObject({ category: 'signed_out', next: 'sign_in' })
    expect(classifyFailure({ dshErrorCode: 'ACCOUNT_TOKEN_INVALID' })).toMatchObject({ category: 'signed_out', next: 'sign_in' })
    expect(classifyFailure({ dshErrorCode: 'STREAM_CLOSED' })).toMatchObject({ category: 'upstream', next: 'retry' })
    expect(classifyFailure({ dshErrorCode: 'EMPTY_RESPONSE' })).toMatchObject({ category: 'upstream', next: 'retry' })
    expect(classifyFailure({ dshErrorCode: 'UNKNOWN_MODEL' })).toMatchObject({ category: 'bad_config', next: 'change_settings' })
    expect(classifyFailure({ dshErrorCode: 'MODEL_UNSUPPORTED' })).toMatchObject({ category: 'bad_config', next: 'change_settings' })
  })

  it('sends a used-up DSH balance to top-up, never to another agent, and trusts the code over the wording', () => {
    expect(classifyFailure({ dshErrorCode: 'QUOTA', text: 'Insufficient Balance' })).toEqual({ category: 'quota_exhausted', next: 'top_up', matched: 'QUOTA' })
    expect(classifyFailure({ dshErrorCode: 'ACCOUNT_QUOTA' })).toEqual({ category: 'quota_exhausted', next: 'top_up', matched: 'ACCOUNT_QUOTA' })
    expect(classifyFailure({ dshErrorCode: 'RATE_LIMIT', text: 'exceeded your current quota' })).toMatchObject({ category: 'rate_limited' })
    // The same wording without a DSH code keeps the old answer.
    expect(classifyFailure({ text: 'exceeded your current quota' })).toMatchObject({ category: 'quota_exhausted', next: 'switch_agent' })
  })

  it('falls back to the text for codes it does not know', () => {
    expect(classifyFailure({ dshErrorCode: 'UNKNOWN', text: 'scripted model failure' })).toEqual({ category: 'unknown', next: 'view_details' })
    expect(classifyFailure({ dshErrorCode: 'UNKNOWN', text: 'socket hang up' })).toMatchObject({ category: 'upstream' })
  })
})

describe('DshEventMapper', () => {
  const cwd = '/work/line'

  it('maps a root session log to workline events', () => {
    const mapper = new DshEventMapper(ROOT, cwd)
    const out = [
      sessionEvent(ROOT, 'user/message', { content: [{ type: 'text', text: 'the workline prompt' }], source: { kind: 'user' } }),
      sessionEvent(ROOT, 'request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
      sessionEvent(ROOT, 'request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
      sessionEvent(ROOT, 'assistant/message', {
        message: { role: 'assistant', content: [{ type: 'reasoning', text: 'plan it' }, { type: 'tool-call', id: 'c1', name: 'todo_write', arguments: '{}' }] },
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, reasoningTokens: 3 },
      }),
      sessionEvent(ROOT, 'tool/call', { callId: 'c1', name: 'todo_write', arguments: '{"todos":[]}' }),
      sessionEvent(ROOT, 'todo/write', { todos: [{ content: 'Write hello', status: 'completed' }, { content: 'Report', status: 'in_progress' }, { content: 'Tidy', status: 'cancelled' }] }),
      sessionEvent(ROOT, 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'Updated todo list' }], isError: false } }),
      sessionEvent(ROOT, 'tool/call', { callId: 'c2', name: 'write', arguments: '{"file_path":"/real/work/line/out/a.md","content":"x"}' }),
      sessionEvent(ROOT, 'tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'Created file' }], isError: false }, meta: { operation: 'create', path: '/real/work/line/out/a.md' } }),
      sessionEvent(ROOT, 'tool/call', { callId: 'c3', name: 'bash', arguments: '{"command":"npm test","description":"Run tests"}' }),
      sessionEvent(ROOT, 'tool/result', { message: { toolCallId: 'c3', content: [{ type: 'text', text: 'exit 1' }], isError: true } }),
      sessionEvent(ROOT, 'user/message', { content: [{ type: 'text', text: 'also add a summary' }], source: { kind: 'user' } }),
      sessionEvent(ROOT, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] }, usage: { inputTokens: 20, outputTokens: 5 } }),
      sessionEvent(ROOT, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    mapper.realCwd = '/real/work/line'
    const events = out.flatMap((n) => mapper.map(n))
    expect(events).toEqual([
      { type: 'session', sessionId: ROOT, model: 'deepseek-v4-flash' },
      { type: 'thinking', text: 'plan it' },
      { type: 'usage', inputTokens: 140, outputTokens: 10, cachedInputTokens: 40, reasoningTokens: 3 },
      { type: 'tool_start', id: 'c1', tool: 'todo_write', kind: 'other', title: 'Update plan' },
      {
        type: 'step',
        title: 'Report',
        plan: [
          { title: 'Write hello', status: 'completed' },
          { title: 'Report', status: 'in_progress' },
          { title: 'Tidy', status: 'pending' },
        ],
      },
      { type: 'tool_end', id: 'c1', ok: true, output: 'Updated todo list' },
      { type: 'tool_start', id: 'c2', tool: 'write', kind: 'edit', title: 'write out/a.md' },
      { type: 'file_change', source: 'agent', path: 'out/a.md', kind: 'added' },
      { type: 'tool_end', id: 'c2', ok: true, output: 'Created file' },
      { type: 'tool_start', id: 'c3', tool: 'bash', kind: 'shell', title: 'npm test' },
      { type: 'tool_end', id: 'c3', ok: false, output: 'exit 1' },
      { type: 'user_message', text: 'also add a summary' },
      { type: 'message', text: 'All done.' },
      { type: 'usage', inputTokens: 160, outputTokens: 15, cachedInputTokens: 40, reasoningTokens: 3 },
    ])
    expect(mapper.lastText).toBe('All done.')
    expect(mapper.turnFailure).toBeUndefined()
    expect(mapper.aborted).toBe(false)
  })

  it('reports apply_patch files and tool kinds', () => {
    const mapper = new DshEventMapper(ROOT, cwd)
    const input = '*** Begin Patch\n*** Add File: docs/new.md\n+hi\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Delete File: old.txt\n*** End Patch'
    expect(patchFiles(input)).toEqual([
      { path: 'docs/new.md', kind: 'added' },
      { path: 'src/a.ts', kind: 'modified' },
      { path: 'old.txt', kind: 'deleted' },
    ])
    const events = [
      sessionEvent(ROOT, 'tool/call', { callId: 'p', name: 'apply_patch', arguments: JSON.stringify({ input }) }),
      sessionEvent(ROOT, 'tool/result', { message: { toolCallId: 'p', content: [], isError: false } }),
      sessionEvent(ROOT, 'tool/call', { callId: 'g', name: 'grep', arguments: '{"pattern":"TODO"}' }),
      sessionEvent(ROOT, 'tool/call', { callId: 'm', name: 'mcp__docs__search', arguments: '{}' }),
      sessionEvent(ROOT, 'tool/call', { callId: 's', name: 'subagent', arguments: '{"description":"child work","name":"child-a"}' }),
    ].flatMap((n) => mapper.map(n))
    expect(events).toEqual([
      { type: 'tool_start', id: 'p', tool: 'apply_patch', kind: 'edit', title: 'apply_patch docs/new.md, src/a.ts, old.txt' },
      { type: 'file_change', source: 'agent', path: 'docs/new.md', kind: 'added' },
      { type: 'file_change', source: 'agent', path: 'src/a.ts', kind: 'modified' },
      { type: 'file_change', source: 'agent', path: 'old.txt', kind: 'deleted' },
      { type: 'tool_end', id: 'p', ok: true },
      { type: 'tool_start', id: 'g', tool: 'grep', kind: 'search', title: 'grep TODO' },
      { type: 'tool_start', id: 'm', tool: 'mcp__docs__search', kind: 'mcp', title: 'mcp__docs__search' },
      { type: 'tool_start', id: 's', tool: 'subagent', kind: 'other', title: 'subagent: child work' },
    ])
  })

  it('reports model-service retries and failures with their DSH code', () => {
    const mapper = new DshEventMapper(ROOT, cwd)
    const retry = mapper.map(sessionEvent(ROOT, 'llm/retry', {
      retry: 1,
      maxRetries: 5,
      delayMs: 2000,
      failure: { message: 'Rate limit reached', code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 2000 },
    }))
    expect(retry).toEqual([
      { type: 'error', message: 'Rate limit reached', retrying: true, category: 'rate_limited', next: 'auto_retry', code: 'RATE_LIMIT' },
      { type: 'status', status: 'connecting', detail: 'retry 1 of 5 in 2 s' },
    ])
    const end = mapper.map(sessionEvent(ROOT, 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'Insufficient Balance', code: 'QUOTA', status: 402 } } }))
    expect(end).toEqual([{ type: 'error', message: 'Insufficient Balance', retrying: false, category: 'quota_exhausted', next: 'top_up', code: 'QUOTA' }])
    expect(mapper.turnFailure).toEqual({ message: 'Insufficient Balance', code: 'QUOTA', status: 402 })
    // A later turn that completes clears the failure.
    mapper.map(sessionEvent(ROOT, 'turn/end', { turn: 2, reason: { kind: 'completed' } }))
    expect(mapper.turnFailure).toBeUndefined()
    mapper.map(sessionEvent(ROOT, 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } }))
    expect(mapper.aborted).toBe(true)
  })

  it('tracks the subagent tree and keeps subagent logs out of the workline events', () => {
    const mapper = new DshEventMapper(ROOT, cwd)
    expect(mapper.map({ method: 'subagent.started', params: { parentSessionId: ROOT, childSessionId: 'child' } })).toEqual([])
    mapper.map({ method: 'subagent.started', params: { parentSessionId: 'child', childSessionId: 'grandchild' } })
    mapper.map({ method: 'subagent.started', params: { parentSessionId: 'someone-else', childSessionId: 'stranger' } })
    expect([...mapper.children]).toEqual(['child', 'grandchild'])
    expect(mapper.owns('grandchild')).toBe(true)
    expect(mapper.owns('stranger')).toBe(false)
    expect(mapper.map(sessionEvent('child', 'tool/call', { callId: 'x', name: 'bash', arguments: '{}' }))).toEqual([])
    mapper.map({ method: 'subagent.finished', params: { parentSessionId: ROOT, childSessionId: 'child', status: 'completed' } })
    expect([...mapper.children]).toEqual(['grandchild'])
  })

  it('notices a forbidden tool in any request of the tree', () => {
    expect(isForbiddenTool('plugin_manager')).toBe(true)
    expect(isForbiddenTool('subagent_codex')).toBe(true)
    expect(isForbiddenTool('subagent_claude_code')).toBe(true)
    expect(isForbiddenTool('schedule_create')).toBe(true)
    expect(isForbiddenTool('subagent_fork')).toBe(false)
    expect(isForbiddenTool('subagent')).toBe(false)
    const mapper = new DshEventMapper(ROOT, cwd)
    mapper.map({ method: 'subagent.started', params: { parentSessionId: ROOT, childSessionId: 'child' } })
    mapper.map(sessionEvent(ROOT, 'request/header', { header: { tools: [{ name: 'bash' }, { name: 'subagent_fork' }] } }))
    expect(mapper.forbiddenTool).toBeUndefined()
    mapper.map(sessionEvent('child', 'request/header', { header: { tools: [{ name: 'bash' }, { name: 'subagent_codex' }] } }))
    expect(mapper.forbiddenTool).toBe('subagent_codex')
  })
})

describe('the DSH home files', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'oma-dsh-home-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('writes a patch, readable only by the user, that turns off plugin installs, external agents, and schedules and mounts the plugin', async () => {
    const endpoint = newControlEndpoint('darwin')
    expect(endpoint.address).toMatch(/oma-dsh-[0-9a-f]{16}\.sock$/)
    expect(endpoint.token).toMatch(/^[0-9a-f]{48}$/)
    expect(newControlEndpoint('win32').address).toMatch(/^\\\\\.\\pipe\\oma-dsh-[0-9a-f]{16}$/)
    // A temp folder whose path is too long for a socket falls back to /tmp.
    expect(newControlEndpoint('linux', `/${'x'.repeat(90)}`).address).toMatch(/^\/tmp\/oma-dsh-[0-9a-f]{16}\.sock$/)
    const patchPath = await prepareDshHome(dir, endpoint, 'runtime-test', '/opt/oma/dsh-plugin/index.js')
    expect(patchPath).toBe(join(dir, 'oma-projects', 'runtime-test.patch.yml'))
    const rows = parse(await readFile(patchPath, 'utf8')) as Record<string, unknown>[]
    expect(rows).toEqual([
      ...DISABLED_ROWS.map((id) => ({ id, disabled: true })),
      { insert: [{ id: OMA_PLUGIN_ID, name: '/opt/oma/dsh-plugin/index.js', config: { control: { address: endpoint.address, token: endpoint.token } } }] },
    ])
    expect(DISABLED_ROWS).toEqual(expect.arrayContaining(['tool-plugin-manager', 'subagent-codex', 'subagent-claude-code', 'subagent-acp', 'schedule', 'tool-schedule']))
    if (process.platform !== 'win32') expect((await stat(patchPath)).mode & 0o777).toBe(0o600)
    expect(patchFor('/p/index.js', endpoint)).toContain('# Written by OMA Projects')
  })

  it('removes patches a killed service left behind and keeps the live ones', async () => {
    const own = join(dir, 'oma-projects')
    await mkdir(own, { recursive: true })
    // PIDs on Linux and macOS stay below 2^22.
    await writeFile(join(own, 'runtime-4194999-deadbeef.patch.yml'), 'stale')
    await writeFile(join(own, `runtime-${process.pid}-cafe.patch.yml`), 'this service')
    await writeFile(join(own, 'notes.txt'), 'not a patch')
    await prepareDshHome(dir, newControlEndpoint(), 'runtime-next', '/p/index.js')
    expect((await readdir(own)).sort()).toEqual([`runtime-${process.pid}-cafe.patch.yml`, 'notes.txt', 'runtime-next.patch.yml'].sort())
  })
})

type Activity = { kind: string; items?: { id: string }[] }

/**
 * A stand-in for the parts of DSH's plugin context the plugin uses. Sessions
 * marked running end their turn as aborted when archived, as DSH's
 * `workspace/session-stop` listeners do.
 */
class FakeDshContext {
  readonly calls: string[] = []
  readonly activity = new Map<string, Activity[]>()
  readonly running = new Set<string>()
  readonly known = new Set<string>()
  readonly cleanups: (() => void)[] = []
  withRegistry = true
  onTurnEnd: (sessionId: string) => void = () => undefined

  readonly agents = {
    get: (id: string) =>
      this.known.has(id)
        ? {
            status: this.running.has(id) ? 'running' : 'idle',
            cancel: async (cause: unknown) => {
              this.calls.push(`cancel ${id} ${JSON.stringify(cause)}`)
              this.endTurn(id)
            },
          }
        : undefined,
  }
  readonly subagents = { interrupt: async (id: string, cause: unknown) => void this.calls.push(`interrupt ${id} ${JSON.stringify(cause)}`) }
  readonly logger = { warn: (message: string) => void this.calls.push(`warn ${message}`) }
  private readonly registry = {
    archiveSession: async (id: string, options: unknown) => {
      if (!this.known.has(id)) throw new Error(`unknown session ${id}`)
      this.calls.push(`archive ${id} ${JSON.stringify(options)}`)
      this.endTurn(id)
    },
  }

  get(name: string): unknown {
    return name === 'workspaceRegistry' && this.withRegistry ? this.registry : undefined
  }
  async parallel(name: string, args: { sessionId: string }): Promise<void> {
    this.calls.push(`${name} ${args.sessionId}`)
  }
  async waterfall(name: string, args: { sessionId: string }, last: () => Promise<unknown[]>): Promise<unknown[]> {
    if (name !== 'workspace/session-activity') throw new Error(`unexpected ${name}`)
    return this.activity.get(args.sessionId) ?? last()
  }
  effect(fn: () => () => void): void {
    this.cleanups.push(fn())
  }
  private endTurn(id: string): void {
    if (this.running.delete(id)) this.onTurnEnd(id)
  }
}

type Plugin = { name: string; inject: string[]; apply: (ctx: unknown, config: unknown) => void }
const loadPlugin = async (): Promise<Plugin> => (await import(pathToFileURL(dshPluginPath()).href)) as Plugin

describe('the OMA Projects plugin', () => {
  it('is the package next to the service, with the inject list the SDK profile can serve', async () => {
    expect(dshPluginPath()).toBe(join(__dirname, '..', 'dsh-plugin', 'index.js'))
    const manifest = JSON.parse(await readFile(join(__dirname, '..', 'dsh-plugin', 'package.json'), 'utf8')) as Record<string, unknown>
    expect(manifest).toMatchObject({ name: 'oma-projects-dsh-plugin', private: true, type: 'module', main: 'index.js' })
    const plugin = await loadPlugin()
    expect(plugin.name).toBe(OMA_PLUGIN_ID)
    expect(plugin.inject).toEqual(['agents', 'subagents'])
    expect(() => plugin.apply(new FakeDshContext(), { control: { address: '/tmp/x.sock', token: 'short' } })).toThrow(/token of at least 32 characters/)
  })

  it('answers the service on its control channel with the token, and refuses everyone else', async () => {
    const endpoint = newControlEndpoint()
    const ctx = new FakeDshContext()
    ctx.known.add('root').add('child-1')
    ctx.running.add('root')
    ctx.activity.set('root', [{ kind: 'job', items: [{ id: 'job-1' }, { id: 'job-2' }] }, { kind: 'turn' }])
    ;(await loadPlugin()).apply(ctx, { control: endpoint })
    await reachable(endpoint)

    expect(await sessionActivity(endpoint, 'root')).toEqual([{ kind: 'job', count: 2 }, { kind: 'turn', count: 1 }])
    expect(await sessionActivity(endpoint, 'child-1')).toEqual([])
    await endSessions(endpoint, 'root', ['child-1'])
    expect(ctx.calls).toEqual(['archive root {"stopActivity":true}', 'workspace/session-stop child-1'])
    await expect(endSessions(endpoint, 'nobody')).rejects.toThrow(/refused "end": unknown session nobody/)
    await expect(endSessions({ ...endpoint, token: 'wrong' }, 'root')).rejects.toBeInstanceOf(DshControlError)
    await expect(pingControl({ ...endpoint, token: 'wrong' })).rejects.toThrow(/unauthorized/)
    expect(ctx.calls).toHaveLength(2)

    for (const cleanup of ctx.cleanups) cleanup()
    if (process.platform !== 'win32') await waitUntil(() => !existsSync(endpoint.address))
    await expect(pingControl(endpoint, 1_000)).rejects.toThrow(/Cannot reach the DSH runtime/)
  })

  it('refuses a token that is not a string, and closes a connection whose line never ends', async () => {
    const endpoint = newControlEndpoint()
    const ctx = new FakeDshContext()
    ;(await loadPlugin()).apply(ctx, { control: endpoint })
    await reachable(endpoint)

    for (const token of [123, null, [endpoint.token], { token: endpoint.token }, endpoint.token.slice(1)]) {
      expect(await controlReply(endpoint.address, { token, id: 1, op: 'ping' })).toEqual({ id: 1, ok: false, error: 'unauthorized' })
    }

    const socket = createConnection(endpoint.address)
    socket.on('error', () => {})
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.write('x'.repeat(1024 * 1024 + 1))
    await closed
    expect(await controlReply(endpoint.address, { token: endpoint.token, id: 2, op: 'ping' })).toEqual({ id: 2, ok: true })
    for (const cleanup of ctx.cleanups) cleanup()
  })

  it('cancels the turn and interrupts subagents when DSH has no workspace registry', async () => {
    const endpoint = newControlEndpoint()
    const ctx = new FakeDshContext()
    ctx.withRegistry = false
    ctx.known.add('root')
    ctx.running.add('root')
    ;(await loadPlugin()).apply(ctx, { control: endpoint })
    await reachable(endpoint)
    await endSessions(endpoint, 'root', ['child-1', 'child-2'])
    expect(ctx.calls).toEqual(['cancel root {"kind":"user"}', 'interrupt child-1 {"kind":"user"}', 'interrupt child-2 {"kind":"user"}'])
    for (const cleanup of ctx.cleanups) cleanup()
  })
})

/** Wait until the plugin listens. */
async function reachable(endpoint: { address: string; token: string }): Promise<void> {
  const start = Date.now()
  for (;;) {
    const error = await pingControl(endpoint, 500).then(() => undefined, (e: Error) => e)
    if (!error) return
    if (Date.now() - start > 3_000) throw error
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** Send one raw request line to the plugin's control channel and return its reply. */
function controlReply(address: string, request: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(address)
    let received = ''
    socket.setEncoding('utf8')
    socket.on('error', reject)
    socket.on('data', (chunk: string) => {
      received += chunk
      const end = received.indexOf('\n')
      if (end < 0) return
      socket.destroy()
      resolve(JSON.parse(received.slice(0, end)))
    })
    socket.write(`${JSON.stringify(request)}\n`)
  })
}

/** Let the runtime's notification loop deliver what was sent so far. */
const delivered = () => new Promise((r) => setTimeout(r, 10))

async function waitUntil(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** A notification stream that fails when the stand-in runtime closes. */
class Stream {
  private readonly items: DshNotification[] = []
  private readonly waiters: { resolve: (n: DshNotification) => void; reject: (e: Error) => void }[] = []
  private error: Error | undefined
  push(n: DshNotification): void {
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve(n)
    else this.items.push(n)
  }
  fail(error: Error): void {
    this.error = error
    for (const w of this.waiters.splice(0)) w.reject(error)
  }
  next(): Promise<DshNotification> {
    const item = this.items.shift()
    if (item) return Promise.resolve(item)
    if (this.error) return Promise.reject(this.error)
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }
  close(): void {}
}

interface FakeHarnessBehavior {
  /** `start` fails with this error. */
  startError?: Error
  /** `start` waits for this before the handshake completes. */
  handshake?: Promise<void>
  /** Do not mount the plugin, as if DSH had failed to load it. */
  noPlugin?: boolean
  /** `close` waits for this. */
  closing?: Promise<void>
}

/**
 * Stands in for `DeepSeekHarness`: records what the driver asks of it and
 * mounts the real plugin from the patch on a {@link FakeDshContext}, as DSH
 * would. Ending a running session's turn sends its `turn/end` (aborted) and
 * `idle` status, as DSH does.
 */
class FakeHarness implements DshHarness {
  started = false
  closed = false
  readonly prompts: { sessionId: string; text: string }[] = []
  readonly cwds: { sessionId: string; path: string }[] = []
  readonly waits: string[] = []
  readonly ctx = new FakeDshContext()
  holdWait = false
  private readonly heldWaits: (() => void)[] = []
  private readonly streams: Stream[] = []

  constructor(
    readonly options: DshHarnessOptions,
    private readonly behavior: FakeHarnessBehavior = {},
  ) {
    this.ctx.onTurnEnd = (id) => {
      this.notify(sessionEvent(id, 'turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } }))
      this.notify(status(id, 'idle'))
    }
  }

  /** Sessions DSH ended for the service: archived roots and stopped subagents, in order. */
  get ended(): string[] {
    return this.ctx.calls.filter((c) => c.startsWith('archive ') || c.startsWith('workspace/session-stop ')).map((c) => c.split(' ')[1])
  }

  readonly client = {
    child: { pid: undefined },
    prompt: async (sessionId: string, blocks: readonly { type: 'text'; text: string }[]) => {
      this.ctx.known.add(sessionId)
      this.prompts.push({ sessionId, text: blocks.map((b) => b.text).join('') })
      return `msg-${this.prompts.length}`
    },
    setWorkingDirectory: async (sessionId: string, path: string) => {
      this.ctx.known.add(sessionId)
      this.cwds.push({ sessionId, path })
      return path
    },
    request: async (method: string, params?: object) => {
      if (method !== 'session/wait') throw new Error(`unexpected ${method}`)
      this.waits.push((params as { sessionId: string }).sessionId)
      if (this.holdWait) await new Promise<void>((resolve) => this.heldWaits.push(resolve))
      return {}
    },
    subscribe: () => {
      const stream = new Stream()
      this.streams.push(stream)
      return stream
    },
  }

  async start(): Promise<void> {
    if (this.behavior.startError) throw this.behavior.startError
    if (this.behavior.handshake) await this.behavior.handshake
    if (this.closed) throw new Error('closed during the handshake')
    if (!this.behavior.noPlugin) {
      const rows = parse(await readFile(this.options.patches[0], 'utf8')) as { insert?: { name: string; config: unknown }[] }[]
      const row = rows.find((r) => r.insert)!.insert![0]
      const plugin = (await import(pathToFileURL(row.name).href)) as Plugin
      plugin.apply(this.ctx, row.config)
    }
    this.started = true
  }

  /** Send a notification, keeping the stand-in's idea of which sessions are running. */
  notify(n: DshNotification): void {
    if (n.method === 'session.status') {
      const { sessionId, status: value } = n.params as { sessionId: string; status: string }
      if (value === 'running') this.ctx.running.add(sessionId)
      else this.ctx.running.delete(sessionId)
    }
    if (n.method === 'subagent.started') this.ctx.known.add((n.params as { childSessionId: string }).childSessionId)
    for (const s of this.streams) s.push(n)
  }

  releaseWaits(): void {
    for (const resolve of this.heldWaits.splice(0)) resolve()
  }

  /** The runtime process died. */
  crash(): void {
    for (const s of this.streams) s.fail(new Error('transport closed'))
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.behavior.closing) await this.behavior.closing
    for (const cleanup of this.ctx.cleanups.splice(0)) cleanup()
    for (const s of this.streams) s.fail(new Error('closed'))
  }
}

describe('DshRuntimes', () => {
  let base: string
  let project: string
  let harnesses: FakeHarness[]
  let behaviors: FakeHarnessBehavior[]
  let runtimes: DshRuntimes

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'oma-dsh-rt-'))
    project = join(base, 'project')
    await mkdir(join(project, 'outputs', 'a'), { recursive: true })
    await mkdir(join(project, 'outputs', 'b'), { recursive: true })
    harnesses = []
    behaviors = []
    runtimes = newRuntimes()
  })
  afterEach(async () => {
    await runtimes.close()
    await rm(base, { recursive: true, force: true })
  })

  function newRuntimes(extra: { idleCloseMs?: number; env?: NodeJS.ProcessEnv; loadHarness?: () => Promise<never> } = {}): DshRuntimes {
    return new DshRuntimes({
      loadHarness:
        extra.loadHarness ??
        (async () => (options) => {
          const harness = new FakeHarness(options, behaviors.shift())
          harnesses.push(harness)
          return harness
        }),
      dshHome: join(base, 'dsh-home'),
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      env: extra.env ?? { PATH: '/usr/bin', HOME: '/home/u', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', ELECTRON_RUN_AS_NODE: '1' },
      ...(extra.idleCloseMs !== undefined ? { idleCloseMs: extra.idleCloseMs } : {}),
    })
  }

  function start(line: string, prompt = `Do ${line}.`): { run: WorklineRun; events: WorklineEventRecord[]; cwd: string } {
    const events: WorklineEventRecord[] = []
    const cwd = join(project, 'outputs', line)
    const run = runtimes.startWorkline({ agent: 'dsh', prompt, cwd, projectDir: project, onEvent: (e) => events.push(e), stallAfterMs: 0 })
    return { run, events, cwd }
  }

  async function prompted(harness: () => FakeHarness | undefined, count = 1): Promise<FakeHarness> {
    await waitUntil(() => (harness()?.prompts.length ?? 0) >= count)
    return harness()!
  }

  /** The session a workline's prompt went to; worklines started together reach the runtime in any order. */
  function sessionOf(harness: FakeHarness, prompt: string): string {
    const found = harness.prompts.find((p) => p.text === prompt)
    if (!found) throw new Error(`no prompt "${prompt}"`)
    return found.sessionId
  }

  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((r) => (resolve = r))
    return { promise, resolve }
  }

  it('starts one runtime per project with OMA settings, runs a workline to completion in its folder, and ends its session in DSH', async () => {
    const { run, events, cwd } = start('a')
    const harness = await prompted(() => harnesses[0])
    expect(harness.options).toMatchObject({ dshHome: join(base, 'dsh-home'), cwd: project, provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    expect(harness.options.env).toMatchObject({ ...PERMISSION_ENV, PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' })
    expect(harness.options.env).not.toHaveProperty('CLAUDECODE')
    expect(harness.options.patches).toHaveLength(1)
    const patch = await readFile(harness.options.patches[0], 'utf8')
    expect(patch).toContain('tool-plugin-manager')
    expect(patch).toContain(dshPluginPath())
    const sessionId = harness.prompts[0].sessionId
    expect(harness.cwds).toEqual([{ sessionId, path: cwd }])
    expect(harness.prompts).toEqual([{ sessionId, text: 'Do a.' }])

    await writeFile(join(cwd, 'report.md'), '# Report\n')
    harness.notify(status(sessionId, 'running'))
    harness.notify(sessionEvent(sessionId, 'request/context', { model: 'deepseek-v4-flash' }))
    harness.notify(sessionEvent(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: 'Wrote the report.' }] }, usage: { inputTokens: 10, outputTokens: 2 } }))
    harness.notify(sessionEvent(sessionId, 'turn/end', { reason: { kind: 'completed' } }))
    harness.notify(status(sessionId, 'idle'))
    const result = await run.done
    expect(result).toMatchObject({ ok: true, reason: 'completed', output: 'Wrote the report.', filesChanged: [{ path: 'report.md', kind: 'added' }], usage: { inputTokens: 10, outputTokens: 2 } })
    expect(harness.waits).toEqual([sessionId])
    // Archived, so nothing it started can wake it later.
    expect(harness.ctx.calls).toEqual([`archive ${sessionId} {"stopActivity":true}`])
    expect(strip(events).map((e) => e.type)).toEqual(['status', 'session', 'status', 'message', 'usage', 'file_change', 'done'])
    expect(strip(events)[0]).toEqual({ type: 'status', status: 'connecting' })
  })

  it('shares the runtime between worklines of one project and starts another for another project', async () => {
    const a = start('a')
    const b = start('b')
    const harness = await prompted(() => harnesses[0], 2)
    const other = join(base, 'other')
    await mkdir(other)
    const c = runtimes.startWorkline({ agent: 'dsh', prompt: 'Do c.', cwd: other, projectDir: other, stallAfterMs: 0 })
    await prompted(() => harnesses[1])
    expect(harnesses).toHaveLength(2)
    expect(runtimes.size).toBe(2)
    const sa = sessionOf(harness, 'Do a.')
    const sb = sessionOf(harness, 'Do b.')
    expect(sa).not.toBe(sb)
    // Each workline keeps only its own session's events.
    harness.notify(status(sb, 'running'))
    harness.notify(sessionEvent(sb, 'assistant/message', { message: { content: [{ type: 'text', text: 'b done' }] } }))
    harness.notify(status(sb, 'idle'))
    expect(await b.run.done).toMatchObject({ ok: true, output: 'b done' })
    expect(a.events.some((e) => e.type === 'message')).toBe(false)
    await a.run.stop()
    await c.stop()
  })

  it('waits for subagents before the workline is done', async () => {
    const { run } = start('a')
    const harness = await prompted(() => harnesses[0])
    harness.holdWait = true
    const sessionId = harness.prompts[0].sessionId
    harness.notify(status(sessionId, 'running'))
    harness.notify({ method: 'subagent.started', params: { parentSessionId: sessionId, childSessionId: 'child-1' } })
    harness.notify(status(sessionId, 'idle'))
    await waitUntil(() => harness.waits.length === 1)
    let settled = false
    void run.done.then(() => (settled = true))
    await new Promise((r) => setTimeout(r, 30))
    expect(settled).toBe(false)
    harness.releaseWaits()
    expect(await run.done).toMatchObject({ ok: true, reason: 'completed' })
    expect(harness.ended).toEqual([sessionId, 'child-1'])
  })

  it('keeps a workline running while DSH counts a background job in its tree, and finishes after the follow-up turn', async () => {
    const { run } = start('a')
    const harness = await prompted(() => harnesses[0])
    const sessionId = harness.prompts[0].sessionId
    harness.notify(status(sessionId, 'running'))
    harness.notify({ method: 'subagent.started', params: { parentSessionId: sessionId, childSessionId: 'child-1' } })
    harness.ctx.activity.set('child-1', [{ kind: 'job', items: [{ id: 'job-1' }] }])
    harness.notify(status(sessionId, 'idle'))
    await waitUntil(() => harness.waits.length === 1)
    let settled = false
    void run.done.then(() => (settled = true))
    await new Promise((r) => setTimeout(r, 50))
    expect(settled).toBe(false)
    expect(harness.ended).toEqual([])
    // The job ends, and DSH wakes the model for a follow-up turn.
    harness.ctx.activity.delete('child-1')
    harness.notify(status(sessionId, 'running'))
    harness.notify(sessionEvent(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: 'Tests passed.' }] } }))
    harness.notify(status(sessionId, 'idle'))
    expect(await run.done).toMatchObject({ ok: true, reason: 'completed', output: 'Tests passed.' })
    expect(harness.waits).toEqual([sessionId, sessionId])
    expect(harness.ended).toEqual([sessionId, 'child-1'])
  })

  it('stops one workline through the plugin, ending its sessions, and leaves the runtime and other worklines running', async () => {
    const a = start('a')
    const b = start('b')
    const harness = await prompted(() => harnesses[0], 2)
    const sa = sessionOf(harness, 'Do a.')
    const sb = sessionOf(harness, 'Do b.')
    harness.notify(status(sa, 'running'))
    harness.notify({ method: 'subagent.started', params: { parentSessionId: sa, childSessionId: 'child-1' } })
    harness.notify(sessionEvent(sa, 'tool/call', { callId: 'c1', name: 'bash', arguments: '{"command":"sleep 60"}' }))
    harness.notify(status(sb, 'running'))
    await delivered()
    await a.run.stop()
    const done = await a.run.done
    expect(done).toMatchObject({ ok: false, reason: 'stopped' })
    expect(harness.ctx.calls).toEqual([`archive ${sa} {"stopActivity":true}`, 'workspace/session-stop child-1'])
    expect(harness.closed).toBe(false)
    // The open tool call is closed, and `done` is the last event.
    const tail = strip(a.events).slice(-2)
    expect(tail).toEqual([{ type: 'tool_end', id: 'c1', ok: false }, expect.objectContaining({ type: 'done', reason: 'stopped' })])
    harness.notify(status(sb, 'idle'))
    expect(await b.run.done).toMatchObject({ ok: true, reason: 'completed' })
    expect(b.events.some((e) => e.type === 'error')).toBe(false)
    await expect(a.run.interject('more')).rejects.toThrow(/not running/)
  })

  it('stops a workline whose root is idle waiting on a background job', async () => {
    const { run } = start('a')
    const harness = await prompted(() => harnesses[0])
    const sessionId = harness.prompts[0].sessionId
    harness.ctx.activity.set(sessionId, [{ kind: 'job', items: [{ id: 'job-1' }] }])
    harness.notify(status(sessionId, 'running'))
    harness.notify(status(sessionId, 'idle'))
    await waitUntil(() => harness.waits.length === 1)
    await delivered()
    await run.stop()
    expect(await run.done).toMatchObject({ ok: false, reason: 'stopped' })
    expect(harness.ended).toContain(sessionId)
  })

  it('stops a workline at once while its runtime is still in the handshake, and closes such a runtime at once', async () => {
    const handshake = deferred()
    behaviors.push({ handshake: handshake.promise })
    const { run } = start('a')
    await waitUntil(() => harnesses.length === 1)
    const began = Date.now()
    await run.stop()
    expect(Date.now() - began).toBeLessThan(1_000)
    expect(await run.done).toMatchObject({ ok: false, reason: 'stopped' })
    handshake.resolve()
    await waitUntil(() => harnesses[0].started)
    await delivered()
    expect(harnesses[0].prompts).toEqual([])
    expect(harnesses[0].cwds).toEqual([])

    behaviors.push({ handshake: new Promise(() => undefined) })
    const other = join(base, 'other')
    await mkdir(other)
    const waiting = runtimes.startWorkline({ agent: 'dsh', prompt: 'Do c.', cwd: other, projectDir: other, stallAfterMs: 0 })
    await waitUntil(() => harnesses.length === 2)
    const closing = Date.now()
    await runtimes.close()
    expect(Date.now() - closing).toBeLessThan(1_000)
    expect(harnesses[1].closed).toBe(true)
    expect(await waiting.done).toMatchObject({ ok: false, reason: 'failed' })
  })

  it('answers questions through interjections and sends other interjections as prompts', async () => {
    let answered: DshQuestionResult | undefined
    const { run, events } = start('a')
    const harness = await prompted(() => harnesses[0])
    const sessionId = harness.prompts[0].sessionId
    harness.notify(status(sessionId, 'running'))
    const ask = harness.options.onUserQuestion!(
      {
        requestId: 'req-1',
        sessionId,
        questions: [
          { id: 'q1', question: 'Pick a color?', options: [{ label: 'red' }, { label: 'blue' }] },
          { id: 'q2', question: 'Why?' },
        ],
      },
      { signal: new AbortController().signal },
    ).then((r) => (answered = r))
    expect(strip(events).filter((e) => e.type === 'question')).toEqual([
      { type: 'question', id: 'req-1/q1', text: 'Pick a color?', options: ['red', 'blue'] },
      { type: 'question', id: 'req-1/q2', text: 'Why?' },
    ])
    await run.interject(answerText('Pick a color?', 'Blue'))
    expect(answered).toBeUndefined()
    await run.interject(answerText('Why?', 'It matches the logo.'))
    await ask
    expect(answered).toEqual({ answers: [{ id: 'q1', selected: ['blue'] }, { id: 'q2', selected: [], custom: 'It matches the logo.' }] })
    expect(strip(events).filter((e) => e.type === 'user_message')).toHaveLength(2)
    await run.interject('Also add a summary.')
    expect(harness.prompts.at(-1)).toEqual({ sessionId, text: 'Also add a summary.' })
    // A question from a session outside every workline is dismissed.
    expect(await harness.options.onUserQuestion!({ requestId: 'x', sessionId: 'stranger', questions: [] }, { signal: new AbortController().signal })).toEqual({ cancelled: true })
    await run.stop()
  })

  it('fails the workline with the model-service failure DSH reports', async () => {
    const { run, events } = start('a')
    const harness = await prompted(() => harnesses[0])
    const sessionId = harness.prompts[0].sessionId
    harness.notify(status(sessionId, 'running'))
    harness.notify(sessionEvent(sessionId, 'turn/end', { reason: { kind: 'error', error: { message: 'Insufficient balance', code: 'ACCOUNT_QUOTA', status: 402 } } }))
    harness.notify(status(sessionId, 'idle'))
    expect(await run.done).toMatchObject({ ok: false, reason: 'failed', error: 'Insufficient balance' })
    expect(strip(events).find((e) => e.type === 'error')).toEqual({ type: 'error', message: 'Insufficient balance', retrying: false, category: 'quota_exhausted', next: 'top_up', code: 'ACCOUNT_QUOTA' })
  })

  it('fails a workline whose model is offered a forbidden tool once, and ends its session', async () => {
    const { run, events } = start('a')
    const harness = await prompted(() => harnesses[0])
    const sessionId = harness.prompts[0].sessionId
    harness.notify(status(sessionId, 'running'))
    harness.notify(sessionEvent(sessionId, 'request/header', { header: { tools: [{ name: 'bash' }, { name: 'plugin_manager' }] } }))
    harness.notify(sessionEvent(sessionId, 'request/header', { header: { tools: [{ name: 'schedule_create' }] } }))
    harness.notify(sessionEvent(sessionId, 'tool/call', { callId: 'late', name: 'bash', arguments: '{}' }))
    const result = await run.done
    expect(result).toMatchObject({ ok: false, reason: 'failed' })
    expect(result.error).toMatch(/"plugin_manager" tool/)
    expect(strip(events).filter((e) => e.type === 'error')).toHaveLength(1)
    expect(strip(events).some((e) => e.type === 'tool_start')).toBe(false)
    await waitUntil(() => harness.ended.includes(sessionId))
  })

  it('fails worklines when the runtime cannot start, its plugin does not answer, or it dies, and starts a new runtime for the next one', async () => {
    behaviors.push({ startError: new Error('initialize timed out') })
    const first = start('a')
    expect(await first.run.done).toMatchObject({ ok: false, reason: 'failed', error: 'DSH could not start: initialize timed out' })
    expect(strip(first.events).find((e) => e.type === 'error')).toMatchObject({ category: 'unknown' })

    behaviors.push({ noPlugin: true })
    const second = start('a')
    expect((await second.run.done).error).toMatch(/^DSH could not start: the OMA Projects plugin did not start in DSH: Cannot reach the DSH runtime/)
    expect(harnesses[1].closed).toBe(true)

    const third = start('a')
    const harness = await prompted(() => harnesses[2])
    harness.crash()
    expect(await third.run.done).toMatchObject({ ok: false, reason: 'failed' })
    expect((await third.run.done).error).toMatch(/stopped unexpectedly: transport closed/)
    await waitUntil(() => runtimes.size === 0)
  })

  it('fails a workline as not installed when the runtime folder has no DSH, without an unhandled rejection', async () => {
    await runtimes.close()
    runtimes = newRuntimes({ loadHarness: () => Promise.reject(new DshRuntimeError('The DSH runtime is not installed in /nowhere. Run "npm ci" in that folder.')) })
    const { run, events } = start('a')
    expect(await run.done).toMatchObject({ ok: false, reason: 'failed', error: 'DSH could not start: The DSH runtime is not installed in /nowhere. Run "npm ci" in that folder.' })
    expect(strip(events).find((e) => e.type === 'error')).toMatchObject({ category: 'not_installed', next: 'install' })
  })

  it('says a handshake that timed out was a DSH still loading, and leaves other start failures as they are', async () => {
    const timeout = Object.assign(new Error('initialize timed out after 60000ms waiting for dsh profile "sdk"'), { name: 'RequestTimeoutError' })
    behaviors.push({ startError: timeout })
    const { run } = start('a')
    expect(await run.done).toMatchObject({
      ok: false,
      reason: 'failed',
      error: 'DSH could not start: initialize timed out after 60000ms waiting for dsh profile "sdk". DSH was running and still loading when the time ran out.',
    })
    // A DSH that exited is not a slow start.
    const exited = Object.assign(new Error('DeepSeek Harness runtime exited'), { name: 'TransportClosedError' })
    expect(startFailureMessage(exited)).toBe('DSH could not start: DeepSeek Harness runtime exited')
  })

  it('closes an idle runtime after the idle time and every runtime on close', async () => {
    await runtimes.close()
    runtimes = newRuntimes({ idleCloseMs: 20 })
    const { run } = start('a')
    const harness = await prompted(() => harnesses[0])
    harness.notify(status(harness.prompts[0].sessionId, 'running'))
    harness.notify(status(harness.prompts[0].sessionId, 'idle'))
    await run.done
    await waitUntil(() => harness.closed)
    expect(runtimes.size).toBe(0)
    await waitUntil(() => !existsSync(harness.options.patches[0]))

    const b = start('b')
    const next = await prompted(() => harnesses[1])
    await runtimes.close()
    expect(next.closed).toBe(true)
    expect(await b.run.done).toMatchObject({ ok: false, reason: 'failed', error: 'The DSH runtime was closed.' })
    const late = start('a')
    expect(await late.run.done).toMatchObject({ ok: false, error: 'The service is shutting down.' })
  })

  it('waits on close for a runtime that was already closing', async () => {
    await runtimes.close()
    runtimes = newRuntimes({ idleCloseMs: 10 })
    const slow = deferred()
    behaviors.push({ closing: slow.promise })
    const { run } = start('a')
    const harness = await prompted(() => harnesses[0])
    harness.notify(status(harness.prompts[0].sessionId, 'running'))
    harness.notify(status(harness.prompts[0].sessionId, 'idle'))
    await run.done
    await waitUntil(() => harness.closed && runtimes.size === 0)
    let closed = false
    const closing = runtimes.close().then(() => (closed = true))
    await new Promise((r) => setTimeout(r, 30))
    expect(closed).toBe(false)
    slow.resolve()
    await closing
    expect(existsSync(harness.options.patches[0])).toBe(false)
  })
})

describe('loadDshHarnessFactory', () => {
  let dir: string
  beforeEach(async () => {
    // The long form of the path. Windows may name the temp folder with a short name such as RUNNER~1, whose
    // file URL has %7E; Node imports from it (and from paths with spaces or non-ASCII names), but the test
    // runner's module loader does not.
    dir = await realpath(await mkdtemp(join(tmpdir(), 'oma-dsh-load-')))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function fakePackage(name: string, version: string, files: Record<string, string> = {}): Promise<void> {
    const pkg = join(dir, 'node_modules', ...name.split('/'))
    await mkdir(pkg, { recursive: true })
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version, type: 'module', main: 'index.js' }))
    for (const [file, text] of Object.entries(files)) await writeFile(join(pkg, file), text)
  }

  it('refuses a folder without the runtime', async () => {
    await writeFile(join(dir, 'package.json'), '{}')
    await expect(loadDshHarnessFactory(dir)).rejects.toBeInstanceOf(DshRuntimeError)
    await expect(loadDshHarnessFactory(dir)).rejects.toThrow(/not installed/)
  })

  it('refuses a runtime of another version', async () => {
    await writeFile(join(dir, 'package.json'), '{}')
    await fakePackage('@deepseek-ai/dsh-sdk-client', DSH_VERSION, { 'index.js': 'export class DeepSeekHarness {}' })
    await fakePackage('@deepseek-ai/dsh', '0.2.2-rc.5')
    await expect(loadDshHarnessFactory(dir)).rejects.toThrow(`DSH 0.2.2-rc.5; this build needs ${DSH_VERSION}`)
  })

  it('loads the pinned SDK client and passes the options through', async () => {
    await writeFile(join(dir, 'package.json'), '{}')
    await fakePackage('@deepseek-ai/dsh-sdk-client', DSH_VERSION, { 'index.js': 'export class DeepSeekHarness { constructor(options) { this.options = options } }' })
    await fakePackage('@deepseek-ai/dsh', DSH_VERSION)
    const factory = await loadDshHarnessFactory(dir)
    const patches = ['/a.yml']
    const harness = factory({ dshHome: '/h', patches, cwd: '/p', env: {} }) as unknown as { options: { patches: string[]; dshHome: string } }
    expect(harness.options).toMatchObject({ dshHome: '/h', patches: ['/a.yml'] })
    expect(harness.options.patches).not.toBe(patches)
  })

  it('finds the runtime folder next to the package, or where OMA_DSH_RUNTIME_DIR says', async () => {
    expect(dshRuntimeDir({})).toBe(join(await realpath(join(__dirname, '..')), 'dsh-runtime'))
    expect(dshRuntimeDir({ OMA_DSH_RUNTIME_DIR: '/opt/dsh' })).toBe('/opt/dsh')
  })
})

describe('the pinned runtime', () => {
  it('pins DSH and its SDK client to one exact version in the manifest and the lockfile', async () => {
    const folder = join(__dirname, '..', 'dsh-runtime')
    const manifest = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(manifest.dependencies).toEqual({ '@deepseek-ai/dsh': DSH_VERSION, '@deepseek-ai/dsh-sdk-client': DSH_VERSION })
    const lock = JSON.parse(await readFile(join(folder, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> }
    expect(lock.packages['node_modules/@deepseek-ai/dsh']?.version).toBe(DSH_VERSION)
    expect(lock.packages['node_modules/@deepseek-ai/dsh-sdk-client']?.version).toBe(DSH_VERSION)
    // The only subagent packages installed are DSH's in-process ones; the Codex and Claude Code bundles are not.
    const subagentPackages = Object.keys(lock.packages).filter((path) => /\/dsh-subagent[^/]*$/.test(path)).sort()
    expect(subagentPackages).toEqual([
      'node_modules/@deepseek-ai/dsh-subagent',
      'node_modules/@deepseek-ai/dsh-subagent-fork-in-process',
      'node_modules/@deepseek-ai/dsh-subagent-spawn-in-process',
    ])
  })
})

describe('RunManager on the DSH runtime', () => {
  it('runs every workline on built-in DSH in the project folder without looking for agents on this computer', async () => {
    const lookups: string[] = []
    const h = await runHarness([task('a'), task('b', [], { assignee: 'claude' })], {
      runtime: 'dsh',
      agents: {
        requireExecutable: async (id) => {
          lookups.push(`require ${id}`)
          throw new Error('no agents here')
        },
        defaultAgent: async () => {
          lookups.push('default')
          return null
        },
      },
    })
    try {
      const run = await h.manager.project(h.projectId)
      await run.start()
      await waitFor(() => h.fake.runs.length === 2, 'two runs')
      for (const fake of h.fake.runs) {
        expect(fake.options.agent).toBe('dsh')
        expect(fake.options.projectDir).toBe(h.projectDir)
        expect(fake.options).not.toHaveProperty('executable')
      }
      expect(lookups).toEqual([])
      h.fake.last('a').finish({ output: 'Done on DSH.' })
      await waitFor(() => run.view().worklines.find((w) => w.id === 'a')?.state === 'completed', 'a completed')
      expect(run.view().worklines.find((w) => w.id === 'a')).toMatchObject({ agent: 'dsh' })
    } finally {
      await h.cleanup()
    }
  })
})
