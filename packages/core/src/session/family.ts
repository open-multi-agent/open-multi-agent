/**
 * @fileoverview Which session has started which, what they still have to do for one
 * another, and what they have spent. A limit on that holds for a session and for all
 * that it has started, directly or not.
 */

import type { TokenUsage } from '../types.js'
import { addUsage, subtractUsage } from '../utils/usage.js'
import type { SessionRecord, SessionState } from './store.js'
import type { Job } from './work.js'

/**
 * Whether it has something left to do, a person to wait for included. Once somebody
 * has stopped it, or it has failed, it does not go on with that by itself.
 */
export type Standing = 'busy' | 'idle' | 'stopped' | 'failed'

interface Member {
  readonly parent: string | undefined
  readonly children: string[]
  /** By itself, and together with all that it has started. */
  spent: TokenUsage
  total: TokenUsage
  budget: number | undefined
  standing: Standing
  /** What it has left to do for the one above, see `jobKey`. */
  jobs: ReadonlySet<string>
  /** It has something left, for whomever that is, and goes on with it once it is not at rest any more. */
  left: boolean
  /** It has not been opened yet, so there may be more than that, which its model has not seen. */
  unseen: boolean
  /** See `SessionState.calledOff`. */
  calledOff: readonly Job[]
}

/** A limit that has been reached. */
export interface UsedUp {
  /** The session it is set for. */
  readonly name: string
  readonly budget: number
  readonly spent: number
}

const NOTHING: TokenUsage = { input_tokens: 0, output_tokens: 0 }

/**
 * Held in memory, and read from the store once, when the first of a family is
 * opened. Nobody but the sessions that are open here can spend anything, so from
 * then on it is enough that they say so.
 */
export class Family {
  readonly #members = new Map<string, Member>()

  has(name: string): boolean {
    return this.#members.has(name)
  }

  /** In the order they were created, so parents first. `unfinished`: those of them that have something left to do. */
  learn(records: readonly SessionRecord[], unfinished: readonly SessionRecord[] = []): void {
    const withSome = new Set(unfinished.map(({ name }) => name))
    // What is known already is newer.
    const added = records.filter(({ name }) => !this.has(name))
    for (const { name, parent, ...state } of added) {
      this.add(name, parent)
      this.update(name, state)
    }
    // Those further down first, because others may wait for what these have left to do.
    for (const { name, stopped, error, work = [] } of [...added].reverse()) {
      const left = withSome.has(name)
      // What only waited for a person is over when that one has withdrawn it, and the record does not say so.
      const its = left ? work : work.filter(({ jobs }) => jobs.some((job) => this.busy(job)))
      Object.assign(this.#member(name), {
        standing: stopped ? 'stopped' : error ? 'failed' : left ? 'busy' : 'idle',
        jobs: new Set(its.flatMap(({ job }) => job ?? [])),
        left,
        unseen: true,
      } satisfies Partial<Member>)
    }
  }

  add(name: string, parent: string | undefined): void {
    this.#members.set(name, { parent, children: [], spent: NOTHING, total: NOTHING, budget: undefined, standing: 'idle', jobs: new Set(), left: false, unseen: false, calledOff: [] })
    if (parent !== undefined) this.#member(parent).children.push(name)
  }

  update(name: string, { spent, budget, calledOff = [] }: Pick<SessionState, 'spent' | 'budget' | 'calledOff'>): void {
    const member = this.#member(name)
    member.budget = budget ?? undefined
    member.calledOff = calledOff
    if (spent === member.spent) return
    // Asked for with every change of every session, so it is not added up anew each time.
    for (const one of [name, ...this.above(name)].map((each) => this.#member(each))) {
      one.total = addUsage(subtractUsage(one.total, member.spent), spent)
    }
    member.spent = spent
  }

  /** How it stands by now. True when something may be over that those above it wait for. */
  stands(name: string, standing: Standing, left: boolean, jobs: ReadonlySet<string>): boolean {
    const member = this.#member(name)
    const before = { ...member }
    Object.assign(member, { standing, left, jobs, unseen: false })
    // Until somebody looked, it may have been waited for whatever it had to do.
    return before.unseen || (!atRest(before) && [...before.jobs].some((key) => atRest(member) || !member.jobs.has(key)))
  }

  standing(name: string): Standing {
    return this.#member(name).standing
  }

  /** That one has this left to do. */
  isLeft({ session, key }: Job): boolean {
    return this.#members.get(session)?.jobs.has(key) === true
  }

  /** The same, and a person has stopped it. */
  isStopped(job: Job): boolean {
    return this.isLeft(job) && this.standing(job.session) === 'stopped'
  }

  /** The same, or nobody knows, because it has not been opened yet and something is left to do. */
  mayBeLeft(job: Job): boolean {
    const member = this.#members.get(job.session)
    return this.isLeft(job) || (member !== undefined && member.unseen && member.standing !== 'idle')
  }

  /** That one may still have something to say, be it about nothing that it was sent out for. */
  hasLeft(session: string): boolean {
    return this.#members.get(session)?.left === true
  }

  /** And it goes on with that by itself. */
  busy(job: Job): boolean {
    return this.mayBeLeft(job) && !atRest(this.#member(job.session))
  }

  /** What the one above does not want this one to do any more, which it may not have heard of. */
  calledOff(name: string): readonly string[] {
    const { parent } = this.#member(name)
    return parent === undefined ? [] : this.#member(parent).calledOff.flatMap(({ session, key }) => session === name ? key : [])
  }

  /** Those it has started itself. */
  children(name: string): readonly string[] {
    return this.#member(name).children
  }

  /** Those above it, the nearest first. */
  above(name: string): readonly string[] {
    const { parent } = this.#member(name)
    return parent === undefined ? [] : [parent, ...this.above(parent)]
  }

  /** It and all that it has started. */
  below(name: string): readonly string[] {
    return [name, ...this.#member(name).children.flatMap((child) => this.below(child))]
  }

  /** What it has spent together with all that it has started. */
  spent(name: string): TokenUsage {
    return { ...this.#member(name).total }
  }

  /** The nearest limit that leaves nothing for this session. */
  usedUp(name: string): UsedUp | undefined {
    for (const one of [name, ...this.above(name)]) {
      const { budget = Infinity, total: { input_tokens, output_tokens } } = this.#member(one)
      if (input_tokens + output_tokens >= budget) return { name: one, budget, spent: input_tokens + output_tokens }
    }
    return undefined
  }

  #member(name: string): Member {
    return this.#members.get(name)!
  }
}

function atRest({ standing }: Pick<Member, 'standing'>): boolean {
  return standing === 'stopped' || standing === 'failed'
}
