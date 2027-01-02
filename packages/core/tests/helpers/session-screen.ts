/**
 * What is at the two ends of a session: a model that says its answer piece by
 * piece, whenever the test wants the next one, and a window that shows what it
 * is told. Nothing here may import Vitest, like in `session-kit.ts`.
 */

import type { Ask, Entry, Session, SessionEvent } from '../../src/session/types.js'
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

/** What a provider would not take about a conversation. */
export function flaws(messages: readonly LLMMessage[]): string[] {
  return messages.flatMap(({ role, content }, i) => {
    const wanted = (messages[i - 1]?.content ?? []).flatMap((block) => block.type === 'tool_use' ? block.id : [])
    const given = content.flatMap((block) => block.type === 'tool_result' ? block.tool_use_id : [])
    return [
      ...(role !== (i % 2 === 0 ? 'user' : 'assistant') ? [`message ${i} is out of turn`] : []),
      ...(content.length === 0 ? [`message ${i} is empty`] : []),
      ...(String(wanted) !== String(given) ? [`message ${i} has results for ${given.join()} and not for ${wanted.join()}`] : []),
    ]
  })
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
  /** What was there of an answer when it was last cut. Undefined when that was before the window was opened. */
  #cut: string | undefined
  /** Opened in the middle of what is told in one go, and did not hear how that began. */
  #late = true
  /** The last answer of a round that the history has, until the session says that the round is over. */
  last: string | undefined
  readonly #asks = new Map<string, Ask>()

  /** Open a window, at any moment: listen first, then ask what has happened so far. */
  static async open(session: Session): Promise<Screen> {
    const screen = new Screen()
    await screen.open(session)
    return screen
  }

  async open(session: Session): Promise<void> {
    session.on((event) => this.#hear(event))
    queueMicrotask(() => { this.#late = false })
    for (let before: number | undefined; ;) {
      const { items, earlier } = await session.history({ before, limit: 7 })
      for (const entry of items) this.#show(entry)
      if (earlier === undefined) return
      before = earlier
    }
  }

  /** What it shows of the history, in its order. */
  history(): Entry[] {
    return [...this.entries.values()].sort((a, b) => a.id - b.id)
  }

  /** An ask has changed. This comes from `onAsk`, and not from the session. */
  asked(ask: Ask): void {
    this.#asks.set(ask.id, newer(ask, this.#asks.get(ask.id)))
    for (const entry of this.entries.values()) if (entry.kind === 'ask') this.#show(entry)
  }

  /** An entry never changes, except for how its ask stands, and that may come from before what is known already. */
  #show(entry: Entry): void {
    this.entries.set(entry.id, entry.kind === 'ask' ? { ...entry, ask: newer(entry.ask, this.#asks.get(entry.ask.id)) } : entry)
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
      this.#show(entry)
      // It is written before an answer is asked for, and never in the middle of one.
      if (entry.kind === 'summary') this.#compare('history', '', this.draft)
      if (entry.kind !== 'answer') return
      if (!this.#late) this.#compare('history', entry.words, entry.cut ? this.#cut ?? (this.draft || entry.words) : this.draft)
      this.draft = ''
      if (!entry.cut && !entry.midway) this.last = entry.words
    }
  }

  #compare(where: string, text: string, draft: string | undefined): void {
    if (text !== draft) this.disagreed.push(`"${text}" in the ${where}, and "${String(draft)}" in the window`)
  }
}

/** Each change of an ask adds an answer, or says what came of it. */
function newer(one: Ask, other: Ask = one): Ask {
  const rank = ({ answers, state }: Ask): number => 2 * answers.length + (state === 'waiting' || state === 'doing' ? 0 : 1)
  return rank(one) < rank(other) ? other : one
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
      case 'step': return `step ${event.step.id} ${event.step.state}`
      case 'progress': return `progress ${event.tool}: ${event.text}`
      case 'usage': return 'usage'
      case 'error': return `error ${(event.error as { code?: string }).code ?? event.error.message}`
      case 'state': return []
    }
  })
}

/**
 * `said hello`, `answer hi`, `answer (midway) let me look`, `answer (cut) let me`, `tool look: a key`, `ask send: waiting`,
 * `report (main/prices, done) all good`, `stopped`.
 */
export function line(entry: Entry): string {
  switch (entry.kind) {
    case 'tool': return `tool ${entry.tool}: ${typeof entry.words === 'string' ? entry.words : '[more than text]'}`
    case 'answer': return `answer ${entry.midway ? '(midway) ' : ''}${entry.cut ? '(cut) ' : ''}${entry.words}`
    case 'ask': return `ask ${entry.ask.tool}: ${entry.ask.state}`
    case 'report': return `report ${entry.from === undefined ? '' : `(${[
      entry.from, ...(entry.ok === undefined ? [] : [entry.ok ? 'done' : 'not done'])].join(', ')}) `}${entry.words}`
    case 'steps': return `steps ${entry.steps.map(({ id }) => id).join(', ')}`
    case 'stopped': case 'fresh': return entry.kind
    default: return `${entry.kind} ${typeof entry.words === 'string' ? entry.words : '[more than text]'}`
  }
}
