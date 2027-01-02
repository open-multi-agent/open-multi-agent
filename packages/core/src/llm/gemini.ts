/**
 * @fileoverview Google Gemini adapter implementing {@link LLMAdapter}.
 *
 * Built for `@google/genai` (the unified Google Gen AI SDK, v1.x), NOT the
 * legacy `@google/generative-ai` package.
 *
 * Converts between the framework's internal {@link ContentBlock} types and the
 * `@google/genai` SDK's wire format, handling tool definitions, system prompts,
 * and both batch and streaming response paths.
 *
 * API key resolution order:
 *   1. `apiKey` constructor argument
 *   2. `GEMINI_API_KEY` environment variable
 *   3. `GOOGLE_API_KEY` environment variable
 *
 * @example
 * ```ts
 * import { GeminiAdapter } from './gemini.js'
 *
 * const adapter = new GeminiAdapter()
 * const response = await adapter.chat(messages, {
 *   model: 'gemini-2.5-flash',
 *   maxTokens: 1024,
 * })
 * ```
 */

import {
  GoogleGenAI,
  FunctionCallingConfigMode,
  type Content,
  type FunctionDeclaration,
  type FunctionResponsePart,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type Part,
  type ThinkingConfig as GeminiThinkingConfig,
  type Tool as GeminiTool,
} from '@google/genai'

import type {
  ContentBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  LLMToolDef,
  ReasoningBlock,
  StreamEvent,
  ThinkingConfig,
  ToolUseBlock,
} from '../types.js'
import {
  reasoningBlockToInlineText,
  resolveReasoningOutboundMaxChars,
  type ReasoningOutboundOptions,
} from './reasoning-fallback.js'
import { incompleteStreamError, UnsupportedContentBlockError } from '../errors.js'
import { assertValidMessages } from './validate.js'
import { toolResultContentParts, toolResultText } from '../tool/result.js'
import { callUsage } from '../utils/usage.js'

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Map framework role names to Gemini role names.
 *
 * Gemini uses `"model"` instead of `"assistant"`.
 */
function toGeminiRole(role: 'user' | 'assistant'): string {
  return role === 'assistant' ? 'model' : 'user'
}

/**
 * Convert framework messages into Gemini's {@link Content}[] format.
 *
 * Key differences from Anthropic:
 * - Gemini uses `"model"` instead of `"assistant"`.
 * - `functionResponse` parts (tool results) must appear in `"user"` turns.
 * - `functionCall` parts appear in `"model"` turns.
 * - We build a name lookup map from tool_use blocks so tool_result blocks
 *   can resolve the function name required by Gemini's `functionResponse`.
 *
 * Reasoning handling: Gemini's `thoughtSignature` is a top-level field on
 * Part that accompanies a functionCall Part, identifying the signed thought
 * sequence that produced the call. We attach it to the outgoing Part
 * whenever the source {@link ToolUseBlock} carries a signature. Thought
 * summaries (incoming text Parts with `thought: true` surfaced as
 * {@link ReasoningBlock}) are echoed back natively only when they carry a
 * signature AND `provenance === 'gemini'` (Phase 1 contract). For unsigned
 * own-provenance blocks, foreign-provenance blocks, or Gemini 2.5 thought
 * summaries (which never carry signatures), the post-Phase-2 behaviour
 * depends on {@link AgentConfig.preserveReasoningAsText}: when opt-in is
 * set, the block falls back to inline `<thinking>` text via the shared
 * helper; when off, it drops silently (pre-Phase-2 default).
 *
 * Messages with nothing to send are left out: a model turn can come back with
 * no parts, or with only reasoning that is not echoed, and the API rejects a
 * request that contains empty `parts`.
 */
function toGeminiContents(
  messages: LLMMessage[],
  outboundOptions: ReasoningOutboundOptions | undefined,
): Content[] {
  // First pass: build id → name map for resolving tool results.
  const toolNameById = new Map<string, string>()
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block.type === 'tool_use') {
        toolNameById.set(block.id, block.name)
      }
    }
  }

  return messages.map((msg): Content => {
    const parts: Part[] = []
    for (const block of msg.content) {
      switch (block.type) {
        case 'reasoning': {
          // Native echo only when this is a Gemini-own block with signature
          // (matches the Phase-1 own-issued contract). Foreign-provenance or
          // unsigned reasoning falls back to plain `<thinking>` text when the
          // user opts in (see #223 Phase 2), or drops silently otherwise.
          const ownProvenance = block.provenance === 'gemini'
          if (ownProvenance && block.signature !== undefined) {
            const part: Part = {
              text: block.text,
              thought: true,
              thoughtSignature: block.signature,
            }
            parts.push(part)
            break
          }
          if (outboundOptions?.preserveReasoningAsText !== true) break
          const maxChars = resolveReasoningOutboundMaxChars(outboundOptions)
          const text = maxChars === undefined
            ? reasoningBlockToInlineText(block)
            : reasoningBlockToInlineText(block, { maxChars })
          if (text.length > 0) parts.push({ text })
          break
        }

        case 'text':
          parts.push({ text: block.text })
          break

        case 'tool_use': {
          const part: Part = {
            functionCall: {
              id: block.id,
              name: block.name,
              args: block.input,
            },
          }
          if (block.signature !== undefined) {
            // thoughtSignature is a top-level field on Part (NOT nested under
            // functionCall) — see Part schema in @google/genai. Required by
            // Gemini 3+ to maintain extended-thinking context across tool-use
            // turns.
            part.thoughtSignature = block.signature
          }
          parts.push(part)
          break
        }

        case 'tool_result': {
          const name = toolNameById.get(block.tool_use_id) ?? block.tool_use_id
          if (typeof block.content === 'string') {
            parts.push({
              functionResponse: {
                id: block.tool_use_id,
                name,
                response: {
                  content: block.content,
                  isError: block.is_error ?? false,
                },
              },
            })
            break
          }

          const responseParts: FunctionResponsePart[] = []
          for (const part of toolResultContentParts(block.content)) {
            if (part.type === 'text') continue
            if (part.source.type === 'base64') {
              responseParts.push({
                inlineData: {
                  mimeType: part.source.media_type,
                  data: part.source.data,
                  ...(part.type === 'file' ? { displayName: part.filename } : {}),
                },
              })
            } else {
              responseParts.push({
                fileData: {
                  mimeType: part.source.media_type,
                  fileUri: part.source.url,
                  ...(part.type === 'file' ? { displayName: part.filename } : {}),
                },
              })
            }
          }
          const text = toolResultText(block.content)
          parts.push({
            functionResponse: {
              id: block.tool_use_id,
              name,
              response: {
                content: text || `[${responseParts.length} tool-result attachment(s)]`,
                isError: block.is_error ?? false,
              },
              ...(responseParts.length > 0 ? { parts: responseParts } : {}),
            },
          })
          break
        }

        case 'image':
          parts.push({
            inlineData: {
              mimeType: block.source.media_type,
              data: block.source.data,
            },
          })
          break

        case 'video':
          throw new UnsupportedContentBlockError(
            'Google Gemini',
            'video',
            'OMA does not map video for this adapter yet',
          )

        default: {
          const _exhaustive: never = block
          throw new Error(`Unhandled content block type: ${JSON.stringify(_exhaustive)}`)
        }
      }
    }

    return { role: toGeminiRole(msg.role), parts }
  }).filter(content => content.parts !== undefined && content.parts.length > 0)
}

/**
 * Convert framework {@link LLMToolDef}s into a Gemini `tools` config array.
 *
 * In `@google/genai`, function declarations use `parametersJsonSchema` (not
 * `parameters` or `input_schema`). All declarations are grouped under a single
 * tool entry.
 */
function toGeminiTools(tools: readonly LLMToolDef[]): GeminiTool[] {
  const functionDeclarations: FunctionDeclaration[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parametersJsonSchema: t.inputSchema as Record<string, unknown>,
  }))
  return [{ functionDeclarations }]
}

/**
 * Convert the framework's {@link ThinkingConfig} into Gemini's
 * `thinkingConfig`. Returns `undefined` when the caller hasn't opted in,
 * leaving the field absent so server defaults apply.
 *
 * `includeThoughts` defaults on when extended thinking is enabled — the
 * thought-summary stream is the only way for callers to surface model
 * reasoning, and the cost of the metadata is negligible. `thinkingBudget`
 * is forwarded only when the caller specifies one (Gemini accepts -1 to
 * mean "dynamic").
 */
function toGeminiThinkingConfig(
  thinking: ThinkingConfig | undefined,
): GeminiThinkingConfig | undefined {
  if (thinking === undefined || !thinking.enabled) return undefined
  const config: GeminiThinkingConfig = { includeThoughts: true }
  if (thinking.budgetTokens !== undefined) {
    config.thinkingBudget = thinking.budgetTokens
  }
  return config
}

/**
 * Build the {@link GenerateContentConfig} shared by chat() and stream().
 *
 * `topK` is forwarded. Earlier Gemini models accept it. Gemini 3.6 and
 * later ignore a custom value rather than rejecting the request.
 * `frequencyPenalty` and `presencePenalty` stay off the request: the
 * Gemini API returns 400 ("Penalty is not enabled") for those fields on
 * Gemini 2.5 and on Gemini 3.x Flash, so a shared agent config must not
 * start failing here.
 */
function buildConfig(
  options: LLMChatOptions | LLMStreamOptions,
): GenerateContentConfig {
  return {
    // Sampling params and thinkingConfig first so extraBody can override them
    // (e.g. provider-native thinkingLevel). Structural fields
    // (systemInstruction/tools/toolConfig/abortSignal) come after extraBody so
    // users cannot accidentally clobber them via extraBody.
    maxOutputTokens: options.maxTokens ?? 4096,
    temperature: options.temperature,
    topP: options.topP,
    topK: options.topK,
    thinkingConfig: toGeminiThinkingConfig(options.thinking),
    ...options.extraBody,
    systemInstruction: options.systemPrompt,
    tools: options.tools ? toGeminiTools(options.tools) : undefined,
    toolConfig: options.tools
      ? { functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } }
      : undefined,
    abortSignal: options.abortSignal,
  }
}

/**
 * Generate a stable pseudo-random ID string for tool use blocks.
 *
 * Gemini may not always return call IDs (especially in streaming), so we
 * fabricate them when absent to satisfy the framework's {@link ToolUseBlock}
 * contract.
 */
function generateId(): string {
  return `gemini-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/**
 * Extract the function call ID from a Gemini part, or generate one.
 *
 * The `id` field exists in newer API versions but may be absent in older
 * responses, so we cast conservatively and fall back to a generated ID.
 */
function getFunctionCallId(part: Part): string {
  return (part.functionCall as { id?: string } | undefined)?.id ?? generateId()
}

/**
 * Extract `thoughtSignature` from a Gemini Part.
 *
 * Gemini puts thoughtSignature as a top-level field on Part (NOT nested
 * under functionCall, despite some early docs implying otherwise — see
 * the Part schema in @google/genai). Gemini 3+ rejects subsequent turns
 * when the signature isn't echoed back unchanged on the corresponding
 * functionCall part.
 */
function getThoughtSignature(part: Part): string | undefined {
  return part.thoughtSignature
}

/**
 * Convert a single Gemini {@link Part} into zero or one framework
 * {@link ContentBlock}s. Returns `null` for parts we don't model so the
 * caller can skip them without inflating the content array.
 *
 * Recognised inputs:
 * - text part with `thought: true` → {@link ReasoningBlock} (thought summary,
 *   carries `thoughtSignature` on Gemini 3 if present)
 * - regular text part            → {@link TextBlock}
 * - functionCall part            → {@link ToolUseBlock} (with optional signature)
 */
function fromGeminiPart(part: Part): ContentBlock | null {
  if (part.functionCall !== undefined) {
    const block: ToolUseBlock = {
      type: 'tool_use',
      id: getFunctionCallId(part),
      name: part.functionCall.name ?? '',
      input: (part.functionCall.args ?? {}) as Record<string, unknown>,
    }
    const signature = getThoughtSignature(part)
    if (signature !== undefined) {
      return { ...block, signature }
    }
    return block
  }
  if (part.text !== undefined && part.text !== '') {
    if ((part as { thought?: boolean }).thought === true) {
      const reasoning: ReasoningBlock = {
        type: 'reasoning',
        text: part.text,
        provenance: 'gemini',
      }
      // Gemini 3 may attach thoughtSignature to thought-summary parts too.
      // Preserve it on the framework block so the next turn can echo it
      // back — see toGeminiContents reasoning case for the round-trip.
      const signature = getThoughtSignature(part)
      if (signature !== undefined) {
        return { ...reasoning, signature }
      }
      return reasoning
    }
    return { type: 'text', text: part.text }
  }
  // inlineData echoes and other part types are silently ignored.
  return null
}

/**
 * Gemini finish reasons that mean the response was withheld by a safety or
 * content policy. Mapped to `content_filter`, matching the OpenAI-family adapters.
 */
const GEMINI_CONTENT_FILTER_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
])

/**
 * True when Gemini rejected the prompt itself (`promptFeedback.blockReason`).
 * Such responses carry no candidates, so there is no `finishReason` to inspect.
 */
function isPromptBlocked(response: GenerateContentResponse): boolean {
  const reason = response.promptFeedback?.blockReason as string | undefined
  return reason !== undefined && reason !== 'BLOCK_REASON_UNSPECIFIED'
}

/**
 * Convert a Gemini {@link GenerateContentResponse} into a framework
 * {@link LLMResponse}.
 */
function fromGeminiResponse(
  response: GenerateContentResponse,
  id: string,
  model: string,
): LLMResponse {
  const candidate = response.candidates?.[0]
  const content: ContentBlock[] = []

  for (const part of candidate?.content?.parts ?? []) {
    const block = fromGeminiPart(part)
    if (block !== null) content.push(block)
  }

  // Map Gemini finish reasons to framework stop_reason vocabulary.
  const finishReason = candidate?.finishReason as string | undefined
  // A blocked prompt carries no candidate; anything else without a
  // finishReason is an incomplete response, not an empty end_turn.
  if (finishReason === undefined && !isPromptBlocked(response)) {
    throw new Error('Gemini response has no finishReason; the response is incomplete.')
  }
  let stop_reason: LLMResponse['stop_reason'] = 'end_turn'
  if (finishReason === 'MAX_TOKENS') {
    stop_reason = 'max_tokens'
  } else if (
    (finishReason !== undefined && GEMINI_CONTENT_FILTER_REASONS.has(finishReason)) ||
    isPromptBlocked(response)
  ) {
    stop_reason = 'content_filter'
  } else if (content.some((b) => b.type === 'tool_use')) {
    // Gemini may report STOP even when it returned function calls.
    stop_reason = 'tool_use'
  }

  const usage = response.usageMetadata
  return {
    id,
    content,
    model,
    stop_reason,
    usage: callUsage(
      // Tool-use prompt tokens (e.g. built-in Google Search / URL context) are
      // billed as input but reported apart from promptTokenCount.
      (usage?.promptTokenCount ?? 0) + (usage?.toolUsePromptTokenCount ?? 0),
      // Thinking tokens are billed as output but reported apart from candidates.
      (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
      usage?.cachedContentTokenCount,
    ),
  }
}

// ---------------------------------------------------------------------------
// Adapter implementation
// ---------------------------------------------------------------------------

/**
 * LLM adapter backed by the Google Gemini API via `@google/genai`.
 *
 * Thread-safe — a single instance may be shared across concurrent agent runs.
 * The underlying SDK client is stateless across requests.
 */
export class GeminiAdapter implements LLMAdapter {
  readonly name = 'gemini'

  readonly capabilities = {
    echoesReasoning: 'own-issued' as const,
  }

  readonly #client: GoogleGenAI

  constructor(apiKey?: string, baseURL?: string) {
    this.#client = new GoogleGenAI({
      apiKey: apiKey ?? process.env['GEMINI_API_KEY'] ?? process.env['GOOGLE_API_KEY'],
      ...(baseURL ? { httpOptions: { baseUrl: baseURL } } : {}),
    })
  }

  // -------------------------------------------------------------------------
  // chat()
  // -------------------------------------------------------------------------

  /**
   * Send a synchronous (non-streaming) chat request and return the complete
   * {@link LLMResponse}.
   *
   * Uses `ai.models.generateContent()` with the full conversation as `contents`,
   * which is the idiomatic pattern for `@google/genai`.
   */
  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    assertValidMessages(messages)
    const id = generateId()
    const contents = toGeminiContents(messages, options)

    const response = await this.#client.models.generateContent({
      model: options.model,
      contents,
      config: buildConfig(options),
    })

    return fromGeminiResponse(response, id, options.model)
  }

  // -------------------------------------------------------------------------
  // stream()
  // -------------------------------------------------------------------------

  /**
   * Send a streaming chat request and yield {@link StreamEvent}s as they
   * arrive from the API.
   *
   * Uses `ai.models.generateContentStream()` which returns an
   * `AsyncGenerator<GenerateContentResponse>`. Each yielded chunk has the same
   * shape as a full response but contains only the delta for that chunk.
   *
   * Because `@google/genai` doesn't expose a `finalMessage()` helper like the
   * Anthropic SDK, we accumulate content and token counts as we stream so that
   * the terminal `done` event carries a complete and accurate {@link LLMResponse}.
   *
   * Sequence guarantees (matching the Anthropic adapter):
   * - Zero or more `text` events with incremental deltas
   * - Zero or more `tool_use` events (one per call; Gemini doesn't stream args)
   * - Exactly one terminal event: `done` or `error`
   */
  async *stream(
    messages: LLMMessage[],
    options: LLMStreamOptions,
  ): AsyncIterable<StreamEvent> {
    assertValidMessages(messages)
    const id = generateId()
    const contents = toGeminiContents(messages, options)

    try {
      const streamResponse = await this.#client.models.generateContentStream({
        model: options.model,
        contents,
        config: buildConfig(options),
      })

      // Accumulators for building the done payload.
      const accumulatedContent: ContentBlock[] = []
      let inputTokens = 0
      let toolUsePromptTokens = 0
      let outputTokens = 0
      let thoughtsTokens = 0
      let cachedTokens: number | undefined
      let lastFinishReason: string | undefined
      let promptBlocked = false

      for await (const chunk of streamResponse) {
        const candidate = chunk.candidates?.[0]

        // Accumulate token counts — the API emits these on the final chunk.
        if (chunk.usageMetadata) {
          inputTokens = chunk.usageMetadata.promptTokenCount ?? inputTokens
          toolUsePromptTokens = chunk.usageMetadata.toolUsePromptTokenCount ?? toolUsePromptTokens
          outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens
          thoughtsTokens = chunk.usageMetadata.thoughtsTokenCount ?? thoughtsTokens
          cachedTokens = chunk.usageMetadata.cachedContentTokenCount ?? cachedTokens
        }
        if (isPromptBlocked(chunk)) promptBlocked = true
        if (candidate?.finishReason) {
          lastFinishReason = candidate.finishReason as string
        }

        for (const part of candidate?.content?.parts ?? []) {
          const block = fromGeminiPart(part)
          if (block === null) continue
          const prev = accumulatedContent[accumulatedContent.length - 1]
          if (block.type === 'text' && prev?.type === 'text') {
            accumulatedContent[accumulatedContent.length - 1] = {
              type: 'text',
              text: prev.text + block.text,
            }
          } else if (
            block.type === 'reasoning' &&
            prev?.type === 'reasoning' &&
            prev.provenance === block.provenance &&
            prev.signature === undefined &&
            block.signature === undefined
          ) {
            // A thoughtSignature is only valid for the part it was issued on, so
            // signed parts are never merged.
            accumulatedContent[accumulatedContent.length - 1] = {
              ...prev,
              text: prev.text + block.text,
            }
          } else {
            accumulatedContent.push(block)
          }
          switch (block.type) {
            case 'text':
              yield { type: 'text', data: block.text } satisfies StreamEvent
              break
            case 'reasoning':
              // Thought summary delta — surface as a reasoning event so
              // observers can stream model thinking the same way they do
              // for Anthropic's `thinking_delta`.
              yield { type: 'reasoning', data: block.text } satisfies StreamEvent
              break
            case 'tool_use':
              yield { type: 'tool_use', data: block } satisfies StreamEvent
              break
            // No other block types come back from Gemini parts.
          }
        }
      }

      // A blocked prompt carries no candidate, so it has no finishReason.
      if (lastFinishReason === undefined && !promptBlocked) {
        throw incompleteStreamError(
          'Gemini stream ended without a finishReason; the response is incomplete.',
          options.abortSignal,
        )
      }

      // Determine stop_reason from the accumulated response.
      const hasToolUse = accumulatedContent.some((b) => b.type === 'tool_use')
      let stop_reason: LLMResponse['stop_reason'] = 'end_turn'
      if (lastFinishReason === 'MAX_TOKENS') {
        stop_reason = 'max_tokens'
      } else if (
        (lastFinishReason !== undefined && GEMINI_CONTENT_FILTER_REASONS.has(lastFinishReason)) ||
        promptBlocked
      ) {
        stop_reason = 'content_filter'
      } else if (hasToolUse) {
        stop_reason = 'tool_use'
      }

      const finalResponse: LLMResponse = {
        id,
        content: accumulatedContent,
        model: options.model,
        stop_reason,
        usage: callUsage(
          inputTokens + toolUsePromptTokens,
          outputTokens + thoughtsTokens,
          cachedTokens,
        ),
      }

      yield { type: 'done', data: finalResponse } satisfies StreamEvent
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      yield { type: 'error', data: error } satisfies StreamEvent
    }
  }
}
