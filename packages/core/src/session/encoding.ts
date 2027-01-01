/**
 * @fileoverview The stored form of a change, shared by both session stores so
 * that they accept, refuse, and return the same things.
 *
 * Everything that is not a number of ours is stored as JSON text, names and ids
 * included. JSON escapes NUL and lone surrogates, and SQLite text survives
 * neither: `node:sqlite` in Node 22 cuts a string at its first NUL.
 */

import type { LLMMessage, ToolCallRecord } from '../types.js'
import {
  SessionStoreError,
  type EntryKind,
  type Lineage,
  type LoopState,
  type NewQueued,
  type Receipt,
  type SessionChange,
  type SessionRecord,
  type SessionState,
  type Splice,
  type StoredEntry,
  type StoredQueued,
  type StoredSession,
} from './store.js'

export const DEFAULT_PAGE_SIZE = 100

/** The lists of a session. All but the context go when the loop does. */
export type ListName = 'context' | 'messages' | 'toolCalls' | 'lineage'

/** An entry or a queued item without its number. */
export interface EncodedLine {
  readonly kind: EntryKind
  readonly at: number
  readonly step: string | null
  readonly key: string | null
  readonly words: string | null
  readonly data: string | null
  readonly detail: string | null
}

export interface EncodedQueued extends EncodedLine {
  readonly after: number
}

export interface EncodedState {
  readonly stopped: number
  readonly closed_cleanly: number
  readonly crashes: number
  readonly error: string | null
  readonly spent: string
}

export interface EncodedRecord extends EncodedState {
  readonly name: string
  readonly parent: string | null
  readonly created_at: number
}

export interface EncodedChange {
  readonly session: string
  readonly parent: string | null
  readonly state: Partial<EncodedState>
  readonly claim: string | null
  readonly release: readonly string[]
  readonly results: readonly { readonly key: string; readonly result: string }[]
  readonly dequeue: readonly number[]
  readonly enqueue: readonly EncodedQueued[]
  readonly entries: readonly EncodedLine[]
  readonly lists: readonly { readonly list: ListName; readonly from: number; readonly items: readonly string[] }[]
  /** Absent: as it was. `null`: gone. */
  readonly loop?: string | null
}

export const INITIAL_STATE: EncodedState = {
  stopped: 0,
  closed_cleanly: 0,
  crashes: 0,
  error: null,
  spent: '{"input_tokens":0,"output_tokens":0}',
}

export function invalid(message: string): SessionStoreError {
  return new SessionStoreError('SESSION_STORE_INVALID', message)
}

// ---------------------------------------------------------------------------
// JSON, exactly
// ---------------------------------------------------------------------------

/**
 * JSON text that gives the same value back. What JSON would quietly change or
 * leave out is refused, except object properties that are `undefined`.
 */
export function encode(value: unknown, what: string): string {
  let text: string | undefined
  try {
    const problem = findLoss(value)
    if (problem) throw invalid(`${what}${problem.path} is ${problem.found}, which JSON cannot hold.`)
    text = JSON.stringify(value)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    throw new SessionStoreError(
      'SESSION_STORE_INVALID',
      `${what} is too large, too deeply nested, or refers to itself.`,
      { cause: error },
    )
  }
  return text
}

function findLoss(value: unknown): { path: string; found: string } | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined
  if (typeof value === 'number') {
    return Number.isFinite(value) ? undefined : { path: '', found: String(value) }
  }
  if (typeof value !== 'object') return { path: '', found: typeof value }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const problem = findLoss(value[i])
      if (problem) return { path: `[${i}]${problem.path}`, found: problem.found }
    }
    return undefined
  }
  // A plain object of another realm has a prototype of its own, but nothing behind it.
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
    return { path: '', found: `a ${value.constructor?.name || 'class instance'}` }
  }
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    if (key === 'toJSON' && typeof item === 'function') return { path: '', found: 'an object with toJSON()' }
    const problem = findLoss(item)
    if (problem) return { path: `.${key}${problem.path}`, found: problem.found }
  }
  return undefined
}

export function decode<T>(text: string): T {
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new SessionStoreError(
      'SESSION_STORE_CORRUPT', 'A stored value is damaged and cannot be read.', { cause: error },
    )
  }
}

/** The same value as it will be read back, and out of the reach of whoever has the original. */
export function copy<T>(value: T, what: string): T {
  return decode<T>(encode(value, what))
}

export function encodeText(value: unknown, what: string): string {
  if (typeof value !== 'string') throw invalid(`${what} must be a string.`)
  return JSON.stringify(value)
}

function count(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalid(`${what} must be a whole number, 0 or more.`)
  }
  return value as number
}

// ---------------------------------------------------------------------------
// Into the store
// ---------------------------------------------------------------------------

export function encodeChange(change: SessionChange, now: number): EncodedChange {
  const { loop } = change
  const lists: { list: ListName; from: number; items: string[] }[] = []
  const splice = (list: ListName, given: Splice<unknown> | undefined): void => {
    if (given === undefined) return
    lists.push({
      list,
      from: count(given.from, `${list}.from`),
      items: given.items.map((item, i) => encode(item, `${list}.items[${i}]`)),
    })
  }
  splice('context', change.context)
  splice('messages', loop?.messages)
  splice('toolCalls', loop?.toolCalls)
  splice('lineage', loop?.lineage)

  return {
    session: encodeText(change.session, 'session'),
    parent: change.parent === undefined ? null : encodeText(change.parent, 'parent'),
    state: encodeState(change.state ?? {}),
    claim: change.claim === undefined ? null : encodeText(change.claim, 'claim'),
    release: (change.release ?? []).map((key) => encodeText(key, 'release')),
    results: (change.results ?? []).map(({ key, result }) => ({
      key: encodeText(key, 'results.key'),
      result: encode(result, 'result'),
    })),
    dequeue: change.dequeue ?? [],
    enqueue: (change.enqueue ?? []).map((item) => ({
      ...encodeLine(item, now), after: item.after ? 1 : 0,
    })),
    entries: (change.entries ?? []).map((item) => encodeLine(item, now)),
    lists,
    ...(loop === undefined ? {} : { loop: loop && encode(loop.state, 'loop.state') }),
  }
}

function encodeState(state: Partial<SessionState>): Partial<EncodedState> {
  return {
    ...(state.stopped === undefined ? {} : { stopped: state.stopped ? 1 : 0 }),
    ...(state.closedCleanly === undefined ? {} : { closed_cleanly: state.closedCleanly ? 1 : 0 }),
    ...(state.crashes === undefined ? {} : { crashes: count(state.crashes, 'crashes') }),
    ...(state.error === undefined ? {} : { error: state.error && encode(state.error, 'error') }),
    ...(state.spent === undefined ? {} : { spent: encode(state.spent, 'spent') }),
  }
}

function encodeLine(line: NewQueued, now: number): EncodedLine {
  const json = (value: unknown, what: string): string | null =>
    value === undefined ? null : encode(value, what)
  return {
    kind: line.kind,
    at: line.at === undefined ? now : count(line.at, 'at'),
    step: line.step === undefined ? null : encodeText(line.step, 'step'),
    key: line.key === undefined ? null : encodeText(line.key, 'key'),
    words: json(line.words, 'words'),
    data: json(line.data, 'data'),
    detail: json(line.detail, 'detail'),
  }
}

export function encodePage(
  page: { readonly before?: number; readonly limit?: number },
): { before: number; limit: number } {
  const limit = count(page.limit ?? DEFAULT_PAGE_SIZE, 'limit')
  if (limit === 0) throw invalid('limit must be at least 1.')
  return { before: count(page.before ?? Number.MAX_SAFE_INTEGER, 'before'), limit }
}

// ---------------------------------------------------------------------------
// Out of the store
// ---------------------------------------------------------------------------

export function decodeEntry(row: EncodedLine & { readonly id: number }): StoredEntry {
  return {
    id: row.id,
    at: row.at,
    kind: row.kind,
    ...(row.step === null ? {} : { step: decode<string>(row.step) }),
    ...(row.key === null ? {} : { key: decode<string>(row.key) }),
    ...(row.words === null ? {} : { words: decode<NonNullable<StoredEntry['words']>>(row.words) }),
    ...(row.data === null ? {} : { data: decode<unknown>(row.data) }),
    ...(row.detail === null ? {} : { detail: decode<Record<string, unknown>>(row.detail) }),
  }
}

export function decodeQueued(row: EncodedQueued & { readonly id: number }): StoredQueued {
  return { ...decodeEntry(row), after: row.after === 1 }
}

export function decodeRecord(row: EncodedRecord): SessionRecord {
  return {
    name: decode<string>(row.name),
    ...(row.parent === null ? {} : { parent: decode<string>(row.parent) }),
    createdAt: row.created_at,
    stopped: row.stopped === 1,
    closedCleanly: row.closed_cleanly === 1,
    crashes: row.crashes,
    ...(row.error === null ? {} : { error: decode<NonNullable<SessionState['error']>>(row.error) }),
    spent: decode<SessionState['spent']>(row.spent),
  }
}

export function decodeSession(
  record: EncodedRecord,
  queue: readonly (EncodedQueued & { readonly id: number })[],
  loop: string | null,
  list: (name: ListName) => readonly string[],
): StoredSession {
  const items = <T>(name: ListName): T[] => list(name).map((text) => decode<T>(text))
  return {
    record: decodeRecord(record),
    queue: queue.map(decodeQueued),
    context: items<LLMMessage>('context'),
    ...(loop === null
      ? {}
      : {
          loop: {
            state: decode<LoopState>(loop),
            messages: items<LLMMessage>('messages'),
            toolCalls: items<ToolCallRecord>('toolCalls'),
            lineage: items<Lineage>('lineage'),
          },
        }),
  }
}

export function decodeReceipt(
  session: string, key: string, row: { readonly at: number; readonly result: string | null },
): Receipt {
  return {
    session: decode<string>(session),
    key: decode<string>(key),
    at: row.at,
    ...(row.result === null ? {} : { result: decode<unknown>(row.result) }),
  }
}

// ---------------------------------------------------------------------------
// Refusals, in the same words from both stores
// ---------------------------------------------------------------------------

export const refuse = {
  closed: () => new SessionStoreError('SESSION_STORE_CLOSED', 'The session store has been closed.'),
  unknownParent: (parent: string) => invalid(`The parent session ${parent} does not exist.`),
  otherParent: (session: string) =>
    invalid(`Session ${session} exists already, and its parent cannot be changed.`),
  claimedTwice: (key: string) => invalid(`The id ${key} is claimed twice in one commit.`),
  unknownClaim: (key: string) => invalid(`The id ${key} has not been claimed.`),
  notQueued: (id: number) => invalid(`Number ${id} is not on the queue of this session.`),
  gap: (list: ListName, from: number, length: number) =>
    invalid(`${list} has ${length} items, so nothing can be put at ${from}.`),
}
