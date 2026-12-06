import type { Classification } from '../classify.mts'

export type AgentId = 'claude' | 'codex' | 'dsh'

/**
 * The one event shape a workline view needs, whatever protocol the CLI speaks.
 * Every driver translates its native stream into these.
 */
export type Step =
  | { kind: 'session'; sessionId: string; model?: string }
  | { kind: 'text'; text: string }
  | { kind: 'thinking' }
  | { kind: 'tool_start'; id: string; name: string; detail?: string }
  | { kind: 'tool_end'; id: string; ok: boolean; detail?: string }
  | { kind: 'file_change'; path: string; change?: string }
  | { kind: 'permission_request'; title: string; answer: 'allow' | 'reject' }
  | { kind: 'usage'; inputTokens?: number; outputTokens?: number; reasoningTokens?: number; contextTokens?: number }
  | { kind: 'config'; key: string; value: string }

export interface RunRequest {
  prompt: string
  cwd: string
  /** Reasoning effort for this call only; undefined keeps the CLI's own default. */
  effort?: string
  model?: string
  /** Extra environment merged over the cleaned environment. */
  env?: Record<string, string>
  /** Override the agent's home/config dir (used to simulate "not signed in"). */
  isolatedHome?: string
  /** Stop when nothing arrives for this long. */
  idleTimeoutMs?: number
}

export interface RunOutcome {
  ok: boolean
  /** Final assistant text. */
  output: string
  stopReason: string
  durationMs: number
  error?: { raw: string; classification: Classification }
  /** Permission prompts the agent raised and how they were answered. */
  permissionRequests: number
  /** Anything the CLI reported as denied (Claude's permission_denials). */
  permissionDenials: number
  exitCode?: number | null
  /** PIDs observed in the agent's tree right before stop/exit. */
  treePids?: number[]
  /** Processes of the agent's tree still running after the leader exited, before cleanup (pid -> command). */
  leftoverBeforeSweep?: Record<number, string>
  /** PIDs still alive after the launcher swept the group (must be empty). */
  leftoverAfterSweep?: number[]
}

export interface AgentRun {
  /** Live structured steps, in order. Ends when the run ends. */
  steps: AsyncIterable<Step>
  /** Resolves once the CLI has exited and everything is cleaned up. */
  done: Promise<RunOutcome>
  /** Stop the run (and its whole process tree). */
  stop(): Promise<void>
}

export interface AgentDriver {
  id: AgentId
  label: string
  bin: string
  run(req: RunRequest): AgentRun
}

/** Small push-based async queue used by the drivers to expose `steps`. */
export class StepQueue implements AsyncIterable<Step> {
  private items: Step[] = []
  private waiters: Array<(r: IteratorResult<Step>) => void> = []
  private closed = false
  readonly all: Step[] = []

  push(step: Step): void {
    if (this.closed) return
    this.all.push(step)
    const w = this.waiters.shift()
    if (w) w({ value: step, done: false })
    else this.items.push(step)
  }

  close(): void {
    this.closed = true
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<Step> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => this.waiters.push(resolve))
      },
    }
  }
}

/** Watchdog that fires when no output arrives for `ms`. */
export function idleWatchdog(ms: number | undefined, onIdle: () => void): { touch(): void; clear(): void } {
  if (!ms) return { touch() {}, clear() {} }
  let timer = setTimeout(onIdle, ms)
  return {
    touch() {
      clearTimeout(timer)
      timer = setTimeout(onIdle, ms)
    },
    clear() {
      clearTimeout(timer)
    },
  }
}
