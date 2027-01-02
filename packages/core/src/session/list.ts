/**
 * @fileoverview The lists of steps of a session, one at a time. The steps are done
 * beside the loop of the session, like what somebody has agreed to: they have a life
 * of their own, and the session hears of it when that is over.
 */

import { randomUUID } from 'node:crypto'
import { classifyRunFailure } from '../observability/status.js'
import type { LLMMessage, TokenUsage } from '../types.js'
import { subtractUsage } from '../utils/usage.js'
import type { Acts } from './acts.js'
import type { Asks } from './asks.js'
import type { CommitOptions } from './attempt.js'
import { KEEPS_CRASHING, MAX_CRASHES, asError, fromStored, stoppedError } from './errors.js'
import { Toolbox } from './live-agent.js'
import { reportOf, standingOf, type Begun, type Listed } from './lead.js'
import { deadlyTool, goingOn, matchForLead, matchList, saidBy, sameWork, underWay } from './list-match.js'
import { together, type Change, type ChangeOptions, type Mirror } from './mirror.js'
import { isOfList } from './on-turn.js'
import type { Recording } from './recording.js'
import { putTogether, runSteps, takeApart } from './step-engine.js'
import { StepTools, endsWithList } from './step-tools.js'
import {
  StepListError,
  agentProblems,
  isOpen,
  prepareSteps,
  standsOf,
  type Step,
  type StepAgent,
  type StepLimits,
  type StepStands,
  type StepsChange,
  type StoredStep,
} from './steps.js'
import type {
  CommitResult, NewEntry, Receipt, Splice, StepChange, StepRecord, StoredAsk, StoredStepRecord,
} from './store.js'
import { lostAfter, type About } from './tool-calls.js'
import {
  SessionError, type DoOptions, type ListResult, type PendingCall, type SessionEvent, type Team, type TeamAgent, type ToolContext,
} from './types.js'
import { cannotStore, isFrom, isOfRoom, isSame, jobKey, onlyLeaves, reasonOf, whileWanted, type GivenUp, type Job, type Waiting, type Work, type WorkChange } from './work.js'

const UNTIL = 'So nobody goes on with the list until somebody calls goOn(). What its steps say can be changed before that, by handing it in again.'
/** Of what is kept for the lead about lists that it has not handed in, in characters. */
const MAX_TOLD = 100_000
const TAKEN = 'What has changed in the steps has been taken in, and goOn() goes on with that.'
const NOT_WANTED = 'The list of steps it was for is not wanted any more.'

/** What the receipt of its id says about a list of steps. That of other words says nothing. */
export type ListReceipt =
  | { readonly list: 'open' }
  | { readonly list: 'done'; readonly at: number; readonly tokens: TokenUsage; readonly steps: readonly StoredStep[] }

type Build = (kept: Mirror, receipt?: Receipt) => Change | undefined
type Options = CommitOptions & Pick<ChangeOptions, 'key'>

export interface ListsHost {
  /** The name of the session. */
  readonly session: string
  readonly acts: Pick<Acts, 'begin'>
  readonly asks: Asks
  readonly limits: Omit<StepLimits, 'atOnce'>
  kept(): Mirror
  /** Store what somebody has asked for, for good. */
  ask(build: Build, options?: Options): Promise<CommitResult | undefined>
  commit(build: Build, options?: Options): Promise<CommitResult | undefined>
  /** The change that sets the session going again, or nothing when it is not at rest. */
  awake(kept: Mirror): Change | undefined
  /** Set it going, which takes more when it was at rest. */
  goOn(atRest: boolean): void
  /** Nothing keeps the session from working. */
  mayWork(): boolean
  /** Stop the session, because there is something that nobody wants any more, unless there is nothing left of that. */
  stop(giveUp: (kept: Mirror) => GivenUp | undefined): void
  /** See {@link Asks.withdrawal}. */
  withdrawn(ids: readonly string[], note: string): Change
  /** Somebody leads the team, and is told what comes of the lists. */
  isLed(): boolean
  /** The session has something else to do than the list. */
  isBusy(kept: Mirror): boolean
  /** What begins with this list, by this call of the lead, waits for it. */
  waitForList(kept: Mirror, list: string, callId: string): readonly Work[]
  /** What wanted to begin with another list waits until the one at hand is over. Nothing when nobody waits for that. */
  waitForRoom(kept: Mirror, callId: string): readonly Work[] | undefined
  /** What wanted to begin with a list has all there is to come of it. */
  needsNoRoom(kept: Mirror, callId: string): readonly Work[]
  /** Somebody waits for something that the list at hand is for. */
  isNeeded(kept: Mirror): boolean
  /** The session cannot go on by itself for this reason. */
  fail(kept: Mirror, error: Error): WorkChange
  /** Used by now, by the session and all it has sent out. */
  spent(): TokenUsage
  /** Why this agent may not ask its model any more. */
  refuse(agent: string): Error | undefined
  /** Count what a model call has cost. */
  pay(cost: Omit<SessionEvent & { type: 'usage' }, 'type' | 'session'>): Promise<void>
  /** That session has this left to do, and goes on with it by itself. */
  busy(job: Job): boolean
  /** That session may have this left to do, whether or not it goes on with it. */
  mayBeLeft(job: Job): boolean
  /** That session has anything left, and may still say something. */
  hasLeft(session: string): boolean
  /** The journal of the session, if it has one. */
  recording(): Recording | undefined
  /** What a tool is told of the session. `over`: it has come to its end, or been told to. */
  about(call: {
    readonly callId: string
    readonly tool: string
    readonly step: string
    readonly agent: TeamAgent | undefined
    readonly round: number
    readonly abortSignal: AbortSignal | undefined
  }, over: () => boolean): Omit<About, 'round' | 'callId'> & Partial<ToolContext>
  emit(event: SessionEvent): void
  /** Something is different that is not stored. */
  changed(): void
}

/** How a list ends, or comes to rest. */
interface Ending {
  readonly change: Change
  /** Once that is stored: tell those who watch, and those who wait. */
  tell(): void
}

interface Run {
  /** Which list it is for. Another one can have taken its place while this one is still coming to rest. */
  readonly round: number
  readonly team: Team
  readonly controller: AbortController
  over?: Promise<void>
}

interface Waiter extends Waiting<ListResult> {
  /** The list it waits for, see {@link Run}. */
  readonly round: number
  /** How that stood when it made room for another one, or was forgotten. */
  last?: Omit<ListResult, 'ok' | 'error'>
  settle(result: ListResult): void
  fail(error: Error): void
}

export class Lists {
  #team: Team
  /** The steps being done. */
  #run: Run | undefined
  #waiters: readonly Waiter[] = []
  /** When these steps ask their models again. */
  readonly #retryAt = new Map<string, number>()
  /** The state and the title of each step that those who watch have been told last. */
  readonly #told = new Map<string, string>()
  /** The entry that the list was handed in with. */
  #round = 0
  /** How far the steps had got when they were last stored, to tell whether they have got any further. */
  readonly #progress = new Map<string, unknown>()
  /** The error behind `failed`, as it was thrown. */
  #error: Error | undefined
  /** Why a model call was not made, when that was for want of budget. */
  #unaffordable: Error | undefined
  readonly #tools: StepTools

  constructor(private readonly host: ListsHost, team: Team) {
    this.#team = checkTeam(team)
    this.#tools = new StepTools({
      session: host.session,
      acts: host.acts,
      asks: host.asks,
      withdrawn: (ids, note) => host.withdrawn(ids, note),
      kept: () => host.kept(),
      commit: (build, options) => host.commit(build, options),
      toolbox: (agent) => this.toolbox(agent),
      round: () => this.#round,
      about: (call, over) => host.about({ ...call, round: this.#round, agent: this.toolbox(call.agent)?.newest() }, over),
    })
  }

  /** These do the steps from the next time on that the list is set going. */
  replace(team: Team): void {
    this.#team = checkTeam(team)
  }

  /** The tools of one of the agents, unless there is no such agent any more. Those at work have the tools they began with. */
  toolbox(name: string): Toolbox | undefined {
    const agent = [...this.#run?.team.agents ?? [], ...this.#team.agents].find((one) => one.name === name)
    return agent && new class extends Toolbox { newest() { return agent } }()
  }

  /** Something is being done, or somebody waits. */
  get isBusy(): boolean {
    return this.#run !== undefined || this.#waiters.length > 0
  }

  /** The program waits for it. */
  get isAwaited(): boolean {
    return this.#waiters.some(({ round, why }) => round === this.#round && why === undefined)
  }

  // -------------------------------------------------------------------------
  // Handing one in
  // -------------------------------------------------------------------------

  /** See `TeamSession.do`. @throws StepListError */
  async do(given: readonly Step[], { id: key, abortSignal }: Omit<DoOptions, 'data'> = {}): Promise<ListResult> {
    const agents = stepAgents(this.#team)
    const steps = checked(given, agents)
    const nothing = (why: unknown): ListResult =>
      ({ ok: false, output: '', tokens: { input_tokens: 0, output_tokens: 0 }, steps: steps.map((step) => standsOf(step)), error: asError(why) })
    const signals = abortSignal ? [abortSignal] : []
    const unwanted = reasonOf(signals)
    if (unwanted && onlyLeaves(unwanted)) throw unwanted
    if (unwanted) return nothing(unwanted)
    let known: ListResult | undefined
    let waiter: Waiter | undefined
    let isNew = false
    let atRest = false
    let last: Waiter['last']
    const handedIn = this.host.ask((kept, receipt) => {
      const earlier = receipt?.result as ListReceipt | undefined
      if (receipt && !earlier?.list) {
        throw new SessionError('SESSION_ID_TAKEN', `The id "${key}" belongs to something else that was said in this session, and not to a list of steps.`)
      }
      if (earlier?.list === 'done') known = resultOf(earlier.steps, earlier.tokens, { doneBefore: earlier.at })
      if (known) return undefined
      const { list } = kept
      const match = matchList(list, steps, key)
      const awake = this.host.awake(kept)
      atRest = awake !== undefined
      if (match.as === 'same') {
        if (list!.state === 'done') known = resultOf(list!.steps.map(({ step }) => step), list!.tokens!, { doneBefore: list!.doneAt })
        // It may be that nothing could be stored for a while, and then it is not at work.
        return known ? undefined : awake
      }
      // Whoever is needed for what is still to be done has to be there.
      prepareSteps({ stored: match.as === 'new' ? steps : match.steps.map(({ step }) => step), agents, again: match.as === 'held' })
      if (match.as !== 'new') {
        const edited = match.steps.some(({ step }, i) => !same(saidBy(step), saidBy(list!.steps[i]!.step)))
        if (match.as === 'again') {
          const { list: now, ...change } = this.#goOn(kept, match.steps, edited)
          const { forLead, ...record } = now!
          // It is the program's from here on, unless the lead still waits for it.
          const isLeads = forLead && (this.host.isNeeded(kept) || kept.queue.some((line) => line.kind === 'report' && isOfList(line, record.id)))
          return together(awake, { ...change, list: { ...record, ...(isLeads ? { forLead } : {}) } })
        }
        const error = edited ? new SessionError(KEEPS_CRASHING, `${this.error!.message}\n${TAKEN}`) : this.error
        known = resultOf(match.steps.map(({ step }) => step), subtractUsage(this.host.spent(), list!.before), { error })
        const { steps: _steps, ...record } = list!
        return edited ? { list: { ...record, edited }, steps: changed(list!.steps, match.steps) } : undefined
      }
      isNew = true
      last = this.#last(kept)
      // What became of the calls of the last one comes first, or it would pass for something that this one did.
      return together(awake, this.#giveUp(kept), {
        ...(key !== undefined ? { ...(receipt ? {} : { claim: key }), results: [{ key, result: { list: 'open' } satisfies ListReceipt }] } : {}),
        entries: [asEntry(steps, key)],
        newList: {
          list: { id: key ?? randomUUID(), ...(key !== undefined ? { named: true } : {}), state: 'working', ...this.#jobsBefore(kept), before: this.host.spent() },
          steps: steps.map((step) => ({ step })),
        },
      })
    }, {
      key,
      then: (result) => {
        if (known) return this.tell()
        this.#begun(isNew ? result : undefined, last)
        waiter = this.#wait()
        this.tell()
        this.host.goOn(atRest)
      },
    })
    try {
      await handedIn
    } catch (error) {
      if (cannotStore(error)) return nothing(error)
      throw error
    }
    if (known) return known
    return whileWanted(waiter!, signals, () => {
      // Somebody else who waits for it, or for what the lead does with it, still wants it, so only this one is told that it is not done.
      if (this.#waiters.some((other) => other !== waiter && other.round === waiter!.round && other.why === undefined)
        || (waiter!.round === this.#round && this.host.isNeeded(this.host.kept()))) return this.#settling(waiter!.why!, [waiter!])()
      // Another one may have taken its place while it was coming to rest, and that is for somebody else.
      this.host.stop((kept) => waiter!.round === this.#round ? this.givenUp(kept) : undefined)
    })
  }

  /** The lead hands in a list, by this call of a tool. See `StepsOfSession.begin`. */
  async begin(callId: string, given: readonly Step[], abortSignal?: AbortSignal): Promise<Begun> {
    const agents = stepAgents(this.#team)
    const steps = prepareSteps({ steps: given, agents })
    let begun!: Begun
    let refused: StepListError | undefined
    let isNew = false
    let last: Waiter['last']
    await this.host.ask((kept, receipt) => {
      if (receipt) {
        begun = receipt.result as Begun
        return undefined
      }
      // Whoever has stopped it does not want it to begin anything.
      abortSignal?.throwIfAborted()
      if (kept.list?.state === 'working') {
        const work = this.host.waitForRoom(kept, callId)
        refused = underWay(kept.list.forLead === true || work !== undefined)
        return work && { state: { work } }
      }
      const { as, kept: done, changed: other, steps: next } = matchForLead(kept.list, steps)
      begun = { kept: done, changed: other }
      if (as === 'before') {
        const { doneAt } = kept.list!
        begun = { ...begun, before: { state: 'done', steps: next.map(({ step }) => standsOf(step)), ...(doneAt !== undefined ? { doneAt } : {}) } }
        return { state: { work: this.host.needsNoRoom(kept, callId) } }
      }
      prepareSteps({ stored: next.map(({ step }) => step), agents })
      isNew = as === 'new'
      const id = isNew ? callId : kept.list!.id
      const claimed = { claim: callId, results: [{ key: callId, result: begun }], state: { work: this.host.waitForList(kept, id, callId) } }
      if (!isNew) {
        const edited = next.some(({ step }, i) => !same(saidBy(step), saidBy(kept.list!.steps[i]!.step)))
        const change = this.#goOn(kept, next, edited, callId)
        return together(claimed, { ...change, list: { ...change.list!, forLead: true } })
      }
      last = this.#last(kept)
      return together(claimed, this.#giveUp(kept), {
        entries: [asEntry(steps, undefined, callId)],
        newList: { list: { id, forLead: true, state: 'working', ...this.#jobsBefore(kept), before: this.host.spent() }, steps: next },
      })
    }, {
      key: callId,
      then: (result) => {
        if (!result?.applied || refused || begun.before) return
        this.#begun(isNew ? result : undefined, last)
        this.tell()
        this.host.goOn(false)
      },
    })
    if (refused) throw refused
    return begun
  }

  /** What the next list has to know of those before it. */
  #jobsBefore({ list, queue }: Mirror): { readonly jobsBefore?: readonly Job[] } {
    const all = [...list?.jobsBefore ?? [], ...list?.jobs ?? []]
    const reports = queue.filter(({ kind }) => kind === 'report')
    const jobs = all.filter((job) => this.host.mayBeLeft(job) || reports.some((line) => isFrom(job, line)))
    // Of a session that is done with all of them, but not with everything, any one will do to know it by.
    for (const job of all) {
      if (!jobs.some(({ session }) => session === job.session)
        && (this.host.hasLeft(job.session) || reports.some(({ detail }) => detail?.['from'] === job.session))) jobs.push(job)
    }
    return jobs.length > 0 ? { jobsBefore: jobs } : {}
  }

  /** A list has been stored, or is gone on with. With `created` it takes the place of another one, which stood like `last`. */
  #begun(created?: CommitResult, last?: Waiter['last']): void {
    if (created?.applied) {
      for (const one of this.#ofThis()) one.last = last
      this.#round = created.entries.at(-1)!
      this.#told.clear()
    }
    this.#error = undefined
  }

  /** What goes with the list when nobody wants it any more. */
  givenUp(kept: Mirror): GivenUp {
    const { jobs = [], state } = kept.list!
    const asks = this.#waiting(kept)
    const doing = asks.filter((id) => kept.asks.get(id)?.state === 'doing')
    return {
      asks,
      doing,
      // Whoever does what a person has agreed to may need them.
      jobs: jobs.filter(({ key }) => !doing.some((ask) => key === jobKey.call(ask))),
      ...(state === 'working' ? { list: true } : {}),
      // Only the list stops when there is something else to do.
      ...(state === 'working' && !this.host.isBusy(kept) ? {} : { drop: { change: {}, tell: () => {} } }),
    }
  }

  #wait(): Waiter {
    let settle!: Waiter['settle']
    let fail!: Waiter['fail']
    const result = new Promise<ListResult>((resolve, reject) => { [settle, fail] = [resolve, reject] })
    const leave = (): void => { this.#waiters = this.#waiters.filter((other) => other !== waiter) }
    const waiter: Waiter = { round: this.#round, result, settle, fail, leave }
    this.#waiters = [...this.#waiters, waiter]
    return waiter
  }

  /** What the steps have asked a person about. */
  #waiting(kept: Mirror): readonly string[] {
    return [...kept.asks.values()].filter(({ step, round }) => step !== undefined && round === this.#round).map(({ id }) => id)
  }

  /** The list goes, or makes room for another one. */
  #giveUp(kept: Mirror): Change {
    return together({ dequeue: kept.queue.filter(isOfRoom).map(({ id }) => id), entries: this.#tools.giveUp(kept.list?.steps.map(recordOf) ?? []) }, this.host.withdrawn(this.#waiting(kept), NOT_WANTED))
  }

  // -------------------------------------------------------------------------
  // Going on, and coming to rest
  // -------------------------------------------------------------------------

  /** Go on with the list, if it is at rest. */
  goOn(kept: Mirror): Change {
    const { list } = kept
    return list?.state === 'stopped' || list?.state === 'failed' ? this.#goOn(kept, goingOn(list.steps), list.edited === true) : {}
  }

  /** `edited`: they say something else than the history has of them. */
  #goOn(kept: Mirror, steps: readonly StepRecord[], edited: boolean, callId?: string): Change {
    const { steps: before, error: _error, edited: _edited, ...list } = kept.list!
    const { kind, key, detail } = asEntry(steps.map(({ step }) => step), list.named ? list.id : undefined, callId)
    return {
      list: { ...list, state: 'working' },
      steps: changed(before, steps),
      // What the lead has not heard yet of how it stood is not so any more.
      dequeue: kept.queue.filter((line) => isOfList(line, list.id) || isOfRoom(line)).map(({ id }) => id),
      ...(edited ? { entries: [{ kind, key, detail: { ...detail, again: true } }] } : {}),
    }
  }

  /** Somebody stops it. After a failure, too, it only goes on when somebody says so, and that is all there is to say of it. */
  stop(kept: Mirror): Ending {
    const { list } = kept
    if (list?.state !== 'working' && list?.state !== 'failed') return { change: {}, tell: () => {} }
    const { steps, error: _error, ...record } = list
    return {
      change: { list: { ...record, state: 'stopped' }, steps: this.#tools.stop(steps.map(recordOf)) },
      tell: this.#settling(stoppedError()),
    }
  }

  /** And gives it up for good. With `all` nobody is told any more what came of those before it either. */
  forget(kept: Mirror, error: Error, all = false): Ending {
    // Another list may have taken the place of the one that was stopped for this.
    const settle = this.#settling(error, all ? this.#waiters : this.#ofThis())
    const its = this.#ofThis()
    const last = this.#last(kept)
    return {
      change: together(this.#giveUp(kept), {
        newList: null,
        dequeue: kept.queue.filter((line) => isOfList(line, all ? undefined : kept.list?.id)).map(({ id }) => id),
      }),
      tell: () => {
        for (const one of its) one.last = last
        settle()
      },
    }
  }

  /** How the list stands, for those who still wait for it when it is not there any more. */
  #last({ list }: Mirror): Waiter['last'] {
    if (!list) return undefined
    const { ok: _ok, ...stands } = resultOf(list.steps.map(({ step }) => step), subtractUsage(this.host.spent(), list.before), {})
    return stands
  }

  /** End what is going on, and tell the tools why. Settles when that has come to rest. */
  async halt(reason: Error): Promise<void> {
    this.#run?.controller.abort(reason)
    await this.#run?.over
  }

  /** One of its steps has others do these. The list is not done before they are. `round` says which list that was. */
  sentOut({ list }: Mirror, jobs: readonly Job[], round: number): Change | undefined {
    if (list === undefined || list.state === 'done' || list.state === 'ended' || round !== this.#round) return undefined
    const { steps: _steps, ...record } = list
    const more = jobs.filter((job) => !record.jobs?.some((other) => isSame(job, other)))
    return more.length > 0 ? { list: { ...record, jobs: [...record.jobs ?? [], ...more] } } : undefined
  }

  /** What became of the tools that were told to stop, once they have come to rest. With `before` it was another program that told them. */
  settle(before = false): Change {
    return this.#tools.settle(this.host.kept().list?.steps.map(recordOf) ?? [], before)
  }

  /** Nothing can be stored any more. */
  broken(error: Error): void {
    void this.halt(error)
    this.#settling(error, this.#waiters)()
  }

  close(error: Error): void {
    const waiters = this.#waiters
    this.#waiters = []
    for (const { fail } of waiters) fail(error)
  }

  /** Those who wait for the list at hand. Others may still wait until one from before has come to rest. */
  #ofThis(): readonly Waiter[] {
    return this.#waiters.filter(({ round }) => round === this.#round)
  }

  /** Those who wait for it now are told that it is not done. */
  #settling(error: Error, by = this.#ofThis()): () => void {
    return () => {
      const now = this.#last(this.host.kept())
      this.#waiters = this.#waiters.filter((waiter) => !by.includes(waiter))
      for (const { settle, why = error, last = now } of by) settle({ ...last!, ok: false, error: why })
    }
  }

  // -------------------------------------------------------------------------
  // Opening
  // -------------------------------------------------------------------------

  /**
   * Take up what another program has left. `crashed`: it did not put it down
   * properly. Each step that was at work then is counted on its own, because others
   * may get on while one takes the program down again and again.
   */
  async open(crashed: boolean, waits: (callIds: readonly string[]) => Promise<boolean>): Promise<void> {
    const { list } = this.host.kept()
    if (list === undefined) return
    this.#round = (await this.host.kept().newest(({ kind, detail }) => kind === 'steps' && !detail?.['again']))?.id ?? 0
    for (const { step } of list.steps) this.#told.set(step.id, shownOf(step))
    const counted: StepRecord[] = []
    if (crashed && list.state === 'working') {
      for (const record of list.steps.map(recordOf)) {
        const { step, calls = [], crashes = 0 } = record
        if (step.state !== 'working' && step.state !== 'asking') continue
        // A person may take days, and that is not the fault of the step.
        const open = calls.filter(({ given }) => !given)
        const others = open.filter(({ askId }) => askId === undefined || !this.host.kept().asks.has(askId)).map(({ callId }) => callId)
        if (open.length > 0 && (others.length === 0 || await waits(others))) continue
        counted.push({ ...record, crashes: crashes + 1 })
      }
    }
    const deadly = counted.filter(({ crashes }) => crashes! >= MAX_CRASHES).map(({ step }) => `"${step.id}"`)
    const error = deadly.length > 0 ? new SessionError(KEEPS_CRASHING, `The program died ${MAX_CRASHES} times in a row while it worked on `
      + `${deadly.length > 1 ? 'these steps' : 'the same step'}: ${deadly.join(', ')}. ${UNTIL}`) : undefined
    // A change replaces a step as a whole, so each has to have both: what became of its calls, and the count.
    const settled = this.settle(true)
    const steps = counted.map((one) => ({ ...one, ...settled.steps?.find(({ step }) => step.id === one.step.id), crashes: one.crashes }))
    const ending = error && this.#failed(this.host.kept(), error)
    await this.host.commit(() => together({
      ...settled,
      steps: [...steps, ...settled.steps?.filter(({ step }) => !steps.some((one) => one.step.id === step.id)) ?? []],
    }, ending?.change), { then: () => ending?.tell() })
  }

  // -------------------------------------------------------------------------
  // At work
  // -------------------------------------------------------------------------

  /** Get going, unless it is already or there is nothing to do. */
  kick(): void {
    const { list } = this.host.kept()
    if (list?.state !== 'working' || this.#run || !this.host.mayWork()) return
    if (list.steps.some(({ step }) => isOpen(step))) {
      const run: Run = { round: this.#round, team: this.#team, controller: new AbortController() }
      this.#run = run
      run.over = this.#work(run).finally(() => {
        this.#run = undefined
        this.#retryAt.clear()
        this.kick()
      })
    } else if (this.#ending(this.host.kept(), list.steps)) void this.#conclude().catch(() => {})
  }

  async #work(run: Run): Promise<void> {
    const { host } = this
    const { team, team: { maxAtOnce }, controller: { signal: abortSignal } } = run
    try {
      // Unless this has been done, as a rule because the store has failed then.
      await host.commit(() => this.settle())
      const stored = this.stored()
      for (const { id, progress } of stored) this.#progress.set(id, progress)
      const { error } = await runSteps({
        agents: stepAgents(team),
        stored,
        abortSignal,
        limits: { ...host.limits, ...(maxAtOnce !== undefined ? { atOnce: maxAtOnce } : {}) },
        save: (change) => this.#save(run, change),
        recording: host.recording(),
        beforeModelCall: ({ agent, step }) => {
          this.#unaffordable = host.refuse(agent)
          const why = this.#unaffordable ?? this.#deadly(step)
          if (why) throw why
        },
        onUsage: ({ step, agent, model = agent, usage: tokens, estimated }) => host.pay({ step, model, tokens, estimated }),
        beforeStep: (beginning) => this.#tools.before(beginning),
        cameOf: (call) => this.#tools.cameOf(call),
        onToolCall: (call, context) => this.#tools.decide(call, context),
        aroundTool: (call, make) => this.#tools.make(call, make),
        onWait: (step, at) => {
          if (at !== undefined && abortSignal.aborted) return
          if (at !== undefined) this.#retryAt.set(step, at)
          else if (!this.#retryAt.delete(step)) return
          const stands = this.stands().find(({ id }) => id === step)
          // The list may be gone by now.
          if (stands) host.emit({ type: 'step', step: stands })
          host.changed()
        },
      })
      // Whoever ended it has stored that, and sees to the rest.
      if (error && !abortSignal.aborted) await this.#conclude(error)
    } catch (thrown) {
      // Something is wrong with what was stored, such as a step for an agent that is not there any more.
      if (!abortSignal.aborted) await this.#conclude(asError(thrown)).catch(() => {})
    }
  }

  /** Store how far it has got, with all that it means. */
  async #save({ round }: Run, { steps, calls, flush }: StepsChange): Promise<void> {
    let ending: Ending | undefined
    let counts = steps
    await this.host.commit((kept) => {
      const { list } = kept
      if (list === undefined || this.#round !== round) throw new Error('This list was given up.')
      const beforeOf = (id: string): StoredStepRecord => list.steps.find(({ step }) => step.id === id)!
      // This run may have been stopped, and is still coming to rest. Somebody may have said since
      // that a step is to do something else, and that one begins from the start, with the next run.
      counts = steps.filter((step) => sameWork(step, beforeOf(step.id).step))
      const entries: NewEntry[] = []
      const left: string[] = []
      const changes = counts.map((step): StepChange => {
        const before = beforeOf(step.id)
        const { rest, talks } = takeApart(step.progress)
        const { state, output, structured, error } = step
        let record: StepRecord = {
          ...recordOf(before),
          step: {
            // The title may be another one by now as well.
            ...saidBy(before.step),
            state,
            ...(output !== undefined ? { output } : {}),
            ...(structured !== undefined ? { structured } : {}),
            ...(error ? { error } : {}),
            ...(rest !== undefined ? { progress: rest } : {}),
          },
        }
        if (calls && calls[0]?.step === step.id) {
          const told = this.#tools.store(record, calls)
          entries.push(...told.entries)
          left.push(...told.left)
          record = { ...record, calls: told.calls, ...(told.did ? { did: true } : {}), lost: lostAfter(record.lost, told.entries) }
        }
        if (step.progress !== undefined && step.progress !== this.#progress.get(step.id)) record = { ...record, crashes: undefined }
        if (!isOpen(step)) {
          record = { step: record.step, ...(record.did ? { did: true } : {}) }
          if (state === 'done') entries.push({ kind: 'answer', step: step.id, words: output })
          // Those that are skipped because of it follow from what they come after.
          if (state === 'failed') {
            entries.push({ kind: 'failed', step: step.id, words: error!.message, detail: { code: error!.code, ...(output !== undefined ? { output } : {}) } })
          }
        }
        return { ...record, talks: difference(before.talks, talks) }
      })
      ending = list.state === 'working'
        ? this.#ending(kept, list.steps.map((one) => changes.find(({ step }) => step.id === one.step.id) ?? one)) : undefined
      return together({ steps: changes, entries }, this.host.withdrawn(left, 'The step that asked for it goes on without it.'), ending?.change)
    }, {
      // Nor may what somebody is told has come of the list be taken back.
      flush: flush || (this.#waiters.length > 0 && !steps.some(isOpen)),
      then: () => {
        for (const step of counts) this.#progress.set(step.id, step.progress)
        if (calls && counts.some(({ id }) => id === calls[0]?.step)) this.#tools.forget(calls)
        this.tell()
        ending?.tell()
      },
    })
  }

  /** Store that it is over, or that it cannot go on for this reason. */
  async #conclude(why?: Error): Promise<void> {
    let ending: Ending | undefined
    await this.host.commit((kept) => {
      if (kept.list?.state !== 'working') return undefined
      // There is budget again since it was refused, so it goes on.
      if (why && why === this.#unaffordable && !this.host.refuse('')) return undefined
      ending = why ? this.#failed(kept, why) : this.#ending(kept, kept.list.steps)
      return ending?.change
    }, { flush: this.#waiters.length > 0, then: () => ending?.tell() })
  }

  /** What it means that the steps stand like this, if that is the end. What was sent out for them has to be over as well. */
  #ending(kept: Mirror, steps: readonly StepRecord[]): Ending | undefined {
    const stored = steps.map(({ step }) => step)
    if (stored.some(isOpen)) return undefined
    if (stored.some(({ state }) => state !== 'done')) return this.#failed(kept, stepsFailed(stored), stored)
    const { steps: _steps, ...list } = kept.list!
    if (list.jobs?.some((job) => this.host.busy(job))) return undefined
    const at = Date.now()
    const tokens = subtractUsage(this.host.spent(), list.before)
    const bare = stored.map(({ progress: _progress, ...step }) => step)
    const result = resultOf(bare, tokens, {})
    const by = this.#ofThis()
    return {
      change: together({
        list: { ...list, state: 'done', doneAt: at, tokens },
        ...(list.named ? { results: [{ key: list.id, result: { list: 'done', at, tokens, steps: bare } satisfies ListReceipt }] } : {}),
      }, this.#report(kept, stored)),
      tell: () => {
        // With a lead that has handed it in, that one has the last word.
        if (!list.forLead) this.host.emit({ type: 'answer', output: result.output })
        // It is woken for that, or because there is room for another list now.
        this.host.goOn(false)
        this.#waiters = this.#waiters.filter((waiter) => !by.includes(waiter))
        for (const { settle } of by) settle(result)
      },
    }
  }

  /** With `steps` it is these that have failed, and nothing is left to do. Otherwise it stands still. */
  #failed(kept: Mirror, error: Error, steps?: readonly StoredStep[]): Ending {
    const { steps: _steps, ...list } = kept.list!
    const settle = this.#settling(error)
    const info = classifyRunFailure(error, { kind: 'callback' }).errorInfo
    // The lead sees to what has failed.
    if (list.forLead && steps) {
      return {
        change: together({ list: { ...list, state: 'ended', error: info } }, this.#report(kept, steps)),
        tell: () => {
          this.host.goOn(false)
          settle()
        },
      }
    }
    if (list.forLead) {
      const { change, tell } = this.host.fail(kept, error)
      return {
        change: together({ list: { ...list, state: 'failed', error: info } }, change),
        tell: () => {
          this.#error = error
          tell()
          settle()
        },
      }
    }
    return {
      change: together({ list: { ...list, state: 'failed', error: info } }, this.#report(kept, steps)),
      tell: () => {
        this.#error = error
        this.host.emit({ type: 'error', error })
        this.host.goOn(false)
        settle()
      },
    }
  }

  /**
   * Tell the lead that the list is over, or without `steps` that it stands still. It is
   * woken when it has begun or gone on with the list itself. Otherwise it knows when somebody
   * speaks, and when several are over by then, of the newest ones, as far as they are no
   * longer together than what it may be told of one.
   */
  #report({ list, queue }: Mirror, steps?: readonly StoredStep[]): Change {
    if (!this.host.isLed()) return {}
    const { id, forLead } = list!
    const ok = steps?.every(({ state }) => state === 'done') === true
    const words = steps ? reportOf(steps.map((step) => standsOf(step)))
      : standingOf({ state: 'failed', steps: list!.steps.map(({ step }) => standsOf(step)) })
    const line = { at: Date.now(), words, detail: { steps: id, ok } }
    if (forLead) return { enqueue: [{ ...line, kind: 'report', after: true }] }
    let length = words.length
    const old = queue.filter((one) => one.kind === 'note' && isOfList(one)).reverse().filter((one) => (length += (one.words as string).length) > MAX_TOLD)
    return { enqueue: [{ ...line, kind: 'note' }], entries: [{ ...line, kind: 'note' }], dequeue: old.map(({ id: number }) => number) }
  }

  /** What the lead is told of a list that stands still, when somebody speaks to it. */
  standsStill({ list }: Mirror): Change | undefined {
    if (list?.state !== 'stopped' && !(list?.state === 'failed' && list.forLead)) return undefined
    const note = {
      kind: 'note' as const, at: Date.now(), detail: { steps: list.id, ok: false },
      words: standingOf({ state: list.state, steps: list.steps.map(({ step }) => standsOf(step)) }),
    }
    return { enqueue: [note], entries: [note] }
  }

  /** Its tools have taken the program down too often, and the model would only want them again. */
  #deadly(id: string): Error | undefined {
    const record = this.host.kept().list?.steps.find(({ step }) => step.id === id)
    const tool = record && deadlyTool(record)
    return tool === undefined ? undefined : new SessionError(KEEPS_CRASHING, `The program died ${MAX_CRASHES} times while the tool "${tool}" `
      + `was at work for step "${id}". ${UNTIL}`)
  }

  // -------------------------------------------------------------------------
  // Telling
  // -------------------------------------------------------------------------

  heard(asks: readonly StoredAsk[]): void {
    this.#tools.heard(asks)
  }

  /** Tell of the steps that have come to another state, or have another title. */
  tell(): void {
    for (const step of this.stands()) {
      if (this.#told.get(step.id) === shownOf(step)) continue
      this.#told.set(step.id, shownOf(step))
      this.host.emit({ type: 'step', step })
    }
  }

  /** The steps as `runSteps()` takes them, with how far they have got. */
  stored(): readonly StoredStep[] {
    return this.host.kept().list?.steps.map(({ step: { progress, ...step }, talks }): StoredStep =>
      progress === undefined ? step : { ...step, progress: putTogether(progress, talks) }) ?? []
  }

  /** How each step stands. */
  stands(): readonly StepStands[] {
    return this.host.kept().list?.steps.map(({ step }) => {
      const retryAt = this.#retryAt.get(step.id)
      return { ...standsOf(step), ...(retryAt !== undefined ? { retryAt } : {}) }
    }) ?? []
  }

  /** For the lead. */
  listed(): Listed | undefined {
    const { list } = this.host.kept()
    return list && { state: list.state, steps: this.stands(), ...(list.doneAt !== undefined ? { doneAt: list.doneAt } : {}) }
  }

  /** The tool calls of its steps that have no result. */
  calls(): readonly PendingCall[] {
    return this.host.kept().list?.steps.flatMap(({ step: { id }, calls = [] }) => calls.flatMap(({ callId, tool, input, given, askId }) =>
      given === undefined ? { step: id, callId, tool, input, ...(askId !== undefined ? { askId } : {}) } : [])) ?? []
  }

  /** Those of them that are told to stop when the list is. */
  stoppable(): readonly string[] {
    return this.host.kept().list?.steps.flatMap(({ calls = [] }) => calls.filter(endsWithList).map(({ callId }) => callId)) ?? []
  }

  get error(): Error | undefined {
    const { list } = this.host.kept()
    return list?.state === 'failed' ? this.#error ?? (list.error && fromStored(list.error)) : undefined
  }

  /** What there is to say about it as a whole. Nothing when there is no list, or nothing left to do. */
  doing(): 'working' | 'waiting' | 'stopped' | 'failed' | undefined {
    const { list, asks } = this.host.kept()
    if (list === undefined || list.state === 'done' || list.state === 'ended') return undefined
    if (list.state !== 'working') return list.state
    const steps = list.steps.map(({ step }) => step)
    const ready = ({ state, dependsOn = [] }: StoredStep): boolean =>
      state === 'waiting' && dependsOn.every((id) => steps.find((step) => step.id === id)!.state === 'done')
    if (!steps.some(({ state }) => state === 'asking') || steps.some((step) => step.state === 'working' || ready(step))) return 'working'
    return [...asks.values()].some(({ step, state }) => step !== undefined && state === 'doing') ? 'working' : 'waiting'
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function checkTeam(team: Team): Team {
  const { agents, maxAtOnce = 1 } = team
  const problems = [
    ...(agents.length === 0 ? ['There is no agent in it.'] : agentProblems(stepAgents(team))),
    ...(maxAtOnce >= 1 ? [] : [`maxAtOnce has to be 1 or more, and not ${maxAtOnce}.`]),
  ]
  if (problems.length > 0) throw new SessionError('SESSION_AGENT_UNSUPPORTED', `This team cannot do any steps. ${problems.join(' ')}`)
  return team
}

/**
 * As far as the steps themselves are concerned. Whether everybody is there that they
 * need only matters for those that are still to be done. But when something is wrong
 * anyway, all of it is said at once.
 */
function checked(steps: readonly Step[], agents: readonly StepAgent[]): readonly StoredStep[] {
  try {
    return prepareSteps({ steps })
  } catch {
    return prepareSteps({ steps, agents })
  }
}

/** Without what each says of its tool calls, because that is asked for where a person can be asked as well. */
function stepAgents({ agents }: Team): readonly StepAgent[] {
  return agents.map(({ onToolCall: _onToolCall, ...agent }) => agent)
}

/** What of a step can change without anything else, as far as somebody who watches is concerned. */
function shownOf({ state, title }: Pick<StepStands, 'state' | 'title'>): string {
  return `${state} ${title}`
}

function recordOf({ talks: _talks, ...record }: StepRecord & Partial<Pick<StoredStepRecord, 'talks'>>): StepRecord {
  return record
}

/** What the steps come to. Of those that others come after, the others have made something already. */
function resultOf(
  steps: readonly StoredStep[], tokens: TokenUsage, more: Pick<ListResult, 'error' | 'doneBefore'>,
): ListResult {
  const used = new Set(steps.flatMap(({ dependsOn = [] }) => dependsOn))
  return {
    ok: more.error === undefined,
    output: steps.flatMap(({ id, state, output }) => state === 'done' && !used.has(id) && output ? output : []).join('\n\n'),
    tokens,
    steps: steps.map((step) => standsOf(step)),
    ...more,
  }
}

function stepsFailed(steps: readonly StoredStep[]): Error {
  const skipped = steps.filter(({ state }) => state === 'skipped').map(({ id }) => `"${id}"`)
  return new SessionError('SESSION_STEPS_FAILED', [
    'Not all of the steps are done.',
    ...steps.flatMap(({ state, error }) => state === 'failed' ? error!.message : []),
    ...(skipped.length > 0 ? [`Not begun because of that: ${skipped.join(', ')}.`] : []),
  ].join('\n'))
}

/** For the history. */
function asEntry(steps: readonly StoredStep[], key: string | undefined, callId?: string) {
  return { kind: 'steps', ...(key !== undefined ? { key } : {}), detail: { steps: steps.map(saidBy), ...(callId !== undefined ? { callId } : {}) } } as const
}

/** Those that are not what they were. Of one that begins from the start, the conversations go. */
function changed(before: readonly StoredStepRecord[], steps: readonly StepRecord[]): readonly StepChange[] {
  return steps.flatMap((one, i): StepChange | [] => {
    const { talks, ...record } = before[i]!
    if (same(one, record)) return []
    return one.step.progress === undefined ? { ...one, talks: talks.map((_, run) => ({ run, from: 0, items: [] })) } : one
  })
}

function same(one: unknown, other: unknown): boolean {
  return JSON.stringify(one) === JSON.stringify(other)
}

/** Messages are never changed in place, so the same object is the same message. */
function difference(
  kept: readonly (readonly LLMMessage[])[], reached: readonly (readonly LLMMessage[])[],
): readonly (Splice<LLMMessage> & { readonly run: number })[] {
  return Array.from({ length: Math.max(kept.length, reached.length) }, (_, run) => {
    const [before, now] = [kept[run] ?? [], reached[run] ?? []]
    let from = 0
    while (from < before.length && before[from] === now[from]) from++
    return { run, from, items: now.slice(from), whole: from === before.length && from === now.length }
  }).flatMap(({ whole, ...splice }) => whole ? [] : splice)
}
