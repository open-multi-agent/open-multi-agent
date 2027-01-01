/**
 * @fileoverview Anthropic Claude adapter implementing {@link LLMAdapter}.
 *
 * Converts between the framework's internal {@link ContentBlock} types and the
 * Anthropic SDK's wire format, handling tool definitions, system prompts, and
 * both batch and streaming response paths.
 *
 * API key resolution order:
 *   1. `apiKey` constructor argument
 *   2. `ANTHROPIC_API_KEY` environment variable
 *
 * @example
 * ```ts
 * import { AnthropicAdapter } from './anthropic.js'
 *
 * const adapter = new AnthropicAdapter()
 * const response = await adapter.chat(messages, {
 *   model: 'claude-opus-4-6',
 *   maxTokens: 1024,
 * })
 * ```
 */

import Anthropic from '@anthropic-ai/sdk'
import type {
  ContentBlockParam,
  DocumentBlockParam,
  ImageBlockParam,
  MessageCreateParamsNonStreaming,
  MessageParam,
  MessageStreamParams,
  RedactedThinkingBlockParam,
  TextBlockParam,
  ThinkingBlockParam,
  ThinkingConfigParam,
  ToolResultBlockParam,
  ToolUseBlockParam,
  Tool as AnthropicTool,
} from '@anthropic-ai/sdk/resources/messages/messages.js'

import type {
  ContentBlock,
  ImageBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  ReasoningBlock,
  LLMToolDef,
  StreamEvent,
  TextBlock,
  ThinkingConfig,
  TokenUsage,
  ToolResultContentPart,
  ToolResultBlock,
  ToolUseBlock,
  VideoBlock,
  EgressPolicy,
} from '../types.js'
import {
  reasoningBlockToInlineText,
  resolveReasoningOutboundMaxChars,
  type ReasoningOutboundOptions,
} from './reasoning-fallback.js'
import { acceptsSamplingParams, requiresBudgetThinking } from './anthropic-models.js'
import { assertValidMessages } from './validate.js'
import { createEgressFetch } from './egress.js'
import { CALL_TRANSPORT, callTransport, clientForCall } from './call-transport.js'
import { UnsupportedContentBlockError, UnsupportedToolResultContentError } from '../errors.js'
import { toolResultContentParts } from '../tool/result.js'
import { callUsage } from '../utils/usage.js'

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Convert a single framework {@link ContentBlock} into an Anthropic
 * {@link ContentBlockParam} suitable for the `messages` array, or `null`
 * when the block has no faithful representation on the wire (e.g. a
 * reasoning block from another provider that lacks an Anthropic signature
 * AND the user hasn't opted into the text fallback).
 *
 * `tool_result` blocks are only valid inside `user`-role messages, which is
 * handled by {@link toAnthropicMessages} based on role context.
 */
function toAnthropicImageParam(
  part: Extract<ToolResultContentPart, { type: 'image' }>,
): ImageBlockParam {
  const mediaType = part.source.media_type
  if (
    mediaType !== 'image/jpeg'
    && mediaType !== 'image/png'
    && mediaType !== 'image/gif'
    && mediaType !== 'image/webp'
  ) {
    throw new UnsupportedToolResultContentError(
      'Anthropic Messages',
      `image:${mediaType}`,
      'supported image media types are JPEG, PNG, GIF, and WebP',
    )
  }
  return {
    type: 'image',
    source: part.source.type === 'base64'
      ? { type: 'base64', media_type: mediaType, data: part.source.data }
      : { type: 'url', url: part.source.url },
  }
}

function toAnthropicContentBlockParams(
  block: ContentBlock,
  outboundOptions: ReasoningOutboundOptions | undefined,
): ContentBlockParam[] {
  switch (block.type) {
    case 'reasoning': {
      // Anthropic strictly validates the signature on echoed thinking
      // blocks, so we only round-trip blocks that originated here:
      //   - `redactedData` -> `redacted_thinking` (opaque, signature lives inside)
      //   - `signature`    -> `thinking` block with text + signature
      // For foreign-provenance or unsigned reasoning, fall back to plain
      // `<thinking>` text when the user opts in (see #223 Phase 2), or
      // drop silently (today's default) when opt-in is off.
      const ownProvenance = block.provenance === 'anthropic'
      if (ownProvenance && block.redactedData !== undefined) {
        const param: RedactedThinkingBlockParam = {
          type: 'redacted_thinking',
          data: block.redactedData,
        }
        return [param]
      }
      if (ownProvenance && block.signature !== undefined) {
        const param: ThinkingBlockParam = {
          type: 'thinking',
          thinking: block.text,
          signature: block.signature,
        }
        return [param]
      }
      if (outboundOptions?.preserveReasoningAsText !== true) return []
      const maxChars = resolveReasoningOutboundMaxChars(outboundOptions)
      const text = maxChars === undefined
        ? reasoningBlockToInlineText(block)
        : reasoningBlockToInlineText(block, { maxChars })
      if (text.length === 0) return []
      const param: TextBlockParam = { type: 'text', text }
      return [param]
    }
    case 'text': {
      const param: TextBlockParam = { type: 'text', text: block.text }
      return [param]
    }
    case 'tool_use': {
      const param: ToolUseBlockParam = {
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
      }
      return [param]
    }
    case 'tool_result': {
      if (typeof block.content === 'string') {
        const param: ToolResultBlockParam = {
          type: 'tool_result',
          tool_use_id: block.tool_use_id,
          content: block.content,
          is_error: block.is_error,
        }
        return [param]
      }

      const resultContent: Array<TextBlockParam | ImageBlockParam> = []
      const documents: DocumentBlockParam[] = []
      for (const part of toolResultContentParts(block.content)) {
        if (part.type === 'text') {
          resultContent.push({ type: 'text', text: part.text })
        } else if (part.type === 'image') {
          resultContent.push(toAnthropicImageParam(part))
        } else {
          if (part.source.media_type !== 'application/pdf') {
            throw new UnsupportedToolResultContentError(
              'Anthropic Messages',
              `file:${part.source.media_type}`,
              'tool-result file parts are supported here only for PDF documents',
            )
          }
          resultContent.push({ type: 'text', text: `[File attachment follows: ${part.filename}]` })
          documents.push({
            type: 'document',
            title: part.filename,
            source: part.source.type === 'base64'
              ? {
                  type: 'base64',
                  media_type: 'application/pdf',
                  data: part.source.data,
                }
              : { type: 'url', url: part.source.url },
          })
        }
      }
      const param: ToolResultBlockParam = {
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        content: resultContent,
        is_error: block.is_error,
      }
      return [param, ...documents]
    }
    case 'image': {
      // Anthropic only accepts a subset of MIME types; we pass them through
      // trusting the caller to supply a valid media_type value.
      const param: ImageBlockParam = {
        type: 'image',
        source: {
          type: 'base64',
          media_type: block.source.media_type as
            | 'image/jpeg'
            | 'image/png'
            | 'image/gif'
            | 'image/webp',
          data: block.source.data,
        },
      }
      return [param]
    }
    case 'video':
      throw new UnsupportedContentBlockError(
        'Anthropic Messages',
        'video',
        'OMA does not map video for this adapter yet',
      )
    default: {
      // Exhaustiveness guard — TypeScript will flag this at compile time if a
      // new variant is added to ContentBlock without updating this switch.
      const _exhaustive: never = block
      throw new Error(`Unhandled content block type: ${JSON.stringify(_exhaustive)}`)
    }
  }
}

/**
 * Convert framework messages into Anthropic's `MessageParam[]` format.
 *
 * The Anthropic API requires strict user/assistant alternation. We do not
 * enforce that here — the caller is responsible for producing a valid
 * conversation history.
 *
 * Messages with nothing to send are left out: Claude can end its turn with no
 * content (typically after a tool result), and the API rejects any later
 * request that replays that empty turn.
 */
function toAnthropicMessages(
  messages: LLMMessage[],
  outboundOptions: ReasoningOutboundOptions | undefined,
): MessageParam[] {
  return messages
    .map(msg => ({
      role: msg.role,
      content: msg.content.flatMap(block => toAnthropicContentBlockParams(block, outboundOptions)),
    }))
    .filter(msg => msg.content.length > 0)
}

/**
 * Convert framework {@link LLMToolDef}s into Anthropic's `Tool` objects.
 *
 * The `inputSchema` on {@link LLMToolDef} is already a plain JSON Schema
 * object, so we just need to reshape the wrapper.
 */
function toAnthropicTools(tools: readonly LLMToolDef[]): AnthropicTool[] {
  return tools.map((t): AnthropicTool => ({
    name: t.name,
    description: t.description,
    input_schema: {
      type: 'object',
      ...(t.inputSchema as Record<string, unknown>),
    },
  }))
}

/**
 * Convert an Anthropic SDK `ContentBlock` into a framework {@link ContentBlock}.
 *
 * We only map the subset of SDK types that the framework exposes. Unknown
 * variants are converted to a text block carrying a stringified
 * representation so data is never silently dropped.
 */
function fromAnthropicContentBlock(
  block: Anthropic.Messages.ContentBlock,
): ContentBlock {
  switch (block.type) {
    case 'thinking': {
      // `signature` is required by the API to continue a multi-turn extended
      // thinking conversation. Carry it on the framework block so the next
      // turn can echo the original reasoning back unchanged.
      const reasoning: ReasoningBlock = {
        type: 'reasoning',
        text: block.thinking,
        signature: block.signature,
        provenance: 'anthropic',
      }
      return reasoning
    }
    case 'redacted_thinking': {
      // Anthropic returns redacted thinking when its safety system replaces
      // the raw reasoning text with an opaque encrypted payload. The block
      // must still be echoed back on subsequent turns, so we carry the
      // payload via `redactedData` and leave `text` empty.
      const reasoning: ReasoningBlock = {
        type: 'reasoning',
        text: '',
        redactedData: block.data,
        provenance: 'anthropic',
      }
      return reasoning
    }
    case 'text': {
      const text: TextBlock = { type: 'text', text: block.text }
      return text
    }
    case 'tool_use': {
      const toolUse: ToolUseBlock = {
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input as Record<string, unknown>,
      }
      return toolUse
    }
    default: {
      // Graceful degradation for SDK types we don't model.
      const fallback: TextBlock = {
        type: 'text',
        text: `[unsupported block type: ${(block as { type: string }).type}]`,
      }
      return fallback
    }
  }
}

/**
 * Convert the framework's {@link ThinkingConfig} into Anthropic's
 * `thinking` request param. Returns `undefined` when the caller hasn't
 * opted in, leaving the field absent from the request payload.
 *
 * Validates against the API's two `budget_tokens` constraints:
 *   1. `budget_tokens >= 1024` (SDK-documented minimum, smaller budgets
 *      yield no useful reasoning)
 *   2. `budget_tokens < max_tokens` (docs: "budget_tokens must be set to a
 *      value less than max_tokens"). Throws early with a clear message
 *      rather than letting Anthropic return a 400.
 *
 * Model compatibility: an explicit `budgetTokens` always emits
 * `{type: 'enabled', budget_tokens}`, which Claude Opus 4.7+, Sonnet 5, and
 * later reject with HTTP 400. Without `budgetTokens`, models that predate
 * adaptive thinking (Sonnet 3.7 through the 4.5 generation) get a 1024-token
 * budget, so a caller enabling thinking on them must set `maxTokens > 1024`;
 * every other model gets `{type: 'adaptive'}`. The legacy list is closed, so
 * new model IDs default to adaptive.
 *
 * The `interleaved-thinking-2025-05-14` beta header (which would relax the
 * `budget_tokens < max_tokens` rule for Claude 4.x manual mode) is not yet
 * wired up — see RFC #200 phase 2.
 */
function toAnthropicThinkingParam(
  thinking: ThinkingConfig | undefined,
  maxTokens: number,
  model: string,
): ThinkingConfigParam | undefined {
  if (thinking === undefined || !thinking.enabled) return undefined
  if (thinking.budgetTokens === undefined && !requiresBudgetThinking(model)) {
    return { type: 'adaptive' }
  }
  const budget = thinking.budgetTokens ?? 1024
  if (budget < 1024) {
    throw new Error(
      `[anthropic] thinking.budgetTokens must be >= 1024 (got ${budget}); ` +
      `the Anthropic API enforces this minimum.`,
    )
  }
  if (budget >= maxTokens) {
    throw new Error(
      `[anthropic] thinking.budgetTokens (${budget}) must be < maxTokens (${maxTokens}); ` +
      `the Anthropic API rejects requests where budget_tokens >= max_tokens. ` +
      `Either lower thinking.budgetTokens or raise maxTokens.`,
    )
  }
  return {
    type: 'enabled',
    budget_tokens: budget,
  }
}

/**
 * Map an Anthropic `stop_reason` to the framework vocabulary. `refusal` means
 * the model declined for safety reasons, so it maps to `content_filter`,
 * matching the OpenAI-family, Gemini, and Bedrock adapters.
 * `model_context_window_exceeded` means generation stopped because the model's
 * context window was exhausted, so it maps to `max_tokens`. Other reasons pass
 * through unchanged.
 */
function mapAnthropicStopReason(reason: string | null | undefined): string {
  if (reason === 'refusal') return 'content_filter'
  if (reason === 'model_context_window_exceeded') return 'max_tokens'
  return reason ?? 'end_turn'
}

/**
 * Anthropic reports cached prompt tokens separately from `input_tokens`.
 * Add them back so `input_tokens` stays the total prompt size.
 */
function fromAnthropicUsage(usage: Anthropic.Messages.Usage): TokenUsage {
  const inputTokens = usage.input_tokens
    + (usage.cache_creation_input_tokens ?? 0)
    + (usage.cache_read_input_tokens ?? 0)
  return callUsage(inputTokens, usage.output_tokens, usage.cache_read_input_tokens)
}

/** Messages API version the installed SDK 1.x is built for. */
const CURRENT_API_VERSION = '2026-10-21'

/**
 * Messages API version that still accepts `temperature`, `top_p`, and
 * `top_k`. `2026-10-21` rejects all three on every model, even at their
 * default values.
 */
const LEGACY_API_VERSION = '2023-06-01'

const SAMPLING_FIELDS = ['temperature', 'top_p', 'top_k'] as const

/**
 * True when requests go to Anthropic's own API: no `baseURL` and no
 * `ANTHROPIC_BASE_URL` (the SDK's own fallback), or one whose host is
 * `api.anthropic.com`.
 */
function isAnthropicApi(baseURL: string | undefined): boolean {
  const resolved = baseURL || process.env['ANTHROPIC_BASE_URL']?.trim()
  if (!resolved) return true
  try {
    return new URL(resolved).hostname === 'api.anthropic.com'
  } catch {
    return false
  }
}

/**
 * The `anthropic-version` for one request, decided from the request body that
 * is about to be sent:
 *
 * | Endpoint                         | Body carries a sampling field | Version      |
 * | -------------------------------- | ----------------------------- | ------------ |
 * | Anthropic-compatible `baseURL`   | either                        | `2023-06-01` |
 * | Anthropic API                    | yes                           | `2023-06-01` |
 * | Anthropic API                    | no                            | `2026-10-21` |
 *
 * Compatible gateways implement the `2023-06-01` request shape. On the
 * Anthropic API, a sampling field is only present when the caller set one for
 * a model that still accepts it (see `acceptsSamplingParams`) or passed one in
 * `extraBody`; those requests stay on the version that honors it, and every
 * other request uses the current version.
 */
function apiVersionFor(anthropicApi: boolean, body: Record<string, unknown>): string {
  if (!anthropicApi) return LEGACY_API_VERSION
  return SAMPLING_FIELDS.some((field) => body[field] !== undefined)
    ? LEGACY_API_VERSION
    : CURRENT_API_VERSION
}

/**
 * Sends an API key as `X-Api-Key` rather than SDK 1.x's
 * `Authorization: Bearer`, which some Anthropic-compatible gateways do not
 * accept. Without an API key the SDK's own credential handling (for example
 * `ANTHROPIC_AUTH_TOKEN`) is left alone.
 */
function apiKeyHeaders(apiKey: string | undefined): Record<string, string | null> {
  return apiKey ? { 'X-Api-Key': apiKey, Authorization: null } : {}
}

// ---------------------------------------------------------------------------
// Adapter implementation
// ---------------------------------------------------------------------------

/**
 * LLM adapter backed by the Anthropic Claude API.
 *
 * Thread-safe — a single instance may be shared across concurrent agent runs.
 * The underlying SDK client is stateless across requests.
 */
/**
 * Automatic prompt caching plus `extraBody`, in request order.
 *
 * The top-level `cache_control` breakpoint follows the end of the
 * conversation, so each agent turn reads the shared prefix (tools, system
 * prompt, history) from cache. It is only sent by default when it can pay
 * off: for `claude-` models (an Anthropic-compatible `baseURL` serving another
 * model may reject the field) and when the caller has not signalled through
 * `promptCaching: false` that the history is rewritten every turn, in which
 * case each request would pay the cache-write premium without a later read.
 *
 * An explicit `extraBody.cache_control` always wins; `null` (or `undefined`)
 * omits the field, so configuration written as JSON can turn caching off.
 */
function requestExtras(options: LLMChatOptions): Record<string, unknown> {
  const { cache_control: explicit, ...rest } = options.extraBody ?? {}
  const hasExplicit = options.extraBody !== undefined && Object.hasOwn(options.extraBody, 'cache_control')
  const cacheControl = hasExplicit
    ? explicit ?? undefined
    : options.promptCaching !== false && options.model.startsWith('claude-')
      ? { type: 'ephemeral' }
      : undefined
  return cacheControl === undefined ? rest : { cache_control: cacheControl, ...rest }
}

/**
 * Request body shared by `chat()` and `stream()`. Sampling params come first
 * so `extraBody` can override them. Structural fields (model, messages,
 * system, tools, thinking) come after `extraBody` so it cannot clobber them.
 */
function requestBody(messages: LLMMessage[], options: LLMChatOptions): Record<string, unknown> {
  const maxTokens = options.maxTokens ?? 4096
  return {
    max_tokens: maxTokens,
    ...(acceptsSamplingParams(options.model) ? {
      temperature: options.temperature,
      top_p: options.topP,
      top_k: options.topK,
    } : {}),
    ...requestExtras(options),
    model: options.model,
    messages: toAnthropicMessages(messages, options),
    system: options.systemPrompt,
    tools: options.tools ? toAnthropicTools(options.tools) : undefined,
    thinking: toAnthropicThinkingParam(options.thinking, maxTokens, options.model),
  }
}

export class AnthropicAdapter implements LLMAdapter {
  readonly name = 'anthropic'

  readonly capabilities = {
    echoesReasoning: 'own-issued' as const,
  }

  readonly [CALL_TRANSPORT] = true

  readonly #client: Anthropic
  readonly #egressPolicy: EgressPolicy | undefined
  readonly #anthropicApi: boolean

  constructor(apiKey?: string, baseURL?: string, egressPolicy?: EgressPolicy) {
    const resolvedApiKey = apiKey ?? process.env['ANTHROPIC_API_KEY']
    this.#anthropicApi = isAnthropicApi(baseURL)
    this.#egressPolicy = egressPolicy
    this.#client = new Anthropic({
      apiKey: resolvedApiKey,
      baseURL,
      defaultHeaders: apiKeyHeaders(resolvedApiKey),
      ...(egressPolicy !== undefined
        ? { fetch: createEgressFetch(egressPolicy, this.name) }
        : {}),
    })
  }

  /** The client for one call, see {@link clientForCall}. */
  #clientFor(options: LLMChatOptions): Anthropic {
    return clientForCall(this.#client, options, this.#egressPolicy, this.name)
  }

  // -------------------------------------------------------------------------
  // chat()
  // -------------------------------------------------------------------------

  /**
   * Send a synchronous (non-streaming) chat request and return the complete
   * {@link LLMResponse}.
   *
   * Throws an `Anthropic.APIError` on non-2xx responses. Callers should catch
   * and handle these (e.g. rate limits, context window exceeded).
   */
  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    assertValidMessages(messages)
    const body = requestBody(messages, options)

    const response = await this.#clientFor(options).messages.create(
      // Cast covers arbitrary `extraBody` keys and the sampling params, which
      // SDK 1.x no longer declares (see apiVersionFor).
      body as unknown as MessageCreateParamsNonStreaming,
      {
        signal: options.abortSignal,
        headers: { 'anthropic-version': apiVersionFor(this.#anthropicApi, body) },
      },
    )

    const content = response.content.map(fromAnthropicContentBlock)

    return {
      id: response.id,
      content,
      model: response.model,
      stop_reason: mapAnthropicStopReason(response.stop_reason),
      usage: fromAnthropicUsage(response.usage),
    }
  }

  // -------------------------------------------------------------------------
  // stream()
  // -------------------------------------------------------------------------

  /**
   * Send a streaming chat request and yield {@link StreamEvent}s as they
   * arrive from the API.
   *
   * Sequence guarantees:
   * - Zero or more `text` events containing incremental deltas
   * - Zero or more `reasoning` events containing incremental thinking deltas
   * - Zero or more `tool_use` events when the model calls a tool (emitted once
   *   per tool use, after input JSON has been fully assembled)
   * - Exactly one terminal event: `done` (with the complete {@link LLMResponse}
   *   as `data`) or `error` (with an `Error` as `data`)
   */
  async *stream(
    messages: LLMMessage[],
    options: LLMStreamOptions,
  ): AsyncIterable<StreamEvent> {
    assertValidMessages(messages)
    const body = requestBody(messages, options)

    // MessageStream gives us typed events and handles SSE reconnect internally.
    const stream = this.#clientFor(options).messages.stream(
      body as unknown as MessageStreamParams,
      {
        signal: options.abortSignal,
        headers: { 'anthropic-version': apiVersionFor(this.#anthropicApi, body) },
      },
    )

    // Accumulate tool-use input JSON as it streams in.
    // key = content block index, value = partially assembled input JSON string
    const toolInputBuffers = new Map<number, { id: string; name: string; json: string }>()

    try {
      for await (const event of stream) {
        switch (event.type) {
          case 'content_block_start': {
            const block = event.content_block
            if (block.type === 'tool_use') {
              toolInputBuffers.set(event.index, {
                id: block.id,
                name: block.name,
                json: '',
              })
            }
            break
          }

          case 'content_block_delta': {
            const delta = event.delta

            switch (delta.type) {
              case 'text_delta': {
                const textEvent: StreamEvent = { type: 'text', data: delta.text }
                yield textEvent
                break
              }
              case 'thinking_delta': {
                const reasoningEvent: StreamEvent = { type: 'reasoning', data: delta.thinking }
                yield reasoningEvent
                break
              }
              case 'input_json_delta': {
                const buf = toolInputBuffers.get(event.index)
                if (buf !== undefined) {
                  buf.json += delta.partial_json
                  callTransport(options)?.onToolInput?.(delta.partial_json)
                }
                break
              }
              default:
                break
            }
            break
          }

          case 'content_block_stop': {
            const buf = toolInputBuffers.get(event.index)
            if (buf !== undefined) {
              // Parse the accumulated JSON and emit a tool_use event.
              let parsedInput: Record<string, unknown> = {}
              try {
                const parsed: unknown = JSON.parse(buf.json)
                if (
                  parsed !== null &&
                  typeof parsed === 'object' &&
                  !Array.isArray(parsed)
                ) {
                  parsedInput = parsed as Record<string, unknown>
                }
              } catch {
                // Malformed JSON from the model — surface as an empty object
                // rather than crashing the stream.
              }

              const toolUseBlock: ToolUseBlock = {
                type: 'tool_use',
                id: buf.id,
                name: buf.name,
                input: parsedInput,
              }
              const toolUseEvent: StreamEvent = { type: 'tool_use', data: toolUseBlock }
              yield toolUseEvent
              toolInputBuffers.delete(event.index)
            }
            break
          }

          // The final response comes from stream.finalMessage() below. What is
          // reported on the way only matters for a call that never gets there.
          case 'message_start':
          case 'message_delta': {
            const reported = stream.currentMessage?.usage
            if (reported !== undefined) callTransport(options)?.onUsage?.(fromAnthropicUsage(reported))
            break
          }

          default:
            break
        }
      }

      // Await the fully assembled final message (token counts, stop_reason, etc.)
      const finalMessage = await stream.finalMessage()
      const content = finalMessage.content.map(fromAnthropicContentBlock)

      const finalResponse: LLMResponse = {
        id: finalMessage.id,
        content,
        model: finalMessage.model,
        stop_reason: mapAnthropicStopReason(finalMessage.stop_reason),
        usage: fromAnthropicUsage(finalMessage.usage),
      }

      const doneEvent: StreamEvent = { type: 'done', data: finalResponse }
      yield doneEvent
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      const errorEvent: StreamEvent = { type: 'error', data: error }
      yield errorEvent
    }
  }
}

// Re-export types that consumers of this module commonly need alongside the adapter.
export type {
  ContentBlock,
  ImageBlock,
  VideoBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  LLMToolDef,
  StreamEvent,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
}
