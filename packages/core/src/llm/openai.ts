/**
 * @fileoverview OpenAI adapter implementing {@link LLMAdapter}.
 *
 * Converts between the framework's internal {@link ContentBlock} types and the
 * OpenAI Chat Completions wire format. Key mapping decisions:
 *
 * - Framework `tool_use` blocks in assistant messages → OpenAI `tool_calls`
 * - Framework `tool_result` blocks in user messages  → OpenAI `tool` role messages
 * - Framework `image` blocks in user messages        → OpenAI image content parts
 * - System prompt in {@link LLMChatOptions}           → prepended `system` message
 *
 * Because OpenAI and Anthropic use fundamentally different role-based structures
 * for tool calling (Anthropic embeds tool results in user-role content arrays;
 * OpenAI uses a dedicated `tool` role), the conversion necessarily splits
 * `tool_result` blocks out into separate top-level messages.
 *
 * API key resolution order:
 *   1. `apiKey` constructor argument
 *   2. `OPENAI_API_KEY` environment variable
 *
 * @example
 * ```ts
 * import { OpenAIAdapter } from './openai.js'
 *
 * const adapter = new OpenAIAdapter()
 * const response = await adapter.chat(messages, {
 *   model: 'gpt-5.4',
 *   maxTokens: 1024,
 * })
 * ```
 */

import OpenAI from 'openai'
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat/completions/index.js'

import type {
  ContentBlock,
  VideoBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  LLMToolDef,
  StreamEvent,
  TextBlock,
  ThinkingConfig,
  TokenUsage,
  ToolUseBlock,
  EgressPolicy,
} from '../types.js'

import {
  toOpenAITool,
  fromOpenAICompletion,
  fromOpenAIUsage,
  normalizeFinishReason,
  buildOpenAIMessageList,
  getOpenAIReasoningText,
  repairToolArgs,
  openAIAcceptsSamplingParams,
  openAIMaxTokensParam,
  toOpenAISdkReasoningEffort,
  createToolCallSlotResolver,
} from './openai-common.js'
import { assertValidMessages } from './validate.js'
import { incompleteStreamError, StructuredOutputRejectedError } from '../errors.js'
import type { ReasoningOutboundOptions } from './reasoning-fallback.js'
import { extractToolCallsFromText } from '../tool/text-tool-extractor.js'
import { createEgressFetch } from './egress.js'
import { CALL_TRANSPORT, callTransport, clientForCall } from './call-transport.js'

// ---------------------------------------------------------------------------
// Native structured output
// ---------------------------------------------------------------------------

/** The only endpoint whose `json_schema` support OMA relies on. */
const OPENAI_OFFICIAL_BASE_URL = 'https://api.openai.com/v1'

/**
 * Model families documented to accept `response_format: { type: 'json_schema' }`
 * (gpt-4o-mini, gpt-4o-2024-08-06 and later snapshots, and newer families).
 * A model outside this table never gets a response format.
 */
const OPENAI_STRUCTURED_OUTPUT_MODEL = /^(?:gpt-4o(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?|gpt-4\.1(?:-[a-z0-9.-]+)?|gpt-5(?:[.-][a-z0-9.-]+)?|gpt-6(?:[.-][a-z0-9.-]+)?|o3(?:-[a-z0-9.-]+)?|o4-mini(?:-[a-z0-9.-]+)?)$/
/** Snapshots inside those families that predate structured outputs. */
const OPENAI_STRUCTURED_OUTPUT_EXCLUDED = new Set(['gpt-4o-2024-05-13'])

/** @internal Exported for tests. */
export function isOpenAIStructuredOutputModel(model: string): boolean {
  return OPENAI_STRUCTURED_OUTPUT_MODEL.test(model) && !OPENAI_STRUCTURED_OUTPUT_EXCLUDED.has(model)
}

function normalizeBaseURL(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** HTTP statuses a refused response format can come back with. */
function isRequestRejection(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return status === 400 || status === 422
}

// ---------------------------------------------------------------------------
// Adapter implementation
// ---------------------------------------------------------------------------

/**
 * LLM adapter backed by the OpenAI Chat Completions API.
 *
 * Thread-safe — a single instance may be shared across concurrent agent runs.
 */
export class OpenAIAdapter implements LLMAdapter {
  readonly name: string = 'openai'

  // The field type is intentionally widened to the full union (rather than
  // narrowed to `'never'` via `as const`) so subclasses can override with a
  // different value — DeepSeek currently uses `'tool-use-only'` for native
  // `reasoning_content` echo on tool-use turns (per PR #251).
  //
  // OpenAI itself stays `'never'`: Chat Completions does not accept
  // `reasoning_content` on input under any circumstance. When the user sets
  // `AgentConfig.preserveReasoningAsText` (PR #260 / #223 Phase 2), the
  // outbound conversion in `toOpenAIMessages` downgrades each reasoning
  // block to inline `<thinking>` text via the shared helper in
  // `reasoning-fallback.ts`. Without the opt-in, reasoning blocks are
  // dropped silently on outbound.
  readonly capabilities: { readonly echoesReasoning: 'never' | 'own-issued' | 'tool-use-only' } = {
    echoesReasoning: 'never',
  }

  readonly [CALL_TRANSPORT] = true

  readonly #client: OpenAI
  readonly #egressPolicy: EgressPolicy | undefined
  readonly #egressProvider: string
  /** True when requests go to {@link OPENAI_OFFICIAL_BASE_URL}. */
  readonly #officialEndpoint: boolean

  constructor(
    apiKey?: string,
    baseURL?: string,
    egressPolicy?: EgressPolicy,
    egressProvider = 'openai',
  ) {
    // Same resolution order as the OpenAI SDK.
    const effectiveBaseURL = baseURL ?? process.env['OPENAI_BASE_URL'] ?? OPENAI_OFFICIAL_BASE_URL
    this.#officialEndpoint = normalizeBaseURL(effectiveBaseURL) === OPENAI_OFFICIAL_BASE_URL
    this.#egressPolicy = egressPolicy
    this.#egressProvider = egressProvider
    this.#client = new OpenAI({
      apiKey: apiKey ?? process.env['OPENAI_API_KEY'],
      baseURL,
      ...(egressPolicy !== undefined
        ? { fetch: createEgressFetch(egressPolicy, egressProvider) }
        : {}),
    })
  }

  /** The client for one call, see {@link clientForCall}. */
  #clientFor(options: LLMChatOptions): OpenAI {
    return clientForCall(this.#client, options, this.#egressPolicy, this.#egressProvider)
  }

  /**
   * Build the per-call options forwarded to {@link buildOpenAIMessageList}.
   *
   * Composes two orthogonal mechanisms:
   *  1. **`nativeReasoningEchoProvider`** — set when this adapter's
   *     capability is `'tool-use-only'` (DeepSeek). Triggers native
   *     `reasoning_content` echo on assistant messages whose reasoning
   *     blocks carry matching provenance AND the conversation contains
   *     `tool_use`. See PR #251 / DeepSeek V4 thinking-mode spec.
   *  2. **`preserveReasoningAsText` / `compressReasoningText`** — opt-in
   *     `<thinking>` text fallback from the user's `AgentConfig`. Applies
   *     to foreign-provenance reasoning AND to all reasoning on `'never'`
   *     adapters. See #223 Phase 2.
   *
   * The two paths are mutually exclusive per block: native echo claims
   * own-provenance blocks first; text fallback claims everything else.
   * Subclasses inherit `chat()` / `stream()` and so automatically pick up
   * both behaviours; no subclass override needed.
   */
  protected buildMessageOptions(options: LLMChatOptions): ReasoningOutboundOptions | undefined {
    const wantsNativeEcho = this.capabilities.echoesReasoning === 'tool-use-only'
    const wantsTextFallback = options.preserveReasoningAsText === true
    if (!wantsNativeEcho && !wantsTextFallback) return undefined
    return {
      preserveReasoningAsText: options.preserveReasoningAsText,
      compressReasoningText: options.compressReasoningText,
      nativeReasoningEchoProvider: wantsNativeEcho ? this.name : undefined,
    }
  }

  /**
   * Structured outputs are honored only for the `openai` provider talking to
   * OpenAI's own endpoint with a model from the documented table. Subclasses
   * for other OpenAI-compatible providers, and any custom `baseURL` or
   * `OPENAI_BASE_URL`, report `false`: whether those servers accept
   * `json_schema` is not something OMA can know.
   */
  supportsNativeStructuredOutput(model: string): boolean {
    return this.name === 'openai' && this.#officialEndpoint && isOpenAIStructuredOutputModel(model)
  }

  /** `response_format` for this call, or `undefined` when none is sent. */
  #responseFormat(options: LLMChatOptions): Record<string, unknown> | undefined {
    const format = options.responseFormat
    if (format === undefined || !this.supportsNativeStructuredOutput(options.model)) return undefined
    return {
      response_format: {
        type: 'json_schema',
        json_schema: { name: format.name, schema: format.schema, strict: format.strict },
      },
    }
  }

  /**
   * Turn a refused request that carried a response format into
   * {@link StructuredOutputRejectedError}. Any 400 or 422 counts: an
   * unsupported schema, an unsupported model, and parameter conflicts all
   * arrive that way, and resending without the format costs one request at
   * worst.
   */
  async #send<T>(
    responseFormat: Record<string, unknown> | undefined,
    model: string,
    request: () => PromiseLike<T> | T,
  ): Promise<T> {
    try {
      return await request()
    } catch (error) {
      if (responseFormat !== undefined && isRequestRejection(error)) {
        throw new StructuredOutputRejectedError(this.name, model, error)
      }
      throw error
    }
  }

  /**
   * Build provider-specific request fields while preserving the caller's
   * `extraBody` as the final override layer.
   *
   * OpenAI-compatible subclasses can override this hook without duplicating
   * the shared chat and streaming request construction.
   */
  protected buildExtraBody(options: LLMChatOptions): Record<string, unknown> | undefined {
    return options.extraBody
  }

  /**
   * Build the SDK-typed reasoning effort. DeepSeek overrides this to opt into
   * its additional `max` value.
   */
  protected buildReasoningEffort(options: LLMChatOptions): ThinkingConfig['effort'] {
    return toOpenAISdkReasoningEffort(options.thinking?.effort)
  }

  // -------------------------------------------------------------------------
  // chat()
  // -------------------------------------------------------------------------

  /**
   * Send a synchronous (non-streaming) chat request and return the complete
   * {@link LLMResponse}.
   *
   * Throws an `OpenAI.APIError` on non-2xx responses. Callers should catch and
   * handle these (e.g. rate limits, context length exceeded).
   */
  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    assertValidMessages(messages)
    const openAIMessages = buildOpenAIMessageList(messages, options.systemPrompt, this.buildMessageOptions(options))
    const responseFormat = this.#responseFormat(options)

    const completion = await this.#send(responseFormat, options.model, () => this.#clientFor(options).chat.completions.create(
      {
        // Sampling params first so extraBody can override them. Structural
        // fields (model/messages/tools/stream) come after extraBody so users
        // cannot accidentally clobber them via extraBody.
        ...openAIMaxTokensParam(options.model, options.maxTokens),
        ...(openAIAcceptsSamplingParams(options.model) ? {
          temperature: options.temperature,
          top_p: options.topP,
          top_k: options.topK,
          min_p: options.minP,
        } : {}),
        frequency_penalty: options.frequencyPenalty,
        presence_penalty: options.presencePenalty,
        parallel_tool_calls: options.parallelToolCalls,
        reasoning_effort: this.buildReasoningEffort(options),
        ...this.buildExtraBody(options),
        model: options.model,
        messages: openAIMessages,
        tools: options.tools ? options.tools.map(toOpenAITool) : undefined,
        ...responseFormat,
        stream: false,
        // Cast covers `top_k` / `min_p` and arbitrary `extraBody` keys,
        // which local OpenAI-compatible servers (vLLM, llama-server) accept
        // but the upstream SDK type does not declare.
      } as ChatCompletionCreateParamsNonStreaming,
      {
        signal: options.abortSignal,
      },
    ))

    const toolNames = options.tools?.map(t => t.name)
    return fromOpenAICompletion(completion, toolNames, this.name)
  }

  // -------------------------------------------------------------------------
  // stream()
  // -------------------------------------------------------------------------

  /**
   * Send a streaming chat request and yield {@link StreamEvent}s incrementally.
   *
   * Sequence guarantees match {@link AnthropicAdapter.stream}:
   * - Zero or more `text` events
   * - Zero or more `reasoning` events
   * - Zero or more `tool_use` events (emitted once per tool call, after
   *   arguments have been fully assembled)
   * - Exactly one terminal event: `done` or `error`
   */
  async *stream(
    messages: LLMMessage[],
    options: LLMStreamOptions,
  ): AsyncIterable<StreamEvent> {
    assertValidMessages(messages)
    const openAIMessages = buildOpenAIMessageList(messages, options.systemPrompt, this.buildMessageOptions(options))
    const responseFormat = this.#responseFormat(options)

    // We request usage in the final chunk so we can include it in the `done` event.
    const streamResponse = await this.#send(responseFormat, options.model, () => this.#clientFor(options).chat.completions.create(
      {
        // See chat() above for the rationale behind this field ordering.
        ...openAIMaxTokensParam(options.model, options.maxTokens),
        ...(openAIAcceptsSamplingParams(options.model) ? {
          temperature: options.temperature,
          top_p: options.topP,
          top_k: options.topK,
          min_p: options.minP,
        } : {}),
        frequency_penalty: options.frequencyPenalty,
        presence_penalty: options.presencePenalty,
        parallel_tool_calls: options.parallelToolCalls,
        reasoning_effort: this.buildReasoningEffort(options),
        ...this.buildExtraBody(options),
        model: options.model,
        messages: openAIMessages,
        tools: options.tools ? options.tools.map(toOpenAITool) : undefined,
        ...responseFormat,
        stream: true,
        stream_options: { include_usage: true },
      } as ChatCompletionCreateParamsStreaming,
      {
        signal: options.abortSignal,
      },
    ))

    // Accumulate state across chunks.
    let completionId = ''
    let completionModel = ''
    let finalFinishReason: string = 'stop'
    let sawFinishReason = false
    let usage: TokenUsage = { input_tokens: 0, output_tokens: 0 }

    // tool_calls are streamed piecemeal; key = tool call index
    const toolCallBuffers = new Map<
      number,
      { id: string; name: string; argsJson: string }
    >()
    const resolveToolCallSlot = createToolCallSlotResolver()

    // Full text accumulator for the `done` response.
    let fullReasoning = ''
    let fullText = ''
    let fullRefusal = ''

    try {
      for await (const chunk of streamResponse) {
        completionId = chunk.id
        completionModel = chunk.model

        // Usage is only populated in the final chunk when stream_options.include_usage is set.
        if (chunk.usage !== null && chunk.usage !== undefined) {
          usage = fromOpenAIUsage(chunk.usage)
          callTransport(options)?.onUsage?.(usage)
        }

        const choice: ChatCompletionChunk.Choice | undefined = chunk.choices?.[0]
        if (choice === undefined) continue

        const delta = choice.delta

        // --- text delta ---
        if (delta.content !== null && delta.content !== undefined) {
          fullText += delta.content
          const textEvent: StreamEvent = { type: 'text', data: delta.content }
          yield textEvent
        }

        // --- refusal delta (structured-output / safety refusals; `content` stays null) ---
        const refusalDelta = (delta as { refusal?: string | null }).refusal
        if (typeof refusalDelta === 'string' && refusalDelta.length > 0) {
          fullRefusal += refusalDelta
          const refusalEvent: StreamEvent = { type: 'text', data: refusalDelta }
          yield refusalEvent
        }

        // --- reasoning delta ---
        const reasoningDelta = getOpenAIReasoningText(delta)
        if (reasoningDelta.length > 0) {
          fullReasoning += reasoningDelta
          const reasoningEvent: StreamEvent = { type: 'reasoning', data: reasoningDelta }
          yield reasoningEvent
        }

        // --- tool call delta ---
        for (const toolCallDelta of delta.tool_calls ?? []) {
          const idx = resolveToolCallSlot(toolCallDelta, toolCallBuffers.size)

          if (!toolCallBuffers.has(idx)) {
            toolCallBuffers.set(idx, {
              id: toolCallDelta.id ?? '',
              name: toolCallDelta.function?.name ?? '',
              argsJson: '',
            })
          }

          const buf = toolCallBuffers.get(idx)
          // buf is guaranteed to exist: we just set it above.
          if (buf !== undefined) {
            if (toolCallDelta.id) buf.id = toolCallDelta.id
            if (toolCallDelta.function?.name) buf.name = toolCallDelta.function.name
            if (toolCallDelta.function?.arguments) {
              buf.argsJson += toolCallDelta.function.arguments
              callTransport(options)?.onToolInput?.(toolCallDelta.function.arguments)
            }
          }
        }

        if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
          finalFinishReason = choice.finish_reason
          sawFinishReason = true
        }
      }

      // A dropped connection and an aborted call both end the SDK stream quietly.
      if (!sawFinishReason) {
        throw incompleteStreamError(
          'OpenAI stream ended without a finish_reason; the response is incomplete.',
          options.abortSignal,
        )
      }

      // Emit accumulated tool_use events after the stream ends.
      const finalToolUseBlocks: ToolUseBlock[] = []
      for (const buf of toolCallBuffers.values()) {
        let parsedInput: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(buf.argsJson)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedInput = parsed as Record<string, unknown>
          }
        } catch {
          const repaired = repairToolArgs(buf.argsJson)
          if (repaired) parsedInput = repaired
        }

        const toolUseBlock: ToolUseBlock = {
          type: 'tool_use',
          id: buf.id,
          name: buf.name,
          input: parsedInput,
        }
        finalToolUseBlocks.push(toolUseBlock)
        const toolUseEvent: StreamEvent = { type: 'tool_use', data: toolUseBlock }
        yield toolUseEvent
      }

      // Build the complete content array for the done response.
      const doneContent: ContentBlock[] = []
      if (fullReasoning.length > 0) {
        doneContent.push({ type: 'reasoning', text: fullReasoning, provenance: this.name })
      }
      if (fullText.length > 0) {
        const textBlock: TextBlock = { type: 'text', text: fullText }
        doneContent.push(textBlock)
      }
      // Mirror the non-streaming path: surface a refusal when there is no content.
      const refused = fullText.length === 0 && fullRefusal.length > 0
      if (refused) {
        doneContent.push({ type: 'text', text: fullRefusal })
      }
      doneContent.push(...finalToolUseBlocks)

      // Fallback: extract tool calls from text when streaming produced no
      // native tool_calls (same logic as fromOpenAICompletion).
      if (finalToolUseBlocks.length === 0 && fullText.length > 0 && options.tools) {
        const toolNames = options.tools.map(t => t.name)
        const extracted = extractToolCallsFromText(fullText, toolNames)
        if (extracted.length > 0) {
          doneContent.push(...extracted)
          for (const block of extracted) {
            yield { type: 'tool_use', data: block } satisfies StreamEvent
          }
        }
      }

      const hasToolUseBlocks = doneContent.some(b => b.type === 'tool_use')
      const resolvedStopReason = hasToolUseBlocks && finalFinishReason === 'stop'
        ? 'tool_use'
        : refused && !hasToolUseBlocks && finalFinishReason === 'stop'
          ? 'content_filter'
          : normalizeFinishReason(finalFinishReason)

      const finalResponse: LLMResponse = {
        id: completionId,
        content: doneContent,
        model: completionModel,
        stop_reason: resolvedStopReason,
        usage,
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
  VideoBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  LLMToolDef,
  StreamEvent,
}
