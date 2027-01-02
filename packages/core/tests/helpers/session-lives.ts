/**
 * Programs that end at any moment, played in this process so that no moment is left
 * out. What outlives one is in the {@link World}, and the next one begins with that.
 */

import { MemorySessionStore } from '../../src/session/memory-store.js'
import type { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import type { CommitOptions, CommitResult, SessionChange } from '../../src/session/store.js'
import { gate } from './session-lab.js'

/** What outlives a program: what it has stored, and what its tools have done. */
export class World {
  /** Every change, in order. */
  written: (readonly SessionChange[])[] = []
  /** How many of them are on the disk, which is all there is once the power has gone. */
  safe = 0
  /** The ids of the calls that did something, in order. */
  readonly did: string[] = []

  times(id: string): number {
    return this.did.filter((one) => one === id).length
  }

  cutPower(): void {
    // The computer starts again, so it is not the run of the system that they know.
    this.written = this.written.slice(0, this.safe).map((changes) => changes.map(({ acts, ...change }) => ({
      ...change, ...(acts ? { acts: acts.map((act) => ({ ...act, system: 'before the power went' })) } : {}),
    })))
  }
}

export type End = 'killed' | 'power cut' | 'closed'

/** A program, which ends at a moment that is counted from 1. Each step between two things it does is one. */
export class Program extends MemorySessionStore {
  readonly ended = gate()
  moments = 0
  oma!: OpenMultiAgent

  constructor(readonly world: World, readonly how: End, private endsAt = Infinity) {
    super()
  }

  /** From here on nothing happens in it any more. */
  kill(): void {
    this.endsAt = 0
    this.ended.open()
  }

  /** It ends this many moments from now. */
  endIn(moments: number): void {
    this.endsAt = this.moments + moments
  }

  /** Nothing happens in a dead program. One that is closed does what it has to until that is done. */
  async moment(): Promise<void> {
    const now = ++this.moments === this.endsAt
    if (this.how === 'closed') {
      if (now) void this.oma.close().then(() => this.ended.open())
      return
    }
    if (now) this.ended.open()
    if (this.moments >= this.endsAt) await new Promise(() => {})
  }

  async start(): Promise<void> {
    for (const changes of this.world.written) await super.commit(changes)
  }

  override async commit(changes: readonly SessionChange[], { flush = false }: CommitOptions = {}): Promise<CommitResult> {
    await this.moment()
    const result = await super.commit(changes)
    if (this.endsAt === 0) await new Promise(() => {})
    this.world.written.push(structuredClone(changes))
    // It is stored already while the disk is waited for.
    await this.moment()
    if (flush) this.world.safe = this.world.written.length
    if (flush) await this.moment()
    return result
  }

  override async close(): Promise<void> {}
}

/** What `living` comes to, or nothing when the program ends before that. */
export async function unlessEnded<T>(program: Program, living: Promise<T>): Promise<T | undefined> {
  const end = program.ended.passed.then(() => undefined)
  return Promise.race([end, living.catch((error: { readonly code?: string }) => {
    // What a program says that is being closed is of no use.
    if (error.code === 'SESSION_CLOSED') return end
    throw error
  })])
}

export interface Life<T> {
  readonly world: World
  /** What the last program came to, which was left alone. */
  readonly ending: T
  /** And what its store has then. */
  readonly program: Program
  /** When the programs before it ended, for whoever has to find out what went wrong. */
  readonly ends: readonly number[]
}

/** Programs that end at these moments, and one that lives. Nothing when one of them had nothing left to do by then. */
async function lives<T>(how: End, ends: readonly number[], live: (program: Program) => Promise<T | undefined>): Promise<Life<T> | undefined> {
  const world = new World()
  for (const endsAt of ends) {
    if (await live(new Program(world, how, endsAt)) !== undefined) return undefined
    if (how === 'power cut') world.cutPower()
  }
  const program = new Program(world, how)
  return { world, ending: (await live(program))!, program, ends }
}

/**
 * One life after the other for each moment there is, and then some whose programs
 * end two or three times. Returns how many moments there are.
 */
export async function everyLife<T>(
  how: End, live: (program: Program) => Promise<T | undefined>, check: (life: Life<T>) => Promise<void>, more = 150,
): Promise<number> {
  let last = 1
  for (let life; (life = await lives(how, [last], live)); last++) await check(life)
  const some = (): number => 1 + Math.floor(Math.random() * last)
  for (let i = 0; i < more; i++) {
    const life = await lives(how, Array.from({ length: 2 + i % 2 }, some), live)
    if (life) await check(life)
  }
  return last - 1
}
