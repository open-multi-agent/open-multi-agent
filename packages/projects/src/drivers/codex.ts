/**
 * Codex through `codex app-server`, the JSON-RPC protocol (one JSON object per
 * line on stdio) that Codex's own desktop app uses. One app-server per run:
 *
 *   initialize → thread/start { cwd, approvalPolicy: never, sandbox: danger-full-access }
 *   → turn/start { input, effort } → item and turn notifications until turn/completed
 *
 * Interjecting is `turn/steer`, stopping is `turn/interrupt` followed by
 * stopping the process group: the app-server leaves `git` children running
 * after it exits.
 */
import { createInterface } from 'node:readline'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { cleanAgentEnv } from '../env.js'
import { clearProcessGroup, noteProcessTree, startProcess, stopProcessTree, waitForExit, waitForOutput } from '../proc.js'
import type { WorklineEvent, WorklinePlanStep, WorklineToolKind, WorklineUsage } from './events.js'
import {
  WorklineInterjectError,
  WorklineSession,
  clip,
  errorEvent,
  stripAnsi,
  type StartWorklineOptions,
  type WorklineRun,
} from './session.js'
import { relativeToCwd } from './workspace.js'

type Json = Record<string, any>

const CLIENT_INFO = { name: 'oma_projects', title: 'OMA Projects', version: '0.0.0' }

/** Codex's per-turn reasoning effort values. */
export const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const

/**
 * Translates app-server messages into workline events. Pure apart from its own
 * bookkeeping, so recorded sessions can be replayed through it in tests.
 */
export class CodexTranslator {
  /** The agent's last complete message, which becomes the run's output. */
  finalText = ''
  /** Set once `turn/completed` arrives. */
  turn: { status: string; error?: string } | undefined
  /** The last error the agent reported without retrying. */
  lastError: string | undefined
  /** `codexErrorInfo` of the last error that ended the turn (not of a retry). */
  lastErrorInfo: unknown
  /** The run's own thread and turn; notifications about others (such as sub-agent threads) are ignored. */
  threadId: string | undefined
  turnId: string | undefined
  private readonly reasoningText = new Map<string, string>()

  constructor(private readonly cwd: string) {}

  threadStarted(result: Json): WorklineEvent[] {
    const sessionId = String(result.thread?.id ?? '')
    this.threadId = sessionId || undefined
    return [{ type: 'session', sessionId, ...(typeof result.model === 'string' ? { model: result.model } : {}) }]
  }

  turnStarted(result: Json): void {
    const id = result.turn?.id
    if (typeof id === 'string' && id) this.turnId = id
  }

  notification(method: string, params: Json): WorklineEvent[] {
    if (this.threadId && typeof params.threadId === 'string' && params.threadId !== this.threadId) return []
    if (method === 'turn/completed' && this.turnId && params.turn?.id && params.turn.id !== this.turnId) return []
    switch (method) {
      case 'item/started':
        return this.itemStarted(params.item ?? {})
      case 'item/completed':
        return this.itemCompleted(params.item ?? {})
      case 'item/reasoning/summaryTextDelta': {
        const id = String(params.itemId ?? '')
        this.reasoningText.set(id, (this.reasoningText.get(id) ?? '') + String(params.delta ?? ''))
        return []
      }
      case 'turn/plan/updated':
        return planEvent(params.plan)
      case 'thread/tokenUsage/updated': {
        const usage = codexUsage(params.tokenUsage?.total)
        return usage ? [{ type: 'usage', ...usage }] : []
      }
      case 'error': {
        const message = String(params.error?.message ?? 'Codex reported an error')
        const info = params.error?.codexErrorInfo
        const code = codexErrorCode(info)
        const retrying = params.willRetry === true
        // A retry that later succeeds must not label a later, unrelated failure.
        if (!retrying) {
          this.lastError = message
          this.lastErrorInfo = info
        }
        const details = typeof params.error?.additionalDetails === 'string' ? params.error.additionalDetails : undefined
        const event: WorklineEvent = errorEvent(message, retrying, { codexErrorInfo: info, extraText: details }, code)
        return retrying ? [event, { type: 'status', status: 'connecting', detail: message }] : [event]
      }
      case 'turn/completed': {
        const turn = params.turn ?? {}
        this.turn = { status: String(turn.status ?? 'completed'), ...(turn.error?.message ? { error: String(turn.error.message) } : {}) }
        if (turn.error?.codexErrorInfo !== undefined) this.lastErrorInfo = turn.error.codexErrorInfo
        return []
      }
      default:
        return []
    }
  }

  /**
   * A request from the app-server to the client. With `approvalPolicy: never`
   * approvals should not arrive; any that do are accepted so the run never
   * waits. Questions are surfaced and answered empty so the agent proceeds.
   */
  serverRequest(method: string, params: Json): { events: WorklineEvent[]; result?: Json; error?: string } {
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { events: [], result: { decision: 'accept' } }
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { events: [], result: { decision: 'approved' } }
      case 'item/tool/requestUserInput': {
        const questions: Json[] = Array.isArray(params.questions) ? params.questions : []
        const events: WorklineEvent[] = questions.map((q) => ({
          type: 'question',
          id: String(q.id ?? params.itemId ?? ''),
          text: String(q.question ?? q.header ?? ''),
          ...(Array.isArray(q.options) ? { options: q.options.map((o: Json) => String(o.label ?? o)) } : {}),
        }))
        return { events, result: { answers: {} } }
      }
      default:
        return { events: [], error: `OMA Projects does not handle ${method}` }
    }
  }

  private itemStarted(item: Json): WorklineEvent[] {
    const id = String(item.id ?? '')
    switch (item.type) {
      case 'reasoning':
        return [{ type: 'thinking' }]
      case 'commandExecution':
        return [toolStart(id, 'shell', 'shell', String(item.command ?? ''))]
      case 'fileChange':
        return [toolStart(id, 'apply_patch', 'edit', changePaths(item, this.cwd).join(', ') || 'apply_patch')]
      case 'mcpToolCall':
        return [toolStart(id, `${item.server}.${item.tool}`, 'mcp', `${item.server}.${item.tool}`)]
      case 'dynamicToolCall':
        return [toolStart(id, String(item.tool ?? 'tool'), 'other', String(item.tool ?? 'tool'))]
      case 'webSearch':
        return [toolStart(id, 'web_search', 'web', String(item.query ?? 'web search'))]
      case 'imageView':
        return [toolStart(id, 'view_image', 'read', relativeToCwd(this.cwd, String(item.path ?? '')))]
      default:
        return []
    }
  }

  private itemCompleted(item: Json): WorklineEvent[] {
    const id = String(item.id ?? '')
    switch (item.type) {
      case 'agentMessage': {
        const text = String(item.text ?? '')
        if (!text) return []
        this.finalText = text
        return [{ type: 'message', text }]
      }
      case 'reasoning': {
        const summary = Array.isArray(item.summary) && item.summary.length > 0
          ? item.summary.map(String).join('\n')
          : this.reasoningText.get(id)
        this.reasoningText.delete(id)
        return summary ? [{ type: 'thinking', text: summary }] : []
      }
      case 'commandExecution':
        return [{
          type: 'tool_end',
          id,
          ok: item.status === 'completed' && (item.exitCode === 0 || item.exitCode === undefined || item.exitCode === null),
          ...(typeof item.aggregatedOutput === 'string' && item.aggregatedOutput ? { output: clip(item.aggregatedOutput) } : {}),
        }]
      case 'fileChange': {
        const events: WorklineEvent[] = []
        if (item.status === 'completed') {
          for (const change of Array.isArray(item.changes) ? item.changes : []) {
            const kind = change.kind?.type === 'add' ? 'added' : change.kind?.type === 'delete' ? 'deleted' : 'modified'
            events.push({ type: 'file_change', source: 'agent', path: relativeToCwd(this.cwd, String(change.path)), kind })
          }
        }
        events.push({ type: 'tool_end', id, ok: item.status === 'completed' })
        return events
      }
      case 'mcpToolCall':
      case 'dynamicToolCall':
      case 'webSearch':
      case 'imageView':
        return [{ type: 'tool_end', id, ok: item.status !== 'failed' && item.success !== false }]
      default:
        return []
    }
  }
}

function toolStart(id: string, tool: string, kind: WorklineToolKind, title: string): WorklineEvent {
  return { type: 'tool_start', id, tool, kind, title: clip(title) || tool }
}

function changePaths(item: Json, cwd: string): string[] {
  return (Array.isArray(item.changes) ? item.changes : []).map((c: Json) => relativeToCwd(cwd, String(c.path)))
}

function planEvent(plan: unknown): WorklineEvent[] {
  if (!Array.isArray(plan) || plan.length === 0) return []
  const steps: WorklinePlanStep[] = plan.map((s: Json) => ({
    title: String(s.step ?? ''),
    status: s.status === 'inProgress' ? 'in_progress' : s.status === 'completed' ? 'completed' : 'pending',
  }))
  const current = steps.find((s) => s.status === 'in_progress') ?? steps.find((s) => s.status === 'pending') ?? steps[steps.length - 1]
  return [{ type: 'step', title: current.title, plan: steps }]
}

function codexUsage(total: Json | undefined): WorklineUsage | undefined {
  if (!total || typeof total.inputTokens !== 'number') return undefined
  return {
    inputTokens: total.inputTokens,
    outputTokens: Number(total.outputTokens ?? 0),
    ...(typeof total.cachedInputTokens === 'number' ? { cachedInputTokens: total.cachedInputTokens } : {}),
    ...(typeof total.reasoningOutputTokens === 'number' ? { reasoningTokens: total.reasoningOutputTokens } : {}),
  }
}

function codexErrorCode(info: unknown): string | undefined {
  if (typeof info === 'string') return info
  if (info && typeof info === 'object') return Object.keys(info)[0]
  return undefined
}

/** Line-delimited JSON-RPC over the app-server's stdio. */
class RpcPeer {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>()
  onNotification: (method: string, params: Json) => void = () => {}
  onRequest: (method: string, params: Json) => { result?: Json; error?: string } = () => ({ error: 'unsupported' })

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => this.receive(line))
    child.once('close', () => this.rejectAll(new Error('codex app-server exited')))
    child.once('error', (err) => this.rejectAll(err))
  }

  private receive(line: string): void {
    let msg: Json
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(String(msg.error.message ?? JSON.stringify(msg.error))))
      else waiter.resolve(msg.result ?? {})
    } else if (msg.id !== undefined && typeof msg.method === 'string') {
      const answer = this.onRequest(msg.method, msg.params ?? {})
      this.write(answer.error !== undefined
        ? { id: msg.id, error: { code: -32601, message: answer.error } }
        : { id: msg.id, result: answer.result ?? {} })
    } else if (typeof msg.method === 'string') {
      this.onNotification(msg.method, msg.params ?? {})
    }
  }

  private rejectAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
  }

  private write(msg: Json): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      if (!this.child.stdin.writable) {
        reject(new Error('codex app-server is not running'))
        return
      }
      this.pending.set(id, { resolve, reject })
      this.write({ id, method, params })
    })
  }

  notify(method: string, params?: Json): void {
    this.write(params === undefined ? { method } : { method, params })
  }
}

const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }]

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

export function startCodex(options: StartWorklineOptions): WorklineRun {
  const session = new WorklineSession(options)
  const translator = new CodexTranslator(options.cwd)
  let child: ChildProcessWithoutNullStreams | undefined
  let rpc: RpcPeer | undefined
  let threadId: string | undefined
  let turnId: string | undefined
  let turnActive = false
  let stopped = false
  let stderr = ''
  let spawnError: string | undefined
  let spawnErrorCode: string | undefined
  let settleTurn: () => void = () => {}
  const turnSettled = new Promise<void>((resolve) => {
    settleTurn = resolve
  })
  /** Interjections that arrived before the turn started; sent right after it does. */
  const early: Array<{ text: string; resolve: () => void; reject: (error: Error) => void }> = []

  const steer = async (text: string): Promise<void> => {
    if (!rpc || !threadId || !turnId) throw new WorklineInterjectError('The Codex turn has not started')
    try {
      await rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input: textInput(text) })
    } catch (err) {
      throw new WorklineInterjectError(`Codex refused the message: ${(err as Error).message}`)
    }
    session.emit({ type: 'user_message', text })
  }

  const drive = async (): Promise<void> => {
    await session.prepare()
    if (stopped) return
    const { env } = cleanAgentEnv(process.env, options.env)
    child = startProcess(options.executable ?? 'codex', ['app-server'], {
      cwd: options.cwd,
      env,
      processGroup: options.processGroup,
    })
    session.emit({ type: 'status', status: 'connecting' })
    child.stdout.on('data', () => session.activity())
    child.stderr.on('data', (chunk: Buffer) => {
      session.activity()
      stderr = (stderr + stripAnsi(chunk.toString('utf8'))).slice(-8192)
    })
    child.once('error', (err: NodeJS.ErrnoException) => {
      spawnError = err.message
      spawnErrorCode = err.code
    })
    session.startWatchdog()
    void waitForExit(child).then(() => settleTurn())
    rpc = new RpcPeer(child)
    rpc.onNotification = (method, params) => {
      session.emitAll(translator.notification(method, params))
      if (method === 'turn/completed') {
        turnActive = false
        settleTurn()
      }
    }
    rpc.onRequest = (method, params) => {
      const answer = translator.serverRequest(method, params)
      session.emitAll(answer.events)
      return answer
    }

    await rpc.request('initialize', { clientInfo: CLIENT_INFO, capabilities: null })
    rpc.notify('initialized')
    const thread = await rpc.request('thread/start', {
      cwd: options.cwd,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      ephemeral: true,
      ...(options.model ? { model: options.model } : {}),
    })
    threadId = thread.thread?.id
    session.emitAll(translator.threadStarted(thread))
    if (stopped) return
    const turn = await rpc.request('turn/start', {
      threadId,
      input: textInput(options.prompt),
      ...(options.effort ? { effort: options.effort } : {}),
    })
    translator.turnStarted(turn)
    turnId = translator.turnId
    turnActive = translator.turn === undefined
    for (const item of early.splice(0)) steer(item.text).then(item.resolve, item.reject)
    await turnSettled
  }

  const cleanUp = async (): Promise<void> => {
    if (!child) return
    // Closing stdin makes the app-server exit, and what it leaves behind can no longer be traced to it.
    await noteProcessTree(child)
    child.stdin.end()
    const exitedInTime = await Promise.race([
      waitForExit(child).then(() => true),
      delay(3000).then(() => false),
    ])
    if (!exitedInTime) await stopProcessTree(child)
    // The app-server's own children (git, shell commands in groups of their own) outlive it.
    await clearProcessGroup(child.pid)
    await waitForOutput(child)
  }

  void (async () => {
    let driveError: string | undefined
    try {
      await drive()
    } catch (err) {
      driveError = (err as Error).message
    }
    await cleanUp()
    for (const item of early.splice(0)) item.reject(new WorklineInterjectError('The run ended before the message was sent'))
    const completed = translator.turn?.status === 'completed'
    if (stopped) {
      await session.finish({ ok: false, reason: 'stopped', output: translator.finalText })
      return
    }
    if (completed) {
      await session.finish({ ok: true, reason: 'completed', output: translator.finalText })
      return
    }
    const error = [
      translator.turn?.error,
      translator.lastError,
      spawnError ? `Could not start ${options.executable ?? 'codex'}: ${spawnError}` : undefined,
      // A failed spawn also rejects the pending request with the same message.
      spawnError ? undefined : driveError,
      stderr.trim() ? clip(stderr.trim(), 2000) : undefined,
    ].filter((part, i, all): part is string => Boolean(part) && all.indexOf(part) === i).join('\n')
    // An error the agent reported has already been emitted as it arrived.
    if (!translator.lastError) {
      session.emit(errorEvent(error || 'Codex exited before finishing the turn', false, {
        ...(spawnErrorCode ? { spawnErrorCode } : {}),
        exitCode: child?.exitCode ?? null,
        codexErrorInfo: translator.lastErrorInfo,
      }))
    }
    await session.finish({ ok: false, reason: 'failed', output: translator.finalText, error: error || 'Codex exited before finishing the turn' })
  })()

  return {
    agent: 'codex',
    events: session.queue,
    done: session.done,
    async interject(text: string): Promise<void> {
      if (session.isFinished || stopped || translator.turn !== undefined) {
        throw new WorklineInterjectError('The Codex run has finished')
      }
      if (!turnId) {
        return new Promise((resolve, reject) => early.push({ text, resolve, reject }))
      }
      return steer(text)
    },
    async stop(): Promise<void> {
      if (session.isFinished) return
      stopped = true
      if (rpc && threadId && turnId && turnActive) {
        await Promise.race([rpc.request('turn/interrupt', { threadId, turnId }).catch(() => undefined), delay(3000)])
        await Promise.race([turnSettled, delay(3000)])
      }
      settleTurn()
      if (child) await stopProcessTree(child)
      await session.done
    },
  }
}
