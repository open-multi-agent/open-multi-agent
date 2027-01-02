/**
 * @fileoverview The stored form of a change, shared by both session stores so
 * that they accept, refuse, and return the same things.
 *
 * Everything that is not a number of ours is stored as JSON text, names and ids
 * included. JSON escapes NUL and lone surrogates, and SQLite text survives
 * neither: `node:sqlite` in Node 22 cuts a string at its first NUL.
 */

import type { LLMMessage, ToolCallRecord } from '../types.js'
import type { Act } from './acts.js'
import {
  SessionStoreError,
  type EntryKind,
  type Lineage,
  type ListRecord,
  type LoopState,
  type NewAsk,
  type NewQueued,
  type Receipt,
  type SessionChange,
  type SessionRecord,
  type SessionState,
  type Splice,
  type StepRecord,
  type StoredAsk,
  type StoredEntry,
  type StoredQueued,
  type StoredSession,
} from './store.js'
import type { Answer, AskState } from './types.js'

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
  readonly budget: number | null
  /** `null` when there is none. */
  readonly work: string | null
  /** `null` when there is nothing. */
  readonly called_off: string | null
}

export interface EncodedRecord extends EncodedState {
  readonly name: string
  readonly parent: string | null
  readonly created_at: number
}

/** Asks in these states are open. In any other they are settled, and nothing happens to them any more. */
export const OPEN_STATES: readonly AskState[] = ['waiting', 'doing', 'unsure']

export interface EncodedNewAsk {
  readonly id: string
  readonly at: number
  /** What is asked, which never changes. */
  readonly about: string
}

export interface EncodedAsk extends EncodedNewAsk {
  readonly session: string
  readonly state: AskState
  readonly result: string | null
}

export interface EncodedAnswer {
  readonly at: number
  readonly kind: Answer['kind']
  readonly who: string | null
  readonly note: string | null
}

export interface EncodedAskChange {
  readonly id: string
  readonly state: AskState
  readonly answer: EncodedAnswer | null
  /** `null`: as it was. */
  readonly result: string | null
}

export interface EncodedAct {
  readonly id: string
  readonly begun: number
  readonly tries: number
  readonly system: string
}

export interface EncodedList {
  /** There is more to do, or there would be if somebody said to go on. */
  readonly unfinished: number
  readonly value: string
}

export interface EncodedStep {
  readonly id: string
  readonly value: string
}

/** A conversation of a step, from this message on. */
export interface EncodedTalk {
  readonly step: string
  readonly run: number
  readonly from: number
  readonly items: readonly string[]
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
  readonly newAsks: readonly EncodedNewAsk[]
  readonly asks: readonly EncodedAskChange[]
  readonly acts: readonly EncodedAct[]
  readonly over: readonly string[]
  /** Absent: the same list as before. `null`: none any more. */
  readonly newList?: (EncodedList & { readonly steps: readonly EncodedStep[] }) | null
  /** `null`: as it was. */
  readonly list: EncodedList | null
  readonly steps: readonly EncodedStep[]
  readonly talks: readonly EncodedTalk[]
}

export const INITIAL_STATE: EncodedState = {
  stopped: 0,
  closed_cleanly: 0,
  crashes: 0,
  error: null,
  spent: '{"input_tokens":0,"output_tokens":0}',
  budget: null,
  work: null,
  called_off: null,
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

/**
 * What is for a screen, as far as JSON can hold it: a tool may return anything,
 * and a date in it is no reason to stop the session.
 */
export function asData(data: unknown): { readonly data?: unknown } {
  try {
    const text = JSON.stringify(data) as string | undefined
    return text === undefined ? {} : { data: JSON.parse(text) as unknown }
  } catch {
    return {}
  }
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
    newAsks: (change.newAsks ?? []).map(({ id, at, ...about }) => ({
      id: encodeText(id, 'ask.id'), at: count(at, 'ask.at'), about: encode(about, 'ask'),
    })),
    asks: (change.asks ?? []).map(({ id, state, answer, result }) => ({
      id: encodeText(id, 'ask.id'),
      state,
      answer: answer ? {
        at: count(answer.at, 'answer.at'),
        kind: answer.kind,
        who: optional(answer.by, 'answer.by'),
        note: optional(answer.note, 'answer.note'),
      } : null,
      result: optional(result, 'ask.result'),
    })),
    acts: (change.acts ?? []).map(({ id, begun, tries, system }) => ({
      id: encodeText(id, 'act.id'), begun: begun ? 1 : 0, tries: count(tries, 'act.tries'), system: encodeText(system, 'act.system'),
    })),
    over: (change.over ?? []).map((id) => encodeText(id, 'over')),
    ...(change.newList === undefined ? {} : {
      newList: change.newList && { ...encodeList(change.newList.list), steps: encodeSteps(change.newList.steps) },
    }),
    list: change.list ? encodeList(change.list) : null,
    steps: (change.steps ?? []).map(encodeStep),
    talks: (change.steps ?? []).flatMap(({ step, talks = [] }) => talks.map(({ run, from, items }) => ({
      step: encodeText(step.id, 'step.id'),
      run: count(run, 'talks.run'),
      from: count(from, 'talks.from'),
      items: items.map((item, i) => encode(item, `talks.items[${i}]`)),
    }))),
  }
}

function encodeList(list: ListRecord): EncodedList {
  return { unfinished: list.state === 'done' || list.state === 'ended' ? 0 : 1, value: encode(list, 'list') }
}

function encodeSteps(steps: readonly StepRecord[]): readonly EncodedStep[] {
  const ids = steps.map(({ step }) => step.id)
  const twice = ids.find((id, i) => ids.indexOf(id) !== i)
  if (twice !== undefined) throw invalid(`There are two steps with the id ${JSON.stringify(twice)}.`)
  return steps.map(encodeStep)
}

function encodeStep({ step, crashes, calls, did, lost }: StepRecord): EncodedStep {
  return { id: encodeText(step.id, 'step.id'), value: encode({ step, crashes, calls, did, lost }, 'step') }
}

function encodeState(state: Partial<SessionState>): Partial<EncodedState> {
  return {
    ...(state.stopped === undefined ? {} : { stopped: state.stopped ? 1 : 0 }),
    ...(state.closedCleanly === undefined ? {} : { closed_cleanly: state.closedCleanly ? 1 : 0 }),
    ...(state.crashes === undefined ? {} : { crashes: count(state.crashes, 'crashes') }),
    ...(state.error === undefined ? {} : { error: state.error && encode(state.error, 'error') }),
    ...(state.spent === undefined ? {} : { spent: encode(state.spent, 'spent') }),
    ...(state.budget === undefined ? {} : { budget: state.budget === null ? null : limit(state.budget) }),
    ...(state.work === undefined ? {} : { work: state.work.length === 0 ? null : encode(state.work, 'work') }),
    ...(state.calledOff === undefined ? {} : { called_off: state.calledOff.length === 0 ? null : encode(state.calledOff, 'calledOff') }),
  }
}

function limit(budget: number): number {
  if (!(budget > 0 && budget < Infinity)) throw invalid('budget must be a number above 0.')
  return budget
}

function optional(value: unknown, what: string): string | null {
  return value === undefined ? null : encode(value, what)
}

function encodeLine(line: NewQueued, now: number): EncodedLine {
  return {
    kind: line.kind,
    at: line.at === undefined ? now : count(line.at, 'at'),
    step: line.step === undefined ? null : encodeText(line.step, 'step'),
    key: line.key === undefined ? null : encodeText(line.key, 'key'),
    words: optional(line.words, 'words'),
    data: optional(line.data, 'data'),
    detail: optional(line.detail, 'detail'),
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
    ...(row.budget === null ? {} : { budget: row.budget }),
    ...(row.work === null ? {} : { work: decode<NonNullable<SessionState['work']>>(row.work) }),
    ...(row.called_off === null ? {} : { calledOff: decode<NonNullable<SessionState['calledOff']>>(row.called_off) }),
  }
}

export function decodeAsk(row: EncodedAsk, answers: readonly EncodedAnswer[]): StoredAsk {
  return {
    ...decode<Omit<NewAsk, 'id' | 'at'>>(row.about),
    id: decode<string>(row.id),
    session: decode<string>(row.session),
    at: row.at,
    state: row.state,
    answers: answers.map(({ at, kind, who, note }) => ({
      kind,
      at,
      ...(who === null ? {} : { by: decode<NonNullable<Answer['by']>>(who) }),
      ...(note === null ? {} : { note: decode<string>(note) }),
    })),
    ...(row.result === null ? {} : { result: decode<NonNullable<StoredAsk['result']>>(row.result) }),
  }
}

function decodeAct({ id, begun, tries, system }: EncodedAct): Act {
  return { id: decode<string>(id), begun: begun === 1, tries, system: decode<string>(system) }
}

export function decodeSession(
  record: EncodedRecord,
  queue: readonly (EncodedQueued & { readonly id: number })[],
  loop: string | null,
  asks: readonly StoredAsk[],
  acts: readonly EncodedAct[],
  list: (name: ListName) => readonly string[],
  steps?: {
    readonly list: string
    /** In the order they were given. */
    readonly steps: readonly EncodedStep[]
    /** The messages of each conversation in their order. */
    readonly talks: readonly { readonly step: string; readonly run: number; readonly value: string }[]
  },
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
    asks,
    acts: acts.map(decodeAct),
    ...(steps === undefined ? {} : {
      list: {
        ...decode<ListRecord>(steps.list),
        steps: steps.steps.map(({ id, value }) => {
          const talks: LLMMessage[][] = []
          for (const talk of steps.talks) if (talk.step === id) (talks[talk.run] ??= []).push(decode(talk.value))
          // A run without any messages leaves a hole.
          return { ...decode<StepRecord>(value), talks: Array.from(talks, (talk) => talk ?? []) }
        }),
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
  askedTwice: (id: string) => invalid(`There is an ask with the id ${id} already.`),
  notOpen: (id: string) => invalid(`This session has no open ask with the id ${id}.`),
  unknownAct: (id: string) => invalid(`This session has no act with the id ${id}.`),
  noList: () => invalid('This session has no list of steps.'),
  unknownStep: (id: string) => invalid(`The list of this session has no step with the id ${id}.`),
  gap: (list: string, from: number, length: number) =>
    invalid(`${list} has ${length} items, so nothing can be put at ${from}.`),
}
