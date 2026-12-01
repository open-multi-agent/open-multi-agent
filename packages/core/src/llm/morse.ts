/**
 * @fileoverview Morse adapter.
 *
 * Thin wrapper around OpenAIAdapter that hard-codes the Morse API endpoint
 * and MORSE_API_KEY environment variable fallback.
 */

import type { EgressPolicy } from '../types.js'
import { OpenAIAdapter } from './openai.js'

/**
 * LLM adapter for models served by the Morse API.
 *
 * Thread-safe. Can be shared across agents.
 *
 * Usage:
 *   provider: 'morse'
 *   model: 'z-ai/glm-5.3-flash' (or any model ID listed by GET /models)
 */
export class MorseAdapter extends OpenAIAdapter {
  readonly name = 'morse'

  constructor(apiKey?: string, baseURL?: string, egressPolicy?: EgressPolicy) {
    // Allow override of baseURL (for proxies) but default to the official Morse endpoint.
    super(
      apiKey ?? process.env['MORSE_API_KEY'],
      baseURL ?? 'https://inference.trymorse.ai/v1',
      egressPolicy,
      'morse',
    )
  }
}
