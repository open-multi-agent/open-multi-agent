/**
 * What is at the two ends of a session: a model that says its answer piece by
 * piece, whenever the test wants the next one, and a window that shows what it
 * is told. Nothing here may import Vitest, like in `session-kit.ts`.
 */

import type { Entry, Session, SessionEvent } from '../../src/session/types.js'
import type { LLMAdapter, LLMMessage, TokenUsage } from '../../src/types.js'

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

/** How an answer ends. Its text is what has been said by then. */
export interface End {
  readonly calls?: ReadonlyArray<readonly [name: string, input?: Record<string, unknown>]>
  readonly stop?: string
  readonly usage?: TokenUsage
}

/** Says what the script yields, one piece at a time. The script may wait in between, and fail. */
export function scripted(
  script: (index: number, messages: readonly LLMMessage[]) => AsyncGenerator<string | { readonly reasoning: string }, End | void>,
): LLMAdapter {
  let calls = 0
  return {
    name: 'scripted',
    chat: async () => { throw new Error('A session streams.') },
    async *stream(messages, { model }) {
      const pieces = script(calls++, messages)
      let [text, reasoning] = ['', '']
      for (;;) {
        const { done, value } = await pieces.next()
        if (done) {
          const { calls: wanted = [], stop, usage = { input_tokens: 10, output_tokens: 5 } } = value ?? {}
          yield {
            type: 'done',
            data: {
              id: 'r', model, usage,
              stop_reason: stop ?? (wanted.length > 0 ? 'tool_use' : 'end_turn'),
              content: [
                ...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []),
                ...(text ? [{ type: 'text', text }] : []),
                ...wanted.map(([name, input = {}], i) => ({ type: 'tool_use', id: `call-${i}`, name, input })),
              ],
            },
          }
          return
        }
        if (typeof value === 'string') {
          text += value
          yield { type: 'text', data: value }
        } else {
          reasoning += value.reasoning
          yield { type: 'reasoning', data: value.reasoning }
        }
      }
    },
  }
}

// ---------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------

/** Shows a session by the rules that its types state, and knows nothing else. */
export class Screen {
  readonly entries = new Map<number, Entry>()
  /** The answer under way, put together from its pieces. Undefined before the first state. */
  draft: string | undefined
  readonly events: SessionEvent[] = []
  /** Where the pieces did not add up to what the state or the history says. */
  readonly disagreed: string[] = []
  /** What was there of an answer when it was last cut. */
  #cut = ''
  /** Opened in the middle of what is told in one go, and did not hear how that began. */
  #late = true
  /** The last answer of a round that the history has, until the session says that the round is over. */
  last: string | undefined

  /** Open a window, at any moment: listen first, then ask what has happened so far. */
  static async open(session: Session): Promise<Screen> {
    const screen = new Screen()
    session.on((event) => screen.#hear(event))
    queueMicrotask(() => { screen.#late = false })
    for (let before: number | undefined; ;) {
      const { items, earlier } = await session.history({ before, limit: 7 })
      for (const entry of items) screen.entries.set(entry.id, entry)
      if (earlier === undefined) return screen
      before = earlier
    }
  }

  /** What it shows of the history, in its order. */
  history(): Entry[] {
    return [...this.entries.values()].sort((a, b) => a.id - b.id)
  }

  #hear(event: SessionEvent): void {
    if (this.events.push(event) === 1 && event.type !== 'state') this.disagreed.push(`it began with ${event.type}`)
    if (event.type === 'state') {
      const { text = '' } = event.state
      this.#compare('state', text, this.draft ??= text)
    }
    if (event.type === 'text') this.draft += event.piece
    if (event.type === 'cut') {
      this.#cut = this.draft ?? ''
      this.draft = ''
    }
    if (event.type === 'answer') {
      if (!this.#late) this.#compare('answer', event.output, this.last)
      this.last = undefined
    }
    if (event.type === 'entry') {
      const { entry } = event
      this.entries.set(entry.id, entry)
      // It is written before an answer is asked for, and never in the middle of one.
      if (entry.kind === 'summary') this.#compare('history', '', this.draft)
      if (entry.kind !== 'answer') return
      if (!this.#late) this.#compare('history', entry.words, entry.cut ? this.#cut : this.draft)
      this.draft = ''
      if (!entry.cut && !entry.midway) this.last = entry.words
    }
  }

  #compare(where: string, text: string, draft: string | undefined): void {
    if (text !== draft) this.disagreed.push(`"${text}" in the ${where}, and "${String(draft)}" in the window`)
  }
}

/** The whole history, as a session returns it. */
export async function whole(session: Session): Promise<readonly Entry[]> {
  return (await session.history({ limit: 10_000 })).items
}

/** One line per event, without the states: `text Once`, `cut said`, `entry answer Once`, `usage`. */
export function told(events: readonly SessionEvent[]): string[] {
  return events.flatMap((event) => {
    switch (event.type) {
      case 'text': return `text ${event.piece}`
      case 'cut': return `cut ${event.why}`
      case 'entry': return `entry ${line(event.entry)}`
      case 'answer': return `answer ${event.output}`
      case 'progress': return `progress ${event.tool}: ${event.text}`
      case 'usage': return 'usage'
      case 'error': return `error ${(event.error as { code?: string }).code ?? event.error.message}`
      case 'state': return []
    }
  })
}

/** `said hello`, `answer hi`, `answer (midway) let me look`, `answer (cut) let me`, `tool look: a key`, `stopped`. */
export function line(entry: Entry): string {
  switch (entry.kind) {
    case 'tool': return `tool ${entry.tool}: ${typeof entry.words === 'string' ? entry.words : '[more than text]'}`
    case 'answer': return `answer ${entry.midway ? '(midway) ' : ''}${entry.cut ? '(cut) ' : ''}${entry.words}`
    case 'stopped': case 'fresh': return entry.kind
    default: return `${entry.kind} ${typeof entry.words === 'string' ? entry.words : '[more than text]'}`
  }
}
