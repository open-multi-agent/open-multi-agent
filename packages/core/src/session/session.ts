/**
 * @fileoverview A session at work: takes in what is said, and keeps one loop going
 * for as long as there is something to answer.
 *
 * Whatever somebody asks for is stored first and acted on after, in the order it
 * was stored. So a restart finds what was asked for, and nothing that was not.
 */

import { InvalidMessageError, TokenBudgetExceededError } from '../errors.js'
import { prepareAgentPromptInput } from '../agent/input.js'
import { classifyRunFailure } from '../observability/status.js'
import type { StructuredTraceError } from '../types.js'
import { Attempt, opens, wordsToTake, type AttemptHost, type CutReason, type Notes } from './attempt.js'
import { decode, encode } from './encoding.js'
import { LiveAgent, type AgentSource, type CurrentAgent } from './live-agent.js'
import { Mirror, type Change, type ChangeOptions } from './mirror.js'
import { isPassing, retryDelay } from './retry.js'
import {
  SessionStoreError,
  type CommitResult,
  type NewEntry,
  type SessionState,
  type SessionStore,
  type StoredQueued,
} from './store.js'
import { ToolCalls } from './tool-calls.js'
import {
  SessionError,
  type Said,
  type SayOptions,
  type Session,
  type SessionEvent,
  type SessionOptions,
  type State,
  type Words,
} from './types.js'

/** How long things may take. Tests cannot wait that long. */
export interface SessionTiming {
  /** A model call fails after this long without a sign of life from the provider. */
  readonly idleTimeoutMs: number
  /** Waits before a failed model call is made again, and with their number, how often. */
  readonly retryDelaysMs: readonly number[]
  /** How long tools that were told to stop are waited for. */
  readonly stopWaitMs: number
}

/** A step that took the program down this many times in a row is not tried again. */
const MAX_CRASHES = 5

/** What makes a session that is at rest go on. */
const AWAKE: Partial<SessionState> = { stopped: false, error: null, crashes: 0 }

export interface SessionSetup {
  readonly name: string
  readonly agent: AgentSource
  readonly options?: SessionOptions
  readonly timing: SessionTiming
  readonly openStore: () => Promise<SessionStore>
  /** Called when it starts to work, and when it comes to rest. */
  readonly onWork?: (working: boolean) => void
}

export class LiveSession implements Session {
  readonly #name: string
  readonly #timing: SessionTiming
  readonly #openStore: () => Promise<SessionStore>
  readonly #onWork: ((working: boolean) => void) | undefined
  readonly #listeners = new Set<(event: SessionEvent) => void>()
  readonly #calls = new ToolCalls(() => ({ session: this.#name, round: this.#notes.round }))
  readonly #agents: LiveAgent
  #budget: number

  #opening: Promise<void> | undefined
  /** Undefined until it has been opened, which everything that uses it waits for. */
  #mirror!: Mirror
  #notes: Notes = { round: 0 }

  // The loop.
  #working = false
  #attempt: Attempt | undefined
  /** The attempt under way and the clearing up after it. */
  #inHand: Promise<number | undefined> | undefined
  /** How many want the loop to wait for them. */
  #holds = 0
  /** How many times the model call under way has failed. */
  #tries = 0
  /** Somebody has said to go on since the last model call was planned. */
  #pushed = false
  #retryAt: number | undefined
  #endWait: (() => void) | undefined

  /** The error behind `failed`, as it was thrown. After a restart, as it was stored. */
  #error: Error | undefined
  /** The store failed, so the error itself could not be stored. */
  #broken = false
  #stops = 0
  /** Numbers of the queued words that a `stop()` under way hands back. */
  readonly #returning = new Set<number>()
  #shown: string | undefined
  /** `close()` was called, and then: it is done. */
  #closing = false
  #closed = false

  constructor({ name, agent, options, timing, openStore, onWork }: SessionSetup) {
    this.#name = name
    this.#agents = new LiveAgent(agent, this.#calls)
    this.#budget = budgetOf(options)
    this.#timing = timing
    this.#openStore = openStore
    this.#onWork = onWork
    this.#open().catch(() => {})
  }

  // -------------------------------------------------------------------------
  // What can be asked of it
  // -------------------------------------------------------------------------

  async say(words: Words, options: SayOptions & { readonly after?: boolean } = {}): Promise<void> {
    const { after = false, id } = options
    const item: NewEntry = { kind: 'said', ...lineOf(words, options) }
    const result = await this.#ask((kept) => ({
      ...(id !== undefined ? { claim: id } : {}),
      enqueue: [{
        ...item,
        after,
        // After a stop or a failure it is these words that tools work for.
        ...(!after && this.#atRest(kept) ? { detail: { opens: true } } : {}),
      }],
      ...(after ? {} : this.#awake(kept)),
    }), (stored) => {
      if (!stored?.applied) {
        // Said again after the stop, so they are wanted after all.
        for (const { id: number, key } of this.#mirror.queue) if (key === id) this.#returning.delete(number)
        return
      }
      if (after) return this.#kick()
      if (this.#attempt?.cut('said')) this.#emit({ type: 'cut', why: 'said' })
      this.#goOnNow()
    })
    if (!result!.applied && !after) await this.#saidAgain(id!)
  }

  async note(words: Words, options: SayOptions = {}): Promise<void> {
    const item: NewEntry = { kind: 'note', ...lineOf(words, options) }
    await this.#ask(() => ({
      ...(options.id !== undefined ? { claim: options.id } : {}),
      enqueue: [item],
      // Now, and not when the model sees it, which may be much later.
      entries: [item],
    }), () => this.#changed())
  }

  async stop(): Promise<readonly Said[]> {
    this.#assertOpen()
    this.#stops++
    // So that words that come in meanwhile are answered after this, and do not hold it up.
    this.#holds++
    let numbers: readonly number[] = []
    try {
      let atRest: Promise<void> | undefined
      try {
        await this.#ask((kept) => ({
          state: { stopped: true, error: null },
          entries: kept.state.stopped ? [] : [{ kind: 'stopped' }],
          ...stopCalls(kept),
        }), () => {
          this.#error = undefined
          this.#broken = false
          numbers = this.#mirror.queue.filter(({ kind, after }) => kind !== 'note' && !after).map(({ id }) => id)
          for (const number of numbers) this.#returning.add(number)
          atRest = this.#comeToRest()
        })
      } finally {
        // Also when it could not be stored: it has to come to rest all the same.
        await (atRest ?? this.#comeToRest())
      }
      return await this.#handBack(numbers)
    } finally {
      for (const number of numbers) this.#returning.delete(number)
      this.#holds--
      this.#kick()
    }
  }

  async goOn(): Promise<void> {
    await this.#ask(
      (kept) => this.#atRest(kept) ? {
        ...this.#awake(kept),
        ...(kept.state.error?.code === MAX_TURNS ? countAnew(kept) : {}),
      } : undefined,
      () => this.#goOnNow(),
    )
  }

  async startOver(): Promise<void> {
    this.#holds++
    const stops = this.#stops
    try {
      let atRest: Promise<unknown> | undefined
      await this.#ask(stopCalls, () => { atRest = this.#comeToRest() })
      await atRest
      await this.#ask((kept) => ({
        // Unless somebody has stopped it in the meantime.
        state: { ...AWAKE, stopped: stops !== this.#stops },
        // The calls go with the loop, so this is the last chance to say what became of them.
        entries: [...(this.#settleCalls(kept)?.entries ?? []), { kind: 'fresh' }],
        context: { from: 0, items: [] },
        loop: null,
      }), () => {
        this.#error = undefined
        this.#broken = false
        this.#notes = { round: 0, owed: this.#notes.owed }
        this.#tries = 0
      })
    } finally {
      this.#holds--
      this.#kick()
    }
  }

  async state(): Promise<State> {
    this.#assertOpen()
    await this.#open()
    return this.#state()
  }

  on(listener: (event: SessionEvent) => void): () => void {
    // Wrapped, so that the same function can listen twice and stop once.
    const own = (event: SessionEvent): void => listener(event)
    this.#listeners.add(own)
    return () => void this.#listeners.delete(own)
  }

  // -------------------------------------------------------------------------
  // For whoever opened it
  // -------------------------------------------------------------------------

  /** It was opened once more, which may bring another agent and another budget. */
  reopen(agent: AgentSource, options: SessionOptions | undefined): void {
    const budget = options === undefined ? this.#budget : budgetOf(options)
    this.#agents.replace(agent)
    this.#budget = budget
    this.#open()
      .then(() => this.#commit((kept) => this.#affordableAgain(kept) ? { state: { error: null } } : undefined, {
        then: (result) => {
          if (result !== undefined) this.#goOnNow()
        },
      }))
      .catch(() => {})
  }

  /**
   * Put it down properly. What does not come to rest in time is left as it is, as
   * if the power had gone, except that it does not count as a crash.
   */
  async close(): Promise<void> {
    if (this.#closing) return
    this.#closing = true
    try {
      await this.#open()
    } catch {
      this.#closed = true
      return
    }
    await this.#inTime(this.#halt('closed'))
    try {
      await this.#mirror.commit(() => this.#mirror.exists ? {
        ...this.#settleCalls(this.#mirror),
        state: { closedCleanly: true },
      } : undefined, { flush: true, then: () => { this.#closed = true } })
    } finally {
      this.#closed = true
    }
  }

  // -------------------------------------------------------------------------
  // Opening
  // -------------------------------------------------------------------------

  /** Read it from the store. After a failure, the next one who needs it tries again. */
  #open(): Promise<void> {
    return this.#opening ??= this.#load().catch((error: unknown) => {
      this.#opening = undefined
      if (!this.#closing) this.#emit({ type: 'error', error: asError(error) })
      throw error
    })
  }

  async #load(): Promise<void> {
    const mirror = await Mirror.load(await this.#openStore(), this.#name)
    const { loop, state } = mirror
    if (loop) {
      const first = await mirror.newest(opens)
      this.#notes = { round: first?.id ?? 0, setup: loop.setup }
      if (loop.pendingToolCalls) this.#calls.expect(loop.pendingToolCalls, loop.callIds)
    } else if (mirror.context.length > 0) {
      const answer = await mirror.newest(({ kind }) => kind === 'answer')
      this.#notes = { round: 0, setup: answer?.detail?.['setup'] as string | undefined }
    }

    const atWork = !state.stopped && !state.error && wordsLeft(mirror)
    const crashes = state.crashes + (atWork && !state.closedCleanly ? 1 : 0)
    const error = atWork && crashes >= MAX_CRASHES
      ? new SessionError('SESSION_KEEPS_CRASHING', `The program died ${crashes} times in a row while session `
        + `"${this.#name}" worked on the same step, so it is not tried again until somebody says so.`)
      : undefined
    await mirror.commit(() => mirror.exists ? {
      ...this.#settleCalls(mirror),
      state: {
        closedCleanly: false,
        crashes,
        ...(error ? { error: classifyRunFailure(error).errorInfo } : {}),
        ...(this.#affordableAgain(mirror) ? { error: null } : {}),
      },
    } : undefined)

    this.#mirror = mirror
    this.#error = error ?? (mirror.state.error ? fromStored(mirror.state.error) : undefined)
    if (error) this.#emit({ type: 'error', error })
    this.#kick()
  }

  /** It had run out of budget, and the budget has been raised since. */
  #affordableAgain({ state }: Mirror): boolean {
    return state.error?.code === BUDGET_EXCEEDED && total(state) < this.#budget
  }

  // -------------------------------------------------------------------------
  // Storing
  // -------------------------------------------------------------------------

  /** Store what somebody asked for, for good, and act on it. */
  #ask(
    build: (kept: Mirror) => Change | undefined, then: (result: CommitResult | undefined) => void,
  ): Promise<CommitResult | undefined> {
    if (this.#closing) return Promise.reject(closedError())
    return this.#commit(build, { flush: true, then })
  }

  async #commit(
    build: (kept: Mirror) => Change | undefined, options?: ChangeOptions,
  ): Promise<CommitResult | undefined> {
    await this.#open()
    try {
      return await this.#mirror.commit(() => {
        if (this.#closed) throw closedError()
        return build(this.#mirror)
      }, options)
    } catch (error) {
      // Anything else is about what was to be stored, not about the store.
      if (error instanceof SessionStoreError && error.code !== 'SESSION_STORE_INVALID') this.#break(error)
      throw error
    }
  }

  /** Nothing can be stored, so nothing may go on. */
  #break(error: Error): void {
    if (this.#broken) return
    this.#broken = true
    this.#error = error
    this.#halt('broken')
    this.#emit({ type: 'error', error })
    this.#changed()
  }

  #atRest({ state }: Mirror): boolean {
    return state.stopped || Boolean(state.error) || this.#broken
  }

  /** The change that makes it go on, if it is at rest. */
  #awake(kept: Mirror): Change {
    return this.#atRest(kept) ? { state: AWAKE } : {}
  }

  /**
   * Take words off the queue and return them, last of all in a stop: until then
   * nobody has them but the store. Those that were said again stay.
   */
  async #handBack(numbers: readonly number[]): Promise<readonly Said[]> {
    if (numbers.length === 0) return []
    let words: readonly StoredQueued[] = []
    await this.#commit((kept) => {
      words = kept.queue.filter(({ id }) => numbers.includes(id) && this.#returning.has(id))
      return {
        dequeue: words.map(({ id }) => id),
        // So that the same words can be said again.
        release: words.flatMap(({ key }) => key ?? []),
      }
    }, { flush: true })
    return words.map(asSaid)
  }

  // -------------------------------------------------------------------------
  // The loop
  // -------------------------------------------------------------------------

  #mayWork(): boolean {
    return !this.#closing && !this.#broken && this.#holds === 0
      && !this.#atRest(this.#mirror) && wordsLeft(this.#mirror)
  }

  /** Get going, unless it is already or there is nothing to do. */
  #kick(): void {
    if (!this.#working && this.#mirror && this.#mayWork()) {
      this.#working = true
      this.#onWork?.(true)
      void this.#work()
    }
    this.#changed()
  }

  /** Somebody wants it to go on right now, whatever it was resting or waiting for. */
  #goOnNow(): void {
    this.#error = undefined
    this.#broken = false
    this.#tries = 0
    this.#pushed = true
    this.#endWait?.()
    this.#kick()
  }

  async #work(): Promise<void> {
    while (this.#mayWork()) {
      this.#inHand = this.#attemptOnce()
      const wait = await this.#inHand
      this.#inHand = undefined
      if (wait !== undefined && !this.#pushed && this.#mayWork()) await this.#wait(wait)
    }
    this.#working = false
    this.#onWork?.(false)
    this.#changed()
  }

  /** One attempt, and what has to be settled after it. Returns how long to wait before the next one. */
  async #attemptOnce(): Promise<number | undefined> {
    this.#pushed = false
    // Here from the start, so that whoever wants it to end finds it.
    const attempt = this.#attempt = new Attempt(this.#host())
    this.#changed()
    try {
      await this.#commit((kept) => this.#settleCalls(kept))
      await this.#commit((kept) => kept.queue.some(opens) ? countAnew(kept) : undefined)
      const outcome = await attempt.run()
      this.#attempt = undefined
      await this.#commit((kept) => this.#settleCalls(kept))
      if (outcome.kind !== 'failed') return undefined
      const { error, info } = outcome
      const wait = isPassing(error, info, this.#agents.connection.sent)
        ? retryDelay(error, ++this.#tries, this.#timing.retryDelaysMs)
        : undefined
      if (wait === undefined && !this.#pushed) await this.#fail(error, info)
      else this.#emit({ type: 'cut', why: 'retry' })
      return wait
    } catch (error) {
      // The store, as a rule, and then this has been said already.
      if (!this.#closed) this.#break(asError(error))
      return undefined
    } finally {
      this.#attempt = undefined
    }
  }

  async #wait(ms: number): Promise<void> {
    this.#retryAt = Date.now() + ms
    this.#changed()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1))
      this.#endWait = () => {
        clearTimeout(timer)
        resolve()
      }
    })
    this.#endWait = undefined
    this.#retryAt = undefined
  }

  /** End what is going on. What is returned settles when it has come to rest. */
  #halt(why: CutReason): Promise<unknown> | undefined {
    if (this.#attempt?.cut(why) && why === 'stopped') this.#emit({ type: 'cut', why })
    this.#endWait?.()
    return this.#inHand
  }

  /** True when it settles before nobody wants to wait any longer. */
  async #inTime(halting: Promise<unknown> | undefined): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), this.#timing.stopWaitMs)
    })
    try {
      return await Promise.race([Promise.resolve(halting).then(() => true), late])
    } finally {
      clearTimeout(timer)
    }
  }

  /** End what is going on because somebody stops it, and say what became of the tools. */
  async #comeToRest(): Promise<void> {
    const attempt = this.#attempt
    const halting = this.#halt('stopped')
    if (!await this.#inTime(halting)) {
      // A tool does not listen. It may go on for as long as it likes, but without us.
      attempt?.leave()
      await halting
    }
    // The attempt has done this, unless there was none, as in a session just opened.
    if (!this.#closed && !this.#broken) await this.#commit((kept) => kept.loop?.stopping ? this.#settleCalls(kept) : undefined)
  }

  /** It cannot go on by itself. */
  async #fail(error: Error, info: StructuredTraceError): Promise<void> {
    await this.#commit((kept) => kept.state.stopped ? undefined : { state: { error: info } }, {
      then: (result) => {
        if (result === undefined) return
        this.#error = error
        this.#emit({ type: 'error', error })
      },
    })
  }

  #host(): AttemptHost {
    return {
      name: this.#name,
      mirror: this.#mirror,
      notes: this.#notes,
      agents: this.#agents,
      calls: this.#calls,
      idleTimeoutMs: this.#timing.idleTimeoutMs,
      commit: (build, options) => this.#commit(build, {
        ...options,
        then: (result) => {
          options?.then?.(result)
          this.#changed()
        },
      }),
      refuse: (turn, agent) => this.#refuse(turn, agent),
      heard: () => { this.#tries = 0 },
      answered: (output) => this.#emit({ type: 'answer', output }),
    }
  }

  #refuse(turn: number, { agent, config: { maxTurns = Infinity } }: CurrentAgent): Error | undefined {
    this.#pushed = false
    const spent = total(this.#mirror.state)
    if (spent >= this.#budget) return new TokenBudgetExceededError(agent.name, spent, this.#budget)
    if (turn <= maxTurns) return undefined
    return new SessionError(MAX_TURNS, `Agent "${agent.name}" asked the model ${maxTurns} times `
      + 'in one round, which is its maxTurns, and there is still no answer.')
  }

  /**
   * Tool calls that did not end the usual way. Those that somebody stopped get a
   * result that says so, and are not made again. Others that were done after the
   * loop had gone get their result. The rest is made again. That includes a call
   * that failed after it had been told to stop, because such an error only says
   * that it was interrupted.
   */
  #settleCalls({ loop }: Mirror): Change | undefined {
    if (!loop?.pendingToolCalls) return undefined
    const { stopping = false, ...rest } = loop
    const entries: NewEntry[] = []
    const pendingToolCalls = loop.pendingToolCalls.map((pending, i) => {
      if (pending.commit) return pending
      const commit = stopping ? this.#calls.stopped(i) : this.#calls.returned(i)
      if (commit === undefined) return pending
      entries.push(this.#calls.entry(i, commit, stopping))
      return { call: pending.call, commit }
    })
    return entries.length === 0 ? undefined : { entries, loop: { state: { ...rest, pendingToolCalls } } }
  }

  // -------------------------------------------------------------------------
  // Telling
  // -------------------------------------------------------------------------

  #state(): State {
    const { state, queue } = this.#mirror
    return {
      doing: this.#working || this.#holds > 0 ? 'working'
        : this.#error ? 'failed'
          : state.stopped ? 'stopped'
            : 'idle',
      unread: queue.filter(({ kind }) => kind !== 'note').map(asSaid),
      ...(this.#error && !this.#working ? { error: this.#error } : {}),
      ...(this.#retryAt !== undefined ? { retryAt: this.#retryAt } : {}),
    }
  }

  /** Tell about the state if it is another one. */
  #changed(): void {
    if (this.#closing || !this.#mirror) return
    const { doing, retryAt, error } = this.#state()
    const unread = this.#mirror.queue.filter(({ kind }) => kind !== 'note').map(({ id }) => id)
    const shown = JSON.stringify([doing, retryAt, error?.message, unread])
    if (shown === this.#shown) return
    this.#shown = shown
    this.#emit({ type: 'state', state: this.#state() })
  }

  #emit(event: SessionEvent): void {
    if (this.#closed) return
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch {
        // Whoever shows the session must not be able to stop it.
      }
    }
  }

  #assertOpen(): void {
    if (this.#closing) throw closedError()
  }

  /**
   * Words that were said before are not counted twice. But when the session is at
   * rest and has not answered them yet, saying them again is asking it to go on.
   */
  async #saidAgain(id: string): Promise<void> {
    const mirror = this.#mirror
    if (!this.#atRest(mirror)) return
    const waiting = mirror.queue.some(({ key }) => key === id)
      || (mirror.loop !== undefined
        && (await mirror.newest((entry) => entry.key === id || opens(entry)))?.key === id)
    if (waiting) await this.goOn()
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_TURNS = 'SESSION_MAX_TURNS'
const BUDGET_EXCEEDED = 'TOKEN_BUDGET_EXCEEDED'

function closedError(): SessionError {
  return new SessionError('SESSION_CLOSED', 'The session has been closed.')
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** An error that was stored, good enough to show and to tell apart by its `code`. */
function fromStored({ name, message, code, kind, httpStatus }: StructuredTraceError): Error {
  const error = new Error(message ?? 'The session could not go on.')
  if (name !== undefined) error.name = name
  return Object.assign(error, {
    kind,
    ...(code !== undefined ? { code } : {}),
    ...(httpStatus !== undefined ? { status: httpStatus } : {}),
  })
}

function budgetOf({ maxTokenBudget = Infinity }: SessionOptions = {}): number {
  if (!(maxTokenBudget > 0)) throw new TypeError('maxTokenBudget must be a number above 0.')
  return maxTokenBudget
}

function total({ spent }: SessionState): number {
  return spent.input_tokens + spent.output_tokens
}

/** `maxTurns` counts from here. Only while no attempt is under way, which has a count of its own. */
function countAnew({ loop }: Mirror): Change | undefined {
  return loop && { loop: { state: { ...loop, turns: 0 } } }
}

/** From here on the calls under way are not to be made again, whatever happens before they return. */
function stopCalls({ loop }: Mirror): Change | undefined {
  return loop?.pendingToolCalls && { loop: { state: { ...loop, stopping: true } } }
}

/** There is something the model has not answered. */
function wordsLeft(mirror: Mirror): boolean {
  return mirror.loop !== undefined || wordsToTake(mirror).length > 0
}

/** Words as they go into the store: checked, and out of the caller's reach. */
function lineOf(words: Words, { id, data }: SayOptions): Omit<NewEntry, 'kind'> {
  const { content } = prepareAgentPromptInput(words as string).message
  if (content.every((block) => block.type === 'text' && block.text.trim() === '')) {
    throw new InvalidMessageError('There are no words to say. Providers refuse an empty message.')
  }
  const copy = <T>(value: T, what: string): T => decode<T>(encode(value, what))
  return {
    at: Date.now(),
    words: copy(words, 'words'),
    ...(id !== undefined ? { key: id } : {}),
    ...(data !== undefined ? { data: copy(data, 'data') } : {}),
  }
}

function asSaid({ key, words, data }: StoredQueued): Said {
  return {
    ...(key !== undefined ? { id: key } : {}),
    words: words as Words,
    ...(data !== undefined ? { data } : {}),
  }
}
