/**
 * @fileoverview Shortens a conversation that goes on from the result, for as long
 * as it lasts.
 *
 * The loop does this when it has `RunOptions.loopHooks`. Without them a run only
 * shortens what it sends, and the history belongs to its caller. With them the
 * shortened history is the one that is kept, so nothing may stay in it for good:
 * each summary takes in the one before it, and the first user message is like any
 * other. What does stay is what the model is still working on. Only a conversation
 * that is all about its first message keeps that, see `LoopHooks.keepFirstMessage`.
 *
 * A summary is a model call of its own. There is one only for enough text to be
 * worth it, even when the conversation stays over its limit without, and the request
 * for it is no longer than the limit allows either.
 */

import { truncateToolOutput } from '../tool/executor.js'
import { stripToolResultMedia, toolResultHasMedia } from '../tool/result.js'
import type {
  ContentBlock,
  InFlightTaskCheckpoint,
  LLMChatOptions,
  LLMMessage,
  TextBlock,
} from '../types.js'
import { estimateTokens } from '../utils/tokens.js'

// ---------------------------------------------------------------------------
// Shared with runs that keep their caller's history
// ---------------------------------------------------------------------------

/** What a request for a summary begins with. */
export const SUMMARY_PROMPT = [
  'Summarize the following conversation history for an LLM.',
  '- Preserve user goals, constraints, and decisions.',
  '- Keep key tool outputs and unresolved questions.',
  '- Use concise bullets.',
  '- Do not fabricate details.',
].join('\n')

/**
 * Boundaries (`startIndex` inclusive, `endIndex` exclusive) of a single
 * atomic conversation turn within a flat message array.
 */
interface Turn {
  startIndex: number
  endIndex: number
}

/**
 * Group a flat message array into atomic turns so context-management
 * strategies can split on safe boundaries.
 *
 * A turn is one of:
 *   - a single user / assistant text message, or
 *   - an assistant message containing one or more `tool_use` blocks plus the
 *     immediately following user messages that contain only the matching
 *     `tool_result` blocks (kept together so the call and its results can
 *     never be dropped apart).
 *
 * Splitting on turn boundaries — instead of slicing by raw message count —
 * prevents orphaned `tool_use_id` references that the Anthropic and OpenAI
 * APIs reject. Modelled on `groupIntoTurns` from the context-chef library.
 */
export function groupIntoTurns(messages: LLMMessage[]): Turn[] {
  const turns: Turn[] = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]!
    const hasToolUse =
      msg.role === 'assistant' && msg.content.some(b => b.type === 'tool_use')
    if (hasToolUse) {
      const start = i
      const toolUseIds = new Set(msg.content
        .filter(b => b.type === 'tool_use')
        .map(b => b.id))
      i++
      // Absorb the matching tool_result user message, when present.
      if (
        i < messages.length
        && messages[i]!.role === 'user'
        && messages[i]!.content.some(b => b.type === 'tool_result')
      ) {
        i++
        // Caller-owned histories may deliver results for one assistant turn
        // in separate user messages. Keep the remaining matching results
        // atomic with that turn, but stop before ordinary user input.
        while (
          i < messages.length
          && messages[i]!.role === 'user'
          && messages[i]!.content.length > 0
          && messages[i]!.content.every(b =>
            b.type === 'tool_result' && toolUseIds.has(b.tool_use_id))
        ) {
          i++
        }
      }
      turns.push({ startIndex: start, endIndex: i })
    } else {
      turns.push({ startIndex: i, endIndex: i + 1 })
      i++
    }
  }
  return turns
}

/**
 * Replace media blocks with text placeholders so binary attachment data
 * never leaks into the summarisation prompt.
 *
 * `summarizeMessages` flattens old turns via `JSON.stringify(message)` and
 * inlines the result into a text user-message it ships to the summary model.
 * For an `ImageBlock` or `VideoBlock`, that serialisation includes the full
 * base64 payload — a 1MB attachment would balloon the "compression" call by
 * ~250k tokens, defeating its purpose and risking context-limit rejection. An
 * inline video is larger still.
 *
 * The placeholder still tells the summariser that media was present at this
 * turn, so the produced summary can reference it. Modelled on chef Janitor's
 * `stripAttachmentsForCompression`.
 */
export function stripMediaBlocksForSummary(messages: LLMMessage[]): LLMMessage[] {
  return messages.map((msg) => {
    if (!msg.content.some(b =>
      b.type === 'image' || b.type === 'video' || (b.type === 'tool_result' && toolResultHasMedia(b.content)))) return msg
    const newContent: ContentBlock[] = msg.content.map((block) => {
      if (block.type === 'image') {
        return { type: 'text', text: `[image: ${block.source.media_type}]` } satisfies TextBlock
      }
      if (block.type === 'video') {
        return { type: 'text', text: `[video: ${block.source.media_type}]` } satisfies TextBlock
      }
      if (block.type === 'tool_result' && toolResultHasMedia(block.content)) {
        return { ...block, content: stripToolResultMedia(block.content) }
      }
      return block
    })
    return { role: msg.role, content: newContent }
  })
}

// ---------------------------------------------------------------------------
// A summary
// ---------------------------------------------------------------------------

/** A request for a summary may be this long under any limit. Splitting less only costs more. */
const MIN_REQUEST_TOKENS = 2_000
/** A conversation is treated as having room for this much under any limit. */
const MIN_ROOM_TOKENS = 1_000
/** What adapters that need an output limit use when the agent sets none. */
const DEFAULT_OUTPUT_TOKENS = 4_096
/** About what a picture takes. The usual estimate hardly counts one. */
const PICTURE_TOKENS = 1_000

/** What a summary begins with, and by which the next one finds it. */
const SUMMARY_OPENING = '[Conversation summary]\n'
/** The same for the notice in place of turns that were dropped. */
const WINDOW_OPENING = '[Earlier conversation history truncated'

export interface SummaryPlan {
  /** What to ask the model. */
  readonly request: LLMMessage[]
  /** The blocks its answer is made from. */
  readonly sources: readonly ContentBlock[]
  /** The history with that answer in their place. */
  apply(answer: string): SummarizedHistory
}

export interface SummarizedHistory {
  readonly messages: LLMMessage[]
  /** The one block that is new in it. */
  readonly block: TextBlock
  /** What the summary says. */
  readonly text: string
  /** How many messages went into it, apart from an earlier summary. */
  readonly replaced: number
  /**
   * What the provider's last count comes to now, as a checkpoint keeps it. It is
   * of all messages but the last, because new words may still join that one.
   */
  readonly lastRequest: NonNullable<InFlightTaskCheckpoint['lastRequest']>
}

/**
 * Plan the next summary of `messages`, or nothing when they fit into `maxTokens`
 * or a summary would not help enough. What it leaves may need another one.
 *
 * The room a conversation has is counted in eighths. The last turns keep up to four
 * of them, what the user has said and the model is still working on up to one, and
 * the summary up to one. Since none is made of less than three, each one leaves the
 * conversation shorter.
 *
 * `counted` says what the provider made of the last request: how many of the
 * messages it held, and the tokens beyond the estimate of them, see
 * `tokenEstimateShortfall`. `options` are those of the request to make room for.
 * With `keepFirst` the first message takes up room like the system prompt does.
 */
export function planSummary(
  messages: LLMMessage[],
  maxTokens: number,
  counted: { readonly messages: number; readonly shortfall: number } | undefined,
  options: LLMChatOptions,
  keepFirst = false,
): SummaryPlan | undefined {
  // An exchange and the words after it, which is nothing to look back on yet.
  if (messages.length < 4) return undefined
  const seen = messages.slice(0, counted?.messages ?? 0)
  const before = counted !== undefined
    // Some servers leave out what they had cached. Nothing takes less than half of its size.
    ? Math.max(estimateTokens(seen) + counted.shortfall, sizeOf(seen) / 2)
    : tokensIn(JSON.stringify([options.systemPrompt, options.tools]))
  const total = before + sizeOf(messages.slice(seen.length))
  if (!(total > maxTokens)) return undefined
  const [kept, conversation] = splitFirst(messages, keepFirst)
  // What the messages do not explain: the system prompt and the tools.
  const fixed = Math.max(total - sizeOf(messages), 0)
  const room = maxTokens - fixed - sizeOf([kept])
  // Many tools can leave hardly any room, or none. This keeps summaries rare then.
  const eighth = Math.max(room, maxTokens * 0.4, MIN_ROOM_TOKENS) / 8

  const [earlier, history] = splitOff(SUMMARY_OPENING, conversation)
  const turns = turnsOf(history)
  const sizes = turns.map(sizeOf)
  // The last turn stays in any case, because the model has yet to answer it.
  let end = turns.length - 1
  for (let staying = sizes[end]!; end > 0; end--) {
    staying += sizes[end - 1]!
    if (staying > room / 2) break
  }

  // A first message that stays is not part of it, so that is no reason to read less.
  const requestTokens = Math.max(maxTokens - fixed, MIN_REQUEST_TOKENS)
  // Only one from under a much higher limit takes more than half of that.
  const said = earlier && cut(earlier.text.slice(SUMMARY_OPENING.length).trimEnd(), requestTokens / 2)
  const prompt = [
    SUMMARY_PROMPT,
    '- Write in the language of the conversation, and leave names and numbers as they are.',
    // The agent's output limit holds for a summary too, and would cut off its end.
    `- Stay under ${Math.floor(Math.min(eighth, options.maxTokens ?? DEFAULT_OUTPUT_TOKENS))} tokens.`,
    ...(said !== undefined ? ['- This summary replaces the earlier one. Keep what still matters of it.'] : []),
    ...(kept.content.length > 0 ? [
      '- The first message stays as it is. Go by it in what you keep, and do not repeat it.',
      '', 'First message:', transcript([kept], Math.min(eighth, requestTokens / 4)),
    ] : []),
    ...(said !== undefined ? ['', 'Earlier summary:', said] : []),
    '', 'Conversation:', '',
  ].join('\n')

  const space = requestTokens - tokensIn(prompt)
  const old: LLMMessage[] = []
  // Such an earlier summary has more than its share, and that has to go as well.
  let size = Math.max(tokensIn(earlier?.text ?? '') - eighth, 0)
  for (let i = 0; i < end; i++) {
    // The rest is for the next summary, if there is enough for this one without.
    if (size + sizes[i]! > space && size >= 3 * eighth) break
    size += sizes[i]!
    old.push(...turns[i]!)
  }
  if (size < 3 * eighth) return undefined

  const rest = history.slice(old.length)
  const words = wordsAtHand(old, rest)
  // The longest go first: what to do with a picture or a contract is mostly said in a few words.
  while (sizeOf([{ role: 'user', content: words }]) > eighth) {
    const all = words.map((word) => sizeOf([{ role: 'user', content: [word] }]))
    words.splice(all.indexOf(Math.max(...all)), 1)
  }
  if (words.length > 0) rest.unshift({ role: 'user', content: words })

  return {
    request: [{ role: 'user', content: [{ type: 'text', text: prompt + transcript(old, space) }] }],
    sources: [...(earlier !== undefined ? [earlier] : []), ...old.flatMap(({ content }) => content)],
    apply(answer) {
      // A model that says nothing must not make the conversation forget everything.
      const text = cut(answer.trim() || [said, transcript(old, eighth)].join('\n').trim(), eighth)
      const block: TextBlock = { type: 'text', text: `${SUMMARY_OPENING}${text}\n\n` }
      const left = putBack(kept, openWith(block, rest))
      const settled = left.slice(0, -1)
      return {
        messages: left,
        block,
        text,
        replaced: old.length,
        lastRequest: { inputTokens: Math.ceil(fixed + sizeOf(settled)), messageCount: settled.length },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// A window
// ---------------------------------------------------------------------------

/**
 * Drop all but the last turns of `messages`, which together have at least
 * `maxTurns * 2` of them, and what the user has said and the model is still working
 * on. With `keepFirst` the first message stays too, and does not count. Nothing when
 * there is nothing else.
 */
export function slideWindow(messages: LLMMessage[], maxTurns: number, keepFirst = false): {
  readonly messages: LLMMessage[]
  readonly notice: TextBlock
  readonly dropped: readonly ContentBlock[]
  readonly droppedTurns: number
} | undefined {
  if (!(maxTurns > 0)) return undefined
  const [kept, conversation] = splitFirst(messages, keepFirst)
  const [, history] = splitOff(WINDOW_OPENING, conversation)
  const turns = turnsOf(history)
  let start = turns.length
  for (let count = 0; start > 0 && count < maxTurns * 2;) count += turns[--start]!.length

  const old = turns.slice(0, start)
  const rest = turns.slice(start).flat()
  const words = wordsAtHand(old.flat(), rest)
  const dropped = old
    .map((turn) => turn.flatMap(({ content }) => content).filter((block) => !words.includes(block)))
    .filter((blocks) => blocks.length > 0)
  if (dropped.length === 0) return undefined
  const notice: TextBlock = {
    type: 'text', text: `${WINDOW_OPENING} — ${dropped.length} turn(s) removed]\n\n`,
  }
  return {
    messages: putBack(kept, openWith(notice, words.length > 0 ? [{ role: 'user', content: words }, ...rest] : rest)),
    notice,
    dropped: dropped.flat(),
    droppedTurns: dropped.length,
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** True for a message the user wrote, rather than one that returns the results of tools. */
function isWords({ role, content }: LLMMessage): boolean {
  return role === 'user' && !content.some(({ type }) => type === 'tool_result')
}

/**
 * What the user has said in `old` and the model is still working on in `rest`:
 * everything since its last answer, including what was put in beside tool results.
 */
function wordsAtHand(old: LLMMessage[], rest: LLMMessage[]): ContentBlock[] {
  if (rest.some(isWords)) return []
  const first = Math.max(old.map(isWords).lastIndexOf(true), 0)
  return old.slice(first).flatMap(({ role, content }) =>
    role === 'user' ? content.filter(({ type }) => type !== 'tool_result') : [])
}

/** `messages` with `block` in front, in a user message, as not every provider takes another as the first. */
function openWith(block: TextBlock, messages: LLMMessage[]): LLMMessage[] {
  const [first, ...rest] = messages
  return first?.role === 'user'
    ? [{ role: 'user', content: [block, ...first.content] }, ...rest]
    : [{ role: 'user', content: [block] }, ...messages]
}

/** What {@link openWith} once put in front of `messages`, if it did, and the rest of them. */
function splitOff(opening: string, messages: LLMMessage[]): [block: TextBlock | undefined, rest: LLMMessage[]] {
  const [first, ...rest] = messages
  const [block, ...others] = first?.content ?? []
  if (block?.type !== 'text' || !block.text.startsWith(opening)) return [undefined, messages]
  return [block, others.length > 0 ? [{ role: first!.role, content: others }, ...rest] : rest]
}

/**
 * The first message, if it is to stay, and the conversation after it. What
 * {@link putBack} once put behind it in the same message belongs to that.
 */
function splitFirst(messages: LLMMessage[], keep: boolean): [kept: LLMMessage, conversation: LLMMessage[]] {
  const [first, ...rest] = messages
  if (!keep || first?.role !== 'user') return [{ role: 'user', content: [] }, messages]
  const { content } = first
  const end = content.findIndex((block, i) => i > 0 && block.type === 'text'
    && (block.text.startsWith(SUMMARY_OPENING) || block.text.startsWith(WINDOW_OPENING)))
  return end < 0 ? [first, rest]
    : [{ role: 'user', content: content.slice(0, end) }, [{ role: 'user', content: content.slice(end) }, ...rest]]
}

/** `messages`, which {@link openWith} has made, with what stays in front. */
function putBack(kept: LLMMessage, messages: LLMMessage[]): LLMMessage[] {
  const [first, ...rest] = messages
  return [{ role: 'user', content: [...kept.content, ...first!.content] }, ...rest]
}

function turnsOf(messages: LLMMessage[]): LLMMessage[][] {
  return groupIntoTurns(messages).map(({ startIndex, endIndex }) => messages.slice(startIndex, endIndex))
}

/** Messages as a summary gets to read them. */
function shown(messages: LLMMessage[]): LLMMessage[] {
  return stripMediaBlocksForSummary(messages)
    .map(({ role, content }) => ({ role, content: content.filter(({ type }) => type !== 'reasoning') }))
    .filter(({ content }) => content.length > 0)
}

/** A line of JSON per message. When it does not fit into `maxTokens`, long strings lose their middle. */
function transcript(messages: LLMMessage[], maxTokens: number): string {
  for (let longest = maxTokens; ; longest *= 0.75) {
    const text = shown(messages).map((message) => JSON.stringify(message, (_key, value: unknown) =>
      typeof value === 'string' ? cut(value, longest) : value)).join('\n')
    if (tokensIn(text) <= maxTokens) return text
    // Too long because of many short strings.
    if (longest < 25) return cut(text, maxTokens)
  }
}

/** `text`, or its beginning and end, without halves of a character, which providers refuse. */
function cut(text: string, maxTokens: number): string {
  const tokens = tokensIn(text)
  return tokens <= maxTokens
    ? text
    : truncateToolOutput(text, Math.floor(text.length * maxTokens / tokens)).replace(/\p{Surrogate}/gu, '')
}

/**
 * Estimated tokens: as many as the messages take when written down, or as the usual
 * estimate says when the bytes of media make that more. What neither can see is
 * added, which is pictures, and thinking that is there only as its signature.
 */
function sizeOf(messages: LLMMessage[]): number {
  let size = 0
  for (const message of messages) {
    const written = tokensIn(shown([message]).map((visible) => JSON.stringify(visible)).join())
    size += Math.max(written, estimateTokens([message]))
    for (const block of message.content) {
      if (block.type === 'reasoning') {
        size += ((block.signature?.length ?? 0) + (block.redactedData?.length ?? 0)) / 4
      }
      const parts = block.type === 'tool_result' && typeof block.content !== 'string' ? block.content : [block]
      size += parts.filter(({ type }) => type === 'image' || type === 'video').length * PICTURE_TOKENS
    }
  }
  return size
}

/** Estimated tokens: one for each Chinese, Japanese, or Korean character, and one for four others. */
function tokensIn(text: string): number {
  let wide = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 0x2e80) wide++
  return (text.length + 3 * wide) / 4
}
