/**
 * @fileoverview {@link SessionStore} in memory, for sessions that end with the
 * process. It holds the same encoded values as the SQLite store, so nobody can
 * reach into it through an object they passed in or got back.
 */

import {
  INITIAL_STATE,
  decodeEntry,
  decodeReceipt,
  decodeRecord,
  decodeSession,
  encodeChange,
  encodePage,
  encodeText,
  refuse,
  type EncodedChange,
  type EncodedLine,
  type EncodedQueued,
  type EncodedRecord,
  type ListName,
} from './encoding.js'
import type {
  CommitResult,
  EntryPage,
  Receipt,
  SessionChange,
  SessionRecord,
  SessionStore,
  StoredSession,
} from './store.js'

interface Kept {
  record: EncodedRecord
  queue: readonly (EncodedQueued & { readonly id: number })[]
  receipts: ReadonlyMap<string, { readonly at: number; readonly result: string | null }>
  loop: string | null
  lists: Readonly<Record<ListName, readonly string[]>>
}

export class MemorySessionStore implements SessionStore {
  readonly kind = 'memory'

  /** Sessions in the order they were created, by encoded name. */
  #sessions = new Map<string, Kept>()
  /** Apart from the rest, because it is only ever added to. */
  #entries = new Map<string, (EncodedLine & { readonly id: number })[]>()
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
      sessions.set(change.session, kept)
    }

    this.#sessions = sessions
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
    const kept = this.#sessions.get(encodeText(session, 'session'))
    return kept && decodeSession(kept.record, kept.queue, kept.loop, (name) => kept.lists[name])
  }

  async sessions(
    filter: { readonly parent?: string; readonly unfinished?: boolean } = {},
  ): Promise<readonly SessionRecord[]> {
    this.#assertOpen()
    const parent = filter.parent === undefined ? undefined : encodeText(filter.parent, 'parent')
    return [...this.#sessions.values()]
      .filter(({ record }) => parent === undefined || record.parent === parent)
      .filter(({ loop, queue }) =>
        !filter.unfinished || loop !== null || queue.some(({ kind }) => kind !== 'note'))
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

  async close(): Promise<void> {
    this.#closed = true
    this.#sessions.clear()
    this.#entries.clear()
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
  }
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
