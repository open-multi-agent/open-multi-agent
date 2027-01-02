/**
 * @fileoverview {@link SessionStore} in memory, for sessions that end with the
 * process. It holds the same encoded values as the SQLite store, so nobody can
 * reach into it through an object they passed in or got back.
 */

import {
  INITIAL_STATE,
  OPEN_STATES,
  decodeAsk,
  decodeEntry,
  decodeReceipt,
  decodeRecord,
  decodeSession,
  encodeChange,
  encodePage,
  encodeText,
  refuse,
  type EncodedAct,
  type EncodedAnswer,
  type EncodedAsk,
  type EncodedChange,
  type EncodedLine,
  type EncodedList,
  type EncodedQueued,
  type EncodedRecord,
  type EncodedStep,
  type ListName,
} from './encoding.js'
import type {
  CommitResult,
  EntryPage,
  Receipt,
  SessionChange,
  SessionRecord,
  SessionStore,
  StoredAsk,
  StoredAskPage,
  StoredSession,
} from './store.js'

interface Kept {
  record: EncodedRecord
  queue: readonly (EncodedQueued & { readonly id: number })[]
  receipts: ReadonlyMap<string, { readonly at: number; readonly result: string | null }>
  loop: string | null
  lists: Readonly<Record<ListName, readonly string[]>>
  acts: ReadonlyMap<string, EncodedAct>
  list: KeptList | null
}

interface KeptList {
  readonly list: EncodedList
  readonly steps: readonly EncodedStep[]
  /** By step and run. */
  readonly talks: ReadonlyMap<string, { readonly step: string; readonly run: number; readonly items: readonly string[] }>
}

interface KeptAsk extends EncodedAsk {
  readonly number: number
  readonly answers: readonly EncodedAnswer[]
}

export class MemorySessionStore implements SessionStore {
  readonly kind = 'memory'

  /** Sessions in the order they were created, by encoded name. */
  #sessions = new Map<string, Kept>()
  /** Apart from the rest, because it is only ever added to. */
  #entries = new Map<string, (EncodedLine & { readonly id: number })[]>()
  /** Of all sessions, by id, in the order they were handed in. */
  #asks: ReadonlyMap<string, KeptAsk> = new Map()
  #lastEntry = 0
  #lastQueued = 0
  #closed = false

  async commit(changes: readonly SessionChange[]): Promise<CommitResult> {
    this.#assertOpen()
    const now = Date.now()
    const encoded = changes.map((change) => encodeChange(change, now))
    for (const { session, claim } of encoded) {
      const earlier = claim === null ? undefined : this.#sessions.get(session)?.receipts.get(claim)
      if (earlier) return { applied: false, receipt: decodeReceipt(session, claim!, earlier) }
    }

    // Worked out beside what is there, which is replaced only once nothing can fail.
    const sessions = new Map(this.#sessions)
    const added: { session: string; row: EncodedLine & { id: number } }[] = []
    const queued: number[] = []
    let asks = this.#asks
    for (const change of encoded) {
      const kept = open(sessions, change, now)
      kept.queue = [
        ...takeOff(kept.queue, change.dequeue),
        ...change.enqueue.map((line) => {
          const id = this.#lastQueued + queued.length + 1
          queued.push(id)
          return { ...line, id }
        }),
      ]
      kept.receipts = settle(kept.receipts, change, now)
      for (const line of change.entries) {
        added.push({ session: change.session, row: { ...line, id: this.#lastEntry + added.length + 1 } })
      }
      if (change.loop === null) kept.lists = { ...kept.lists, messages: [], toolCalls: [], lineage: [] }
      if (change.loop !== undefined) kept.loop = change.loop
      for (const { list, from, items } of change.lists) {
        const length = kept.lists[list].length
        if (from > length) throw refuse.gap(list, from, length)
        kept.lists = { ...kept.lists, [list]: [...kept.lists[list].slice(0, from), ...items] }
      }
      asks = changeAsks(asks, change)
      kept.acts = changeActs(kept.acts, change)
      kept.list = changeList(kept.list, change)
      sessions.set(change.session, kept)
    }

    this.#sessions = sessions
    this.#asks = asks
    this.#lastQueued += queued.length
    this.#lastEntry += added.length
    for (const { session, row } of added) {
      const entries = this.#entries.get(session)
      if (entries) entries.push(row)
      else this.#entries.set(session, [row])
    }
    return { applied: true, entries: added.map(({ row }) => row.id), queued }
  }

  async load(session: string): Promise<StoredSession | undefined> {
    this.#assertOpen()
    const name = encodeText(session, 'session')
    const kept = this.#sessions.get(name)
    const asks = [...this.#asks.values()].filter((ask) => ask.session === name && isOpen(ask))
    return kept && decodeSession(
      kept.record, kept.queue, kept.loop, asks.map((ask) => decodeAsk(ask, ask.answers)), [...kept.acts.values()],
      (list) => kept.lists[list],
      kept.list ? {
        list: kept.list.list.value,
        steps: kept.list.steps,
        talks: [...kept.list.talks.values()].flatMap(({ items, ...talk }) => items.map((value) => ({ ...talk, value }))),
      } : undefined,
    )
  }

  async sessions(
    filter: {
      readonly parent?: string; readonly unfinished?: boolean; readonly asking?: boolean; readonly family?: string
    } = {},
  ): Promise<readonly SessionRecord[]> {
    this.#assertOpen()
    const parent = filter.parent === undefined ? undefined : encodeText(filter.parent, 'parent')
    const asking = new Set([...this.#asks.values()].filter(isOpen).map(({ session }) => session))
    const family = filter.family === undefined ? undefined : this.#family(encodeText(filter.family, 'family'))
    return [...this.#sessions.values()]
      .filter(({ record }) => family === undefined || family.has(record.name))
      .filter(({ record }) => parent === undefined || record.parent === parent)
      .filter(({ record, loop, queue, list }) =>
        !filter.unfinished || loop !== null || queue.some(({ kind }) => kind !== 'note') || list?.list.unfinished === 1
          || asking.has(record.name) || (decodeRecord(record).work ?? []).some(({ named }) => named))
      .filter(({ record }) => !filter.asking || asking.has(record.name))
      .map(({ record }) => decodeRecord(record))
  }

  async entries(
    session: string,
    page: { readonly before?: number; readonly limit?: number } = {},
  ): Promise<EntryPage> {
    this.#assertOpen()
    const { before, limit } = encodePage(page)
    const entries = this.#entries.get(encodeText(session, 'session')) ?? []
    let end = entries.length
    while (end > 0 && entries[end - 1]!.id >= before) end--
    const start = Math.max(0, end - limit)
    return {
      items: entries.slice(start, end).reverse().map(decodeEntry),
      ...(start > 0 ? { earlier: entries[start]!.id } : {}),
    }
  }

  async receipt(session: string, key: string): Promise<Receipt | undefined> {
    this.#assertOpen()
    const name = encodeText(session, 'session')
    const id = encodeText(key, 'key')
    const row = this.#sessions.get(name)?.receipts.get(id)
    return row && decodeReceipt(name, id, row)
  }

  async asks(
    page: { readonly all?: boolean; readonly session?: string; readonly before?: number; readonly limit?: number } = {},
  ): Promise<StoredAskPage> {
    this.#assertOpen()
    const { before, limit } = encodePage(page)
    const session = page.session === undefined ? undefined : encodeText(page.session, 'session')
    const asks = [...this.#asks.values()].reverse()
      .filter((ask) => ask.number < before && (page.all || isOpen(ask)) && (session === undefined || ask.session === session))
    const items = asks.slice(0, limit)
    return {
      items: items.map((ask) => decodeAsk(ask, ask.answers)),
      ...(asks.length > limit ? { earlier: items.at(-1)!.number } : {}),
    }
  }

  async ask(id: string): Promise<StoredAsk | undefined> {
    this.#assertOpen()
    const ask = this.#asks.get(encodeText(id, 'id'))
    return ask && decodeAsk(ask, ask.answers)
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#sessions.clear()
    this.#entries.clear()
    this.#asks = new Map()
  }

  #family(name: string): ReadonlySet<string> {
    let first = name
    for (let above: string | null | undefined = name; above; above = this.#sessions.get(above)?.record.parent) first = above
    const family = new Set([first])
    // Whoever started a session was there before it.
    for (const { record } of this.#sessions.values()) if (record.parent !== null && family.has(record.parent)) family.add(record.name)
    return family
  }

  #assertOpen(): void {
    if (this.#closed) throw refuse.closed()
  }
}

/** A copy of the session to work on, or a new one, with the change of its state made. */
function open(sessions: ReadonlyMap<string, Kept>, change: EncodedChange, now: number): Kept {
  const { session: name, parent } = change
  const kept = sessions.get(name)
  if (kept) {
    if (parent !== null && parent !== kept.record.parent) throw refuse.otherParent(name)
    return { ...kept, record: { ...kept.record, ...change.state } }
  }
  if (parent !== null && !sessions.has(parent)) throw refuse.unknownParent(parent)
  return {
    record: { ...INITIAL_STATE, name, parent, created_at: now, ...change.state },
    queue: [],
    receipts: new Map(),
    loop: null,
    lists: { context: [], messages: [], toolCalls: [], lineage: [] },
    acts: new Map(),
    list: null,
  }
}

function changeList(before: KeptList | null, { newList, list, steps, talks }: EncodedChange): KeptList | null {
  let kept = newList === undefined ? before : newList && { list: newList, steps: newList.steps, talks: new Map() }
  if (list === null && steps.length === 0 && talks.length === 0) return kept
  if (kept === null) throw list ? refuse.noList() : refuse.unknownStep(steps[0]!.id)
  const unknown = steps.find(({ id }) => !kept!.steps.some((step) => step.id === id))
  if (unknown) throw refuse.unknownStep(unknown.id)
  kept = {
    list: list ?? kept.list,
    steps: kept.steps.map((step) => steps.find(({ id }) => id === step.id) ?? step),
    talks: new Map(kept.talks),
  }
  for (const { step, run, from, items } of talks) {
    const name = `${run} ${step}`
    const earlier = kept.talks.get(name)?.items ?? []
    if (from > earlier.length) throw refuse.gap('talks', from, earlier.length)
    ;(kept.talks as Map<string, unknown>).set(name, { step, run, items: [...earlier.slice(0, from), ...items] })
  }
  return kept
}

function isOpen({ state }: EncodedAsk): boolean {
  return OPEN_STATES.includes(state)
}

function changeAsks(
  before: ReadonlyMap<string, KeptAsk>, { session, newAsks, asks }: EncodedChange,
): ReadonlyMap<string, KeptAsk> {
  if (newAsks.length === 0 && asks.length === 0) return before
  const next = new Map(before)
  for (const ask of newAsks) {
    if (next.has(ask.id)) throw refuse.askedTwice(ask.id)
    next.set(ask.id, { ...ask, session, number: next.size + 1, state: 'waiting', result: null, answers: [] })
  }
  for (const { id, state, answer, result } of asks) {
    const ask = next.get(id)
    if (ask === undefined || ask.session !== session || !isOpen(ask)) throw refuse.notOpen(id)
    next.set(id, { ...ask, state, result: result ?? ask.result, answers: answer ? [...ask.answers, answer] : ask.answers })
  }
  return next
}

function changeActs(before: Kept['acts'], { acts, over }: EncodedChange): Kept['acts'] {
  if (acts.length === 0 && over.length === 0) return before
  const next = new Map(before)
  for (const act of acts) next.set(act.id, act)
  for (const id of over) {
    if (!next.delete(id)) throw refuse.unknownAct(id)
  }
  return next
}

function takeOff(queue: Kept['queue'], ids: readonly number[]): Kept['queue'] {
  const taken = new Set<number>()
  for (const id of ids) {
    if (taken.has(id) || !queue.some((item) => item.id === id)) throw refuse.notQueued(id)
    taken.add(id)
  }
  return queue.filter((item) => !taken.has(item.id))
}

function settle(receipts: Kept['receipts'], change: EncodedChange, now: number): Kept['receipts'] {
  const { claim, release, results } = change
  if (claim === null && release.length === 0 && results.length === 0) return receipts
  const next = new Map(receipts)
  for (const key of release) {
    if (!next.delete(key)) throw refuse.unknownClaim(key)
  }
  if (claim !== null) {
    if (next.has(claim)) throw refuse.claimedTwice(claim)
    next.set(claim, { at: now, result: null })
  }
  for (const { key, result } of results) {
    const row = next.get(key)
    if (!row) throw refuse.unknownClaim(key)
    next.set(key, { ...row, result })
  }
  return next
}
