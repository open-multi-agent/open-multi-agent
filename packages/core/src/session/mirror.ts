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
  Receipt,
  SessionChange,
  SessionState,
  SessionStore,
  StoredAsk,
  StoredEntry,
  StoredQueued,
  StoredSession,
} from './store.js'
import type { Work } from './work.js'

/** What a session commits: all of its change but the name, and no lists it does not use. */
export type Change = Omit<SessionChange, 'session' | 'parent' | 'lease' | 'loop'> & {
  readonly loop?: Pick<LoopChange, 'state'> | null
  /** What it puts into the session that has started it, in the same commit. */
  readonly above?: Pick<SessionChange, 'enqueue' | 'entries'>
}

/** What another session has put into this one. */
export interface Arrived {
  readonly queued: readonly StoredQueued[]
  readonly entries: readonly StoredEntry[]
}

/** Several changes as one. Of what is overwritten, the last one counts. */
export function together(...changes: readonly (Change | undefined)[]): Change {
  return changes.reduce<Change>((all, change = {}) => {
    const lists = Object.entries(change).filter(([, value]) => Array.isArray(value))
      .map(([name, value]) => [name, [...(all[name as keyof Change] as unknown[] | undefined ?? []), ...value as unknown[]]])
    const merged: Change = Object.fromEntries(lists)
    return {
      ...all, ...change, ...merged,
      // Two of them may have the same reason to take something off the queue, and that is done once.
      ...(merged.dequeue ? { dequeue: [...new Set(merged.dequeue)] } : {}),
      ...(all.state || change.state ? { state: { ...all.state, ...change.state } } : {}),
    }
  }, {})
}

export interface ChangeOptions {
  /** See `CommitOptions.flush`. */
  readonly flush?: boolean
  /** An id of the caller's that the change depends on. `build` is given its receipt. */
  readonly key?: string
  /**
   * Called right after the change shows here and before the next one is worked out,
   * with what it has added to the history, the asks that are new or have changed,
   * and what the session above is to be told.
   */
  readonly then?: (
    result: CommitResult | undefined, entries: readonly StoredEntry[], asks: readonly StoredAsk[], above?: Arrived,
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
  /** The list of steps it works on, or the last one. */
  list: StoredSession['list']

  #tail: Promise<unknown> = Promise.resolve()
  /** What was on the queue when it was read. */
  #found: ReadonlySet<number> = new Set()

  private constructor(
    private readonly store: SessionStore,
    private readonly name: string,
    /** The session that has started it. Before anything is stored, this can still change. */
    public parent: string | undefined,
  ) {}

  static async load(store: SessionStore, name: string, parent?: string): Promise<Mirror> {
    const mirror = new Mirror(store, name, parent)
    const stored = await store.load(name)
    if (stored) {
      mirror.exists = true
      mirror.parent = stored.record.parent
      mirror.state = stored.record
      mirror.queue = stored.queue
      mirror.#found = new Set(stored.queue.map(({ id }) => id))
      mirror.context = stored.context
      mirror.loop = stored.loop?.state
      mirror.list = stored.list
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
    build: (receipt?: Receipt) => Change | undefined, { flush = false, key, then }: ChangeOptions = {},
  ): Promise<CommitResult | undefined> {
    const done = this.#tail.then(async () => {
      const change = build(key === undefined ? undefined : await this.store.receipt(this.name, key))
      let result: CommitResult | undefined
      let added: readonly StoredEntry[] = []
      let asks: readonly StoredAsk[] = []
      let above: Arrived | undefined
      if (change !== undefined) {
        // The store would fill in a time of its own, which nobody here would know.
        const now = Date.now()
        const dated = <T extends NewEntry>(lines: readonly T[] = []) => lines.map((line) => ({ at: now, ...line }))
        const entries = dated(change.entries)
        // With its result in the history, a call is over. Whoever gives one up may find that it is over already.
        const over = [...new Set([...change.over ?? [], ...callsIn(entries)])].filter((id) => this.acts.has(id))
        const { above: word, ...own } = change
        const changes: SessionChange[] = [{ ...own, ...this.#first(own), entries, over, session: this.name }]
        const theirs = word && { entries: dated(word.entries), enqueue: dated(word.enqueue) }
        if (theirs) changes.push({ session: this.parent!, ...theirs })
        result = await this.store.commit(changes, { flush })
        if (result.applied) {
          const { entries: numbers, queued } = result
          const mine = own.enqueue?.length ?? 0
          this.#apply(own, queued.slice(0, mine))
          this.#applyList(own)
          this.#applyActs(own.acts, over)
          asks = this.#applyAsks(own)
          added = entries.map((entry, i) => ({ ...entry, id: numbers[i]! }))
          above = theirs && {
            entries: theirs.entries.map((entry, i) => ({ ...entry, id: numbers[entries.length + i]! })),
            queued: theirs.enqueue.map((item, i) => ({ ...item, id: queued[mine + i]!, after: item.after === true })),
          }
        }
      }
      then?.(result, added, asks, above)
      return result
    })
    this.#tail = done.catch(() => {})
    return done
  }

  /** See `SessionState.work`. */
  get work(): readonly Work[] {
    return this.state.work ?? []
  }

  /**
   * Another session has put these into the queue. When that happened right before
   * this one was read, they have been found there, and may be gone by now.
   */
  arrive(items: readonly StoredQueued[]): void {
    this.queue = inOrder([...this.queue, ...items.filter(({ id }) => !this.#found.has(id))])
  }

  /** Nobody asks for it any more. */
  forget(): void {
    this.queue = []
    this.context = []
    this.loop = undefined
  }

  /** See {@link SessionStore.entries}. */
  entries(page?: { readonly before?: number; readonly limit?: number }): Promise<EntryPage> {
    return this.store.entries(this.name, page)
  }

  /** An ask of this session, whatever became of it. It is a copy, like all that comes from the store. */
  async ask(id: string): Promise<StoredAsk | undefined> {
    const open = this.asks.get(id)
    const ask = open ? copy(open, 'ask') : await this.store.ask(id)
    return ask?.session === this.name ? ask : undefined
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

  /** What has to come with the change that creates the session, besides the change. */
  #first({ state }: Change): Pick<SessionChange, 'parent' | 'state'> {
    if (this.exists) return {}
    const { budget } = this.state
    return { parent: this.parent, state: { ...(budget ? { budget } : {}), ...state } }
  }

  #apply(change: Change, queued: readonly number[]): void {
    this.exists = true
    if (change.state) this.state = { ...this.state, ...change.state }
    const gone = new Set(change.dequeue)
    this.queue = inOrder([
      ...this.queue.filter((item) => !gone.has(item.id)),
      ...(change.enqueue ?? []).map((item, i) => ({
        ...item, id: queued[i]!, at: item.at ?? Date.now(), after: item.after === true,
      })),
    ])
    if (change.context) {
      this.context = [...this.context.slice(0, change.context.from), ...change.context.items]
    }
    if (change.loop !== undefined) this.loop = change.loop?.state
  }

  #applyList({ newList, list, steps = [] }: Change): void {
    if (newList !== undefined) {
      this.list = newList ? { ...newList.list, steps: newList.steps.map((one) => ({ ...one, talks: [] })) } : undefined
    }
    if (this.list === undefined || (list === undefined && steps.length === 0)) return
    this.list = {
      ...list ?? this.list,
      steps: this.list.steps.map((before) => {
        const change = steps.find(({ step }) => step.id === before.step.id)
        if (change === undefined) return before
        const talks = [...before.talks]
        for (const { run, from, items } of change.talks ?? []) talks[run] = [...(talks[run] ?? []).slice(0, from), ...items]
        return { ...change, talks: Array.from(talks, (talk) => talk ?? []) }
      }),
    }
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

/** As it will be read back: others put things in too, and may be told of it later than of what came after. */
function inOrder(queue: readonly StoredQueued[]): readonly StoredQueued[] {
  return [...queue].sort((a, b) => a.id - b.id)
}

/** The ids of the calls whose results are among these. */
function callsIn(entries: readonly NewEntry[]): readonly string[] {
  return entries.flatMap(({ kind, detail }) => kind === 'tool' ? detail?.['callId'] as string : [])
}
