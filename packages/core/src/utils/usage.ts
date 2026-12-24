import type { TokenUsage } from '../types.js'

/**
 * `count` when it can be the cached part of `inputTokens`, otherwise nothing.
 *
 * Custom adapters and tools supply usage too, and may pass a provider's own
 * object on. Anthropic's holds `null` for a count it did not report, and puts
 * cached tokens beside `input_tokens` instead of inside. A count above the input
 * cannot be part of it, and a price worked out from the uncached rest would come
 * out negative.
 */
function cachedPart(count: unknown, inputTokens: number): number | undefined {
  return typeof count === 'number' && count >= 0 && count <= inputTokens ? count : undefined
}

/**
 * Usage of one model call. `cacheRead` is whatever the provider reported as
 * read from its prompt cache, including nothing.
 */
export function callUsage(
  inputTokens: number,
  outputTokens: number,
  cacheRead: number | null | undefined,
): TokenUsage {
  const cached = cachedPart(cacheRead, inputTokens)
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(cached !== undefined ? { cache_read_input_tokens: cached } : {}),
  }
}

/** Sum two usages. The cache count is present when either one reported it. */
export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cachedA = cachedPart(a.cache_read_input_tokens, a.input_tokens)
  const cachedB = cachedPart(b.cache_read_input_tokens, b.input_tokens)
  return callUsage(
    a.input_tokens + b.input_tokens,
    a.output_tokens + b.output_tokens,
    cachedA !== undefined || cachedB !== undefined ? (cachedA ?? 0) + (cachedB ?? 0) : undefined,
  )
}

/** `total` without `part`, for a part that was added to it. */
export function subtractUsage(total: TokenUsage, part: TokenUsage): TokenUsage {
  const cached = total.cache_read_input_tokens
  return callUsage(
    total.input_tokens - part.input_tokens,
    total.output_tokens - part.output_tokens,
    cached !== undefined ? cached - (part.cache_read_input_tokens ?? 0) : undefined,
  )
}

/** Span attribute for the cache count, empty when there is none. */
export function cacheReadAttribute(
  usage: TokenUsage,
  key = 'oma.usage.cache_read_input_tokens',
): Record<string, number> {
  const cached = cachedPart(usage.cache_read_input_tokens, usage.input_tokens)
  return cached !== undefined ? { [key]: cached } : {}
}
