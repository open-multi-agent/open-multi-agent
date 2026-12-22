/**
 * @fileoverview Releases thinking blocks whose history changed.
 *
 * Current Claude models sign each thinking block together with everything
 * before it, and reject a request that replays the block after a different
 * prefix (see `bindsThinkingToHistory`). A block whose prefix the framework
 * rewrote can no longer be echoed, so its signature is removed: adapters then
 * drop it, or send its text when `preserveReasoningAsText` is on, exactly as
 * they do for any other unsigned reasoning.
 */

import type { ContentBlock, LLMMessage, ReasoningBlock, TextBlock } from '../types.js'

/** One block that was replaced, with the block(s) it was derived from. */
export interface ReleasedBlock {
  readonly block: ContentBlock
  readonly sources: readonly ContentBlock[]
}

/** Stands in for a turn that held nothing but thinking, since providers reject an empty message. */
const EMPTY_TURN_TEXT = '[No visible response]'

function isSignedThinking(block: ContentBlock): block is ReasoningBlock {
  return block.type === 'reasoning'
    && (block.provenance === 'anthropic' || block.provenance === 'bedrock')
    && (block.signature !== undefined || block.redactedData !== undefined)
}

function sameContent(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

/**
 * First position at which `after` stops matching `before`, or `null` when they
 * are the same. Blocks are compared by content, so a custom strategy that
 * returns a deep copy has not changed anything.
 */
export function findRewrite(
  before: readonly LLMMessage[],
  after: readonly LLMMessage[],
): { readonly message: number; readonly block: number } | null {
  for (let m = 0; m < Math.max(before.length, after.length); m++) {
    const old = before[m]
    const current = after[m]
    if (old === undefined || current === undefined || old.role !== current.role) {
      return { message: m, block: 0 }
    }
    for (let b = 0; b < Math.max(old.content.length, current.content.length); b++) {
      if (!sameContent(old.content[b], current.content[b])) return { message: m, block: b }
    }
  }
  return null
}

/**
 * Remove the signature from every Claude thinking block at or after `from`.
 * Messages without one are returned by reference; inputs are never mutated.
 */
export function releaseThinking(
  messages: readonly LLMMessage[],
  from: { readonly message: number; readonly block: number } = { message: 0, block: 0 },
  released?: ReleasedBlock[],
): LLMMessage[] {
  return messages.map((message, m) => {
    if (m < from.message) return message
    const firstBlock = m === from.message ? from.block : 0
    let changed = false
    const content: ContentBlock[] = message.content.map((block, b) => {
      if (b < firstBlock || !isSignedThinking(block)) return block
      changed = true
      const { signature: _signature, redactedData: _redactedData, ...unsigned } = block
      released?.push({ block: unsigned, sources: [block] })
      return unsigned
    })
    if (!changed) return message
    if (!content.some((block) => block.type !== 'reasoning')) {
      const placeholder: TextBlock = { type: 'text', text: EMPTY_TURN_TEXT }
      released?.push({ block: placeholder, sources: message.content })
      content.push(placeholder)
    }
    return { ...message, content }
  })
}
