/**
 * The lifecycle every driver shares: numbering and delivering events, the
 * switch from `connecting` to `running`, the working-directory comparison,
 * and the final `done` event.
 */
import type {
  WorklineAgentId,
  WorklineEvent,
  WorklineEventRecord,
  WorklineFileChange,
  WorklineUsage,
} from './events.js'
import { classifyFailure, type FailureSignals } from '../failure.js'
import { diffWorkspace, snapshotWorkspace, type WorkspaceSnapshot } from './workspace.js'

/** Silence after which a run is reported as stalled, unless `stallAfterMs` says otherwise: 10 minutes. */
export const DEFAULT_STALL_AFTER_MS = 600_000

export type WorklineDoneEvent = Extract<WorklineEvent, { type: 'done' }>
/** The outcome of a run: the `done` event without its `type`. */
export type WorklineResult = Omit<WorklineDoneEvent, 'type'>

export interface StartWorklineOptions {
  agent: WorklineAgentId
  /** The task for the agent; sent as the first user message. */
  prompt: string
  /** Working directory the agent reads and edits. */
  cwd: string
  /**
   * The project folder. Worklines of one project share one DSH runtime
   * (`agent: 'dsh'`); the other agents ignore it.
   */
  projectDir?: string
  /**
   * Executable to start. Defaults to the command name (`claude`, `codex`),
   * looked up on `PATH`. Detecting where an agent is installed is the caller's job.
   */
  executable?: string
  /**
   * Reasoning effort for this run only, in the agent's own vocabulary (Codex:
   * `minimal`, `low`, `medium`, `high`, `xhigh`; Claude Code: `low`, `medium`,
   * `high`, `xhigh`, `max`). Omit to keep the agent's default.
   */
  effort?: string
  /** Model name in the agent's own vocabulary. Omit to keep the agent's default. */
  model?: string
  /** Extra environment, applied over the host environment with host-session variables removed. */
  env?: Readonly<Record<string, string>>
  /**
   * Compare the working directory before and after the run (default `true`).
   * `ignore` lists relative paths to skip, such as a state folder inside `cwd`.
   */
  trackFiles?: boolean | { ignore?: readonly string[] }
  /** See `StartProcessOptions.processGroup` in `proc.ts`. Defaults to `'own'`. */
  processGroup?: 'own' | 'inherit'
  /**
   * Report a `stalled` event after this long without any output from the
   * agent (stdout or stderr). Default {@link DEFAULT_STALL_AFTER_MS}; `0`
   * turns the watchdog off. Time spent reconnecting after a retrying error
   * does not count.
   */
  stallAfterMs?: number
  /** Called synchronously for every event, before it is queued on {@link WorklineRun.events}. */
  onEvent?: (event: WorklineEventRecord) => void
}

export interface WorklineRun {
  readonly agent: WorklineAgentId
  /** Every event in order, ending after `done`. Iterate it once. */
  readonly events: AsyncIterable<WorklineEventRecord>
  /** Resolves with the outcome once the agent has exited and its processes are gone. Never rejects. */
  readonly done: Promise<WorklineResult>
  /**
   * Add a user message to the running session. Resolves once the agent has
   * accepted it; rejects when the run has finished or the agent refuses it.
   */
  interject(text: string): Promise<void>
  /** Interrupt the agent and stop its processes. Resolves once the run is done. */
  stop(): Promise<void>
}

/** Thrown by {@link WorklineRun.interject} when the message cannot be delivered. */
export class WorklineInterjectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorklineInterjectError'
  }
}

/** Push-based queue behind {@link WorklineRun.events}. */
export class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(item: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => this.waiters.push(resolve))
      },
    }
  }
}

/** Event types that do not count as the agent having started work. */
const PRE_RUNNING_TYPES = new Set<WorklineEvent['type']>(['status', 'session', 'error', 'user_message', 'stalled'])

/**
 * An `error` event with its category and next step filled in from the
 * message and whatever structured fields the agent reported.
 */
export function errorEvent(
  message: string,
  retrying: boolean,
  signals: Omit<FailureSignals, 'text'> & { extraText?: string } = {},
  code?: string,
): Extract<WorklineEvent, { type: 'error' }> {
  const { extraText, ...rest } = signals
  const { category, next } = classifyFailure({ ...rest, text: extraText ? `${message}\n${extraText}` : message })
  return { type: 'error', message, retrying, category, next, ...(code ? { code } : {}) }
}

export class WorklineSession {
  readonly queue = new EventQueue<WorklineEventRecord>()
  readonly done: Promise<WorklineResult>
  private resolveDone!: (result: WorklineResult) => void
  private seq = 0
  private running = false
  private finished = false
  private before: WorkspaceSnapshot | undefined
  private usage: WorklineUsage | undefined
  private readonly openTools = new Set<string>()
  private readonly startedAt = Date.now()
  private readonly stallAfterMs: number
  private lastOutputAt = Date.now()
  private stalled = false
  /** The agent is reconnecting after a retrying error; silence does not count. */
  private reconnecting = false
  private watchdog: NodeJS.Timeout | undefined

  constructor(readonly options: StartWorklineOptions) {
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve
    })
    const limit = options.stallAfterMs ?? DEFAULT_STALL_AFTER_MS
    this.stallAfterMs = Number.isFinite(limit) && limit > 0 ? limit : 0
  }

  get isFinished(): boolean {
    return this.finished
  }

  emit(event: WorklineEvent): void {
    if (this.finished) return
    if (!this.running && !PRE_RUNNING_TYPES.has(event.type) && event.type !== 'done') {
      this.running = true
      this.deliver({ type: 'status', status: 'running' })
    }
    if (this.running) this.reconnecting = false
    // A reconnect mid-run puts the run back to connecting; the next output resumes it.
    if (event.type === 'status' && event.status === 'connecting') {
      this.running = false
      if (event.detail !== undefined) this.reconnecting = true
    }
    if (event.type === 'tool_start') this.openTools.add(event.id)
    if (event.type === 'tool_end') this.openTools.delete(event.id)
    if (event.type === 'usage') {
      const { type: _type, ...usage } = event
      this.usage = usage
    }
    this.deliver(event)
  }

  emitAll(events: readonly WorklineEvent[]): void {
    for (const event of events) this.emit(event)
  }

  /**
   * Output arrived from the agent (any bytes on stdout or stderr, whether or
   * not they become events). Resets the watchdog, and ends a stall.
   */
  activity(): void {
    this.lastOutputAt = Date.now()
    if (!this.stalled || this.finished) return
    this.stalled = false
    this.running = true
    this.deliver({ type: 'status', status: 'running' })
  }

  /** Start the no-output watchdog. Call once the agent process is started. */
  startWatchdog(): void {
    if (this.stallAfterMs === 0 || this.watchdog || this.finished) return
    this.lastOutputAt = Date.now()
    this.armWatchdog(this.stallAfterMs)
  }

  private armWatchdog(ms: number): void {
    this.watchdog = setTimeout(() => this.checkStall(), Math.max(ms, 1))
    this.watchdog.unref()
  }

  private checkStall(): void {
    if (this.finished) return
    const silentMs = Date.now() - this.lastOutputAt
    if (this.reconnecting) {
      // A reconnect gets one extra window: count silence from here, but an
      // agent that never comes back from reconnecting still stalls.
      this.reconnecting = false
      this.lastOutputAt = Date.now()
      this.armWatchdog(this.stallAfterMs)
      return
    }
    if (!this.stalled && silentMs >= this.stallAfterMs) {
      this.stalled = true
      this.emit({ type: 'stalled', silentMs })
    }
    this.armWatchdog(this.stalled ? this.stallAfterMs : this.stallAfterMs - silentMs)
  }

  private deliver(event: WorklineEvent): void {
    const record = { ...event, seq: this.seq++, at: Date.now() } as WorklineEventRecord
    try {
      this.options.onEvent?.(record)
    } catch {
      // A failing listener must not break the run.
    }
    this.queue.push(record)
  }

  /** Snapshot the working directory, when tracking is on. Call before starting the agent. */
  async prepare(): Promise<void> {
    const track = this.options.trackFiles ?? true
    if (track === false) return
    this.before = await snapshotWorkspace(this.options.cwd, track === true ? {} : { ignore: track.ignore })
  }

  /** Emit the workspace comparison and `done`, then close the event stream. Idempotent. */
  finish(outcome: { ok: boolean; reason: WorklineResult['reason']; output: string; error?: string }): Promise<WorklineResult> {
    this.finishing ??= this.doFinish(outcome)
    return this.finishing
  }

  private finishing: Promise<WorklineResult> | undefined

  private async doFinish(outcome: { ok: boolean; reason: WorklineResult['reason']; output: string; error?: string }): Promise<WorklineResult> {
    if (this.watchdog) clearTimeout(this.watchdog)
    // A run that was stopped or failed mid-call leaves tools without an end.
    for (const id of [...this.openTools]) this.emit({ type: 'tool_end', id, ok: false })
    let filesChanged: WorklineFileChange[] | undefined
    if (this.before) {
      const track = this.options.trackFiles
      const after = await snapshotWorkspace(
        this.options.cwd,
        typeof track === 'object' ? { ignore: track.ignore } : {},
      )
      // A walk cut short at the entry limit stops at different files each time; its comparison would be wrong.
      if (!this.before.truncated && !after.truncated) {
        filesChanged = diffWorkspace(this.before, after)
        for (const change of filesChanged) this.emit({ type: 'file_change', source: 'workspace', ...change })
      }
    }
    const result: WorklineResult = {
      ok: outcome.ok,
      reason: outcome.reason,
      output: outcome.output,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      durationMs: Date.now() - this.startedAt,
      ...(filesChanged ? { filesChanged } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
    }
    this.deliver({ type: 'done', ...result })
    this.finished = true
    this.queue.close()
    this.resolveDone(result)
    return result
  }
}

/** Shorten free text for a title or a tool output preview. */
export function clip(text: string, max = 200): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/** Remove terminal color codes from CLI logs. */
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
}
