/**
 * @fileoverview Doing what must not be done twice, such as sending a letter. It is
 * written down before it is done, so that after a crash there is no doubt about
 * what was never begun, and no silence about what may have been.
 *
 * That takes two marks. The first says that it is about to begin, and is on the
 * disk before anything happens. The second says that it has begun, and is stored in
 * that very moment, without waiting for the disk. The wait takes longer than all the
 * rest, and a program that is killed during it has not done anything yet. Without
 * the second mark nobody could tell.
 */

import { readFileSync } from 'node:fs'
import { uptime } from 'node:os'
import type { Tool } from './types.js'

/** One thing that is being done, from its first mark until what came of it is stored. */
export interface Act {
  /** The `callId` that its tool is told. */
  readonly id: string
  /** The second mark. */
  readonly begun: boolean
  /** How many programs have set about it, one after the other. */
  readonly tries: number
  /** When the first mark was made, as {@link systemRun} tells it. */
  readonly system: string
}

/** What a change does about acts. */
export interface ActsChange {
  /** Each takes the place of an earlier one with the same id. */
  readonly acts?: readonly Act[]
  /** Ids of those that are over: what came of them is in this change, or they never began. */
  readonly over?: readonly string[]
}

/** Stores a change of the session. `first` is called in the moment it is stored, and nothing comes in between. */
export type CommitActs = (
  build: () => ActsChange | undefined,
  options: { readonly flush?: boolean; readonly first?: () => void },
) => Promise<unknown>

/** Whether making a call once more does no harm, so that one a crash cut off can simply be made again. */
export function canBeRepeated({ repeatable, consequential }: Pick<Tool, 'repeatable' | 'consequential'>): boolean {
  // What changes nothing can be done any number of times. Saying nothing about it is not enough.
  return repeatable ?? consequential === false
}

export function firstMark(id: string, tries = 1): Act {
  return { id, begun: false, tries, system: systemRun() }
}

// ---------------------------------------------------------------------------
// After a crash
// ---------------------------------------------------------------------------

/**
 * Whether something that a dead program has left behind may have been done. Without
 * the second mark it was not, unless that mark was lost. What a program has stored
 * outlives the program. But it outlives the system only once it is on the disk, so
 * the system must not have gone down since. When that is not certain, this is true.
 *
 * It is wrong in one case: when somebody pulls out the disk within
 * {@link FLUSH_DELAY_MS} of the beginning, and puts it back without a restart.
 */
export function mayHaveBegun({ begun, system }: Act, now = systemRun()): boolean {
  return begun || !(system === now || Math.abs(Number(system) - Number(now)) <= CLOCK_SLACK_S)
}

/** Tells the time from one start of the operating system to the next. */
export function systemRun(): string {
  let id = ''
  try {
    id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  } catch {
    // Only Linux has one.
  }
  // Elsewhere it is the second of the start. Setting the clock moves it, and then it passes for another start.
  return id || String(Math.round(Date.now() / 1000 - uptime()))
}

/** How far the second of the same start can be off, since uptimes are rounded and clocks corrected a little all the time. */
const CLOCK_SLACK_S = 2

// ---------------------------------------------------------------------------
// Beginning
// ---------------------------------------------------------------------------

/** How long something that has begun may be on its way to the disk. */
export const FLUSH_DELAY_MS = 100

interface Waiting {
  /** The first mark. Absent when doing it twice does no harm. */
  readonly mark?: Act
  readonly abortSignal?: AbortSignal
  begin(): void
  fail(error: unknown): void
}

export class Acts {
  /** Those that have not begun, in the order they came. */
  #line: Waiting[] = []
  #flushing: NodeJS.Timeout | undefined

  constructor(private readonly commit: CommitActs, private readonly flushDelayMs = FLUSH_DELAY_MS) {}

  /**
   * Call `act` once it is written down, if it must only be done `once`.
   *
   * Everything begins in the order it came, so what needs no marks waits for what is
   * in front of it: the model may want to read the file it writes in the same
   * breath. What comes together waits for the disk together.
   *
   * Rejects without having called it when it is told to stop before it has begun, and
   * when it cannot be written down.
   */
  async begin<T>(
    id: string,
    { once, abortSignal }: { readonly once: boolean; readonly abortSignal?: AbortSignal },
    act: () => Promise<T>,
  ): Promise<T> {
    if (!once && this.#line.length === 0) return act()
    return new Promise<T>((resolve, reject) => {
      this.#line.push({
        ...(once ? { mark: firstMark(id) } : {}), abortSignal, begin: () => resolve(called(act)), fail: reject,
      })
      if (this.#line.length === 1) void this.#advance()
    })
  }

  /**
   * The same for something that has a mark already, which was stored together with
   * why it is done. It does not wait in the line. When it is told to stop before it
   * begins, that mark stays, for whoever stores what came of it.
   */
  start<T>(mark: Act, abortSignal: AbortSignal, act: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let begins = false
      this.commit(() => {
        begins = !abortSignal.aborted
        return { acts: [{ ...mark, begun: mark.begun || begins }] }
      }, { first: () => begins ? resolve(called(act)) : reject(toldToStop()) })
        .then(() => this.flushSoon(), reject)
    })
  }

  /**
   * Put on the disk, in a moment, what was stored without waiting for it. Not right
   * away, because nothing else gets done meanwhile, such as hearing what came of it.
   */
  flushSoon(): void {
    this.#flushing ??= setTimeout(() => {
      this.#flushing = undefined
      // Whoever stores it tells when that fails.
      this.commit(() => ({}), { flush: true }).catch(() => {})
    }, this.flushDelayMs).unref()
  }

  async #advance(): Promise<void> {
    try {
      while (this.#line.length > 0) {
        let together = [...this.#line]
        if (marks(together).length > 0) {
          await this.commit(() => {
            // By now there may be more of them. Those that have been told to stop do not begin any more, and what they
            // were for may be given up, so nobody would see to their marks.
            together = [...this.#line]
            return { acts: marks(together.filter(({ abortSignal }) => !abortSignal?.aborted)) }
          }, { flush: true })
        }
        await this.#begin(together)
        this.#line.splice(0, together.length)
      }
    } catch (error) {
      for (const { fail } of this.#line.splice(0)) fail(error)
    }
  }

  /**
   * Make the second marks, and in the same moment begin. Whoever is told to stop
   * while they are being stored begins all the same, so that they are never wrong.
   */
  async #begin(these: readonly Waiting[]): Promise<void> {
    let stopped: readonly Waiting[] = []
    const decide = (): void => { stopped = these.filter(({ abortSignal }) => abortSignal?.aborted) }
    const go = (): void => {
      for (const one of these) {
        if (stopped.includes(one)) one.fail(toldToStop())
        else one.begin()
      }
    }
    if (marks(these).length === 0) {
      decide()
      return go()
    }
    await this.commit(() => {
      decide()
      return {
        acts: marks(these.filter((one) => !stopped.includes(one))).map((mark) => ({ ...mark, begun: true })),
        over: marks(stopped).map(({ id }) => id),
      }
    }, { first: go })
    this.flushSoon()
  }
}

function marks(these: readonly Waiting[]): readonly Act[] {
  return these.flatMap(({ mark }) => mark ?? [])
}

function toldToStop(): Error {
  return new Error('It was told to stop before it began.')
}

/** Calls it now. An error it throws right away is a rejection like any other. */
async function called<T>(act: () => Promise<T>): Promise<T> {
  return act()
}
