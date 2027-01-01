/**
 * @fileoverview One session as its store has it, held in memory so that it can
 * be looked at without waiting.
 *
 * Changes are made one after the other, each worked out from what the last one
 * left, and show here only once they are stored. So whoever decides something by
 * looking here decides by what a restart would find.
 */

import type { LLMMessage } from '../types.js'
import type { Act } from './acts.js'
import { INITIAL_STATE, OPEN_STATES, copy, decode } from './encoding.js'
import type {
  CommitResult,
  EntryPage,
  LoopChange,
  LoopState,
  NewEntry,
  SessionChange,
  SessionState,
  SessionStore,
  StoredAsk,
  StoredEntry,
  StoredQueued,
} from './store.js'

/** What a session commits: all of its change but the name, and no lists it does not use. */
export type Change = Omit<SessionChange, 'session' | 'parent' | 'lease' | 'loop'> & {
  readonly loop?: Pick<LoopChange, 'state'> | null
}

export interface ChangeOptions {
  /** See `CommitOptions.flush`. */
  readonly flush?: boolean
  /**
   * Called right after the change shows here and before the next one is worked out,
   * with what it has added to the history, and the asks that are new or have changed.
   */
  readonly then?: (
    result: CommitResult | undefined, entries: readonly StoredEntry[], asks: readonly StoredAsk[],
  ) => void
}

export class Mirror {
  /** False until something has been stored about this session. */
  exists = false
  state: SessionState = {
    stopped: false,
    closedCleanly: false,
    crashes: 0,
    spent: decode(INITIAL_STATE.spent),
  }
  queue: readonly StoredQueued[] = []
  context: readonly LLMMessage[] = []
  /** The round under way, or nothing. */
  loop: LoopState | undefined
  /** The open ones by their ids, in the order they were handed in. */
  asks: ReadonlyMap<string, StoredAsk> = new Map()
  acts: ReadonlyMap<string, Act> = new Map()

  #tail: Promise<unknown> = Promise.resolve()

  private constructor(private readonly store: SessionStore, private readonly name: string) {}

  static async load(store: SessionStore, name: string): Promise<Mirror> {
    const mirror = new Mirror(store, name)
    const stored = await store.load(name)
    if (stored) {
      mirror.exists = true
      mirror.state = stored.record
      mirror.queue = stored.queue
      mirror.context = stored.context
      mirror.loop = stored.loop?.state
      mirror.asks = new Map(stored.asks.map((ask) => [ask.id, ask]))
      mirror.acts = new Map(stored.acts.map((act) => [act.id, act]))
    }
    return mirror
  }

  /**
   * Work out a change and store it. `build` may find that there is nothing to
   * change, and what it throws comes back with nothing stored.
   */
  commit(
    build: () => Change | undefined, { flush = false, then }: ChangeOptions = {},
  ): Promise<CommitResult | undefined> {
    const done = this.#tail.then(async () => {
      const change = build()
      let result: CommitResult | undefined
      let added: readonly StoredEntry[] = []
      let asks: readonly StoredAsk[] = []
      if (change !== undefined) {
        // The store would fill in a time of its own, which nobody here would know.
        const now = Date.now()
        const entries = (change.entries ?? []).map((entry) => ({ at: now, ...entry }))
        // With its result in the history, a call is over.
        const over = [...change.over ?? [], ...callsIn(entries).filter((id) => this.acts.has(id))]
        result = await this.store.commit([{ ...change, entries, over, session: this.name }], { flush })
        if (result.applied) {
          const numbers = result.entries
          this.#apply(change, result.queued)
          this.#applyActs(change.acts, over)
          asks = this.#applyAsks(change)
          added = entries.map((entry, i) => ({ ...entry, id: numbers[i]! }))
        }
      }
      then?.(result, added, asks)
      return result
    })
    this.#tail = done.catch(() => {})
    return done
  }

  /** See {@link SessionStore.entries}. */
  entries(page?: { readonly before?: number; readonly limit?: number }): Promise<EntryPage> {
    return this.store.entries(this.name, page)
  }

  /** An ask of this session, whatever became of it. It is a copy, like all that comes from the store. */
  async ask(id: string): Promise<StoredAsk | undefined> {
    const open = this.asks.get(id)
    return open ? copy(open, 'ask') : this.store.ask(id)
  }

  /** All of them, or the open ones, newest first. */
  async asked(all: boolean): Promise<readonly StoredAsk[]> {
    return (await this.store.asks({ all, session: this.name })).items
  }

  /** The newest entry of the history that `matches`. */
  async newest(matches: (entry: StoredEntry) => boolean): Promise<StoredEntry | undefined> {
    for await (const entry of this.back()) if (matches(entry)) return entry
    return undefined
  }

  /** The history from the newest entry back, read as far as somebody wants it. */
  async *back(): AsyncGenerator<StoredEntry, void> {
    for (let before: number | undefined; ;) {
      const { items, earlier } = await this.entries({ before })
      yield* items
      if (earlier === undefined) return
      before = earlier
    }
  }

  #apply(change: Change, queued: readonly number[]): void {
    this.exists = true
    if (change.state) this.state = { ...this.state, ...change.state }
    const gone = new Set(change.dequeue)
    this.queue = [
      ...this.queue.filter((item) => !gone.has(item.id)),
      ...(change.enqueue ?? []).map((item, i) => ({
        ...item, id: queued[i]!, at: item.at ?? Date.now(), after: item.after === true,
      })),
    ]
    if (change.context) {
      this.context = [...this.context.slice(0, change.context.from), ...change.context.items]
    }
    if (change.loop !== undefined) this.loop = change.loop?.state
  }

  #applyActs(acts: readonly Act[] = [], over: readonly string[]): void {
    if (acts.length === 0 && over.length === 0) return
    const next = new Map(this.acts)
    for (const act of acts) next.set(act.id, act)
    for (const id of over) next.delete(id)
    this.acts = next
  }

  /** Returns those that are new or have changed. */
  #applyAsks({ newAsks = [], asks = [] }: Change): readonly StoredAsk[] {
    const changed = [
      ...newAsks.map((ask): StoredAsk => ({ ...ask, session: this.name, state: 'waiting', answers: [] })),
      ...asks.map(({ id, state, answer, result }): StoredAsk => {
        const ask = this.asks.get(id)!
        return {
          ...ask, state, answers: answer ? [...ask.answers, answer] : ask.answers, ...(result ? { result } : {}),
        }
      }),
    ]
    if (changed.length > 0) {
      const next = new Map(this.asks)
      for (const ask of changed) {
        if (OPEN_STATES.includes(ask.state)) next.set(ask.id, ask)
        else next.delete(ask.id)
      }
      this.asks = next
    }
    return changed
  }
}

/** The ids of the calls whose results are among these. */
function callsIn(entries: readonly NewEntry[]): readonly string[] {
  return entries.flatMap(({ kind, detail }) => kind === 'tool' ? detail?.['callId'] as string : [])
}
