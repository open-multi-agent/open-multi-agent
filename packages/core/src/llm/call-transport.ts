/**
 * @fileoverview Control over the HTTP requests behind one model call.
 *
 * Internal. The agent runner attaches a {@link CallTransport} to the chat
 * options under a symbol, so it is not part of `LLMChatOptions`: custom adapters
 * are not asked to honor anything, and one that passes its options on to a
 * built-in adapter passes the transport on with them.
 */

import type { EgressPolicy, LLMAdapter, LLMChatOptions, TokenUsage } from '../types.js'
import { createEgressFetch } from './egress.js'

type FetchLike = typeof globalThis.fetch

export interface CallTransport {
  /**
   * Sends the requests instead of the global `fetch`. An egress policy is
   * checked first, so a denied address never reaches it.
   */
  readonly fetch?: FetchLike
  /** Retries the provider SDK makes by itself. Absent keeps the SDK default. */
  readonly maxRetries?: number
  /** Called when a request leaves, when its response starts, and for each piece of its body. */
  readonly onActivity?: () => void
  /** Called when the provider accepted the model request (a 2xx response). */
  readonly onAccepted?: () => void
  /**
   * Called with each piece of a tool call's arguments. They are output like text
   * is, but an adapter's stream only shows the finished call.
   */
  readonly onToolInput?: (piece: string) => void
  /** Called with what the provider has reported for this call so far, in full each time. */
  readonly onUsage?: (usage: TokenUsage) => void
}

/** Key of the transport on chat options, and of the marker on adapters that honor it. */
export const CALL_TRANSPORT = Symbol('oma.callTransport')

interface OptionsWithTransport extends LLMChatOptions {
  readonly [CALL_TRANSPORT]?: CallTransport
}

export function withCallTransport(options: LLMChatOptions, transport: CallTransport): LLMChatOptions {
  const carrying: OptionsWithTransport = { ...options, [CALL_TRANSPORT]: transport }
  return carrying
}

export function callTransport(options: LLMChatOptions): CallTransport | undefined {
  return (options as OptionsWithTransport)[CALL_TRANSPORT]
}

/** True when `adapter` sends its requests through the transport of the call. */
export function honorsCallTransport(adapter: LLMAdapter): boolean {
  return (adapter as { readonly [CALL_TRANSPORT]?: boolean })[CALL_TRANSPORT] === true
}

/** The fetch for one call: watched on the outside, then egress-checked, then the caller's. */
export function callFetch(
  transport: CallTransport,
  egressPolicy: EgressPolicy | undefined,
  provider: string,
): FetchLike {
  const base = transport.fetch ?? globalThis.fetch
  const send = egressPolicy !== undefined ? createEgressFetch(egressPolicy, provider, base) : base
  const { onActivity, onAccepted } = transport
  if (onActivity === undefined && onAccepted === undefined) return send

  return (async (input, init) => {
    onActivity?.()
    const response = await send(input, init)
    onActivity?.()
    if (response.ok) onAccepted?.()
    // A replacement fetch may return a body that is not a web stream. Its pieces
    // cannot be counted, but the response itself is still usable.
    if (onActivity === undefined || typeof response.body?.pipeThrough !== 'function') return response
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, controller) {
        onActivity()
        controller.enqueue(piece)
      },
    }))
    const watched = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
    Object.defineProperty(watched, 'url', { value: response.url })
    return watched
  }) as FetchLike
}

interface ConfigurableClient {
  withOptions(options: { fetch?: FetchLike; maxRetries?: number }): unknown
}

/** The SDK client for one call: `client` itself unless the call carries a transport. */
export function clientForCall<Client extends ConfigurableClient>(
  client: Client,
  options: LLMChatOptions,
  egressPolicy: EgressPolicy | undefined,
  provider: string,
): Client {
  const transport = callTransport(options)
  if (transport === undefined) return client
  return client.withOptions({
    fetch: callFetch(transport, egressPolicy, provider),
    ...(transport.maxRetries !== undefined ? { maxRetries: transport.maxRetries } : {}),
  }) as Client
}
