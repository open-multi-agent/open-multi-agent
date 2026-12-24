import type { LLMMessage } from '../types.js'
import { toolResultContentSize } from '../tool/result.js'

/**
 * Estimate token count using a lightweight character heuristic.
 * This intentionally avoids model-specific tokenizer dependencies.
 */
export function estimateTokens(messages: LLMMessage[]): number {
  let chars = 0

  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') {
        chars += block.text.length
      } else if (block.type === 'reasoning') {
        chars += block.text.length
      } else if (block.type === 'tool_result') {
        chars += toolResultContentSize(block.content)
      } else if (block.type === 'tool_use') {
        chars += JSON.stringify(block.input).length
      } else if (block.type === 'image') {
        // Account for non-text payloads with a small fixed cost.
        chars += 64
      } else if (block.type === 'video') {
        // Deliberately not the fixed cost images get. An inline video runs to
        // tens of megabytes, and charging it 64 characters leaves the context
        // strategies blind to the payload that dominates every request: they
        // would never compact the one block worth compacting. Sized the same
        // way `toolResultContentSize` sizes rich tool-result media.
        chars += block.source.type === 'base64'
          ? block.source.data.length
          : block.source.url.length
        chars += block.source.media_type.length + 32
      }
    }
  }

  // Conservative English heuristic: ~4 chars per token.
  return Math.ceil(chars / 4)
}

/**
 * Input tokens a provider counted for a request beyond {@link estimateTokens}
 * of its messages: text the heuristic undercounts, such as Chinese or JSON,
 * plus the system prompt and tool definitions, which it never sees.
 *
 * Adding this to the estimate of the same conversation once it has changed
 * gives the reported count plus the estimated size of the change.
 *
 * Zero when the provider reported nothing, and also when it reported less than
 * the estimate. A server may count only the part of the prompt it did not read
 * from its cache, and inline media is far larger than its token count, so a low
 * report must not make a context strategy run later than the estimate would.
 */
export function tokenEstimateShortfall(messages: LLMMessage[], inputTokens: number): number {
  const estimate = estimateTokens(messages)
  // Written as a comparison so a missing or NaN report counts as none.
  return inputTokens > estimate ? inputTokens - estimate : 0
}
