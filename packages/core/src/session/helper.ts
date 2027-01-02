/**
 * @fileoverview Sessions as a tool gets them that has started them. What it has them
 * do is part of its call. So that is given up when the call is told to stop, and a
 * call that is made again after a crash gets what has come of it since.
 */

import { once } from 'node:events'
import type { LiveSession } from './session.js'
import type { LoopState, SessionRecord, SessionStore } from './store.js'
import {
  SessionError,
  type DoOptions,
  type HistoryPage,
  type Result,
  type Said,
  type SayOptions,
  type Session,
  type SessionEvent,
  type StartOptions,
  type State,
  type Words,
} from './types.js'
import { jobKey } from './work.js'

/** The call of a tool, or an ask that somebody has agreed to. */
export interface StartingCall {
  readonly callId: string
  readonly abortSignal?: AbortSignal
}

/** What `start` was called with after the name. */
export type StartArguments = readonly [given?: Words | StartOptions, options?: StartOptions]

export function readStart([given, options]: StartArguments): { readonly words?: Words; readonly options: StartOptions } {
  const isOptions = typeof given === 'object' && given !== null && !Array.isArray(given)
  return isOptions ? { options: given as StartOptions } : { words: given as Words | undefined, options: options ?? {} }
}

/** What the call needs of the session it is made in. */
export interface StarterHost {
  start(name: string, words: Words | undefined, options: StartOptions): Promise<LiveSession>
  /** It is being closed, by itself or together with all the others. */
  isClosing(): boolean
}

/** What `ToolContext.start` is for this call. */
export function starter(call: StartingCall, { start, isClosing }: StarterHost): Session['start'] {
  const helpers = new Map<string, Helper>()
  const via: Via = (act) => untilTold(act, call.abortSignal, isClosing)
  return async <T>(name: string, ...given: StartArguments): Promise<Session<T>> => {
    call.abortSignal?.throwIfAborted()
    const { words, options } = readStart(given)
    const session = await via(() => start(name, words, words === undefined ? options : { ...options, id: options.id ?? call.callId }))
    const helper = helpers.get(session.name) ?? new Helper(call, via)
    helpers.set(session.name, helper)
    helper.is(session, words !== undefined && options.id === undefined)
    return helper as Session as Session<T>
  }
}

/**
 * Do something for a call. When everything is closed, what the call uses may be closed
 * a moment before the call is told to stop. That is no failure of the call, which is
 * made again by the next program, so it does not hear of it before it is told.
 */
export async function untilTold<T>(act: () => Promise<T>, abortSignal: AbortSignal | undefined, isClosing: () => boolean): Promise<T> {
  try {
    return await act()
  } catch (error) {
    const closing = error instanceof SessionError && error.code === 'SESSION_CLOSED' && isClosing()
    if (closing && abortSignal?.aborted === false) await once(abortSignal, 'abort')
    throw error
  }
}

type Via = <T>(act: () => Promise<T>) => Promise<T>

class Helper implements Session {
  #session!: LiveSession
  /** How many ids it has made out of the one of the call. */
  #ids = 0
  /** What this call has had done before, so that asking for it once more means to go on with it. */
  readonly #asked = new Set<string>()

  constructor(private readonly call: StartingCall, private readonly via: Via) {}

  /** It may have been closed and opened again since. `told`: words were said to it under the id of the call. */
  is(session: LiveSession, told: boolean): void {
    this.#session = session
    if (told) this.#ids = Math.max(this.#ids, 1)
  }

  get name(): string {
    return this.#session.name
  }

  do(words: Words, options: DoOptions = {}): Promise<Result> {
    const { callId, abortSignal } = this.call
    const id = options.id ?? (this.#ids++ === 0 ? callId : `${callId}/${this.#ids}`)
    const again = this.#asked.has(id)
    this.#asked.add(id)
    return this.via(() => this.#session.work(words, { ...options, id }, { callId, again, abortSignal }))
  }

  say(words: Words, options?: SayOptions & { readonly after?: boolean }): Promise<void> {
    return this.via(() => this.#session.say(words, options))
  }

  note(words: Words, options?: SayOptions): Promise<void> {
    return this.via(() => this.#session.note(words, options))
  }

  stop(): Promise<readonly Said[]> {
    return this.via(() => this.#session.stop())
  }

  goOn(): Promise<void> {
    return this.via(() => this.#session.goOn())
  }

  startOver(): Promise<void> {
    return this.via(() => this.#session.startOver())
  }

  start<T>(name: string, ...given: StartArguments): Promise<Session<T>> {
    return this.via(() => this.#session.start<T>(name, ...given))
  }

  state(): Promise<State> {
    return this.via(() => this.#session.state())
  }

  history(page?: { readonly before?: number; readonly limit?: number }): Promise<HistoryPage> {
    return this.via(() => this.#session.history(page))
  }

  close(): Promise<void> {
    return this.#session.close()
  }

  on(listener: (event: SessionEvent) => void): () => void {
    return this.#session.on(listener)
  }
}

// ---------------------------------------------------------------------------
// After a crash
// ---------------------------------------------------------------------------

/** The calls of the last answer that have no result. */
export function openCalls({ pendingToolCalls = [], callIds = [] }: LoopState): readonly string[] {
  return pendingToolCalls.flatMap(({ commit }, i) => commit ? [] : callIds[i] ?? [])
}

/**
 * Each of these calls waits for a helper that does nothing but wait for a person, as
 * far as the store knows. That can take days, in which the program may end many
 * times, and none of these times was the fault of the call.
 */
export async function waitForPeople(store: SessionStore, session: string, callIds: readonly string[]): Promise<boolean> {
  if (callIds.length === 0) return false
  const waiting = new Set<string>()
  for (const { name, work = [] } of await atWork(store, session)) {
    if (await waits(store, name)) for (const { job } of work) if (job !== undefined) waiting.add(job)
  }
  return callIds.every((id) => waiting.has(jobKey.call(id)))
}

/** All there is left for it to do waits for a person. */
async function waits(store: SessionStore, session: string): Promise<boolean> {
  const { queue, loop, asks } = (await store.load(session))!
  const doing = asks.filter(({ state }) => state === 'doing').map(({ id }) => id)
  if (queue.some(({ kind }) => kind !== 'note') || (doing.length > 0 && !await waitForPeople(store, session, doing))) return false
  if (loop) return waitForPeople(store, session, openCalls(loop.state))
  const sent = await atWork(store, session)
  const all = await Promise.all(sent.map(({ name }) => waits(store, name)))
  return asks.length + sent.length > 0 && all.every((one) => one)
}

/** What it has sent out and is not done, unless somebody has to do something before it goes on. */
async function atWork(store: SessionStore, parent: string): Promise<readonly SessionRecord[]> {
  return (await store.sessions({ parent, unfinished: true })).filter(({ stopped, error }) => !stopped && !error)
}
