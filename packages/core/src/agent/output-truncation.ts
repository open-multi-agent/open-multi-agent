/**
 * @fileoverview What a run does with a response that stopped at its output
 * token limit. Every adapter reports that stop as `max_tokens`.
 */

import type { ContentBlock } from '../types.js'

/** True when the provider stopped the response at its output token limit. */
export function hitOutputLimit(stopReason: string | undefined): boolean {
  return stopReason === 'max_tokens'
}

/**
 * ID of the tool call the limit may have cut off, if any.
 *
 * Only the last block can be unfinished. Its input can still parse: a provider
 * may return the part it wrote, and adapters read broken JSON as `{}`, so
 * nothing after this point can tell a partial input from a complete one.
 */
export function cutOffToolCallId(
  content: readonly ContentBlock[],
  stopReason: string | undefined,
): string | undefined {
  const last = content.at(-1)
  return hitOutputLimit(stopReason) && last?.type === 'tool_use' ? last.id : undefined
}

/** Describe the limit that applied, for warnings and errors. */
export function describeOutputLimit(maxTokens: number | undefined): string {
  return maxTokens !== undefined
    ? `its output token limit (maxTokens: ${maxTokens})`
    : 'its output token limit (maxTokens is not set, so the provider default applied)'
}

/** Tool result the model receives in place of running a cut-off call. */
export function cutOffToolCallMessage(toolName: string): string {
  return `Tool "${toolName}" was not run: the response reached its output token limit while `
    + 'writing this call, so its input may be incomplete. Send the call again with a shorter '
    + 'input, or split the work into several smaller calls.'
}
