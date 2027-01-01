import type { ContentBlock, TextBlock } from '../types.js'

/** Use the same text for a live response and a final answer recovered from the journal. */
export function extractText(content: readonly ContentBlock[]): string {
  return content
    .filter((b): b is TextBlock => b.type === 'text')
    .map(b => b.text)
    .join('')
}
