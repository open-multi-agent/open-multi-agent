/**
 * @fileoverview Which session has started which, and what they have spent. A limit
 * on that holds for a session and for all that it has started, directly or not.
 */

import type { TokenUsage } from '../types.js'
import { addUsage, subtractUsage } from '../utils/usage.js'
import type { SessionRecord, SessionState } from './store.js'

interface Member {
  readonly parent: string | undefined
  readonly children: string[]
  /** By itself, and together with all that it has started. */
  spent: TokenUsage
  total: TokenUsage
  budget: number | undefined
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

  /** In the order they were created, so parents first. */
  learn(records: readonly SessionRecord[]): void {
    for (const { name, parent, ...state } of records) {
      // What is known already is newer.
      if (this.has(name)) continue
      this.add(name, parent)
      this.update(name, state)
    }
  }

  add(name: string, parent: string | undefined): void {
    this.#members.set(name, { parent, children: [], spent: NOTHING, total: NOTHING, budget: undefined })
    if (parent !== undefined) this.#member(parent).children.push(name)
  }

  update(name: string, { spent, budget }: Pick<SessionState, 'spent' | 'budget'>): void {
    const member = this.#member(name)
    member.budget = budget ?? undefined
    if (spent === member.spent) return
    // Asked for with every change of every session, so it is not added up anew each time.
    for (const one of [name, ...this.above(name)].map((each) => this.#member(each))) {
      one.total = addUsage(subtractUsage(one.total, member.spent), spent)
    }
    member.spent = spent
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
