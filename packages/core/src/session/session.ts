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
import { modelOutputFromToolResult } from '../tool/result.js'
import type { StructuredTraceError, ToolResult } from '../types.js'
import { Acts } from './acts.js'
import { Asks, type AsksChange, type Outcome } from './asks.js'
import { Attempt, opens, wordsToTake, type AttemptHost, type CommitOptions, type CutReason, type Notes } from './attempt.js'
import { asData, copy } from './encoding.js'
import { asAsk, asEntry } from './entries.js'
import { LiveAgent, type AgentSource, type CurrentAgent } from './live-agent.js'
import { Mirror, type Change } from './mirror.js'
import { addCalls } from './on-turn.js'
import { Recording, letGo, takeJournal, type Scope } from './recording.js'
import { isPassing, retryDelay } from './retry.js'
import {
  SessionStoreError,
  type CommitResult,
  type LoopState,
  type NewEntry,
  type SessionState,
  type SessionStore,
  type StoredAsk,
  type StoredEntry,
  type StoredQueued,
} from './store.js'
import { ToolCalls, lostAfter, type About } from './tool-calls.js'
import {
  SessionError,
  type Answer,
  type AnswerOptions,
  type Ask,
  type HistoryPage,
  type Plan,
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

type CutEvent = SessionEvent & { type: 'cut' }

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
  readonly onAsk?: (ask: Ask) => void
  /** Called when there is something for it to do or to wait for, and when there no longer is. */
  readonly onBusy?: (busy: boolean) => void
}

export class LiveSession implements Session {
  readonly #name: string
  readonly #timing: SessionTiming
  readonly #openStore: () => Promise<SessionStore>
  readonly #onAsk: ((ask: Ask) => void) | undefined
  readonly #onBusy: ((busy: boolean) => void) | undefined
  readonly #listeners = new Set<(event: SessionEvent) => void>()
  readonly #acts = new Acts((build, options) => this.#store(build, options))
  readonly #asks = new Asks({
    canAsk: () => this.#onAsk !== undefined,
    asks: () => this.#mirror.asks,
    acts: () => this.#mirror.acts,
    commit: (build, options) => this.#store(() => withReport(build()), { ...options, then: () => this.#kick() }),
    tool: (name) => this.#agents.tool(name),
    carryOut: (tool, ask, abortSignal) => {
      const act = async (): Promise<Outcome> => outcomeOf(await this.#forAsk(ask, abortSignal, (plan, about) =>
        this.#agents.carryOut(tool, plan, about, abortSignal)))
      return this.#recording?.carriedOut(ask, this.#scope(), act) ?? act()
    },
    lookBack: async (tool, ask, abortSignal) => {
      const found = await this.#forAsk(ask, abortSignal, (plan, about) => this.#agents.lookBack(tool, plan, about, abortSignal))
      return found?.done ? { done: true, outcome: outcomeOf(found.result) } : found
    },
    cannotGoOn: async (thrown) => {
      const error = asError(thrown)
      const { errorInfo } = classifyRunFailure(error, { kind: 'callback' })
      await this.#store((kept) => this.#atRest(kept) ? undefined : { state: { error: errorInfo } }, {
        then: (result) => {
          if (result !== undefined) this.#failed(error)
          // It stays stopped, but somebody has to hear of it.
          else if (this.#mirror.state.stopped) this.#emit({ type: 'error', error })
        },
      }).catch(() => {})
    },
  }, this.#acts)
  readonly #calls = new ToolCalls({
    acts: this.#acts,
    asks: this.#asks,
    mirror: () => this.#mirror,
    about: () => ({ session: this.#name, round: this.#notes.round }),
    reported: (progress) => this.#emit({ type: 'progress', ...progress }),
  })
  readonly #agents: LiveAgent
  #budget: number
  #onTurn: SessionOptions['onTurn']

  #opening: Promise<void> | undefined
  /** Undefined until it has been opened, which everything that uses it waits for. */
  #mirror!: Mirror
  #notes: Notes = { round: 0 }
  readonly #journal: ReturnType<typeof takeJournal>
  #recording: Recording | undefined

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
  /** What has arrived of an answer, until that is stored or void. */
  #text = ''

  /** The error behind `failed`, as it was thrown. After a restart, as it was stored. */
  #error: Error | undefined
  /** The store failed, so the error itself could not be stored. */
  #broken = false
  #stops = 0
  /** Numbers of the queued words that a `stop()` under way hands back. */
  readonly #returning = new Set<number>()
  /** Queued words as others get them: copies, because the model is still to see these. */
  readonly #unread = new WeakMap<StoredQueued, Said>()
  #shown: string | undefined
  /** Why it could not be read from the store, the last time. */
  #unreadable: string | undefined
  /** `close()` was called, and then: it is done. */
  #closing = false
  #closed = false

  constructor({ name, agent, options, timing, openStore, onAsk, onBusy }: SessionSetup) {
    this.#name = name
    this.#agents = new LiveAgent(agent, this.#calls)
    this.#budget = budgetOf(options)
    this.#onTurn = options?.onTurn
    this.#timing = timing
    this.#openStore = openStore
    this.#journal = takeJournal(options?.journal, name)
    this.#onAsk = onAsk
    this.#onBusy = onBusy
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
    }), {
      then: (stored) => {
        if (!stored?.applied) {
          // Said again after the stop, so they are wanted after all.
          for (const { id: number, key } of this.#mirror.queue) if (key === id) this.#returning.delete(number)
          return
        }
        if (after) return this.#kick()
        if (this.#attempt?.cut('said')) this.#cut('said')
        this.#goOnNow()
      },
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
    }))
  }

  async stop(): Promise<readonly Said[]> {
    this.#assertOpen()
    this.#stops++
    // So that words that come in meanwhile are answered after this, and do not hold it up.
    this.#holds++
    let numbers: readonly number[] = []
    try {
      let atRest: Promise<void> | undefined
      let loop: LoopState | undefined
      try {
        await this.#ask((kept) => {
          loop = kept.loop
          return {
            state: { stopped: true, error: null },
            entries: [
              ...this.#half(),
              // It was complete, and nobody waits for the program to say so any more.
              ...(loop?.answer ? [loop.answer] : []),
              ...(kept.state.stopped ? [] : [{ kind: 'stopped' as const }]),
            ],
            ...(loop?.answer ? { loop: null } : stopCalls(kept)),
          }
        }, {
          first: () => {
            this.#error = undefined
            this.#broken = false
            numbers = this.#mirror.queue.filter(({ kind, after }) => kind !== 'note' && !after).map(({ id }) => id)
            for (const number of numbers) this.#returning.add(number)
            atRest = this.#comeToRest()
            if (!this.#attempt?.complete) this.#drop('stopped')
          },
          then: () => {
            if (loop?.answer) this.#answered(loop.answer.words as string, loop.lastRequest)
            void this.#asks.resume()
          },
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
      { then: () => this.#goOnNow() },
    )
  }

  async startOver(): Promise<void> {
    this.#holds++
    const stops = this.#stops
    try {
      let atRest: Promise<unknown> | undefined
      await this.#ask(stopCalls, { first: () => { atRest = this.#comeToRest() } })
      await atRest
      let waiting: NewEntry | undefined
      let known: Mirror['context'] = []
      await this.#ask((kept) => {
        known = kept.context
        waiting = kept.loop?.answer
        return {
          // Unless somebody has stopped it in the meantime.
          state: { ...AWAKE, stopped: stops !== this.#stops },
          // These go with the loop, so this is the last chance to say what became of them.
          entries: [...(this.#settleCalls(kept)?.entries ?? []), ...(waiting ? [waiting] : []), { kind: 'fresh' }],
          context: { from: 0, items: [] },
          loop: null,
        }
      }, {
        first: () => {
          this.#error = undefined
          this.#broken = false
          this.#recording?.forget(known, this.#scope())
          this.#notes = { round: 0, owed: this.#notes.owed }
          this.#tries = 0
        },
        then: () => {
          if (waiting) this.#answered(waiting.words as string)
          void this.#asks.resume()
        },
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

  async history(page?: { readonly before?: number; readonly limit?: number }): Promise<HistoryPage> {
    this.#assertOpen()
    await this.#open()
    const { items, earlier } = await this.#mirror.entries(page)
    const entries = await Promise.all(items.map(async (entry) =>
      asEntry(entry, entry.kind === 'ask' ? await this.#mirror.ask(askIdOf(entry)) : undefined)))
    return { items: entries.reverse(), ...(earlier !== undefined ? { earlier } : {}) }
  }

  on(listener: (event: SessionEvent) => void): () => void {
    // Wrapped, so that the same function can listen twice and stop once.
    const own = (event: SessionEvent): void => listener(event)
    this.#listeners.add(own)
    // Here and not when it asks, because by the time it is answered more may have happened.
    if (this.#mirror && !this.#closed) this.#send(own, { type: 'state', state: this.#state() })
    return () => void this.#listeners.delete(own)
  }

  // -------------------------------------------------------------------------
  // For whoever opened it
  // -------------------------------------------------------------------------

  /** Somebody answers an ask of this session, see {@link Asks.answer}. */
  async answer(id: string, kind: Answer['kind'], options?: AnswerOptions): Promise<boolean> {
    await this.#open()
    return this.#asks.answer(id, kind, options)
  }

  /** One ask of this session, whatever became of it. */
  async ask(id: string): Promise<StoredAsk | undefined> {
    await this.#open()
    return this.#mirror.ask(id)
  }

  /** The newest of its asks, or of those that are open. */
  async asked(all: boolean): Promise<readonly StoredAsk[]> {
    await this.#open()
    return this.#mirror.asked(all)
  }

  /** It was opened once more, which may bring another agent and other options. */
  reopen(agent: AgentSource, options: SessionOptions | undefined): void {
    const budget = options === undefined ? this.#budget : budgetOf(options)
    this.#agents.replace(agent)
    this.#budget = budget
    if (options !== undefined) this.#onTurn = options.onTurn
    this.#open()
      .then(() => this.#commit((kept) => this.#affordableAgain(kept) ? { state: { error: null } } : undefined, {
        then: (result) => {
          if (result !== undefined) this.#goOnNow()
        },
      }))
      .catch(() => {})
  }

  /**
   * Put it down properly. The model is not waited for, and tools are told to stop.
   * Only what somebody agreed to is not disturbed. What does not come to rest in
   * time is left as it is, as if the power had gone, except that it does not count
   * as a crash.
   */
  async close(): Promise<void> {
    if (this.#closing) return
    this.#closing = true
    try {
      await this.#putDown()
    } finally {
      if (this.#journal) letGo(this.#journal, this.#name)
    }
  }

  async #putDown(): Promise<void> {
    try {
      await this.#open()
    } catch {
      this.#closed = true
      return
    }
    await this.#inTime(Promise.all([this.#halt('closed'), this.#asks.finish()]))
    this.#asks.leave()
    const end = (entries: readonly StoredEntry[] = []): void => {
      this.#drop('closed')
      this.#tell(entries, [])
      this.#changed()
      this.#closed = true
    }
    try {
      await this.#mirror.commit(() => this.#mirror.exists ? {
        ...this.#settleCalls(this.#mirror),
        state: { closedCleanly: true },
      } : undefined, { flush: true, then: (_result, entries) => end(entries) })
    } finally {
      end()
      if (this.#recording) {
        const { error, stopped } = this.#mirror.state
        await this.#inTime(this.#recording.close(error ? 'error' : stopped ? 'cancelled' : 'ok'))
        this.#recording.end()
      }
    }
  }

  // -------------------------------------------------------------------------
  // Opening
  // -------------------------------------------------------------------------

  /** Read it from the store. After a failure, the next one who needs it tries again. */
  #open(): Promise<void> {
    return this.#opening ??= this.#load().catch((thrown: unknown) => {
      this.#opening = undefined
      const error = asError(thrown)
      const told = this.#unreadable === error.message
      this.#unreadable = error.message
      // Once, or a listener that then asks for the state would be told again because it asked.
      if (!this.#closing && !told) this.#emit({ type: 'error', error })
      throw thrown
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
    let added: readonly StoredEntry[] = []
    await mirror.commit(() => mirror.exists ? {
      ...this.#settleCalls(mirror),
      state: {
        closedCleanly: false,
        crashes,
        ...(error ? { error: classifyRunFailure(error).errorInfo } : {}),
        ...(this.#affordableAgain(mirror) ? { error: null } : {}),
      },
    } : undefined, { then: (_result, entries) => { added = entries } })

    this.#mirror = mirror
    this.#error = error ?? (mirror.state.error ? fromStored(mirror.state.error) : undefined)
    // Everybody who listens begins with the state, whatever else there is to tell.
    this.#changed()
    this.#tell(added, [])
    if (error) this.#emit({ type: 'error', error })
    if (this.#journal) await this.#record(this.#journal)
    await this.#asks.resume()
    this.#kick()
  }

  async #record(journal: NonNullable<ReturnType<typeof takeJournal>>): Promise<void> {
    // It is there already when opening had failed after this.
    this.#recording ??= await Recording.open(journal, this.#name, [this.#mirror.context], (error) => {
      this.#emit({ type: 'unrecorded', error: asError(error) })
    })
    // What was stored right before a crash may not be in it.
    for (const ask of this.#mirror.asks.values()) this.#recording?.asked(ask, this.#scope())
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
    build: (kept: Mirror) => Change | undefined, options?: Pick<CommitOptions, 'first' | 'then'>,
  ): Promise<CommitResult | undefined> {
    if (this.#closing) return Promise.reject(closedError())
    return this.#commit(build, { ...options, flush: true })
  }

  async #commit(
    build: (kept: Mirror) => Change | undefined, options?: CommitOptions,
  ): Promise<CommitResult | undefined> {
    await this.#open()
    return this.#store(build, options)
  }

  /**
   * Store a change and tell about all that it leads to, in one go: the new entries
   * first and the state last. So nobody sees a call that is over and has no entry,
   * or words that are in the history and still waiting.
   */
  async #store(
    build: (kept: Mirror) => Change | undefined, { flush, first, then }: CommitOptions = {},
  ): Promise<CommitResult | undefined> {
    try {
      return await this.#mirror.commit(() => {
        if (this.#closed) throw closedError()
        return build(this.#mirror)
      }, {
        flush,
        then: (result, entries, asks) => {
          first?.(result)
          this.#tell(entries, asks)
          then?.(result)
          this.#changed()
        },
      })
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
    this.#halt('broken')
    this.#failed(error)
    this.#changed()
  }

  #atRest({ state }: Mirror): boolean {
    return state.stopped || Boolean(state.error) || this.#broken
  }

  /** The change that makes it go on, if it is at rest. */
  #awake(kept: Mirror): Change {
    if (!this.#atRest(kept)) return {}
    // What took the program down may have been mended, and is tried again.
    return { state: AWAKE, ...(kept.loop?.lost ? { loop: { state: { ...kept.loop, lost: undefined } } } : {}) }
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
    // Something may be left from when nothing could be stored.
    void this.#asks.resume()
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
    this.#changed()
  }

  /** One attempt, and what has to be settled after it. Returns how long to wait before the next one. */
  async #attemptOnce(): Promise<number | undefined> {
    this.#pushed = false
    // Here from the start, so that whoever wants it to end finds it.
    const attempt = this.#attempt = new Attempt(this.#host())
    this.#changed()
    try {
      await this.#commit((kept) => kept.queue.some(opens) ? countAnew(kept) : undefined)
      const outcome = await attempt.run()
      this.#attempt = undefined
      await this.#commit((kept) => this.#settleCalls(kept))
      if (outcome.kind !== 'failed') return undefined
      const { error, info } = outcome
      const wait = isPassing(error, info, this.#agents.connection.sent)
        ? retryDelay(error, ++this.#tries, this.#timing.retryDelaysMs)
        : undefined
      if (wait === undefined && await this.#fail(error, info)) return undefined
      // An answer that waits for the word of the program has not been given up.
      if (!this.#mirror.loop?.answer) this.#cut('retry')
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
      const timer = setTimeout(() => this.#endWait?.(), Math.min(ms, 2 ** 31 - 1))
      this.#endWait = () => {
        clearTimeout(timer)
        this.#endWait = undefined
        this.#retryAt = undefined
        resolve()
      }
    })
  }

  /** End what is going on. What is returned settles when it has come to rest. */
  #halt(why: CutReason): Promise<unknown> | undefined {
    if (this.#attempt?.cut(why) && why === 'stopped') this.#cut(why)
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
      // With a complete answer it is only the store that takes its time.
      if (!attempt?.complete) attempt?.leave()
      await halting
    }
    // Of an answer that was complete, and came to nothing but blanks.
    this.#drop('stopped')
    // The attempt has done this, unless there was none, as in a session just opened.
    if (!this.#closed && !this.#broken) await this.#commit((kept) => kept.loop?.stopping ? this.#settleCalls(kept) : undefined)
  }

  /** It cannot go on by itself, unless somebody has said to in the meantime. Then this returns false. */
  async #fail(error: Error, info: StructuredTraceError): Promise<boolean> {
    let pushed = false
    await this.#commit((kept) => {
      pushed = this.#pushed
      // An ask may have said so already, for the same reason.
      return pushed || kept.state.stopped || kept.state.error ? undefined : { state: { error: info } }
    }, {
      then: (result) => {
        if (result !== undefined) this.#failed(error)
      },
    })
    return !pushed
  }

  #host(): AttemptHost {
    return {
      name: this.#name,
      mirror: this.#mirror,
      notes: this.#notes,
      agents: this.#agents,
      calls: this.#calls,
      recording: this.#recording,
      idleTimeoutMs: this.#timing.idleTimeoutMs,
      commit: (build, options) => this.#commit(build, options),
      settleCalls: () => this.#commit((kept) => this.#settleCalls(kept)),
      onTurn: () => this.#onTurn,
      onTurnFailed: () => { this.#pushed = false },
      refuse: (turn, agent) => this.#refuse(turn, agent),
      arrived: (piece) => {
        this.#text += piece
        this.#emit({ type: 'text', piece })
      },
      heard: () => { this.#tries = 0 },
      settled: (keep) => {
        if (keep) this.#text = ''
        this.#drop('retry')
      },
      paid: (cost) => this.#emit({ type: 'usage', session: this.#name, ...cost }),
      answered: (output, lastRequest) => this.#answered(output, lastRequest),
      failed: (error) => this.#failed(error),
    }
  }

  #refuse(turn: number, { agent, config: { maxTurns = Infinity } }: CurrentAgent): Error | undefined {
    this.#pushed = false
    const spent = total(this.#mirror.state)
    if (spent >= this.#budget) return new TokenBudgetExceededError(agent.name, spent, this.#budget)
    // The model wants it again each time, and each time is paid for.
    const deadly = this.#mirror.loop?.lost?.find((name, _i, all) => all.filter((other) => other === name).length >= MAX_CRASHES)
    if (deadly !== undefined) {
      return new SessionError('SESSION_KEEPS_CRASHING', `The program died ${MAX_CRASHES} times while the tool "${deadly}" `
        + 'was at work, so the model is not asked again until somebody says so.')
    }
    if (turn <= maxTurns) return undefined
    return new SessionError(MAX_TURNS, `Agent "${agent.name}" asked the model ${maxTurns} times `
      + 'in one round, which is its maxTurns, and there is still no answer.')
  }

  /**
   * Tool calls that did not end the usual way. Those that somebody stopped get a
   * result that says so, and are not made again. Others that were done after the
   * loop had gone get their result. Those that must not be made twice get what is
   * known about them. The rest is made again. That includes a call that failed after
   * it had been told to stop, because such an error only says that it was interrupted.
   */
  #settleCalls({ loop }: Mirror): Change | undefined {
    if (!loop?.pendingToolCalls) return undefined
    const { stopping = false, ...rest } = loop
    const entries: NewEntry[] = []
    const pendingToolCalls = loop.pendingToolCalls.map((pending, i) => {
      if (pending.commit) return pending
      const commit = stopping ? this.#calls.stopped(i) : this.#calls.returned(i)
      if (commit === undefined) return pending
      entries.push(this.#calls.entry(i, commit, { turn: loop.review?.turn, stopped: stopping }))
      return { call: pending.call, commit }
    })
    return entries.length === 0 ? undefined : {
      entries, loop: { state: { ...rest, pendingToolCalls, lost: lostAfter(rest.lost, entries) } },
    }
  }

  /** Call the tool of an ask, with a copy of the plan. Until it returns, it can tell how far it is. */
  async #forAsk<T>(
    { id, tool, plan, round }: StoredAsk, abortSignal: AbortSignal, call: (plan: Plan, about: About) => Promise<T>,
  ): Promise<T> {
    let returned = false
    const progress = (text: string): void => {
      if (!returned && !abortSignal.aborted) this.#emit({ type: 'progress', callId: id, tool, text })
    }
    try {
      return await call(copy(plan, 'plan'), { session: this.#name, round, callId: id, progress })
    } finally {
      returned = true
    }
  }

  // -------------------------------------------------------------------------
  // Telling
  // -------------------------------------------------------------------------

  /** By what is stored, because the loop always takes a moment longer than the work. */
  #doing(): State['doing'] {
    const { state } = this.#mirror
    if (state.error || this.#broken) return 'failed'
    if (state.stopped) return 'stopped'
    const asks = [...this.#mirror.asks.values()]
    return wordsLeft(this.#mirror) || asks.some((ask) => ask.state === 'doing') ? 'working'
      : asks.length > 0 ? 'waiting' : 'idle'
  }

  #state(): State {
    const { state, queue, loop } = this.#mirror
    const doing = this.#doing()
    const error = doing === 'failed' ? this.#error ?? (state.error ? fromStored(state.error) : undefined) : undefined
    // One that waits for the word of the program is stored, but not in the history.
    const text = loop?.answer ? loop.answer.words as string : this.#text
    return {
      doing,
      ...(text !== '' ? { text } : {}),
      calls: loop ? this.#calls.pending(loop) : [],
      unread: queue.filter(({ kind }) => kind === 'said').map((item) => this.#said(item)),
      spent: { ...state.spent },
      ...(error ? { error } : {}),
      ...(this.#retryAt !== undefined ? { retryAt: this.#retryAt } : {}),
    }
  }

  /**
   * Tell about the state if it is another one. Text, progress, and costs have
   * events of their own, and there can be very many of them.
   */
  #changed(): void {
    if (!this.#mirror) return
    this.#onBusy?.(this.#working || this.#mirror.asks.size > 0)
    const state = this.#state()
    const unread = this.#mirror.queue.filter(({ kind }) => kind === 'said').map(({ id }) => id)
    const calls = state.calls.map(({ callId }) => callId)
    const shown = JSON.stringify([state.doing, state.retryAt, state.error?.message, unread, calls])
    if (shown === this.#shown) return
    this.#shown = shown
    this.#emit({ type: 'state', state })
  }

  /** A model call was given up, and what had arrived of its answer is void. */
  #cut(why: CutEvent['why']): void {
    this.#text = ''
    this.#emit({ type: 'cut', why })
  }

  /** The same for a call that is over, and of which nothing may have arrived. */
  #drop(why: CutEvent['why']): void {
    if (this.#text !== '') this.#cut(why)
  }

  /**
   * What has been told of an answer that somebody stops, for the history. Nothing
   * more is told from here on, so this is exactly what they have seen of it. When
   * they have seen all of it, it is no half, and is stored by itself.
   */
  #half(): NewEntry[] {
    this.#attempt?.hush()
    if (this.#text === '' || this.#attempt?.complete) return []
    return [{ kind: 'answer', words: this.#text, detail: { cut: 'stopped' } }]
  }

  /** The round is over. */
  #answered(output: string, lastRequest?: Notes['lastRequest']): void {
    this.#notes.lastRequest = lastRequest
    this.#emit({ type: 'answer', output })
  }

  /** It is at rest with this error. */
  #failed(error: Error): void {
    this.#error = error
    this.#drop('failed')
    this.#emit({ type: 'error', error })
  }

  /** Tell about new entries, each as `history()` will return it, and about asks that are new or have changed. */
  #tell(entries: readonly StoredEntry[], asks: readonly StoredAsk[]): void {
    const { calls } = this.#notes
    if (calls) this.#notes.calls = addCalls(calls, entries)
    if (this.#listeners.size > 0) {
      for (const entry of entries) {
        const ask = entry.kind === 'ask' ? asks.find(({ id }) => id === askIdOf(entry)) : undefined
        this.#emit({ type: 'entry', entry: asEntry(copy(entry, 'entry'), ask && copy(ask, 'ask')) })
      }
    }
    for (const ask of asks) this.#recording?.asked(ask, this.#scope())
    if (this.#onAsk) for (const ask of asks) this.#send(this.#onAsk, asAsk(copy(ask, 'ask')))
  }

  /** For the journal. Nobody is asked for an agent just to have its name. */
  #scope(): Scope {
    const { current } = this.#agents
    return { taskId: this.#name, ...(current ? { agentName: current.config.name } : {}) }
  }

  #emit(event: SessionEvent): void {
    if (this.#closed) return
    // One that is added by another has just been told the state, which has this in it.
    for (const listener of [...this.#listeners]) if (this.#listeners.has(listener)) this.#send(listener, event)
  }

  /** Whoever shows the session, or its asks, must not be able to stop it. */
  #send<T>(listener: (told: T) => unknown, told: T): void {
    try {
      // What an async function throws comes later.
      Promise.resolve(listener(told)).catch(() => {})
    } catch {
      // Not our error.
    }
  }

  #said(item: StoredQueued): Said {
    let said = this.#unread.get(item)
    if (!said) this.#unread.set(item, said = copy(asSaid(item), 'words'))
    return said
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

/** `maxTurns` and `lost` count from here. Only while no attempt is under way, which has a count of its own. */
function countAnew({ loop }: Mirror): Change | undefined {
  return loop && { loop: { state: { ...loop, turns: 0, lost: undefined } } }
}

/** From here on the calls under way are not to be made again, whatever happens before they return. */
function stopCalls({ loop }: Mirror): Change | undefined {
  return loop?.pendingToolCalls && { loop: { state: { ...loop, stopping: true } } }
}

/** A change about an ask, with what the model is told of it put where the model finds it. */
function withReport(change: AsksChange | undefined): Change | undefined {
  if (!change?.report) return change
  const { report: { ask, words, wakes }, ...rest } = change
  const line = { at: Date.now(), words }
  const report = { kind: 'report' as const, ...line, detail: { askId: ask } }
  return wakes ? { ...rest, enqueue: [{ ...report, after: true }] }
    // Like a note: in the history from now on, and for the model with the next words.
    : { ...rest, enqueue: [{ kind: 'note', ...line }], entries: [report] }
}

function outcomeOf(result: ToolResult<unknown>): Outcome {
  return {
    ok: result.isError !== true,
    words: modelOutputFromToolResult(result),
    ...(result.modelOutput === undefined ? {} : asData(result.data)),
  }
}

/** The ask that an entry of the kind `ask` stands for. */
function askIdOf({ detail }: StoredEntry): string {
  return detail!['askId'] as string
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
