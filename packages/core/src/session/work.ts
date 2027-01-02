/**
 * @fileoverview Pieces of work that somebody has handed in and waits for, see
 * `Session.do`.
 *
 * They are kept with the session, and not with whoever waits. So one that a crash
 * cut off still gets done, and what came of it is there for the next one who asks.
 * What the session above has said is kept in the same way, because a piece of work
 * up there may have to wait until that is done.
 */

import { randomUUID } from 'node:crypto'
import { classifyRunFailure } from '../observability/status.js'
import type { StructuredTraceError, TokenUsage } from '../types.js'
import { subtractUsage } from '../utils/usage.js'
import { excerpt } from './asks.js'
import { asError, fromStored, stoppedError } from './errors.js'
import type { Change, Mirror } from './mirror.js'
import { SessionStoreError, type NewEntry, type Receipt, type Words } from './store.js'
import { SessionError, type Result } from './types.js'

// ---------------------------------------------------------------------------
// How it is kept
// ---------------------------------------------------------------------------

/** What a session has another one do that it has started, and how both of them know it. */
export interface Job {
  /** The full name of the other one. */
  readonly session: string
  /** See {@link jobKey}. */
  readonly key: string
}

/** The same session may have several things to do, so its name would not be enough. */
export const jobKey = {
  /** Words that it is told, by their id. */
  words: (id: string): string => `words ${id}`,
  /** All that a call of a tool has it do. */
  call: (id: string): string => `call ${id}`,
}

/** One that waits for its turn. Its words are on the queue, and have this with them. */
export interface NewWork {
  /** The id it was handed in with, or else one of ours. */
  readonly id: string
  /** That is the caller's id, so somebody may ask for it again at any time. */
  readonly named?: boolean
  /** How its words begin, to tell the model which one is meant. */
  readonly words: string
  /** What the session and all it had sent out had used when it was handed in. */
  readonly before: TokenUsage
  /** The session above has it done, under this key. */
  readonly job?: string
  /**
   * These are words of that session, which is told what comes of them. So nobody waits
   * for that here. They are for these pieces of its own work, if for any.
   */
  readonly above?: readonly string[]
}

/**
 * One that the model has been told of, and that is not done. Nobody may want it any
 * more, see {@link Works.isWanted}. Then all there is to it is that the answers before
 * that do not count yet.
 */
export interface Work extends NewWork {
  /** The round under way is about it. */
  readonly inHand: boolean
  /** What was handed in for it, by the ids of the asks. */
  readonly asks: readonly string[]
  /** Those of them that somebody has asked for as well who does not wait. */
  readonly shared?: readonly string[]
  /** What others were sent out to do for it. */
  readonly jobs: readonly Job[]
  /** The model has been told to finish it with what it has. Until it has something else to wait for, what it says next is the last of it. */
  readonly nudged?: boolean
  /** The list of steps that was begun for it, until the model has heard what came of that. */
  readonly list?: string
  /** It is to have steps, but others were under way. The model is told when there is room. */
  readonly behind?: true
}

/** What the receipt of its id says about it. That of other words says nothing. */
export type WorkReceipt =
  | { readonly work: 'open' }
  | {
      readonly work: 'done'
      readonly at: number
      readonly output: string
      readonly structured?: unknown
      readonly tokens: TokenUsage
    }
  | {
      /** So far. It may still go on from there. */
      readonly work: 'not done'
      readonly output: string
      readonly tokens: TokenUsage
      readonly error: StructuredTraceError
      readonly job?: string
    }

/** The words are a piece of work. */
export function newWorkOf({ detail }: NewEntry): NewWork | undefined {
  return detail?.['work'] as NewWork | undefined
}

/** A round begins here. */
export function opens({ detail }: NewEntry): boolean {
  return detail?.['opens'] === true
}

/** Somebody waits for what comes of these words, so they have a round of their own. */
export function isHandedIn(line: NewEntry): boolean {
  const work = newWorkOf(line)
  return work !== undefined && work.above === undefined
}

/** Words of the session above for the same piece of its work, so one round can be about both. */
export function isForTheSame({ above = [] }: NewWork, other: NewWork | undefined): boolean {
  return above.some((id) => other?.above?.includes(id))
}

/** What is known of it, if the id was used for a piece of work at all. */
export function workReceiptOf(receipt: Receipt | undefined): WorkReceipt | undefined {
  return receipt?.result as WorkReceipt | undefined
}

/** The line has the model speak about something that the work waits for, or about nothing being left of that. */
export function isAbout({ id, asks, jobs, list }: Work, { kind, detail = {} }: NewEntry): boolean {
  return kind !== 'note' && (asks.includes(detail['askId'] as string) || detail['about'] === id
    || (list !== undefined && detail['steps'] === list)
    || jobs.some((job) => isFrom(job, { kind, detail })))
}

/** It says that steps can be started now, which is not so any more when somebody else has. */
export function isOfRoom({ kind, detail }: NewEntry): boolean {
  return kind === 'nudge' && detail?.['room'] === true
}

/** A session reports about this that it was sent out to do. */
export function isFrom({ session, key }: Job, { detail }: NewEntry): boolean {
  return session === detail?.['from'] && (detail['jobs'] as readonly string[] | undefined)?.includes(key) === true
}

// ---------------------------------------------------------------------------
// The work of one session
// ---------------------------------------------------------------------------

export interface WorksHost {
  /** It ends with the program, so what the schema makes of an answer need not be stored. */
  readonly nameless: boolean
  /** Used by now, by this session and all it has sent out. */
  spent(): TokenUsage
  /** That session has this left to do, and goes on with it by itself. */
  busy(job: Job): boolean
  /** A person has stopped that session before this was done, and nobody reports that. */
  isStopped(job: Job): boolean
}

/** What a step of the session means for its work. */
export interface WorkChange {
  /** To be stored with that step. */
  readonly change: Change
  /** Once it is, those who waited hear of it. */
  tell(): void
}

/** How a round ends. Without an error its work is done. */
export interface End {
  readonly output: string
  readonly structured?: unknown
  readonly error?: Error
}

/** What goes with something that nobody wants any more. What others have a part in stays. */
export interface GivenUp {
  /** Asks that wait for a person. */
  readonly asks: readonly string[]
  /** What a person has agreed to and is being done. That is not disturbed, and is waited for. */
  readonly doing: readonly string[]
  /** What others are to do for it. */
  readonly jobs: readonly Job[]
  /** The steps at hand are for nothing else. */
  readonly list?: boolean
  /** The session has something else to do, and goes on with this. Left out, it stops. */
  readonly drop?: WorkChange
  /** The round at hand was about nothing else, so it ends here. */
  readonly endsRound?: boolean
}

/** Something has come to rest. */
export interface AtRest {
  /** Settles once what people have agreed to, which is not disturbed by that, is done as well. */
  readonly over: Promise<unknown>
}

/** The list of steps is not over. It may stand still until somebody says to go on, and is at hand all the same. */
export function isAtHand(list: Mirror['list']): boolean {
  return list !== undefined && list.state !== 'done' && list.state !== 'ended'
}

/** A tool has others do something. */
export interface SentOut {
  /** What there is to keep of that. */
  readonly change?: Change
  /** The pieces of work that it is for, see `NewWork.above`. */
  readonly for: readonly string[]
}

/** Somebody who waits for something to be done. */
export interface Waiting<T> {
  /** Settles when it is done, or the session has come to rest without that. Fails when the session is closed. */
  readonly result: Promise<T>
  /** Why it is not done as far as this one is concerned, whatever others are told. */
  why?: Error
  /** They have gone, and what comes of it is of no use to them any more. */
  leave(): void
}

/** Somebody who waits for a piece of work. */
export interface Waiter extends Waiting<Result> {
  readonly id: string
  settle(result: Result): void
  fail(error: Error): void
}

export class Works {
  #waiters: readonly Waiter[] = []
  /** What came of work whose receipt cannot hold it, by id. */
  readonly #structured = new Map<string, Pick<Result, 'structured'>>()

  constructor(private readonly host: WorksHost) {}

  /** Somebody waits. */
  get awaited(): boolean {
    return this.#waiters.length > 0
  }

  /** What to keep with the words that hand one in. `id` is the caller's, if there is one. */
  handIn(words: Words, { id, job, above }: Pick<NewWork, 'job' | 'above'> & { readonly id?: string }): NewWork {
    const own = id ?? randomUUID()
    const text = typeof words === 'string' ? words : words.map((block) => block.type === 'text' ? block.text : '').join(' ')
    return {
      id: own,
      words: excerpt(text),
      before: this.host.spent(),
      ...(above ? { above, job: jobKey.words(own) } : { ...(id !== undefined ? { named: true } : {}), ...(job !== undefined ? { job } : {}) }),
    }
  }

  /** It has been handed in and is not done, whether or not the model knows of it. */
  isOpen({ work, queue }: Mirror, id: string): boolean {
    return work.some((one) => one.id === id) || queue.some((line) => newWorkOf(line)?.id === id)
  }

  /** Somebody waits for it, or can ask for it at any time. */
  isWanted({ id, named }: Work): boolean {
    return named === true || this.#waiters.some((waiter) => waiter.id === id)
  }

  /** The same, or the session above will hear what comes of it. */
  #matters(kept: Mirror, one: Work): boolean {
    return this.isWanted(one) || (one.above !== undefined && (one.inHand || this.#waits(kept, one)))
  }

  /**
   * What the session is at is a piece of work, or else what it begins with `next`. So
   * what comes of it is for whoever has handed that in, and for nobody else.
   */
  isFor({ loop, work }: Mirror, next: readonly NewEntry[]): boolean {
    const wanted = work.filter((one) => this.isWanted(one))
    if (loop) return wanted.some(({ inHand }) => inHand)
    const said = next.filter(({ kind }) => kind !== 'note')
    return said.length === 0 ? wanted.length > 0
      : said.some((line) => isHandedIn(line) || wanted.some((one) => isAbout(one, line)))
  }

  wait(id: string): Waiter {
    let settle!: Waiter['settle']
    let fail!: Waiter['fail']
    const result = new Promise<Result>((resolve, reject) => { [settle, fail] = [resolve, reject] })
    const leave = (): void => { this.#waiters = this.#waiters.filter((other) => other !== waiter) }
    const waiter: Waiter = { id, result, settle, fail, leave }
    this.#waiters = [...this.#waiters, waiter]
    return waiter
  }

  // -------------------------------------------------------------------------
  // For the session above
  // -------------------------------------------------------------------------

  /**
   * These words are for another piece of its work than those that the model has heard
   * last or is about to hear. So they wait for their turn, or whoever waits for the one
   * would have to wait for the other as well.
   */
  waitsForTurn({ work, queue }: Mirror, { above = [] }: NewWork): boolean {
    const next = [...work.filter(({ inHand }) => inHand), ...queue.filter(({ after }) => !after).flatMap((line) => newWorkOf(line) ?? [])]
      .flatMap((other) => other.above ?? [])
    return above.length > 0 && next.length > 0 && !above.some((id) => next.includes(id))
  }

  /** What is left of what that one has it do. */
  jobs(kept: Mirror): ReadonlySet<string> {
    return new Set(this.#left(kept).flatMap(({ job }) => job ?? []))
  }

  #left(kept: Mirror): readonly NewWork[] {
    return [...kept.work.filter((one) => this.#matters(kept, one)), ...kept.queue.flatMap((line) => newWorkOf(line) ?? [])]
  }

  /** The id of a piece of work that belongs to this job, and that nobody else waits for. */
  ofJob({ work, queue }: Mirror, key: string): string | undefined {
    return [...work, ...queue.flatMap((line) => newWorkOf(line) ?? [])]
      .find(({ id, job }) => job === key && !this.#waiters.some((waiter) => waiter.id === id && waiter.why === undefined))?.id
  }

  /**
   * Which of its own words that one is told of, when the round ends or hands something
   * in. Nothing at all when this is only for somebody who waits here. With `failed` the
   * session comes to rest, and that is about all there is left.
   */
  words(kept: Mirror, next: readonly NewEntry[], failed: boolean): readonly string[] | undefined {
    const its = failed ? this.#left(kept) : kept.work.filter(({ inHand }) => inHand)
    const words = its.flatMap(({ above, job }) => above !== undefined ? job! : [])
    return words.length > 0 || !this.isFor(kept, next) ? words : undefined
  }

  // -------------------------------------------------------------------------
  // On the way
  // -------------------------------------------------------------------------

  /** The model is told these lines. From here on the round is about the work in them, and about the work they report on. */
  takeUp(kept: Mirror, lines: readonly NewEntry[]): readonly Work[] {
    return [
      ...kept.work.map((one) => {
        if (!lines.some((line) => isAbout(one, line))) return one
        const { list, behind, ...rest } = one
        // A note only says where the list stands.
        const heard = lines.some(({ kind, detail }) => kind !== 'note' && list !== undefined && detail?.['steps'] === list)
        const nudged = lines.some(({ detail }) => detail?.['about'] === one.id)
        return {
          ...rest, inHand: true,
          ...(list !== undefined && !heard ? { list } : {}),
          ...(nudged ? { nudged } : behind ? { behind } : {}),
        }
      }),
      ...lines.flatMap((line) => {
        const begun = newWorkOf(line)
        return begun ? { ...begun, inHand: true, asks: [], jobs: [] } : []
      }),
    ]
  }

  /**
   * The round under way has handed in this ask, or wants the same as one that was
   * there `before`. So its work waits for that. With `checked` this is kept even when
   * the round is not about any work, because an answer before that is not the one that
   * has to fit a schema.
   */
  waitForAsk(work: readonly Work[], ask: string, { before, checked }: { readonly before: boolean; readonly checked: boolean }): readonly Work[] {
    const holders = work.filter(({ asks }) => asks.includes(ask))
    // Whoever wanted it then, or now, does not wait, so it is not for anybody's work to take it back.
    const shared = before && (holders.length === 0 || !work.some(({ inHand }) => inHand) || holders.some((one) => one.shared?.includes(ask)))
    return this.#waitFor(work, { asks: [ask] }, checked)
      .map((one) => shared && one.asks.includes(ask) ? { ...one, shared: [...new Set([...one.shared ?? [], ask])] } : one)
  }

  #waitFor(
    work: readonly Work[], what: Partial<Pick<Work, 'asks' | 'jobs' | 'list'>>, checked: boolean,
  ): readonly Work[] {
    if (checked && !work.some(({ inHand }) => inHand)) {
      return [...work, { id: randomUUID(), words: '', before: this.host.spent(), inHand: true, asks: [], jobs: [], ...what }]
    }
    return work.map((one) => one.inHand ? waitingFor(one, what) : one)
  }

  /**
   * A tool has others do these: one of the round under way, or the one behind `ask`.
   * For `checked` see {@link waitForAsk}.
   */
  sentOut(kept: Mirror, jobs: readonly Job[], { ask, checked }: { readonly ask?: string; readonly checked: boolean }): SentOut {
    const its = (one: Work): boolean => ask === undefined ? one.inHand : one.asks.includes(ask)
    const work = ask === undefined ? this.#waitFor(kept.work, { jobs }, checked)
      : kept.work.map((one) => its(one) ? waitingFor(one, { jobs }) : one)
    const same = work.length === kept.work.length && work.every((one, i) => one === kept.work[i])
    return {
      ...(same ? {} : { change: { state: { work } } }),
      for: kept.work.filter((one) => its(one) && this.#matters(kept, one)).map(({ id }) => id),
    }
  }

  /**
   * The lead has begun with this list, or goes on with it, in the round under way or by
   * what somebody has agreed to in `ask`. Work that waited for the list before it goes
   * along, because this is what becomes of that. But not when it is for another piece of
   * work, and then it is as with any other words that come in between.
   */
  waitForList({ work, list: before }: Mirror, list: string, { ask, checked }: { readonly ask?: string; readonly checked: boolean }): readonly Work[] {
    const its = (one: Work): boolean => ask === undefined ? one.inHand : one.asks.includes(ask)
    const waited = (one: Work): boolean => one.list !== undefined && one.list === before?.id && isAtHand(before)
    if (!work.some(its) && !work.some(waited)) return ask === undefined ? this.#waitFor(work, { list }, checked) : work
    const other = before?.id !== list && work.some((one) => its(one) && !waited(one) && this.isWanted(one))
    return work.flatMap((one) => {
      if (!its(one) && !waited(one)) return one
      const { nudged: _nudged, behind: _behind, ...rest } = one
      return its(one) || !other ? { ...rest, list } : []
    })
  }

  /**
   * The lead wanted to begin with a list while this other one is under way. So that is
   * still to come for the work that it was for, which does not end before. Nothing when
   * nobody waits for any such work.
   */
  waitForRoom({ work }: Mirror, list: string, ask?: string): readonly Work[] | undefined {
    const its = (one: Work): boolean => (ask === undefined ? one.inHand : one.asks.includes(ask)) && this.isWanted(one)
    if (!work.some(its)) return undefined
    return work.map((one) => {
      const { nudged: _nudged, ...rest } = one
      // What is waiting for that list itself is told of its end anyway.
      return its(one) && one.list !== list ? { ...rest, behind: true } : one
    })
  }

  /** What it wanted steps for has come of others already. */
  needsNoRoom({ work }: Mirror, ask?: string): readonly Work[] {
    return work.map((one) => {
      const { behind, ...rest } = one
      return behind && (ask === undefined ? one.inHand : one.asks.includes(ask)) ? rest : one
    })
  }

  /** Somebody wants something that the steps at hand are for. */
  needsList(kept: Mirror): boolean {
    return kept.list !== undefined && kept.work.some((one) => one.list === kept.list!.id && this.#matters(kept, one))
  }

  /** This one is what the steps at hand are for, or one of those. */
  waitsForSteps({ work, list }: Mirror, id: string): boolean {
    return list !== undefined && work.some((one) => one.id === id && one.list === list.id)
  }

  /** What is still at hand although somebody has said something new: that whose steps are not over. */
  stillAtHand({ work, list }: Mirror): readonly Work[] {
    return isAtHand(list) ? work.filter((one) => one.list === list!.id).map((one) => one.inHand ? { ...one, inHand: false } : one) : []
  }

  // -------------------------------------------------------------------------
  // How it ends
  // -------------------------------------------------------------------------

  /** Somebody waits for this round, or may ask what came of it. */
  awaits(kept: Mirror): boolean {
    return kept.work.some((one) => one.inHand && this.isWanted(one))
  }

  /** The answer that ends this round is handed over to somebody: nothing that it is about waits for anything else. */
  isDue(kept: Mirror): boolean {
    const inHand = kept.work.filter((one) => one.inHand)
    return inHand.length === 0 || inHand.some((one) => this.#knowsAll(kept, one))
  }

  /** The round is over. With an error its work is given up, and otherwise it is done, unless it waits for something. */
  over(kept: Mirror, end: End): WorkChange {
    const { work } = kept
    const ended = work.filter((one) => one.inHand && (end.error !== undefined || this.#knowsAll(kept, one)))
    return this.#end(ended, end, {
      state: {
        // Those that nobody asks for only stay for as long as they wait for something.
        work: work.filter((one) => !ended.includes(one) && (this.isWanted(one) || this.#waits(kept, one)))
          .map((one) => one.inHand ? { ...one, inHand: false } : one),
      },
    })
  }

  /**
   * The session comes to rest, and nobody is kept waiting. What the model knows of
   * may go on with it. What it does not know of has its words taken back, but not
   * those that somebody has just said. `work` is what is left by then, and `output`
   * what the model has said about what is in hand. `since` is the last thing on the
   * queue that this is about, because what comes later is for the time after.
   */
  rest(kept: Mirror, error: Error, { work = kept.work, output = '', since = Infinity } = {}): WorkChange {
    const lines = kept.queue.filter((line) => isHandedIn(line) && line.id <= since)
    return this.#end([...work, ...lines.map((line) => newWorkOf(line)!)], { output, error }, {
      dequeue: kept.queue.filter((line) => lines.includes(line) || line.kind === 'nudge').map(({ id }) => id),
      ...(work === kept.work ? {} : { state: { work } }),
    })
  }

  /**
   * Nobody wants this one any more. What goes with that, unless it is over already. A
   * round that is about nothing else ends with it. Then the session goes on with what
   * else there is to do, or stops when that is nothing. `awaited`: the program waits
   * for the list at hand as well.
   */
  giveUp(kept: Mirror, id: string, atRest: boolean, awaited: boolean): GivenUp | undefined {
    const { asks, work, queue, loop, list } = kept
    const one = work.find((other) => other.id === id)
    const line = queue.find((item) => newWorkOf(item)?.id === id)
    const gone = one ?? (line && newWorkOf(line))
    if (gone === undefined) return undefined
    const others = work.filter((other) => other !== one && this.#matters(kept, other))
    const next = queue.filter((item) => item !== line && item.kind !== 'note')
    /** Nothing but this has the model go on from where it is. Before it has begun, that is when the session was at rest until it was handed in. */
    const alone = !atRest && (one === undefined ? opens(line!) : loop === undefined || (one.inHand && !others.some(({ inHand }) => inHand)))
    const ends = !awaited && one?.list !== undefined && one.list === list?.id && isAtHand(list) && !others.some((other) => other.list === list!.id)
    const goesOn = others.length > 0 || (list?.state === 'working' && !ends) || next.some((item) => one === undefined || !isAbout(one, item))
    const endsRound = alone && goesOn && loop !== undefined
    const doing = one?.asks.filter((ask) => asks.get(ask)?.state === 'doing') ?? []
    return {
      asks: one?.asks.filter((ask) => !one.shared?.includes(ask) && !others.some((other) => other.asks.includes(ask))) ?? [],
      doing,
      // Whoever does what a person has agreed to may need them.
      jobs: one?.jobs.filter((job) => !others.some(({ jobs }) => jobs.some((other) => isSame(job, other)))
        && !doing.some((ask) => job.key === jobKey.call(ask))) ?? [],
      ...(ends ? { list: true } : {}),
      // When it stops, whoever has handed it in may still want it after all.
      ...(alone && !goesOn ? {} : {
        endsRound,
        drop: this.#end([gone], { output: '', error: stoppedError() }, {
          state: { work: work.filter((other) => other !== one) },
          dequeue: queue.filter((item) => item === line || item.detail?.['about'] === id).map((item) => item.id),
        }),
      }),
    }
  }

  /** This one does not want it any more, but somebody else who waits for it does. So only this one is told that it is not done. */
  quit(kept: Mirror, waiter: Waiter): boolean {
    const { id, why } = waiter
    if (!this.#waiters.some((other) => other !== waiter && other.id === id && other.why === undefined)) return false
    const work = [...kept.work, ...kept.queue.flatMap((line) => newWorkOf(line) ?? [])].find((one) => one.id === id)
    // Without it, all of them are about to be told how it has ended.
    if (work === undefined) return true
    waiter.leave()
    waiter.settle({ ok: false, output: '', tokens: this.#spentOn(work), error: why })
    return true
  }

  /** There is nobody any more who could tell them. */
  close(error: Error): void {
    const waiters = this.#waiters
    this.#waiters = []
    for (const { fail } of waiters) fail(error)
  }

  #spentOn({ before }: NewWork): TokenUsage {
    return subtractUsage(this.host.spent(), before)
  }

  #end(ended: readonly (NewWork | Work)[], { structured, error, ...end }: End, change: Change): WorkChange {
    const at = Date.now()
    const info = error && classifyRunFailure(error).errorInfo
    const made = structured !== undefined ? { structured } : {}
    const ends = ended.map((one) => {
      // What the model has said is not about work that only waits.
      const output = 'inHand' in one && one.inHand ? end.output : ''
      const tokens = this.#spentOn(one)
      const receipt: WorkReceipt = info
        ? { work: 'not done', output, tokens, error: info, ...(one.job !== undefined ? { job: one.job } : {}) }
        : { work: 'done', at, output, ...(this.host.nameless ? {} : made), tokens }
      // Not those who come later: they wait for what comes of it then.
      return { one, output, tokens, receipt, waiters: this.#waiters.filter(({ id }) => id === one.id) }
    })
    return {
      change: {
        ...change, results: ends.flatMap(({ one, receipt }) => one.named ? { key: one.id, result: receipt } : []),
      },
      tell: () => {
        for (const { one, output, tokens, waiters } of ends) {
          this.#waiters = this.#waiters.filter((waiter) => !waiters.includes(waiter))
          if (one.named && this.host.nameless && !error) this.#structured.set(one.id, made)
          for (const { settle, why } of waiters) {
            settle(error === undefined ? { ok: true, output, ...made, tokens }
              // By now whatever was cut off has been paid for.
              : { ok: false, output, tokens: this.#spentOn(one), error: why ?? error })
          }
        }
      },
    }
  }

  /** The result of a piece of work as its receipt has it. */
  resultOf(id: string, receipt: Exclude<WorkReceipt, { readonly work: 'open' }>): Result {
    const { output, tokens } = receipt
    if (receipt.work === 'not done') return { ok: false, output, tokens, error: fromStored(receipt.error) }
    const made = receipt.structured !== undefined ? { structured: receipt.structured } : this.#structured.get(id) ?? {}
    return { ok: true, output, ...made, tokens, doneBefore: receipt.at }
  }

  // -------------------------------------------------------------------------
  // Waiting for nothing
  // -------------------------------------------------------------------------

  /**
   * Somebody waits for an answer, and nothing is left that would make the model
   * speak about it again. What a person withdraws or stops does not wake it, because
   * that person knows. Whoever waits may be somebody else. There is only room for the
   * steps of one at a time, so each of those is told once the last one has had its turn.
   */
  stuck(kept: Mirror): readonly Work[] {
    const taken = kept.work.some(({ inHand }) => inHand) || kept.queue.some(isOfRoom)
    return kept.work.filter((one) => this.isWanted(one) && !one.inHand && !this.#waits(kept, one) && !(one.behind && taken))
  }

  /** Something is still to come that has the model speak about it once more. */
  #waits({ asks, queue, list }: Mirror, one: Work): boolean {
    return (one.list !== undefined && one.list === list?.id && isAtHand(list))
      || (one.behind === true && list?.state === 'working' && this.isWanted(one))
      || one.asks.some((id) => asks.has(id)) || one.jobs.some((job) => this.host.busy(job)) || queue.some((line) => isAbout(one, line))
  }

  /**
   * What the model says now is the last of it. It may not know yet that a person has
   * withdrawn or stopped something while it was speaking, and then somebody who waits
   * would hear that it is still waiting for that.
   */
  #knowsAll(kept: Mirror, one: Work): boolean {
    return !this.#waits(kept, one) && (one.nudged === true || !this.isWanted(one)
      || !(one.behind === true || kept.queue.some(({ detail }) => one.asks.includes(detail?.['askId'] as string))
        // A tool hears by itself what has come of what it has others do.
        || one.jobs.some((job) => job.key.startsWith(jobKey.words('')) && this.host.isStopped(job))))
  }
}

export function isSame(one: Job, other: Job): boolean {
  return one.session === other.session && one.key === other.key
}

function waitingFor(
  one: Work, { asks = [], jobs = [] }: { readonly asks?: readonly string[]; readonly jobs?: readonly Job[] },
): Work {
  const more = {
    asks: asks.filter((id) => !one.asks.includes(id)), jobs: jobs.filter((job) => !one.jobs.some((other) => isSame(job, other))),
  }
  if (more.asks.length + more.jobs.length === 0) return one
  const { nudged: _nudged, ...rest } = one
  return { ...rest, asks: [...one.asks, ...more.asks], jobs: [...one.jobs, ...more.jobs] }
}

/**
 * What comes of something, unless one of these signals says before that that nobody
 * wants it any more. Then it is given up. But when it is only whoever waits that is
 * closed, or cannot store anything, it goes on without them, and they ask again.
 */
export async function whileWanted<T>(
  waiter: Waiting<T>, signals: readonly AbortSignal[], giveUp: () => void,
): Promise<T> {
  let fail!: (why: Error) => void
  const left = new Promise<never>((_resolve, reject) => { fail = reject })
  const forget = (): void => { for (const signal of signals) signal.removeEventListener('abort', aborted) }
  const aborted = (): void => {
    forget()
    const why = reasonOf(signals)!
    if (onlyLeaves(why)) {
      waiter.leave()
      return fail(why)
    }
    waiter.why = why
    giveUp()
  }
  if (reasonOf(signals)) aborted()
  else for (const signal of signals) signal.addEventListener('abort', aborted)
  try {
    return await Promise.race([waiter.result, left])
  } finally {
    forget()
  }
}

/** Why it is not wanted, if one of these signals has said so. */
export function reasonOf(signals: readonly AbortSignal[]): Error | undefined {
  const signal = signals.find(({ aborted }) => aborted)
  return signal && asError(signal.reason)
}

export function onlyLeaves(why: Error): boolean {
  return cannotStore(why) || (why instanceof SessionError && why.code === 'SESSION_CLOSED')
}

/** It is the store that has failed. Otherwise something is wrong with what was to be stored, or the session is closed. */
export function cannotStore(error: unknown): error is SessionStoreError {
  return error instanceof SessionStoreError && error.code !== 'SESSION_STORE_INVALID'
}
