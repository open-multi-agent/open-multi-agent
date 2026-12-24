/**
 * @fileoverview An `onToolCall` gate that stops a task after a fixed amount of
 * unattended work and asks a person whether it should go on.
 */

import type { ToolCallDecision, ToolCallGate } from '../types.js'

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

/** The calls between two human decisions in one task. */
interface Stretch {
  readonly startedAt: number
  toolCalls: number
  ended: boolean
}

/** A gate is never told that a task finished, so it keeps only the most recently used. */
const MAX_TRACKED_TASKS = 10_000

const ALLOW: ToolCallDecision = { action: 'allow' }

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
 * The count is per task and lives in the returned gate, so a new process starts
 * at zero. Suspension has the same requirements as for any other gate.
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
  const stretches = new Map<string, Stretch>()

  return async (context) => {
    const now = Date.now()
    const key = JSON.stringify([context.runId, context.taskId, context.agentName])
    const stretch = stretches.get(key) ?? { startedAt: now, toolCalls: 0, ended: false }
    stretches.delete(key)
    stretches.set(key, stretch)
    if (stretches.size > MAX_TRACKED_TASKS) stretches.delete(stretches.keys().next().value!)
    const usage: SuspendAfterUsage = {
      toolCalls: stretch.toolCalls++,
      elapsedMs: now - stretch.startedAt,
    }

    // Always await. The runner asks about every call of one model turn in a
    // single synchronous pass, so all of them join this stretch before the first
    // can end it. Otherwise a call issued alongside the held one would start the
    // next stretch, and its clock, while the reviewer is still deciding.
    const decision = await (gate ? gate(context) : ALLOW)
    if (stretch.ended) return decision

    const limitReached = usage.toolCalls >= (toolCalls ?? Infinity)
      || usage.elapsedMs >= (elapsedMs ?? Infinity)
    const outcome: ToolCallDecision = decision.action === 'allow' && limitReached
      ? { action: 'suspend', reason: reason(usage) }
      : decision
    // A suspended task calls again only after a person decided. Outside a task
    // the suspension fails and the agent carries on, so the limit stays reached.
    if (outcome.action === 'suspend' && context.taskId !== undefined) {
      stretch.ended = true
      stretches.delete(key)
    }
    return outcome
  }
}
