/**
 * @fileoverview Fluence Inference adapter.
 *
 * Thin wrapper around OpenAIAdapter that hard-codes the Fluence Inference API
 * endpoint and FLUENCE_API_KEY environment variable fallback.
 */

import type { EgressPolicy } from '../types.js'
import { OpenAIAdapter } from './openai.js'

/**
 * LLM adapter for models served by Fluence Inference.
 *
 * Thread-safe. Can be shared across agents.
 *
 * Usage:
 *   provider: 'fluence'
 *   model: 'deepseek/deepseek-v4.1-flash' (or any model ID listed by GET /models)
 */
export class FluenceAdapter extends OpenAIAdapter {
  readonly name = 'fluence'

  constructor(apiKey?: string, baseURL?: string, egressPolicy?: EgressPolicy) {
    // Allow override of baseURL (for proxies) but default to the official Fluence endpoint.
    super(
      apiKey ?? process.env['FLUENCE_API_KEY'],
      baseURL ?? 'https://api.fluence.cloud/v1',
      egressPolicy,
      'fluence',
    )
  }
}
