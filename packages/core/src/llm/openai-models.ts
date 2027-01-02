/**
 * @fileoverview OpenAI and OpenAI-compatible model checks shared by the OpenAI
 * and Azure OpenAI adapters and framework-internal calls. Kept free of the SDK
 * import so callers outside the adapters do not load it.
 */

import { acceptsSamplingParams } from './anthropic-models.js'

/** OpenAI GPT-5, GPT-6, and o-series reasoning models. */
export const OPENAI_REASONING_MODEL = /^(gpt-[56]|o[134])(?![a-z0-9])/i

/**
 * True when the model accepts custom sampling parameters (`temperature`,
 * `top_p`, `top_k`, `min_p`).
 *
 * OpenAI's GPT-5, GPT-6, and o-series reasoning models reject non-default
 * sampling parameters with HTTP 400. OpenAI-compatible proxies (e.g.
 * OpenRouter) can also route to Claude 4.7+ / 5+ models (with or without a
 * provider prefix like `anthropic/`), which likewise reject sampling params.
 */
export function openAIAcceptsSamplingParams(model: string): boolean {
  const base = model.trim().replace(/^[^/]+\//, '')
  if (OPENAI_REASONING_MODEL.test(base)) return false
  const lower = base.toLowerCase()
  if (lower.startsWith('claude-')) {
    return acceptsSamplingParams(lower.replace(/\./g, '-'))
  }
  return true
}
