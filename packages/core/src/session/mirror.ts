/**
 * @fileoverview One session as its store has it, held in memory so that it can
 * be looked at without waiting.
 *
 * Changes are made one after the other, each worked out from what the last one
 * left, and show here only once they are stored. So whoever decides something by
 * looking here decides by what a restart would find.
 */

import type { LLMMessage } from '../types.js'
import { INITIAL_STATE, decode } from './encoding.js'
import type {
  CommitResult,
  LoopChange,
  LoopState,
  SessionChange,
  SessionState,
  SessionStore,
  StoredEntry,
  StoredQueued,
} from './store.js'

/** What a session commits: all of its change but the name, and no lists it does not use. */
export type Change = Omit<SessionChange, 'session' | 'parent' | 'lease' | 'loop'> & {
  readonly loop?: Pick<LoopChange, 'state'> | null
}

export interface ChangeOptions {
  /** See `CommitOptions.flush`. */
  readonly flush?: boolean
  /** Called right after the change shows here and before the next one is worked out. */
  readonly then?: (result: CommitResult | undefined) => void
}

export class Mirror {
  /** False until something has been stored about this session. */
  exists = false
  state: SessionState = {
    stopped: false,
    closedCleanly: false,
    crashes: 0,
    spent: decode(INITIAL_STATE.spent),
  }
  queue: readonly StoredQueued[] = []
  context: readonly LLMMessage[] = []
  /** The round under way, or nothing. */
  loop: LoopState | undefined

  #tail: Promise<unknown> = Promise.resolve()

  private constructor(private readonly store: SessionStore, private readonly name: string) {}

  static async load(store: SessionStore, name: string): Promise<Mirror> {
    const mirror = new Mirror(store, name)
    const stored = await store.load(name)
    if (stored) {
      mirror.exists = true
      mirror.state = stored.record
      mirror.queue = stored.queue
      mirror.context = stored.context
      mirror.loop = stored.loop?.state
    }
    return mirror
  }

  /**
   * Work out a change and store it. `build` may find that there is nothing to
   * change, and what it throws comes back with nothing stored.
   */
  commit(
    build: () => Change | undefined, { flush = false, then }: ChangeOptions = {},
  ): Promise<CommitResult | undefined> {
    const done = this.#tail.then(async () => {
      const change = build()
      let result: CommitResult | undefined
      if (change !== undefined) {
        result = await this.store.commit([{ ...change, session: this.name }], { flush })
        if (result.applied) this.#apply(change, result.queued)
      }
      then?.(result)
      return result
    })
    this.#tail = done.catch(() => {})
    return done
  }

  /** The newest entry of the history that `matches`. */
  async newest(matches: (entry: StoredEntry) => boolean): Promise<StoredEntry | undefined> {
    for (let before: number | undefined; ;) {
      const page = await this.store.entries(this.name, before === undefined ? {} : { before })
      const found = page.items.find(matches)
      if (found !== undefined || page.earlier === undefined) return found
      before = page.earlier
    }
  }

  #apply(change: Change, queued: readonly number[]): void {
    this.exists = true
    if (change.state) this.state = { ...this.state, ...change.state }
    const gone = new Set(change.dequeue)
    this.queue = [
      ...this.queue.filter((item) => !gone.has(item.id)),
      ...(change.enqueue ?? []).map((item, i) => ({
        ...item, id: queued[i]!, at: item.at ?? Date.now(), after: item.after === true,
      })),
    ]
    if (change.context) {
      this.context = [...this.context.slice(0, change.context.from), ...change.context.items]
    }
    if (change.loop !== undefined) this.loop = change.loop?.state
  }
}
