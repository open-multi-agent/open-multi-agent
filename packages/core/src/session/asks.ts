/**
 * @fileoverview What a session has asked people about. A call of the model's hands
 * it in, somebody answers at any later time, and then it is done, once and exactly
 * as it was agreed to. The conversation goes on in the meantime.
 *
 * An ask has the id of the call that handed it in. So a call that is gone through
 * again after a crash is still the same ask, and the tool that does it is told the
 * id that the call had.
 */

import { canonicalJsonHash } from '../journal/hash.js'
import { summarizeToolResultContent } from '../tool/result.js'
import { canBeRepeated, firstMark, mayHaveBegun, type Act, type Acts, type ActsChange } from './acts.js'
import { asData, copy } from './encoding.js'
import { closedError } from './errors.js'
import type { AskChange, NewAsk, StoredAsk } from './store.js'
import {
  SessionError,
  type Answer,
  type AnswerOptions,
  type AskResult,
  type AskState,
  type Decision,
  type Plan,
  type Tool,
} from './types.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = Tool<any>

/** What a change does about asks. */
export interface AsksChange extends ActsChange {
  readonly asks?: readonly AskChange[]
  /** What the model is to be told. */
  readonly report?: Report
}

export interface Report {
  /** The id of the ask. */
  readonly ask: string
  readonly words: string
  /** It is reason enough to go on for a session that has nothing to do. Otherwise the model sees it when it is asked next. */
  readonly wakes: boolean
}

// ---------------------------------------------------------------------------
// Asks
// ---------------------------------------------------------------------------

/** How many can wait for somebody at the same time. A model that has lost its way could hand in any number. */
export const MAX_WAITING = 100

/** What took this many programs down is not tried by another one. */
const MAX_TRIES = 5

/** Which answers count in which state, and what comes of them. */
const ANSWERS: Readonly<Record<Answer['kind'], Partial<Record<AskState, AskState>>>> = {
  approved: { waiting: 'doing', unsure: 'doing' },
  rejected: { waiting: 'refused', unsure: 'refused' },
  // What is being done is told to stop. How far it got is known when it has.
  cancelled: { waiting: 'cancelled', unsure: 'cancelled', doing: 'doing' },
  'already done': { unsure: 'done' },
}

/** What came of a tool. */
export interface Outcome extends Omit<AskResult, 'at'> {
  readonly ok: boolean
}

/** A model that is only told that it will hear of it waits for that, and sleeps in a shell if it has one. */
const WAITING = 'That can take minutes or days. A new message will tell you what came of it, also when you have ended your turn. '
  + 'Waiting, sleeping, or checking does not bring it any sooner. So do what does not depend on it, then say what you are waiting for and end your turn.'

export type Found = { readonly done: true; readonly outcome: Outcome } | { readonly done: false }

/** What the asks of a session need from it. */
export interface AsksHost {
  /** Somebody hears of what is handed in. */
  canAsk(): boolean
  /** Those that are not settled, by their ids. */
  asks(): ReadonlyMap<string, StoredAsk>
  acts(): ReadonlyMap<string, Act>
  /** See `CommitActs`. */
  commit(
    build: () => AsksChange | undefined,
    options?: { readonly flush?: boolean; readonly first?: () => void },
  ): Promise<unknown>
  /** The newest tool of this name, for this ask, unless the agent may not use it any more. */
  tool(name: string, ask: StoredAsk): AnyTool | undefined
  /** Calls `carryOut`, or else `execute`. An error is an outcome too, so this never rejects. */
  carryOut(tool: AnyTool, ask: StoredAsk, abortSignal: AbortSignal): Promise<Outcome>
  /** Calls `lookBack`. An error means that it cannot tell, so this never rejects. */
  lookBack(tool: AnyTool, ask: StoredAsk, abortSignal: AbortSignal): Promise<Found | undefined>
  /** What its tool has another session do for it waits for a person, and nothing else is left to do there. Left out, none does. */
  waitsForPeople?(id: string): Promise<boolean>
  /** Some are left as they are, because `tool` has thrown this. They are gone on with once the session is. Never rejects. */
  cannotGoOn(error: unknown): Promise<void>
}

/** What becomes of a call that was to be handed in. */
export interface HandedIn {
  /** For the model. */
  readonly words: string
  /** The ask it is. Absent when nobody is asked, which is a failure of the call. */
  readonly id?: string
  /** To be stored together with the result of the call. Absent when it is there already. */
  readonly ask?: NewAsk
}

/** How it ended, once somebody had agreed. With neither of these the program has died on the way, and nobody can tell. */
interface Ending {
  readonly outcome?: Outcome
  /** Nothing was done, and why not: the rest of a sentence. */
  readonly never?: string
}

interface Busy {
  readonly controller: AbortController
  readonly done: Promise<void>
}

export class Asks {
  /** Those that are being done, or looked into, by this program. */
  readonly #busy = new Map<string, Busy>()
  /** How some ended, which could not be stored. */
  readonly #unsaved = new Map<string, Ending>()
  #left = false

  constructor(private readonly host: AsksHost, private readonly acts: Acts) {}

  get canAsk(): boolean {
    return this.host.canAsk()
  }

  /**
   * Work out what is asked. `besides` are those that other calls of the same answer
   * have handed in, which are not stored yet.
   */
  handIn(
    { id, round, tool, input, ...step }: Pick<NewAsk, 'id' | 'round' | 'step' | 'agent'> & {
      readonly tool: AnyTool
      readonly input: unknown
    },
    { plan, reason, data }: Omit<Decision & { action: 'suspend' }, 'action'>,
    besides: readonly NewAsk[] = [],
  ): HandedIn {
    if (!this.canAsk) {
      return { words: `Not done: tool "${tool.name}" needs a person to agree, and nobody can be asked.` }
    }
    let ask: NewAsk
    try {
      const shown = plan === undefined ? planOf(input, 'input') : planOf(plan, 'plan')
      ask = {
        id,
        tool: tool.name,
        plan: shown,
        own: plan !== undefined && !same(shown, input),
        round,
        ...step,
        at: Date.now(),
        ...(reason !== undefined ? { reason } : {}),
        ...asData(data),
      }
      checkTool(tool, ask)
    } catch (error) {
      return { words: `Not submitted, and not done: ${(error as Error).message}` }
    }

    const stored = [...this.host.asks().values()]
    const twin = [...stored, ...besides].find((other) => other.tool === ask.tool && same(other.plan, ask.plan))
    if (twin !== undefined) {
      return {
        id: twin.id,
        words: `This has been submitted already, as ask ${twin.id}, and is not settled yet. It was not submitted again. ${WAITING}`,
      }
    }
    if (stored.filter(({ state }) => state !== 'doing').length + besides.length >= MAX_WAITING) {
      return { words: `Not submitted, and not done: ${MAX_WAITING} asks are waiting for a person already. More are taken when some of them have been answered.` }
    }
    return {
      id,
      ask,
      words: `Submitted, and not done yet: a person has to agree first. This is ask ${id}. ${WAITING} Do not submit it again.${
        reason ? ` Why a person is asked: ${reason}` : ''}`,
    }
  }

  /**
   * Somebody answers. False when the answer does not count, as a rule because
   * somebody else was faster. Returns when it is stored, not when it is done.
   */
  async answer(id: string, kind: Answer['kind'], options: AnswerOptions = {}): Promise<boolean> {
    const given = checkAnswer(options)
    let change: AskChange | undefined
    let tool: AnyTool
    let mark: Act
    await this.host.commit(() => {
      const ask = this.host.asks().get(id)
      change = ask && answered(ask, { kind, at: Date.now(), ...given })
      if (ask === undefined || change === undefined) return undefined
      if (change.state !== 'doing') return settled(ask, change)
      if (kind === 'cancelled') return { asks: [change] }
      tool = this.#toolFor(ask)
      mark = firstMark(id)
      return { asks: [change], acts: [mark] }
    }, {
      flush: true,
      first: () => {
        if (change?.state !== 'doing') return
        const ask = this.host.asks().get(id)!
        if (kind === 'approved') this.#keepBusy(id, (signal) => this.#carryOut(ask, tool, mark, signal))
        else if (this.#busy.has(id)) this.#busy.get(id)!.controller.abort(new SessionError('SESSION_STOPPED', 'Somebody has called it off.'))
        else void this.resume()
      },
    })
    return change !== undefined
  }

  /**
   * Take back those of these that wait for a person, because nobody wants them any
   * more. To be stored with what says so. No person has said `why`, and the model is
   * not told that one has.
   */
  withdrawal(ids: readonly string[], why: string): readonly AsksChange[] {
    return ids.flatMap((id) => {
      const ask = this.host.asks().get(id)
      if (ask === undefined || ask.state === 'doing') return []
      const { asks = [], report } = settled(ask, answered(ask, { kind: 'cancelled', at: Date.now() })!)
      return {
        asks: asks.map((change) => ({ ...change, answer: { ...change.answer!, note: why } })),
        report: { ...report!, words: `${report!.words} ${why}` },
      }
    })
  }

  /**
   * Go on with what somebody agreed to and nobody is doing, because the program that
   * did has died, or the store has failed for a while. Returns when what can be said
   * about them at once is stored.
   */
  async resume(): Promise<void> {
    await this.#saveRest()
    const left = [...this.host.asks().values()]
      .filter(({ id, state }) => state === 'doing' && !this.#busy.has(id) && !this.#unsaved.has(id))
    const results = await Promise.allSettled(left.map((ask) => this.#goOnWith(ask)))
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) await this.host.cannotGoOn(failed.reason)
  }

  /** Settles when none of these is being done. */
  async over(ids: readonly string[]): Promise<void> {
    for (const id of ids) while (this.#busy.has(id)) await this.#busy.get(id)!.done
  }

  /** Settles when nothing is being done. */
  async quiet(): Promise<void> {
    while (this.#busy.size > 0) await Promise.all([...this.#busy.values()].map(({ done }) => done))
  }

  /** The same, and from then on nothing begins any more. An answer that is just being stored is for the next program. */
  async finish(): Promise<void> {
    await this.#saveRest()
    while (this.#busy.size > 0) await this.quiet()
    this.#left = true
  }

  /** Stop what is being done, and leave it to the next program to find out how far it got. */
  leave(): void {
    this.#left = true
    for (const { controller } of this.#busy.values()) controller.abort(closedError())
  }

  async #saveRest(): Promise<void> {
    for (const [id, ending] of [...this.#unsaved]) await this.#save(id, ending)
  }

  #keepBusy(id: string, work: (abortSignal: AbortSignal) => Promise<void>): void {
    if (this.#left) return
    const controller = new AbortController()
    const done = work(controller.signal).finally(() => {
      // Somebody may have agreed once more by now, and then it is not this one any more.
      if (this.#busy.get(id) === busy) this.#busy.delete(id)
    })
    const busy: Busy = { controller, done }
    this.#busy.set(id, busy)
  }

  /** The tool as it is now. Throws `SESSION_ASK_STALE` unless it would do what was agreed to, and whatever the program does when it has no agent. */
  #toolFor(ask: StoredAsk): AnyTool {
    const tool = this.host.tool(ask.tool, ask)
    try {
      if (tool === undefined) throw new Error(`there is no tool "${ask.tool}" any more.`)
      checkTool(tool, ask)
      return tool
    } catch (error) {
      throw new SessionError('SESSION_ASK_STALE', `Ask ${ask.id} cannot be done as it was handed in: ${(error as Error).message}`)
    }
  }

  /** Do it. When `mark` says that it has begun already, a program that has died since may have done it. */
  async #carryOut(ask: StoredAsk, tool: AnyTool, mark: Act, abortSignal: AbortSignal): Promise<void> {
    let outcome: Outcome
    try {
      outcome = await this.acts.start(mark, abortSignal, () => this.host.carryOut(tool, ask, abortSignal))
    } catch {
      // It was not done now. Unless it was told to stop, the store has failed, and it is done when that works again.
      if (abortSignal.aborted) await this.#end(ask.id, mark.begun ? {} : { never: 'it was told to stop.' })
      return
    }
    await this.#end(ask.id, { outcome })
  }

  async #lookBack(ask: StoredAsk, tool: AnyTool, act: Act, abortSignal: AbortSignal): Promise<void> {
    const tries = act.tries + 1
    try {
      // This counts too, since it may be what takes the program down.
      await this.host.commit(() => ({ acts: [{ ...act, tries }] }))
    } catch {
      return
    }
    const found = await this.host.lookBack(tool, ask, abortSignal)
    if (found === undefined) await this.#end(ask.id, {})
    else if (found.done) await this.#end(ask.id, found)
    else if (abortSignal.aborted) await this.#end(ask.id, { never: 'it was told to stop.' })
    else await this.#carryOut(ask, tool, firstMark(ask.id, tries), abortSignal)
  }

  async #goOnWith(ask: StoredAsk): Promise<void> {
    const { id } = ask
    // Stored together with the yes, and gone only with what came of it.
    const act = this.host.acts().get(id)!
    const maybeDone = mayHaveBegun(act)
    let tool: AnyTool | undefined
    let why = 'it was told to stop.'
    try {
      if (!toldToStop(ask)) tool = this.#toolFor(ask)
    } catch (error) {
      if (!(error instanceof SessionError && error.code === 'SESSION_ASK_STALE')) throw error
      why = error.message
    }
    if (tool === undefined) return this.#end(id, maybeDone ? {} : { never: why })
    const use = tool
    if (!maybeDone) return this.#keepBusy(id, (signal) => this.#carryOut(ask, use, act, signal))
    if (act.tries < MAX_TRIES) {
      if (canBeRepeated(tool)) {
        return this.#keepBusy(id, async (signal) => {
          // That can take days and many programs, and none of these has ended because of the tool.
          const tries = act.tries + (await this.host.waitsForPeople?.(id).catch(() => false) ? 0 : 1)
          await this.#carryOut(ask, use, { ...act, begun: true, tries }, signal)
        })
      }
      if (tool.lookBack) return this.#keepBusy(id, (signal) => this.#lookBack(ask, use, act, signal))
    }
    return this.#end(id, {})
  }

  #end(id: string, ending: Ending): Promise<void> {
    this.#unsaved.set(id, ending)
    return this.#save(id, ending)
  }

  /** Store how one ended, unless somebody else has by now. */
  async #save(id: string, ending: Ending): Promise<void> {
    if (this.#left) return
    const unsaved = (): boolean => this.#unsaved.get(id) === ending
    try {
      await this.host.commit(() => unsaved() ? ended(this.host.asks().get(id)!, ending) : undefined, {
        // In this very moment, because right after it somebody may agree once more.
        first: () => { if (unsaved()) this.#unsaved.delete(id) },
      })
    } catch {
      // Whoever stores it has told about that, and this is not forgotten.
      return
    }
    this.acts.flushSoon()
  }
}

// ---------------------------------------------------------------------------
// From one state to the next
// ---------------------------------------------------------------------------

function answered(ask: StoredAsk, answer: Answer): AskChange | undefined {
  const state = ANSWERS[answer.kind][ask.state]
  if (state === undefined || toldToStop(ask)) return undefined
  return { id: ask.id, state, answer }
}

/** Somebody has stopped it while it was being done. */
function toldToStop({ state, answers }: StoredAsk): boolean {
  return state === 'doing' && answers.at(-1)?.kind === 'cancelled'
}

const CUT_OFF = 'The program ended while it was being done'

/** An answer that settles it. */
function settled(ask: StoredAsk, change: AskChange): AsksChange {
  const { state } = change
  const wakes = state !== 'cancelled'
  if (state === 'done') return told(ask, change, `${CUT_OFF}, but a person has found out that it was done.`, wakes)
  if (ask.state === 'waiting') {
    return told(ask, change, `${state === 'refused' ? 'A person rejected it' : 'It was withdrawn'}. Nothing was done.`, wakes)
  }
  // The state alone would not say that it may have been done all the same.
  const words = `${CUT_OFF}, so part or all of it may have been done. ${
    state === 'refused' ? 'A person rejected doing it again.' : 'It was withdrawn, and is not done again.'}`
  return told(ask, { ...change, result: { at: change.answer!.at, words } }, words, wakes)
}

/** What becomes of one that somebody agreed to. */
function ended(ask: StoredAsk, { outcome, never }: Ending): AsksChange {
  const end = (
    state: AskState, story: string, wakes: boolean, result?: Omit<AskResult, 'at'>, last?: string,
  ): AsksChange => ({
    ...told(ask, { id: ask.id, state, ...(result ? { result: { at: Date.now(), ...result } } : {}) }, story, wakes, last),
    over: [ask.id],
  })
  if (toldToStop(ask) && !outcome?.ok) {
    const story = never !== undefined ? 'It was stopped before it began. Nothing was done.'
      : outcome ? 'It was stopped while it was being done, so part of it may have been done.'
        : 'It was told to stop, and the program ended before it had. Part or all of it may have been done.'
    const last = outcome && `It ended with: ${textOf(outcome)}`
    return end('cancelled', story, false, { ...outcomeData(outcome), words: last ? `${story} ${last}` : story }, last)
  }
  if (outcome) {
    const { ok, ...result } = outcome
    const story = `A person agreed, ${ok ? 'and it was done' : 'but it failed'}.${toldToStop(ask) ? ' It was told to stop, but not in time.' : ''}`
    return end(ok ? 'done' : 'failed', story, true, result, `It returned: ${textOf(outcome)}`)
  }
  if (never !== undefined) {
    const words = `A person agreed, but nothing was done: ${never}`
    return end('failed', words, true, { words })
  }
  return end('unsure', `${CUT_OFF}, and it is not known whether it was. A person is asked to find out. Do not submit it again.`, false)
}

/** Whose words a note is. */
const SAID: Readonly<Record<Answer['kind'], string>> = {
  approved: 'The person who agreed said',
  rejected: 'The person who rejected it said',
  cancelled: 'The person who called it off said',
  'already done': 'The person who found out said',
}

/** The change, and what the model is told of it. `last` is what the tool said, which can be anything, like the notes of people. */
function told(ask: StoredAsk, change: AskChange, story: string, wakes: boolean, last?: string): AsksChange {
  const words = [
    `Ask ${ask.id}, "${ask.tool}" with ${excerpt(ask.plan)}. ${story}`,
    ...notesOf(change.answer ? [change.answer] : ask.answers),
    ...(last !== undefined ? [last] : []),
  ].join('\n')
  return { asks: [change], report: { ask: ask.id, words, wakes } }
}

/** What people had to say. What somebody said before they agreed once more has been told. */
function notesOf(answers: readonly Answer[]): readonly string[] {
  return answers.slice(Math.max(0, answers.map(({ kind }) => kind).lastIndexOf('approved')))
    .flatMap(({ kind, note }) => note ? `${SAID[kind]}: ${note}` : [])
}

/** What came of an ask, for a call that has waited for it. Nothing as long as it is open. */
export function outcomeOfAsk({ state, answers, result }: StoredAsk): Outcome | undefined {
  if (state === 'waiting' || state === 'doing' || state === 'unsure') return undefined
  const notes = notesOf(answers)
  if (result === undefined) {
    const story = state === 'done' ? `${CUT_OFF}, but a person has found out that it was done.`
      : `${state === 'refused' ? 'A person rejected it' : 'It was withdrawn'}. Nothing was done.`
    return { ok: state === 'done', words: [story, ...notes].join('\n') }
  }
  const { at: _at, words, ...data } = result
  const told = notes.map((text) => ({ type: 'text' as const, text }))
  return {
    ok: state === 'done', ...data,
    words: notes.length === 0 ? words
      : typeof words === 'string' ? [...notes, `It returned: ${words}`].join('\n') : [...told, ...words],
  }
}

function textOf({ words }: Outcome): string {
  return summarizeToolResultContent(words)
}

function outcomeData(outcome: Outcome | undefined): { readonly data?: unknown } {
  return outcome?.data === undefined ? {} : { data: outcome.data }
}

/** Enough of a plan, of an input, or of words, to tell them from others: it may be long ago that the model has seen them. */
export function excerpt(of: unknown): string {
  const text = JSON.stringify(of)
  // Not in the middle of a character, which providers would not take.
  return text.length <= 200 ? text : `${text.slice(0, 200).replace(/[\ud800-\udbff]$/, '')}…`
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** What somebody agrees to has to be what the tool is given later. Throws when it would not be. */
function checkTool(tool: AnyTool, { plan, own }: Pick<NewAsk, 'plan' | 'own'>): void {
  if (tool.carryOut) return
  if (own) throw new Error(`tool "${tool.name}" has no carryOut(), so it cannot follow a plan that is not its input.`)
  const checked = tool.inputSchema.safeParse(plan)
  if (!checked.success || !same(checked.data, plan)) {
    throw new Error(`tool "${tool.name}" would not take this input as it is. With a plan and carryOut() it could be handed in.`)
  }
}

function planOf(value: unknown, what: string): Plan {
  const plan = copy(value, what)
  if (typeof plan === 'object' && plan !== null && !Array.isArray(plan)) return plan as Plan
  throw new TypeError(`${what} has to be an object.`)
}

/** Nobody else checks it when the caller is not written in TypeScript. */
function checkAnswer({ by, note }: AnswerOptions): AnswerOptions {
  if (by !== undefined && typeof by?.id !== 'string') throw new TypeError('by has to have an id.')
  if (note !== undefined && typeof note !== 'string') throw new TypeError('note has to be a string.')
  return {
    ...(by !== undefined ? { by: { id: by.id, ...(by.name !== undefined ? { name: by.name } : {}) } } : {}),
    ...(note !== undefined ? { note } : {}),
  }
}

/** The same JSON, whatever the order of its properties. */
function same(one: unknown, other: unknown): boolean {
  try {
    return canonicalJsonHash(one) === canonicalJsonHash(other)
  } catch {
    // One of them is no JSON.
    return false
  }
}
