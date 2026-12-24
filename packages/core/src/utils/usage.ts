import type { TokenUsage } from '../types.js'

/**
 * Usage of one model call. `cacheRead` is whatever the provider reported as
 * read from its prompt cache, including nothing.
 *
 * A count above `inputTokens` is dropped as well. It cannot be part of that
 * total, so the server counts the prompt some other way, and a price worked
 * out from the uncached rest would come out negative.
 */
export function callUsage(
  inputTokens: number,
  outputTokens: number,
  cacheRead: number | null | undefined,
): TokenUsage {
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(typeof cacheRead === 'number' && cacheRead >= 0 && cacheRead <= inputTokens
      ? { cache_read_input_tokens: cacheRead }
      : {}),
  }
}

/**
 * The reported cache count, if any. A custom adapter that returns Anthropic's
 * raw usage object can hold `null` here, which also means "not reported".
 */
function cacheReadOf(usage: TokenUsage): number | undefined {
  return usage.cache_read_input_tokens ?? undefined
}

/** Sum two usages. The cache count is present when either one reported it. */
export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cacheReadA = cacheReadOf(a)
  const cacheReadB = cacheReadOf(b)
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    ...(cacheReadA !== undefined || cacheReadB !== undefined
      ? { cache_read_input_tokens: (cacheReadA ?? 0) + (cacheReadB ?? 0) }
      : {}),
  }
}

/** Span attribute for the cache count, empty when it was not reported. */
export function cacheReadAttribute(usage: TokenUsage): Record<string, number> {
  const cacheRead = cacheReadOf(usage)
  return cacheRead !== undefined ? { 'oma.usage.cache_read_input_tokens': cacheRead } : {}
}
