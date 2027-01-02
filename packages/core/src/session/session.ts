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
import type { LLMMessage, StructuredTraceError, ToolResult } from '../types.js'
import { addUsage } from '../utils/usage.js'
import { Acts } from './acts.js'
import { Asks, type AsksChange, type Outcome } from './asks.js'
import { Attempt, endOf, wordsToTake, type AttemptHost, type CommitOptions, type CutReason, type Notes } from './attempt.js'
import { asData, copy } from './encoding.js'
import { asAsk, asEntry } from './entries.js'
import { KEEPS_CRASHING, MAX_CRASHES, asError, closedError, fromStored, stoppedError } from './errors.js'
import type { UsedUp } from './family.js'
import { openCalls, readStart, starter, untilTold, waitForPeople, type StartArguments, type StartingCall } from './helper.js'
import { leadOf, type Lead } from './lead.js'
import { Lists } from './list.js'
import { LiveAgent, type AgentSource, type CurrentAgent, type Toolbox } from './live-agent.js'
import { Mirror, together, type Arrived, type Change, type ChangeOptions } from './mirror.js'
import { addCalls, fromBackground } from './on-turn.js'
import { Recording, takeJournal, type JournalSource, type Scope, type TakenJournal } from './recording.js'
import { toldAbove } from './report.js'
import { isPassing, retryDelay } from './retry.js'
import type { Sessions } from './sessions.js'
import { conversationsIn } from './step-engine.js'
import { standsOf } from './steps.js'
import type {
  CommitResult,
  LoopState,
  NewEntry,
  NewQueued,
  Receipt,
  SessionState,
  SessionStore,
  StoredAsk,
  StoredEntry,
  StoredQueued,
} from './store.js'
import { ToolCalls, lostAfter, type About } from './tool-calls.js'
import {
  SessionError,
  type Answer,
  type AnswerOptions,
  type Ask,
  type DoOptions,
  type HistoryPage,
  type ListResult,
  type Plan,
  type Result,
  type Said,
  type SayOptions,
  type Session,
  type SessionAgent,
  type SessionEvent,
  type SessionOptions,
  type State,
  type Step,
  type Team,
  type TeamAgent,
  type Words,
} from './types.js'
import {
  Works, cannotStore, isAtHand, isFrom, jobKey, onlyLeaves, opens, reasonOf, whileWanted, workReceiptOf,
  type AtRest, type End, type GivenUp, type Job, type NewWork, type SentOut, type Waiter, type WorkChange, type WorkReceipt,
} from './work.js'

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

/** What makes a session that is at rest go on. */
const AWAKE: Partial<SessionState> = { stopped: false, error: null, crashes: 0 }

/** A call of a tool that waits for a piece of work, in the session that has sent this one out. */
export interface Caller extends StartingCall {
  /** It has asked for this piece of work before, in this very run of the tool. */
  readonly again: boolean
}

export interface SessionSetup {
  readonly name: string
  /** It ends with the program, so what it returns need not be stored. */
  readonly nameless?: boolean
  /** Who listens. Without one it does nothing but lists of steps, unless it has the one of `startedBy`. */
  readonly agent?: AgentSource
  /** Who does the steps of a list. */
  readonly team?: Team
  readonly options?: SessionOptions
  readonly startedBy?: LiveSession
  /** All that are open with the same store. */
  readonly sessions: Sessions
  readonly timing: SessionTiming
  readonly openStore: () => Promise<SessionStore>
  readonly onAsk?: (ask: Ask) => void
  /** Called when there is something for it to do or to wait for, and when there no longer is. */
  readonly onBusy?: (session: LiveSession, busy: boolean) => void
}

export class LiveSession implements Session {
  readonly name: string
  readonly #nameless: boolean
  readonly #sessions: Sessions
  /** What has started it, as this program has known it last. It may have been put down since. */
  #startedBy: LiveSession | undefined
  readonly #timing: SessionTiming
  readonly #openStore: () => Promise<SessionStore>
  readonly #onAsk: ((ask: Ask) => void) | undefined
  readonly #onBusy: SessionSetup['onBusy']
  readonly #listeners = new Set<(event: SessionEvent) => void>()
  readonly #acts = new Acts((build, options) => this.#store(build, options))
  readonly #asks = new Asks({
    canAsk: () => this.#onAsk !== undefined,
    asks: () => this.#mirror.asks,
    acts: () => this.#mirror.acts,
    commit: (build, options) => this.#store((kept) => withReport(build(), kept), { ...options, then: () => this.#kick() }),
    tool: (name, ask) => this.#toolboxFor(ask)?.tool(name),
    carryOut: (tool, ask, abortSignal) => {
      const act = async (): Promise<Outcome> => outcomeOf(await this.#forAsk(ask, abortSignal, async (plan, about) =>
        // Whoever had that agent in the team may have put another one in its place a moment ago.
        await this.#toolboxFor(ask)?.carryOut(tool, plan, about, abortSignal, (act) => untilTold(act, abortSignal, () => this.#isClosing()))
          ?? { data: `Nothing was done, because there is no agent "${ask.agent}" any more.`, isError: true }))
      // The call of a step is in the journal already, and waits for this.
      return (ask.step === undefined ? this.#recording?.carriedOut(ask, this.#scope(), act) : undefined) ?? act()
    },
    lookBack: async (tool, ask, abortSignal) => {
      const found = await this.#forAsk(ask, abortSignal, async (plan, about) => this.#toolboxFor(ask)?.lookBack(tool, plan, about, abortSignal))
      return found?.done ? { done: true, outcome: outcomeOf(found.result) } : found
    },
    waitsForPeople: async (id) => waitForPeople(await this.#openStore(), this.name, [id]),
    cannotGoOn: async (thrown) => {
      const error = asError(thrown)
      const { errorInfo } = classifyRunFailure(error, { kind: 'callback' })
      let resting: WorkChange | undefined
      await this.#store((kept) => {
        if (this.#atRest(kept)) return undefined
        resting = this.#works.rest(kept, error)
        return together(resting.change, { state: { error: errorInfo } })
      }, {
        then: (result) => {
          if (result !== undefined) this.#failed(error, resting)
          // It stays stopped, but somebody has to hear of it.
          else if (this.#mirror.state.stopped) this.#emit({ type: 'error', error })
        },
      }).catch(() => {})
    },
  }, this.#acts)
  readonly #calls = new ToolCalls({
    acts: { begin: (id, options, act) => this.#begin(id, options, act) },
    asks: this.#asks,
    mirror: () => this.#mirror,
    about: () => ({ session: this.name, round: this.#notes.round }),
    reported: (progress) => this.#emit({ type: 'progress', ...progress }),
    start: (call) => this.#startFor(call, (kept, jobs) => this.#works.sentOut(kept, jobs, { checked: this.#isChecked() })),
  })
  readonly #works: Works
  /** Absent when nobody listens. */
  readonly #agents: LiveAgent | undefined
  readonly #lists: Lists | undefined
  /** Who leads the team, if there is one and somebody does. */
  #lead: Lead | undefined
  /** The limit it was opened with, which the store may not have yet. */
  #budget: number | undefined
  #onTurn: SessionOptions['onTurn']

  #opening: Promise<void> | undefined
  /** Undefined until it has been opened, which everything that uses it waits for. */
  #mirror!: Mirror
  /** And everything that it needs to work is there as well. */
  #opened = false
  /** What others have put into it while it was being opened. */
  #early: Arrived[] = []
  #notes: Notes = { round: 0 }
  /** How those it starts get a journal. One that was simply given holds only this session. */
  #journals: JournalSource | undefined
  #journal: TakenJournal | undefined
  #recording: Recording | undefined

  // The loop.
  #working = false
  #attempt: Attempt | undefined
  /** The attempt under way and the clearing up after it. */
  #inHand: Promise<number | undefined> | undefined
  /** How many want the loop to wait for them. */
  #holds = 0
  /** Settles once it has been started over, if somebody has asked for that. */
  #startingOver: Promise<unknown> | undefined
  /** How many times the model call under way has failed. */
  #tries = 0
  /** Somebody has said to go on since the last model call was planned. */
  #pushed = false
  /** Why that was not made, when it was for want of budget. */
  #unaffordable: Error | undefined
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
  #closing: Promise<void> | undefined
  #closed = false

  constructor({ name, nameless = false, agent, team, options, startedBy, sessions, timing, openStore, onAsk, onBusy }: SessionSetup) {
    this.name = name
    this.#nameless = nameless
    this.#sessions = sessions
    const { family } = sessions
    this.#works = new Works({ nameless, spent: () => family.spent(name), busy: (job) => family.busy(job), isStopped: (job) => family.isStopped(job) })
    this.#startedBy = startedBy
    // Not taken over once and for all, because the other one may be given another.
    this.#lists = team && this.#listsOf(team, timing)
    this.#lead = team && this.#leadOf(team)
    const source = agent ?? this.#lead?.agent ?? (startedBy && (() => this.#starter()!.agent))
    this.#agents = source && new LiveAgent(source, this.#calls)
    this.#budget = budgetOf(options)
    this.#onTurn = options?.onTurn
    this.#timing = timing
    this.#openStore = openStore
    this.#journals = journalsOf(options?.journal)
    this.#journal = takeJournal(options?.journal, name)
    this.#onAsk = onAsk
    this.#onBusy = onBusy
    this.#open().catch(() => {})
  }

  // -------------------------------------------------------------------------
  // What can be asked of it
  // -------------------------------------------------------------------------

  async say(words: Words, options: SayOptions & { readonly after?: boolean } = {}): Promise<void> {
    this.#assertListens()
    const { after = false, id } = options
    if (!await this.take(lineOf(words, options), id, { after }) && !after) await this.#saidAgain(id!)
  }

  /**
   * Put words in the queue. False, and nothing else, when that has been done under this
   * id before. With `above` it is the session above that says them.
   */
  async take(
    line: Line, id: string | undefined, { after = false, above }: Pick<NewWork, 'above'> & { readonly after?: boolean } = {},
  ): Promise<boolean> {
    const item: NewEntry = { kind: 'said', ...line }
    let work: NewWork | undefined
    let waits = after
    const result = await this.#ask((kept) => {
      const atRest = this.#atRest(kept)
      work = above && this.#works.handIn(line.words, { id, above })
      waits = after || (work !== undefined && !atRest && this.#works.waitsForTurn(kept, work))
      return together(waits ? undefined : this.#awake(kept, true), {
        ...(id !== undefined ? { claim: id } : {}),
        enqueue: [{
          ...item,
          after: waits,
          // After a stop or a failure it is these words that tools work for.
          detail: { ...(work ? { work } : {}), ...(!waits && atRest ? { opens: true } : {}) },
        }],
      })
    }, {
      then: (stored) => {
        if (!stored?.applied) {
          // Said again after the stop, so they are wanted after all.
          for (const { id: number, key } of this.#mirror.queue) if (key === id) this.#returning.delete(number)
          return
        }
        // It may have been called off on its way here.
        if (work) this.#dropCalledOff(work.job!)
        if (waits) return this.#kick()
        if (this.#attempt?.cut('said')) this.#cut('said')
        this.#goOnNow()
      },
    })
    return result!.applied
  }

  do(words: Words, options?: DoOptions): Promise<Result>
  do(steps: readonly Step[], options?: Omit<DoOptions, 'data'>): Promise<ListResult>
  async do(given: Words | readonly Step[], options: DoOptions = {}): Promise<Result | ListResult> {
    if (!this.#lists && areSteps(given)) {
      throw new SessionError('SESSION_AGENT_UNSUPPORTED', `Session "${this.name}" is a conversation with one agent, and cannot do a list of steps. `
        + 'Open a session with a team for that, as in openSession(name, { agents: [agent] }), or hand in the work as words.')
    }
    if (!this.#lists || areWords(given)) return this.work(given as Words, options)
    // It is for the time after that, even if it is the same list once more.
    await this.#startingOver
    return this.#lists.do(given, options)
  }

  async note(words: Words, options: SayOptions = {}): Promise<void> {
    this.#assertListens()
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
    return (await this.#stop()).said
  }

  /**
   * With `giveUp` it is not somebody who stops it, and gets the words back that the
   * model has not seen, but there is something that nobody wants any more. What goes
   * with that is found out in the moment it is stored. The round at hand may end with
   * it, and the session only stops when there is nothing else to do. Whoever does not
   * want it is told when it is `over`.
   */
  async #stop(giveUp?: (kept: Mirror) => GivenUp | undefined): Promise<AtRest & { readonly said: readonly Said[] }> {
    // So that words that come in meanwhile are answered after this, and do not hold it up.
    this.#holds++
    let held = true
    const letGo = (): void => {
      if (!held) return
      held = false
      this.#holds--
      this.#kick()
    }
    let given: GivenUp | undefined
    let stops = giveUp === undefined
    /** The round at hand ends, and may not be gone on with. */
    let cuts = stops
    /** The steps stop where they are. */
    let halts = stops
    let numbers: readonly number[] = []
    let jobs: readonly Job[] = []
    let ended: WorkChange | undefined
    let resting: WorkChange | undefined
    let listed: ReturnType<Lists['stop']> | undefined
    let over: Promise<unknown> | undefined
    const tell = (): void => {
      resting?.tell()
      listed?.tell()
    }
    try {
      let atRest: Promise<void> | undefined
      let below: AtRest
      let loop: LoopState | undefined
      try {
        await this.#commit((kept) => {
          given = giveUp?.(kept)
          if (giveUp && !given) return undefined
          stops = given?.drop === undefined
          cuts = stops || given?.endsRound === true
          halts = stops || given?.list === true
          jobs = [...given?.jobs ?? [], ...this.#helping(kept, { round: stops, steps: halts })]
          loop = kept.loop
          if (stops) {
            this.#stops++
            const why = stoppedError()
            ended = loop?.answer && this.#endedBy(kept, loop.answer, why)
            resting = this.#works.rest(kept, why, { work: ended?.change.state!.work })
            listed = this.#lists?.stop(kept)
          } else {
            resting = given!.drop
            // A list that the program has handed in can be handed in again. For one that a goal
            // came to, nobody is there any more to say so.
            const forgets = halts && kept.list!.forLead && !kept.list!.named
            if (halts) listed = forgets ? this.#lists!.forget(kept, stoppedError()) : this.#lists!.stop(kept)
            // That takes back what its steps have asked.
            if (forgets) given = { ...given!, asks: given!.asks.filter((id) => kept.asks.get(id)?.step === undefined) }
          }
          return together(
            cuts ? this.#cutOff(kept, stops) : undefined, ended?.change, resting!.change, listed?.change,
            given && this.#withdrawn(given.asks, NOT_WANTED), this.#callingOff(kept, jobs),
          )
        }, {
          flush: true,
          first: () => {
            if (halts && !cuts) atRest = this.#stepsToRest()
            if (!cuts) return this.#withoutUnsaid()
            if (stops) {
              this.#error = undefined
              this.#broken = false
            }
            numbers = giveUp ? [] : this.#mirror.queue.filter(({ kind, after }) => kind !== 'note' && !after).map(({ id }) => id)
            for (const number of numbers) this.#returning.add(number)
            atRest = this.#comeToRest(halts)
            if (!this.#attempt?.complete) this.#drop('stopped')
          },
          then: () => {
            if (!cuts) return letGo()
            if (!stops) this.#notes.lastRequest = loop?.lastRequest
            else if (loop?.answer) this.#answered(loop.answer.words as string, loop.lastRequest, ended)
            void this.#asks.resume()
          },
        })
      } catch (error) {
        // Whoever has given it up believes that it stops. So the session must not go on without a word,
        // whether it is the store that has failed, or something is wrong with what was to be stored.
        if (giveUp && !this.#closed) this.#break(asError(error))
        throw error
      } finally {
        // Also when it could not be stored: it has to come to rest all the same.
        const calledOff = this.#sessions.callOff(jobs)
        if (cuts) await (atRest ?? this.#comeToRest(halts))
        else if (halts) await (atRest ?? this.#stepsToRest())
        // What there is to do next does not wait for others to come to rest.
        if (giveUp) letGo()
        below = await calledOff
      }
      const said = await this.#handBack(numbers)
      if (giveUp) over = Promise.all([below.over, this.#asks.over(given?.doing ?? [])]).then(tell)
      return { said, over: over ?? below.over }
    } finally {
      // Only now, so that whoever hands it in again does not meet what is still coming to rest.
      if (!over) tell()
      for (const number of numbers) this.#returning.delete(number)
      letGo()
      this.#changed()
    }
  }

  /** What is left of the round at hand when somebody stops it, or, unless the session `stops`, when nobody wants it any more. */
  #cutOff(kept: Mirror, stops: boolean): Change {
    const { loop, state } = kept
    const answer = loop?.answer
    return {
      ...(stops ? { state: { stopped: true, error: null } } : {}),
      entries: [
        ...this.#half(),
        // It was complete, and nobody waits for the program to say so any more.
        ...(answer ? [stops ? answer : { ...answer, detail: { ...answer.detail, midway: true } }] : []),
        ...(state.stopped ? [] : [{ kind: 'stopped' as const }]),
      ],
      ...(answer ? { loop: null } : stops ? stopCalls(kept) : { loop: loop && { state: { ...loop, stopping: true, left: true } } }),
    }
  }

  /** To be stored with the stop, because others may not hear of it before the program ends. What is not left by now is forgotten. */
  #callingOff({ state: { calledOff = [] } }: Mirror, jobs: readonly Job[]): Change | undefined {
    const { family } = this.#sessions
    return jobs.length === 0 ? undefined : { state: { calledOff: [...calledOff.filter((job) => family.mayBeLeft(job)), ...jobs] } }
  }

  /** What the calls that are told to stop have others do for them. */
  #helping({ loop }: Mirror, { round, steps }: { readonly round: boolean; readonly steps: boolean } = { round: true, steps: true }): readonly Job[] {
    const { family } = this.#sessions
    const calls = [...round && loop ? openCalls(loop) : [], ...steps ? this.#lists?.stoppable() ?? [] : []]
    return calls.length === 0 ? [] : family.children(this.name).flatMap((session) =>
      calls.map((id) => ({ session, key: jobKey.call(id) })).filter((job) => family.isLeft(job)))
  }

  /** The model is not to be told words that have just been taken back. */
  #withoutUnsaid(): void {
    if (this.#attempt?.isTelling((id) => !this.#mirror.queue.some((line) => line.id === id)) && this.#attempt.cut('said')) this.#cut('said')
  }

  async goOn(): Promise<void> {
    await this.#ask((kept) => this.#goOnFrom(kept, true), { then: () => this.#goOnNow() })
  }

  /**
   * It is to go on, and with `steps` those that stand still are, too. Otherwise they do
   * not, because whoever has stopped them, or does not want them any more, has not said
   * anything else since.
   */
  #goOnFrom(kept: Mirror, steps: boolean): Change | undefined {
    const change = together(
      this.#awake(kept), kept.state.error?.code === MAX_TURNS ? countAnew(kept) : undefined,
      // The lead is told that when it goes on after the stop, and not each time it has failed after that.
      steps ? this.#lists?.goOn(kept) : kept.state.stopped ? this.#lists?.standsStill(kept) : undefined,
    )
    return Object.keys(change).length > 0 ? change : undefined
  }

  startOver(): Promise<void> {
    const over = this.#startOver()
    this.#startingOver = over.catch(() => {})
    return over
  }

  async #startOver(): Promise<void> {
    this.#holds++
    let stops = 0
    try {
      let atRest: Promise<unknown> | undefined
      let since = 0
      await this.#ask((kept) => {
        stops = this.#stops
        since = kept.queue.at(-1)?.id ?? 0
        return together(stopCalls(kept), this.#lists?.stop(kept).change, this.#callingOff(kept, this.#helping(kept)))
      }, { first: () => { atRest = this.#comeToRest() } })
      await atRest
      let waiting: NewEntry | undefined
      let known: Mirror['context'] = []
      let ended: WorkChange | undefined
      let forgotten: WorkChange | undefined
      let listed: ReturnType<Lists['forget']> | undefined
      await this.#ask((kept) => {
        known = kept.context
        const why = new SessionError('SESSION_STARTED_OVER', 'Somebody started the session over before this was done.')
        waiting = kept.loop?.answer
        ended = waiting && this.#endedBy(kept, waiting, why)
        forgotten = this.#works.rest(kept, why, { work: ended?.change.state!.work, since })
        listed = this.#lists?.forget(kept, why, true)
        return together({
          // These go with the loop, so this is the last chance to say what became of them.
          entries: [...(this.#settleCalls(kept)?.entries ?? []), ...(waiting ? [waiting] : []), { kind: 'fresh' }],
          context: { from: 0, items: [] },
          loop: null,
        }, ended?.change, forgotten.change, listed?.change, {
          // Unless somebody has stopped it in the meantime, and nobody has set it going since.
          state: { ...AWAKE, stopped: stops !== this.#stops && kept.state.stopped, work: [] },
        })
      }, {
        first: () => {
          this.#error = undefined
          this.#broken = false
          this.#recording?.forget(known, this.#scope())
          this.#notes = { round: 0, owed: this.#notes.owed }
          this.#tries = 0
        },
        then: () => {
          if (waiting) this.#answered(waiting.words as string, undefined, ended)
          forgotten!.tell()
          listed?.tell()
          void this.#asks.resume()
        },
      })
    } finally {
      this.#holds--
      this.#kick()
    }
  }

  start<T>(name: string, ...given: StartArguments): Promise<Session<T>> {
    const { words, options } = readStart(given)
    return this.#sessions.start(this, name, words, options) as Promise<Session> as Promise<Session<T>>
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

  /** See {@link Session.do}. */
  async work(words: Words, { id: key, abortSignal, ...options }: DoOptions = {}, caller?: Caller): Promise<Result> {
    this.#assertListens()
    const line = lineOf(words, { id: key, ...options })
    const nothing = (why: unknown): Result =>
      ({ ok: false, output: '', tokens: { input_tokens: 0, output_tokens: 0 }, error: asError(why) })
    const signals = [abortSignal, caller?.abortSignal].filter((signal) => signal !== undefined)
    const unwanted = reasonOf(signals)
    if (unwanted && onlyLeaves(unwanted)) throw unwanted
    if (unwanted) return nothing(unwanted)
    const job = caller && jobKey.call(caller.callId)
    let known: Result | undefined
    let waiter: Waiter | undefined
    try {
      let id = key
      let atRest = false
      await this.#ask((kept, receipt) => {
        const earlier = workReceiptOf(receipt)
        if (receipt && !earlier) {
          throw new SessionError('SESSION_ID_TAKEN', `The id "${key}" belongs to words that were said in this session, and not to a piece of work.`)
        }
        atRest = this.#atRest(kept)
        // Words that the model has not seen are taken back when it is set going again after the store has failed.
        const open = key !== undefined && (this.#broken ? kept.work.some(({ id: one }) => one === key) : this.#works.isOpen(kept, key))
        const waitsForSteps = open && this.#works.waitsForSteps(kept, key)
        // It has taken the program down too often, or its steps have. Every program that is started again may hand it in.
        const held = kept.state.error?.code === KEEPS_CRASHING ? this.#error ?? fromStored(kept.state.error)
          : waitsForSteps && kept.list!.error?.code === KEEPS_CRASHING ? this.#lists!.error : undefined
        if (earlier?.work === 'done') known = this.#works.resultOf(key!, earlier)
        else if (earlier && held) known = { ...nothing(held), ...(earlier.work === 'open' ? {} : { tokens: earlier.tokens }) }
        // The call is made again after a crash, and comes to what it came to before.
        else if (earlier?.work === 'not done' && (atRest || !open) && job !== undefined && earlier.job === job && !caller?.again) {
          known = this.#works.resultOf(key!, earlier)
        }
        if (known) return undefined
        if (open) return this.#goOnFrom(kept, waitsForSteps)
        const work = this.#works.handIn(line.words, { id: key, job })
        id = work.id
        return together(this.#awake(kept, true), {
          ...(receipt || key === undefined ? {} : { claim: key }),
          ...(key === undefined ? {} : { results: [{ key, result: { work: 'open' } satisfies WorkReceipt }] }),
          enqueue: [{ kind: 'said', ...line, after: !atRest, detail: { work, ...(atRest ? { opens: true } : {}) } }],
        })
      }, {
        key,
        then: () => {
          if (known) return
          waiter = this.#works.wait(id!)
          this.#getGoing(atRest)
        },
      })
    } catch (error) {
      if (cannotStore(error)) return nothing(error)
      throw error
    }
    if (known) return known
    try {
      return await whileWanted(waiter!, signals, () => {
        if (!this.#works.quit(this.#mirror, waiter!)) this.#see(this.#giveUp(waiter!.id))
      })
    } finally {
      // Nobody may hold on to it any more.
      this.#changed()
    }
  }

  /** Nobody wants this piece of work any more. */
  async #giveUp(id: string): Promise<void> {
    await this.#stop((kept) => {
      // The program may have handed in the same steps, and waits for them.
      const given = this.#works.giveUp(kept, id, this.#atRest(kept), this.#lists?.isAwaited === true)
      if (!given?.list) return given
      const { asks, doing, jobs } = this.#lists!.givenUp(kept)
      return { ...given, asks: [...given.asks, ...asks], doing: [...given.doing, ...doing], jobs: [...given.jobs, ...jobs] }
    })
  }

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

  /** It was opened once more, which may bring another agent or team, and other options. */
  reopen({ agent, team }: Pick<SessionSetup, 'agent' | 'team'>, options: SessionOptions | undefined): void {
    const budget = budgetOf(options)
    if (this.#lists ? agent : team) throw wrongKind(this.name, this.#lists !== undefined)
    if (agent) this.#agents!.replace(agent)
    if (team) {
      const lead = this.#leadOf(team)
      if (!lead !== !this.#agents) throw wrongKind(this.name, true)
      this.#lists!.replace(team)
      if (lead) this.#agents!.replace(lead.agent)
      this.#lead = lead
    }
    if (options !== undefined) this.#onTurn = options.onTurn
    if (budget === undefined) return
    this.#budget = budget
    this.#open().then(() => this.#limit(budget)).catch(() => {})
  }

  // -------------------------------------------------------------------------
  // For those that start one another
  // -------------------------------------------------------------------------

  /** What those it starts use when they have none of their own. The form of its answers is its own business. */
  get agent(): SessionAgent {
    return withoutSchema(this.#lead?.alone ?? this.#agents!.newest())
  }

  /** There is an agent that those it starts can use. */
  get listens(): boolean {
    return this.#agents !== undefined
  }

  /** How those it starts get a journal. One that was simply given holds only this session. */
  get journal(): JournalSource | undefined {
    return this.#journals
  }

  get onTurn(): SessionOptions['onTurn'] {
    return this.#onTurn ?? this.#starter()?.onTurn
  }

  /** Be in the store, where another session can say that it was started by this one. */
  async establish(): Promise<void> {
    this.#assertOpen()
    await this.#commit((kept) => kept.exists ? undefined : {})
  }

  /** Whether that one has started it. As long as there is nothing in it, that can still become true. */
  async belongsTo(name: string): Promise<boolean> {
    let mine = false
    // In turn with whatever else is being stored, which may be the first there is in it.
    await this.#commit((kept) => {
      if (!kept.exists && kept.parent === undefined) {
        kept.parent = name
        this.#sessions.family.add(this.name, name)
      }
      mine = kept.parent === name
      return undefined
    })
    return mine
  }

  /** One that it has started has put something into it. */
  hear(arrived: Arrived): void {
    if (this.#closed) return
    // It may have been read from the store just before that.
    if (!this.#mirror) return void this.#early.push(arrived)
    this.#mirror.arrive(arrived.queued)
    this.#stand()
    this.#tell(arrived.entries, [])
    this.#kick()
  }

  /** One below it has done something, or is at rest, and may have been waited for. */
  heed(): void {
    if (!this.#mirror || this.#closed) return
    this.#stand()
    this.#kick()
  }

  /** The one above does not want this any more, see `jobKey`. Settles when it has come to rest. */
  async callOff(key: string): Promise<AtRest> {
    const over: Promise<unknown>[] = []
    for (let id: string | undefined; ;) {
      // Looked up when it is stored, because it may just be on its way.
      over.push((await this.#stop((kept) => {
        id = this.#works.ofJob(kept, key)
        return id === undefined ? undefined : this.#works.giveUp(kept, id, this.#atRest(kept), this.#lists?.isAwaited === true)
      })).over)
      if (id === undefined) return { over: Promise.all(over) }
    }
  }

  /** Give up what the one above has called off, and may not have been able to tell this one. Before it gets going. */
  #dropCalledOff(only?: string): void {
    for (const key of this.#sessions.family.calledOff(this.name)) {
      if (only === undefined || key === only) this.callOff(key).catch(() => {})
    }
  }

  /** There is budget again, and that may have been all it was missing, or all that the steps were. */
  async affordAgain(): Promise<void> {
    let wakes = false
    await this.#commit((kept) => {
      const { itself, steps } = this.#affordableAgain(kept)
      wakes = itself
      const change = together(itself ? this.#awake(kept) : undefined, steps ? this.#lists?.goOn(kept) : undefined)
      return Object.keys(change).length > 0 ? change : undefined
    }, {
      then: (result) => {
        if (result !== undefined) this.#getGoing(wakes)
      },
    })
  }

  /** The session above it, if that is open. */
  #above(): LiveSession | undefined {
    const parent = this.#mirror?.parent
    return parent === undefined ? undefined : this.#sessions.find(parent)
  }

  #starter(): LiveSession | undefined {
    return this.#startedBy = this.#above() ?? this.#startedBy
  }

  async #limit(budget: number): Promise<void> {
    await this.#commit((kept) => {
      const state = { budget: stored(budget) }
      if (kept.exists) return { state }
      kept.state = { ...kept.state, ...state }
      return undefined
    })
    await this.#sessions.afford(this.name)
  }

  close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = this.#putDown().finally(() => this.#journal?.letGo())
      // Whoever opens it again from now on gets another one.
      this.#sessions.leave(this, this.#closing)
    }
    return this.#closing
  }

  /**
   * The model is not waited for, and tools are told to stop. Only what somebody
   * agreed to is not disturbed. What does not come to rest in time is left as it
   * is, as if the power had gone, except that it does not count as a crash.
   */
  async #putDown(): Promise<void> {
    try {
      await this.#open()
    } catch {
      this.#closed = true
      this.#works.close(closedError())
      this.#lists?.close(closedError())
      return
    }
    await this.#inTime(Promise.all([this.#halt('closed', closedError()), this.#lists?.halt(closedError()), this.#asks.finish()]))
    this.#asks.leave()
    const end = (entries: readonly StoredEntry[] = []): void => {
      if (this.#closed) return
      this.#drop('closed')
      this.#tell(entries, [])
      this.#changed()
      this.#closed = true
      this.#works.close(closedError())
      this.#lists?.close(closedError())
      this.#onBusy?.(this, false)
    }
    try {
      await this.#mirror.commit(() => this.#mirror.exists ? together(
        this.#settleCalls(this.#mirror), this.#lists?.settle(), this.#toldAlready(this.#mirror), { state: { closedCleanly: true } },
      ) : undefined, { flush: true, then: (_result, entries) => end(entries) })
    } finally {
      end()
      if (this.#recording) {
        const { error, stopped } = this.#mirror.state
        await this.#inTime(this.#recording.close(error ? 'error' : stopped ? 'cancelled' : 'ok'))
        this.#recording.end()
      }
      // Somebody may still hold on to this, if only what it has started.
      this.#mirror.forget()
      this.#agents?.current?.agent.reset()
      this.#calls.expect([])
      this.#notes = { round: 0 }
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
    const store = await this.#openStore()
    const { family } = this.#sessions
    if (!family.has(this.name)) {
      family.learn(await store.sessions({ family: this.name }), await store.sessions({ family: this.name, unfinished: true }))
    }
    const mirror = await Mirror.load(store, this.name, this.#startedBy?.name)
    if (!family.has(this.name)) family.add(this.name, mirror.parent)
    const limit = this.#budget === undefined ? {} : { budget: stored(this.#budget) }
    if (!mirror.exists) mirror.state = { ...mirror.state, ...limit }
    family.update(this.name, { ...mirror.state, ...limit })
    const { loop, state } = mirror
    if (!this.#agents && (loop || mirror.queue.some(({ kind }) => kind === 'said'))) throw wrongKind(this.name, false)
    if (!this.#lists && isAtHand(mirror.list)) throw wrongKind(this.name, true)
    if (loop) {
      const first = await mirror.newest(opens)
      this.#notes = { round: first?.id ?? 0, setup: loop.setup }
      if (loop.pendingToolCalls) this.#calls.expect(loop.pendingToolCalls, loop.callIds)
    } else if (mirror.context.length > 0) {
      const answer = await mirror.newest(({ kind, step }) => kind === 'answer' && step === undefined)
      this.#notes = { round: 0, setup: answer?.detail?.['setup'] as string | undefined }
    }

    const atWork = !state.stopped && !state.error && this.#wordsLeft(mirror)
    const crashed = atWork && !state.closedCleanly && !(loop && await waitForPeople(store, this.name, openCalls(loop)))
    const crashes = state.crashes + (crashed ? 1 : 0)
    const error = atWork && crashes >= MAX_CRASHES
      ? new SessionError(KEEPS_CRASHING, `The program died ${crashes} times in a row while session `
        + `"${this.name}" worked on the same step, so it is not tried again until somebody calls goOn(), or says something new.`)
      : undefined
    const affordable = this.#affordableAgain(mirror)
    let added: readonly StoredEntry[] = []
    let above: Arrived | undefined
    await mirror.commit(() => mirror.exists ? this.#withWord(together(this.#settleCalls(mirror), {
      state: {
        closedCleanly: false,
        crashes,
        ...limit,
        ...(error ? { error: classifyRunFailure(error).errorInfo } : {}),
        ...(affordable.itself ? { error: null } : {}),
      },
    }, error && this.#works.rest(mirror, error).change, affordable.steps ? this.#lists?.goOn(mirror) : undefined), mirror) : undefined, {
      then: (_result, entries, _asks, word) => { [added, above] = [entries, word] },
    })

    this.#mirror = mirror
    this.#error = error ?? (mirror.state.error ? fromStored(mirror.state.error) : undefined)
    const early = this.#early.splice(0)
    for (const { queued } of early) mirror.arrive(queued)
    const rests = this.#stand()
    // Everybody who listens begins with the state, whatever else there is to tell.
    this.#changed()
    this.#tell([...early.flatMap(({ entries }) => entries), ...added].sort((a, b) => a.id - b.id), [])
    if (error) this.#emit({ type: 'error', error })
    if (above) this.#above()?.hear(above)
    if (rests) this.#sessions.heed(this.name)
    // Not waited for, because those that can go on wait until they are open, and this may be one of them.
    if (this.#budget !== undefined) void this.#sessions.afford(this.name).catch(() => {})
    if (!this.#journal) {
      // Opened by itself, it has the same as when it was started.
      this.#journals ??= this.#starter()?.journal
      this.#journal = takeJournal(this.#journals, this.name)
    }
    if (this.#journal) await this.#record(this.#journal)
    await this.#lists?.open(mirror.exists && !state.closedCleanly, (callIds) => waitForPeople(store, this.name, callIds))
    await this.#asks.resume()
    this.#opened = true
    this.#dropCalledOff()
    this.#kick()
  }

  async #record(journal: TakenJournal): Promise<void> {
    // It is there already when opening had failed after this.
    const known = [this.#mirror.context, ...conversationsIn(this.#lists?.stored() ?? [])]
    this.#recording ??= await Recording.open(journal, this.name, known, (error) => {
      this.#emit({ type: 'unrecorded', error: asError(error) })
    })
    // What was stored right before a crash may not be in it.
    for (const ask of this.#mirror.asks.values()) this.#recording?.asked(ask, this.#scope(ask))
  }

  /**
   * What had run out of budget, now that it has been raised: the session itself, or the
   * steps. Whatever has been stopped since, or has failed for another reason, is not
   * helped by that.
   */
  #affordableAgain({ state, list }: Mirror): { readonly itself: boolean; readonly steps: boolean } {
    const mayGoOn = !state.stopped && !this.#sessions.family.usedUp(this.name)
    return { itself: mayGoOn && state.error?.code === BUDGET_EXCEEDED, steps: mayGoOn && list?.error?.code === BUDGET_EXCEEDED }
  }

  // -------------------------------------------------------------------------
  // Storing
  // -------------------------------------------------------------------------

  /** Store what somebody asked for, for good, and act on it. */
  #ask(
    build: (kept: Mirror, receipt?: Receipt) => Change | undefined,
    options?: Pick<CommitOptions, 'first' | 'then'> & Pick<ChangeOptions, 'key'>,
  ): Promise<CommitResult | undefined> {
    if (this.#closing) return Promise.reject(closedError())
    return this.#commit(build, { ...options, flush: true })
  }

  async #commit(
    build: (kept: Mirror, receipt?: Receipt) => Change | undefined,
    options?: CommitOptions & Pick<ChangeOptions, 'key'>,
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
    build: (kept: Mirror, receipt?: Receipt) => Change | undefined,
    { flush, key, first, then }: CommitOptions & Pick<ChangeOptions, 'key'> = {},
  ): Promise<CommitResult | undefined> {
    try {
      return await this.#mirror.commit((receipt) => {
        if (this.#closed) throw closedError()
        return this.#withWord(build(this.#mirror, receipt), this.#mirror)
      }, {
        flush,
        key,
        then: (result, entries, asks, above) => {
          this.#sessions.family.update(this.name, this.#mirror.state)
          first?.(result)
          this.#tell(entries, asks)
          then?.(result)
          const rests = this.#stand()
          this.#changed()
          if (above) this.#above()?.hear(above)
          if (rests) this.#sessions.heed(this.name)
        },
      })
    } catch (error) {
      if (cannotStore(error)) this.#break(error)
      throw error
    }
  }

  /** With what the change means to the session above, if there is one. It is not told of what somebody else waits for. */
  #withWord(change: Change | undefined, kept: Mirror): Change | undefined {
    const { parent } = kept
    if (change === undefined || parent === undefined) return change
    const words = this.#works.words(kept, wordsToTake(kept), Boolean(change.state?.error))
    const above = words && toldAbove(change, this.name, parent, words)
    return above ? { ...change, above } : change
  }

  /** Whoever waited when the store failed has been told that it is not done, and that could not be stored then. */
  #toldAlready(kept: Mirror): Change | undefined {
    return this.#broken ? this.#works.rest(kept, this.#error!).change : undefined
  }

  /**
   * Keep up to date how it stands, for those that wait for it. True when something may
   * be over that they wait for. They have to be told of that, but only once they have
   * what it reports.
   */
  #stand(): boolean {
    const kept = this.#mirror
    // By what is stored alone, and not by who waits, which can change at any time.
    const left = this.#wordsLeft(kept) || kept.asks.size > 0 || kept.list?.state === 'working'
    const standing = kept.state.stopped ? 'stopped' : this.#atRest(kept) ? 'failed' : left ? 'busy' : 'idle'
    return this.#sessions.family.stands(this.name, standing, left, this.#works.jobs(kept))
  }

  /** Nothing can be stored, so nothing may go on. */
  #break(error: Error): void {
    if (this.#broken) return
    this.#broken = true
    this.#halt('broken', error)
    this.#failed(error, this.#works.rest(this.#mirror, error))
    this.#lists?.broken(error)
    this.#changed()
    if (this.#stand()) this.#sessions.heed(this.name)
  }

  #atRest({ state }: Mirror): boolean {
    return state.stopped || Boolean(state.error) || this.#broken
  }

  /** The change that makes it go on, if it is at rest. With `anew` because of new words, which begin a round of their own. */
  #awake(kept: Mirror, anew = false): Change {
    if (!this.#atRest(kept)) return {}
    return together(this.#toldAlready(kept), {
      // Nothing that was not done by then is gone on with, or what comes of the new words
      // would pass for what came of it. Its id says its words again.
      state: { ...AWAKE, ...(anew ? { work: this.#works.stillAtHand(kept) } : {}) },
      // What took the program down may have been mended, and is tried again.
      ...(kept.loop?.lost ? { loop: { state: { ...kept.loop, lost: undefined } } } : {}),
    }, anew ? this.#lists?.standsStill(kept) : undefined)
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
    return this.#opened && !this.#closing && !this.#broken && this.#holds === 0
      && !this.#atRest(this.#mirror) && this.#wordsLeft(this.#mirror) && this.#toFile(this.#mirror).length === 0
  }

  /** Get going, unless it is already or there is nothing to do. */
  #kick(): void {
    if (this.#opened) {
      // That comes first, so nothing else may begin before it is stored.
      if (this.#isStuck(this.#mirror)) {
        this.#see(this.#store((kept) => this.#isStuck(kept) ? { enqueue: [this.#nudge(kept)] } : undefined, { then: () => this.#kick() }))
      } else if (!this.#working && this.#mayWork()) {
        this.#working = true
        void this.#work()
      }
      // Before the list may be over, which has waited for what reports.
      if (this.#toFile(this.#mirror).length > 0) {
        this.#see(this.#store((kept) => filed(this.#toFile(kept), this.#agents !== undefined), { then: () => this.#kick() }))
      }
      this.#lists?.kick()
    }
    this.#changed()
  }

  /**
   * What does not wake anybody: whatever is on the queue when nobody listens, and what
   * sessions report that were sent out by the steps, which the lead knows nothing of.
   * They can say something that is for none of their jobs, such as about a letter that is
   * sent after nobody wants the rest any more. But what the lead waits for itself is for
   * the lead, and so is whatever that session says for no job in the meantime.
   */
  #toFile({ queue, list, work }: Mirror): readonly StoredQueued[] {
    if (!this.#agents) return queue
    const jobs = [...list?.jobsBefore ?? [], ...list?.jobs ?? []]
    if (jobs.length === 0) return []
    const leads = work.flatMap((one) => one.jobs)
    return queue.filter((line) => {
      const { from, jobs: its } = line.detail ?? {}
      const isOf = (job: Job): boolean => its === undefined ? job.session === from : isFrom(job, line)
      return line.kind === 'report' && jobs.some(isOf) && !leads.some(isOf)
    })
  }

  /** Nobody waits for this to be stored, but it must not go unnoticed when it is not. */
  #see(stored: Promise<unknown>): void {
    stored.catch((error) => { if (!this.#closed) this.#break(asError(error)) })
  }

  /** Somebody waits for an answer that nothing would make the model give. */
  #isStuck(kept: Mirror): boolean {
    return !this.#closing && !this.#broken && this.#holds === 0
      && !this.#atRest(kept) && this.#works.stuck(kept).length > 0
  }

  /**
   * What the model is told then, about one piece of work, because each has a round of
   * its own. It hears of what a person has withdrawn anyway, but not of sessions that
   * a person has stopped.
   */
  #nudge(kept: Mirror): NewQueued {
    const { family } = this.#sessions
    const { id, jobs, words, behind } = this.#works.stuck(kept)[0]!
    const names = new Set(jobs.filter((job) => family.isLeft(job)).map(({ session }) => session))
    const ends = [...names].map((name) => `Background session "${name.slice(this.name.length + 1)}" ${
      family.standing(name) === 'stopped' ? 'was stopped by a person before it was done' : 'has stopped before it was done'}.`)
    const several = kept.work.filter((one) => this.#works.isWanted(one)).length > 1
    return {
      kind: 'nudge', after: true, detail: { about: id, ...(behind ? { room: true } : {}) },
      words: behind ? [...ends, ROOM, words].join(' ') : [...ends, NOTHING_LEFT, several ? `Finish this now, with what you have: ${words}` : FINISH].join(' '),
    }
  }

  /** There is something the model has not answered. */
  #wordsLeft(kept: Mirror): boolean {
    if (!this.#agents) return false
    // What only has to be put on record is no work. A program that ends before that did not die while it was at something.
    const filed = this.#toFile(kept)
    return kept.loop !== undefined
      || wordsToTake({ queue: kept.queue.filter((item) => !filed.includes(item)), loop: undefined, work: kept.work }).length > 0
  }

  /** Go on with what has just been stored, which takes more when it was `atRest`. */
  #getGoing(atRest: boolean): void {
    if (atRest) return this.#goOnNow()
    // Steps may go on while the lead is still at something.
    this.#lists?.tell()
    this.#kick()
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
    this.#lists?.tell()
    this.#kick()
  }

  async #work(): Promise<void> {
    while (this.#mayWork() && !this.#isStuck(this.#mirror)) {
      this.#inHand = this.#attemptOnce()
      const wait = await this.#inHand
      this.#inHand = undefined
      if (wait !== undefined && !this.#pushed && this.#mayWork()) await this.#wait(wait)
    }
    this.#working = false
    // What other work waited for may have come to an end in the meantime.
    this.#kick()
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
      const wait = isPassing(error, info, this.#agents!.connection.sent)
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
  #halt(why: CutReason, reason: Error): Promise<unknown> | undefined {
    if (this.#attempt?.cut(why, reason) && why === 'stopped') this.#cut(why)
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
  async #comeToRest(steps = true): Promise<void> {
    const attempt = this.#attempt
    const halting = this.#halt('stopped', stoppedError())
    // It waits for its tools by itself.
    const halted = steps ? this.#lists?.halt(stoppedError()) : undefined
    if (!await this.#inTime(halting)) {
      // A tool does not listen. It may go on for as long as it likes, but without us.
      // With a complete answer it is only the store that takes its time.
      if (!attempt?.complete) attempt?.leave()
      await halting
    }
    // Of an answer that was complete, and came to nothing but blanks.
    this.#drop('stopped')
    await halted
    // The attempt has done this, unless there was none, as in a session just opened.
    if (!this.#closed && !this.#broken) {
      await this.#commit((kept) => together(kept.loop?.stopping ? this.#settleCalls(kept) : undefined, steps ? this.#lists?.settle() : undefined))
    }
  }

  /** The same for the steps alone, and the conversation goes on. */
  async #stepsToRest(): Promise<void> {
    await this.#lists!.halt(stoppedError())
    if (!this.#closed && !this.#broken) await this.#commit(() => this.#lists!.settle())
  }

  /** It cannot go on by itself, unless somebody has seen to that in the meantime. Then this returns false. */
  async #fail(error: Error, info: StructuredTraceError): Promise<boolean> {
    let helped = false
    let resting: WorkChange | undefined
    await this.#commit((kept) => {
      helped = this.#pushed || (error === this.#unaffordable && !this.#sessions.family.usedUp(this.name))
      // An ask may have said so already, for the same reason.
      if (helped || kept.state.stopped || kept.state.error) return undefined
      resting = this.#works.rest(kept, error)
      return together(resting.change, { state: { error: info } })
    }, {
      flush: this.#works.awaited,
      then: (result) => {
        if (result !== undefined) this.#failed(error, resting)
      },
    })
    return !helped
  }

  #host(): AttemptHost {
    return {
      name: this.name,
      mirror: this.#mirror,
      notes: this.#notes,
      agents: this.#agents!,
      calls: this.#calls,
      recording: this.#recording,
      works: this.#works,
      nameless: this.#nameless,
      idleTimeoutMs: this.#timing.idleTimeoutMs,
      commit: (build, options) => this.#commit(build, options),
      settleCalls: () => this.#commit((kept) => this.#settleCalls(kept)),
      onTurn: () => this.onTurn,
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
      paid: (cost) => this.#emit({ type: 'usage', session: this.name, ...cost }),
      answered: (output, lastRequest, ended) => this.#answered(output, lastRequest, ended),
      failed: (error, ended) => this.#failed(error, ended),
    }
  }

  /** Why this agent may not ask its model any more, when that is for want of budget. */
  #overBudget(agent: string): Error | undefined {
    const limit = this.#sessions.family.usedUp(this.name)
    return limit && overBudget(agent, limit, { name: this.name, spent: total(this.#mirror.state) })
  }

  /** What an answer means for the work of the session that the program has not had its say about, and will not for this reason. */
  #endedBy(kept: Mirror, { words }: NewEntry, why: Error): WorkChange {
    let end: End
    try {
      const config = this.#agents!.current?.config ?? this.#agents!.newest()
      end = endOf(words as string, config, !this.#nameless && this.#works.awaits(kept), why)
    } catch {
      // Without its agent nobody knows whether it is what was asked for.
      end = { output: '', error: why }
    }
    return this.#works.over(kept, end)
  }

  #refuse(turn: number, { agent, config: { maxTurns = Infinity } }: CurrentAgent): Error | undefined {
    this.#pushed = false
    this.#unaffordable = this.#overBudget(agent.name)
    if (this.#unaffordable) return this.#unaffordable
    // The model wants it again each time, and each time is paid for.
    const deadly = this.#mirror.loop?.lost?.find((name, _i, all) => all.filter((other) => other === name).length >= MAX_CRASHES)
    if (deadly !== undefined) {
      return new SessionError(KEEPS_CRASHING, `The program died ${MAX_CRASHES} times while the tool "${deadly}" `
        + 'was at work, so the model is not asked again until somebody calls goOn(), or says something new.')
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
   *
   * A round that nobody wants any more is over with that.
   */
  #settleCalls({ loop, context }: Mirror): Change | undefined {
    if (!loop?.pendingToolCalls) return loop?.left ? { loop: null } : undefined
    const { stopping = false, ...rest } = loop
    const entries: NewEntry[] = []
    const pendingToolCalls = loop.pendingToolCalls.map((pending, i) => {
      if (pending.commit) return pending
      const commit = stopping ? this.#calls.stopped(i) : this.#calls.returned(i)
      if (commit === undefined) return pending
      entries.push(this.#calls.entry(i, commit, { turn: loop.review?.turn, stopped: stopping }))
      return { call: pending.call, commit }
    })
    if (loop.left) {
      // Providers want a result for each call, whatever is said next.
      const results: LLMMessage = { role: 'user', content: pendingToolCalls.flatMap(({ commit }) => commit?.result ?? []) }
      return { entries, context: { from: context.length, items: [results] }, loop: null }
    }
    return entries.length === 0 ? undefined : {
      entries, loop: { state: { ...rest, pendingToolCalls, lost: lostAfter(rest.lost, entries) } },
    }
  }

  /** The tools of whoever has handed in this ask, if they are still there. */
  #toolboxFor({ step, agent }: Pick<StoredAsk, 'step' | 'agent'>): Toolbox | undefined {
    return step === undefined ? this.#agents : this.#lists?.toolbox(agent!)
  }

  #leadOf(team: Team): Lead | undefined {
    return leadOf(team, {
      begin: (callId, steps, abortSignal) => this.#lists!.begin(callId, steps, abortSignal),
      list: () => this.#lists!.listed(),
    })
  }

  /** The lists of a team, which use what the session has. */
  #listsOf(team: Team, { idleTimeoutMs, stopWaitMs, retryDelaysMs }: SessionTiming): Lists {
    return new Lists({
      session: this.name,
      acts: { begin: (id, options, act) => this.#begin(id, options, act) },
      asks: this.#asks,
      limits: { idleTimeoutMs, stopWaitMs, retryDelaysMs },
      kept: () => this.#mirror,
      ask: (build, options) => this.#ask(build, options),
      commit: (build, options) => this.#store(build, options),
      awake: (kept) => this.#atRest(kept) ? this.#awake(kept) : undefined,
      goOn: (atRest) => this.#getGoing(atRest),
      mayWork: () => !this.#closing && !this.#broken && this.#holds === 0,
      stop: (giveUp) => this.#see(this.#stop(giveUp)),
      withdrawn: (ids, note) => this.#withdrawn(ids, note),
      isLed: () => this.#agents !== undefined,
      isBusy: (kept) => this.#wordsLeft(kept) || kept.work.length > 0,
      waitForList: (kept, list, callId) =>
        this.#works.waitForList(kept, list, { checked: this.#isChecked(), ...(kept.asks.has(callId) ? { ask: callId } : {}) }),
      waitForRoom: (kept, callId) => this.#works.waitForRoom(kept, kept.list!.id, kept.asks.has(callId) ? callId : undefined),
      needsNoRoom: (kept, callId) => this.#works.needsNoRoom(kept, kept.asks.has(callId) ? callId : undefined),
      isNeeded: (kept) => this.#works.needsList(kept),
      fail: (kept, error) => {
        const resting = this.#atRest(kept) ? undefined : this.#works.rest(kept, error)
        return {
          change: resting ? together(resting.change, { state: { error: classifyRunFailure(error, { kind: 'callback' }).errorInfo } }) : {},
          tell: () => { if (resting) this.#failed(error, resting) },
        }
      },
      spent: () => this.#sessions.family.spent(this.name),
      refuse: (agent) => this.#overBudget(agent),
      pay: async (cost) => void await this.#store(({ state }) => ({ state: { spent: addUsage(state.spent, cost.tokens) } }), {
        then: () => this.#emit({ type: 'usage', session: this.name, ...cost }),
      }),
      busy: (job) => this.#sessions.family.busy(job),
      mayBeLeft: (job) => this.#sessions.family.mayBeLeft(job),
      hasLeft: (session) => this.#sessions.family.hasLeft(session),
      recording: () => this.#recording,
      about: ({ callId, tool, step, agent, round, abortSignal }, over) => ({
        session: this.name,
        progress: (text) => {
          if (!over()) this.#emit({ type: 'progress', step, callId, tool, text })
        },
        start: this.#startForStep({ callId, abortSignal }, agent, round),
      }),
      emit: (event) => this.#emit(event),
      changed: () => this.#changed(),
    }, team)
  }

  /**
   * How a tool starts sessions. `sentOut` says what to keep of that, before they are
   * told anything: whoever waits for the work of the tool waits for theirs, too.
   */
  #startFor(call: StartingCall, sentOut: (kept: Mirror, jobs: readonly Job[]) => SentOut, agent?: SessionAgent): Session['start'] {
    return starter(call, {
      start: (name, words, options) =>
        this.#sessions.start(this, name, words, { ...options, agent: options.agent ?? agent }, async (session) => {
          // The words, if there are any, and whatever the call has it do with what it returns.
          const keys = [...(words === undefined ? [] : [jobKey.words(options.id!)]), jobKey.call(call.callId)]
          let sent!: SentOut
          await this.#commit((kept) => {
            sent = sentOut(kept, keys.map((key) => ({ session, key })))
            return sent.change
          })
          // From here on it is found by whoever does not want it any more.
          call.abortSignal?.throwIfAborted()
          return sent.for
        }),
      isClosing: () => this.#isClosing(),
    })
  }

  /** Call a tool in its turn, see {@link Acts.begin}. */
  #begin<T>(id: string, options: Parameters<Acts['begin']>[1], act: () => Promise<T>): Promise<T> {
    return this.#acts.begin(id, options, () => untilTold(act, options.abortSignal, () => this.#isClosing()))
  }

  /** By itself, or together with all the others. */
  #isClosing(): boolean {
    return this.#closing !== undefined || this.#sessions.closed()
  }

  /** {@link #startFor} a tool of a step. Unless it says otherwise, they are like the agent that does the step. */
  #startForStep(call: StartingCall, agent: TeamAgent | undefined, round: number): Session['start'] {
    return this.#startFor(call, (kept, jobs) => ({ change: this.#lists!.sentOut(kept, jobs, round), for: [] }), agent && withoutSchema(agent))
  }

  /** The answers of its agent have to have a form. */
  #isChecked(): boolean {
    return this.#agents?.current?.config.outputSchema !== undefined
  }

  #withdrawn(ids: readonly string[], note: string): Change {
    return together(...this.#asks.withdrawal(ids, note).map((change) => withReport(change, this.#mirror)))
  }

  /** Call the tool of an ask, with a copy of the plan. Until it returns, it can tell how far it is. */
  async #forAsk<T>(
    { id, step, agent, tool, plan, round }: StoredAsk, abortSignal: AbortSignal, call: (plan: Plan, about: About) => Promise<T>,
  ): Promise<T> {
    let returned = false
    const starting: StartingCall = { callId: id, abortSignal }
    const of = step !== undefined ? { step } : {}
    const progress = (text: string): void => {
      if (!returned && !abortSignal.aborted) this.#emit({ type: 'progress', ...of, callId: id, tool, text })
    }
    try {
      return await call(copy(plan, 'plan'), {
        session: this.name, ...of, round, callId: id, progress,
        start: step === undefined
          ? this.#startFor(starting, (kept, jobs) => this.#works.sentOut(kept, jobs, { ask: id, checked: false }))
          : this.#startForStep(starting, this.#lists!.toolbox(agent!)?.newest(), round),
      })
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
    const list = this.#lists?.doing()
    if (state.error || this.#broken) return 'failed'
    if (state.stopped) return 'stopped'
    // The lead can be talked to while the steps stand still.
    if (this.#wordsLeft(this.#mirror)) return 'working'
    if (list === 'failed' || list === 'stopped') return list
    const asks = [...this.#mirror.asks.values()]
    return list === 'working' || asks.some((ask) => ask.state === 'doing') ? 'working'
      : asks.length > 0 || list === 'waiting' ? 'waiting' : 'idle'
  }

  #state(): State {
    const { state, queue, loop } = this.#mirror
    const doing = this.#doing()
    const error = doing === 'failed' ? this.#error ?? (state.error ? fromStored(state.error) : this.#lists?.error) : undefined
    // One that waits for the word of the program is stored, but not in the history.
    const text = loop?.answer ? loop.answer.words as string : this.#text
    return {
      doing,
      ...(text !== '' ? { text } : {}),
      calls: [...loop ? this.#calls.pending(loop) : [], ...this.#lists?.calls() ?? []],
      ...(this.#mirror.list ? { steps: this.#lists?.stands() ?? this.#mirror.list.steps.map(({ step }) => standsOf(step)) } : {}),
      unread: this.#unreadOf(queue).map((item) => this.#said(item)),
      spent: { ...state.spent },
      spentInAll: this.#sessions.family.spent(this.name),
      ...(error ? { error } : {}),
      ...(this.#retryAt !== undefined ? { retryAt: this.#retryAt } : {}),
    }
  }

  /**
   * Tell about the state if it is another one. Text, progress, and costs have
   * events of their own, and there can be very many of them.
   */
  #changed(): void {
    if (!this.#mirror || this.#closed) return
    this.#onBusy?.(this, this.#working || this.#mirror.asks.size > 0 || this.#works.awaited || this.#lists?.isBusy === true)
    const state = this.#state()
    const unread = this.#unreadOf(this.#mirror.queue).map(({ id }) => id)
    const calls = state.calls.map(({ callId, askId }) => [callId, askId])
    const steps = state.steps?.map(({ id, title, state: stands, retryAt }) => [id, title, stands, retryAt])
    const shown = JSON.stringify([state.doing, state.retryAt, state.error?.message, unread, calls, steps])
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
  #answered(output: string, lastRequest?: Notes['lastRequest'], ended?: WorkChange): void {
    this.#notes.lastRequest = lastRequest
    this.#emit({ type: 'answer', output })
    ended?.tell()
  }

  /** It is at rest with this error. */
  #failed(error: Error, ended?: WorkChange): void {
    this.#error = error
    this.#drop('failed')
    this.#emit({ type: 'error', error })
    ended?.tell()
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
    for (const ask of asks) this.#recording?.asked(ask, this.#scope(ask))
    if (this.#onAsk) for (const ask of asks) this.#send(this.#onAsk, asAsk(copy(ask, 'ask')))
    this.#lists?.heard(asks)
  }

  /** For the journal. Nobody is asked for an agent just to have its name. */
  #scope({ step, agent }: Pick<StoredAsk, 'step' | 'agent'> = {}): Scope {
    if (step !== undefined) return { taskId: step, agentName: agent }
    const current = this.#agents?.current
    return { taskId: this.name, ...(current ? { agentName: current.config.name } : {}) }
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

  /** What waits for the model. */
  #unreadOf(queue: readonly StoredQueued[]): readonly StoredQueued[] {
    const filed = this.#toFile(this.#mirror)
    return queue.filter((item) => isUnread(item) && !filed.includes(item))
  }

  #said(item: StoredQueued): Said {
    let said = this.#unread.get(item)
    if (!said) this.#unread.set(item, said = copy(asSaid(item), 'words'))
    return said
  }

  #assertOpen(): void {
    if (this.#closing) throw closedError()
  }

  #assertListens(): void {
    if (!this.#agents) {
      throw new SessionError('SESSION_NOBODY_LISTENS', `Session "${this.name}" has a team that nobody leads, because all of its agents are external ones. `
        + 'Give the team a `lead`, or hand in steps with do().')
    }
  }

  /**
   * Words that were said before are not counted twice. But when the session is at
   * rest and has not answered them yet, saying them again is asking it to go on. Like
   * other words that is not for steps that stand still. And not when it has taken the
   * program down too often, because saying them may be what every program does that is
   * started again.
   */
  async #saidAgain(id: string): Promise<void> {
    const mirror = this.#mirror
    if (!this.#atRest(mirror) || mirror.state.error?.code === KEEPS_CRASHING) return
    const waiting = mirror.queue.some(({ key }) => key === id)
      || (mirror.loop !== undefined
        && (await mirror.newest((entry) => entry.key === id || opens(entry)))?.key === id)
    if (waiting) await this.#ask((kept) => this.#goOnFrom(kept, false), { then: () => this.#goOnNow() })
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_TURNS = 'SESSION_MAX_TURNS'
const BUDGET_EXCEEDED = 'TOKEN_BUDGET_EXCEEDED'

/** Told to the model, which has been waiting for something that a person has withdrawn or stopped since. */
const NOTHING_LEFT = 'Nothing that you were waiting for is open any more.'
const ROOM = 'The steps that you had to wait for are not under way any more, so you can start others now. Go on with this:'
const FINISH = 'Finish what you were asked to do, with what you have.'
const NOT_WANTED = 'The work it was for is not wanted any more.'


function journalsOf(journal: JournalSource | undefined): JournalSource | undefined {
  return typeof journal === 'function' ? journal : undefined
}

/** Undefined when nothing is said about it. */
function budgetOf({ maxTokenBudget }: SessionOptions = {}): number | undefined {
  if (maxTokenBudget !== undefined && !(maxTokenBudget > 0)) throw new TypeError('maxTokenBudget must be a number above 0.')
  return maxTokenBudget
}

/** As the store has it, where no limit is none. */
function stored(budget: number): number | null {
  return budget === Infinity ? null : budget
}

/** It may have been others that have spent it, so this says who has to do with it. */
function overBudget(agent: string, { name, budget, spent }: UsedUp, own: { readonly name: string; readonly spent: number }): Error {
  const error = new TokenBudgetExceededError(agent, spent, budget)
  if (spent !== own.spent) {
    error.message = `Session "${name}" and all that it has started have used ${spent} tokens together, and their budget is ${budget}. `
      + `Session "${own.name}" has used ${own.spent} of them.`
  }
  return error
}

/** To be told apart from a note, which is in the history, and from what came of an ask, which has an `onAsk`. */
function isUnread(item: StoredQueued): boolean {
  return item.kind === 'said' || (item.kind === 'report' && fromBackground(item))
}

function withoutSchema({ outputSchema: _schema, ...agent }: SessionAgent): SessionAgent {
  return agent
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

/** The session was begun as the other kind, and nobody here could go on with it. */
function wrongKind(name: string, list: boolean): SessionError {
  return new SessionError('SESSION_AGENT_UNSUPPORTED', list
    ? `Session "${name}" does lists of steps, so it has to be opened with its team.`
    : `Session "${name}" is a conversation, so it has to be opened with its agent.`)
}

/** One of these is not a step, whatever else is wrong with it. */
function areWords(given: Words | readonly Step[]): given is Words {
  return typeof given === 'string' || (given.length > 0
    && (given as readonly { readonly type?: unknown }[]).every((one) => typeof one?.type === 'string' && !('assignee' in one)))
}

/** One of these is a step, and no part of a message. */
function areSteps(given: Words | readonly Step[]): boolean {
  return Array.isArray(given) && (given as readonly unknown[]).some((one) =>
    typeof one === 'object' && one !== null && ('assignee' in one || (!('type' in one) && ('title' in one || 'description' in one))))
}

/** A change about an ask, with what the model is told of it put where the model finds it. A step hears of its own asks where it waits. */
function withReport(change: AsksChange | undefined, kept: Mirror): Change | undefined {
  if (!change?.report) return change
  const { report: { ask, words, wakes }, ...rest } = change
  if (kept.asks.get(ask)?.step !== undefined) return rest
  const report = { kind: 'report' as const, at: Date.now(), words, detail: { askId: ask } }
  return wakes ? { ...rest, enqueue: [{ ...report, after: true }] }
    // Like a note: in the history from now on, and for the model with the next words.
    : { ...rest, enqueue: [{ ...report, kind: 'note' }], entries: [report] }
}

function outcomeOf(result: ToolResult<unknown>): Outcome {
  return {
    ok: result.isError !== true,
    words: modelOutputFromToolResult(result),
    ...(result.modelOutput === undefined ? {} : asData(result.data)),
  }
}

/** It goes into the history, and no further unless somebody leads the team, who hears of it with the next words. */
function filed(queue: readonly StoredQueued[], isLed: boolean): Change | undefined {
  // What they have handed in is there already.
  const reports = queue.flatMap(({ kind, words, at, detail }) => kind === 'report' ? { kind, words, at, detail } : [])
  return queue.length === 0 ? undefined : {
    dequeue: queue.map(({ id }) => id),
    entries: reports,
    ...(isLed ? { enqueue: reports.map((report) => ({ ...report, kind: 'note' as const })) } : {}),
  }
}

/** The ask that an entry of the kind `ask` stands for. */
function askIdOf({ detail }: StoredEntry): string {
  return detail!['askId'] as string
}

/** Words as they go into the store. */
export type Line = Omit<NewEntry, 'kind' | 'words'> & { readonly words: Words }

/** Checked, and out of the caller's reach. */
export function lineOf(words: Words, { id, data }: SayOptions): Line {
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

function asSaid({ key, words, data, detail }: StoredQueued): Said {
  const { from, ok } = (detail ?? {}) as Pick<Said, 'from' | 'ok'>
  return {
    ...(key !== undefined ? { id: key } : {}),
    words: words as Words,
    ...(data !== undefined ? { data } : {}),
    ...(from !== undefined ? { from, ok } : {}),
  }
}
