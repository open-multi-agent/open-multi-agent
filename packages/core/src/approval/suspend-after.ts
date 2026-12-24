/**
 * @fileoverview An `onToolCall` gate that stops a task after a fixed amount of
 * unattended work and asks a person whether it should go on.
 */

import type { ToolCallContext, ToolCallDecision, ToolCallGate } from '../types.js'

/** Work one task has done since it started or a person last decided. */
export interface SuspendAfterUsage {
  /** Tool calls made before the one that now waits. */
  readonly toolCalls: number
  /** Milliseconds since the first of those calls. */
  readonly elapsedMs: number
}

/** Limits for {@link suspendAfter}. Set `toolCalls`, `elapsedMs`, or both. */
export interface SuspendAfterOptions {
  /** Tool calls a task may make before the next one waits for a person. */
  readonly toolCalls?: number
  /**
   * Milliseconds a task may work before its next tool call waits for a person,
   * counted from its first call.
   */
  readonly elapsedMs?: number
  /**
   * Gate that decides every call first. Its `deny` and `suspend` stand, so only
   * a call it allows can be held. Without one, every call within the limits is
   * allowed, consequential calls included.
   */
  readonly gate?: ToolCallGate
  /** Text for the reviewer, stored as `reason` on the approval request. */
  readonly reason?: (usage: SuspendAfterUsage) => string
}

/** What the gate remembers about one execution of a task. */
interface Count {
  readonly startedAt: number
  toolCalls: number
  /** Calls that were asked to wait. */
  held: number
}

/** A gate is never told that a task finished, so it keeps only the most recently used. */
const MAX_TRACKED = 10_000

const ALLOW: ToolCallDecision = { action: 'allow' }

/** Read by the model. It asks for an answer because more calls would be refused too. */
const REFUSE: ToolCallDecision = {
  action: 'deny',
  reason: 'The limit of unattended tool use is reached, and this call cannot wait for a person. ' +
    'Make no more tool calls. Answer with what you have and say what is missing.',
}

function defaultReason({ toolCalls, elapsedMs }: SuspendAfterUsage): string {
  return `Tool calls without a human decision: ${toolCalls} in ${Math.round(elapsedMs / 1000)} s. ` +
    'Approve to run this call and continue, or reject with a reason to change course.'
}

/**
 * Build an `onToolCall` gate that suspends a task once it has made `toolCalls`
 * tool calls, or worked for `elapsedMs`, since it started or a person last
 * decided. The call that crosses the limit becomes a durable approval request.
 * Approving it runs that call, rejecting it shows the model the reviewer's
 * reason, and both start the count again.
 *
 * The count covers a task and the agents it delegates to. It lives in the
 * returned gate and starts at zero after every `restore()`. Past the limit, a
 * call that cannot suspend is refused; see {@link ToolCallContext.canSuspend}.
 */
export function suspendAfter(options: SuspendAfterOptions): ToolCallGate {
  const { toolCalls, elapsedMs, gate, reason = defaultReason } = options
  if (toolCalls === undefined && elapsedMs === undefined) {
    throw new TypeError('suspendAfter: set toolCalls, elapsedMs, or both')
  }
  if (toolCalls !== undefined && !(Number.isInteger(toolCalls) && toolCalls > 0)) {
    throw new TypeError(`suspendAfter: toolCalls must be a positive integer, got ${toolCalls}`)
  }
  if (elapsedMs !== undefined && !(Number.isFinite(elapsedMs) && elapsedMs > 0)) {
    throw new TypeError(`suspendAfter: elapsedMs must be a positive number, got ${elapsedMs}`)
  }
  const counts = new Map<string, Count>()

  return async (context) => {
    const now = Date.now()
    // Every agent sets an execution ID. A ToolExecutor used on its own does not.
    const key = context.executionId ?? JSON.stringify([context.runId, context.taskId])
    const count = counts.get(key) ?? { startedAt: now, toolCalls: 0, held: 0 }
    counts.delete(key)
    counts.set(key, count)
    if (counts.size > MAX_TRACKED) counts.delete(counts.keys().next().value!)
    const usage: SuspendAfterUsage = {
      toolCalls: count.toolCalls++,
      elapsedMs: now - count.startedAt,
    }

    // Always await. The runner asks about every call of one model turn in a
    // single synchronous pass, so all of them read `held` before the first call
    // is asked to wait. That is how the others are recognized below.
    const { held } = count
    const decision = await (gate ? gate(context) : ALLOW)
    if (decision.action === 'suspend' && context.canSuspend) count.held++

    const limitReached = usage.toolCalls >= (toolCalls ?? Infinity)
      || usage.elapsedMs >= (elapsedMs ?? Infinity)
    if (decision.action !== 'allow' || !limitReached) return decision
    if (!context.canSuspend) return REFUSE
    // Another call of this turn already waits. One question is enough.
    if (count.held !== held) return decision

    // Nothing clears the count here. The task gets no further unless a person
    // decides, and restore() then continues it under a new execution ID.
    const suspension: ToolCallDecision = { action: 'suspend', reason: reason(usage) }
    count.held++
    return suspension
  }
}
