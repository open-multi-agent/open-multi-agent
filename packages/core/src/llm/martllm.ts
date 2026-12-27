/**
 * @fileoverview MartLLM adapter.
 *
 * Thin wrapper around OpenAIAdapter that hard-codes the MartLLM API endpoint
 * and MARTLLM_API_KEY environment variable fallback.
 */

import type { EgressPolicy } from '../types.js'
import { OpenAIAdapter } from './openai.js'

/**
 * LLM adapter for models served by the MartLLM API.
 *
 * Thread-safe. Can be shared across agents.
 *
 * Usage:
 *   provider: 'martllm'
 *   model: 'deepseek/deepseek-v4.1-flash' (or any vendor/model ID listed by GET /v1/models)
 */
export class MartLLMAdapter extends OpenAIAdapter {
  readonly name = 'martllm'

  constructor(apiKey?: string, baseURL?: string, egressPolicy?: EgressPolicy) {
    // Allow override of baseURL (for proxies) but default to the official MartLLM endpoint.
    super(
      apiKey ?? process.env['MARTLLM_API_KEY'],
      baseURL ?? 'https://api.martllm.com/v1',
      egressPolicy,
      'martllm',
    )
  }
}
