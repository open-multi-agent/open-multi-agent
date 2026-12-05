/** @fileoverview Text-to-image adapter for the MiniMax H3 generation endpoint. */

import { ImageModelError } from '../errors.js'
import type { EgressPolicy } from '../types.js'
import { assertNoReservedOptions, detectedMediaType, firstBase64Image, imageFetch, joinUrl, sendImageRequest } from './http.js'
import type { ImageCallOptions, ImageModelAdapter, ImageModelOutput, ImageRequest } from './types.js'

const RESERVED = new Set(['model', 'prompt', 'n', 'response_format', 'stream', 'image', 'images', 'mask'])
// Use fetch and its dispatcher from the same Undici version across Node releases.
let transport: Promise<typeof globalThis.fetch> | undefined

const generationFetch: typeof globalThis.fetch = async (input, init) => {
  // H3 can wait ten minutes for headers. The attempt signal supplies the deadline.
  transport ??= import('undici').then(({ Agent, fetch }) => {
    const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 })
    return (url, options) => fetch(url, { ...options, dispatcher })
  })
  return (await transport)(input, init)
}

export interface MiniMaxImageAdapterOptions {
  /** Defaults to MiniMax-H3-Image. */
  readonly model?: 'MiniMax-H3-Image' | 'MiniMax-H3-Image-Highspeed'
  readonly apiKey?: string
  /** Defaults to MINIMAX_BASE_URL, then the global H3 endpoint. */
  readonly baseURL?: string
  /** Generation settings, for example output_format or aspect_ratio. */
  readonly providerOptions?: Readonly<Record<string, string | number | boolean>>
  readonly egressPolicy?: EgressPolicy
}

export class MiniMaxImageAdapter implements ImageModelAdapter {
  readonly provider = 'minimax'
  readonly model: string
  readonly minAttemptTimeoutMs = 600_000
  readonly supportsRetries = false
  private readonly apiKey: string | undefined
  private readonly url: string
  private readonly providerOptions: Readonly<Record<string, string | number | boolean>>
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(options: MiniMaxImageAdapterOptions = {}) {
    this.model = options.model ?? 'MiniMax-H3-Image'
    this.apiKey = options.apiKey ?? process.env['MINIMAX_API_KEY']
    const baseURL = options.baseURL ?? process.env['MINIMAX_BASE_URL'] ?? 'https://api.minimax.io/v1'
    this.url = joinUrl(baseURL, 'images/generations')
    this.providerOptions = { ...options.providerOptions }
    assertNoReservedOptions(this.provider, this.providerOptions, key => RESERVED.has(key))
    this.fetchImpl = imageFetch(options.egressPolicy, this.provider, generationFetch)
  }

  async generate(request: ImageRequest, options: ImageCallOptions): Promise<ImageModelOutput> {
    if (request.images?.length || request.mask !== undefined) {
      throw new ImageModelError('invalid_request', 'MiniMax H3 takes a text prompt only', false, { provider: this.provider })
    }
    if (!this.apiKey) {
      throw new ImageModelError('invalid_request', 'MiniMax API key is not set', false, { provider: this.provider })
    }
    const params = {
      ...this.providerOptions,
      model: this.model,
      ...(request.size === undefined ? {} : { size: request.size }),
      n: 1,
      response_format: 'b64_json',
    }
    const payload = new Blob([JSON.stringify({ ...params, prompt: request.prompt })])
    const init = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': String(payload.size),
      },
      // A one-shot body also prevents fetch from replaying the POST on HTTP 421.
      body: payload.stream(),
      duplex: 'half' as const,
      redirect: 'error' as const,
    }
    const body = await sendImageRequest(this.fetchImpl, this.provider, this.url, init, options.signal,
      (_error, status) => status === 422)
    const response = body as { data?: { error?: { code?: string; message?: string } }[]; usage?: unknown } | null
    const error = response?.data?.[0]?.error
    if (error) {
      const type = error.code === '1026' || error.code === '1027' ? 'content_policy' : 'api_error'
      throw new ImageModelError(type, error.message ?? 'MiniMax H3 image generation failed', false, {
        provider: this.provider, providerCode: error.code,
      })
    }
    const { data } = firstBase64Image(this.provider, body)
    return {
      data,
      mediaType: detectedMediaType(data, 'image/jpeg'),
      params: response?.usage === undefined ? params : { ...params, usage: response.usage },
    }
  }
}
