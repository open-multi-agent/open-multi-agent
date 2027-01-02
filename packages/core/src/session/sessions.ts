/**
 * @fileoverview The sessions of one store that are open in this program. Each name
 * is there once, so that two never write to the same session, and those that have
 * started one another find each other here.
 */

import { Family } from './family.js'
import { LiveSession, lineOf, type SessionSetup } from './session.js'
import { SessionError, type SessionOptions, type StartOptions, type Words } from './types.js'
import type { AtRest, Job } from './work.js'

type Who = Pick<SessionSetup, 'agent' | 'team'>

/** How many sessions can have started one another, the first not counted. As many as agents may delegate to one another. */
const MAX_DEPTH = 3

export class Sessions {
  readonly family = new Family()
  readonly #open = new Map<string, LiveSession>()
  /** Those that are being put down, which takes a moment. */
  readonly #leaving = new Map<string, Promise<void>>()

  constructor(
    private readonly setup: Omit<SessionSetup, 'name' | keyof Who | 'options' | 'startedBy' | 'sessions'>,
    /** From then on no more are opened. */
    readonly closed: () => boolean,
  ) {}

  find(name: string): LiveSession | undefined {
    return this.#open.get(name)
  }

  /** Open one. When it is open, it gets this agent or team, and these options if there are any. */
  open(name: string, who: Who, options?: SessionOptions): LiveSession {
    this.#assertOpen()
    const open = this.find(name)
    if (!open) return this.#add(name, who, options)
    open.reopen(who, options)
    return open
  }

  /**
   * See `Session.start`. `sentOut` is given its full name, and waited for before it is
   * told anything. It says which pieces of work of `by` the words are for.
   */
  async start(
    by: LiveSession, name: string, words: Words | undefined, { agent, onTurn, ...said }: StartOptions = {},
    sentOut?: (name: string) => Promise<readonly string[]>,
  ): Promise<LiveSession> {
    if (typeof name !== 'string' || name === '') throw new TypeError('A session in the background needs a name.')
    const line = words === undefined ? undefined : lineOf(words, said)
    const full = `${by.name}/${name}`
    // The one in the background refers to it.
    await by.establish()
    if (this.family.above(by.name).length >= MAX_DEPTH) {
      throw new SessionError('SESSION_TOO_DEEP', `Session "${by.name}" cannot start "${name}": ${MAX_DEPTH} sessions have started one another already.`)
    }
    for (;;) {
      // Before it is opened, because that sets it going, and it may be somebody else's.
      const stored = this.find(full) ? undefined : await this.#stored(full)
      if (stored && stored.parent !== by.name) throw taken(full)
      this.#assertOpen()
      const open = this.find(full)
      if (!open && !agent && !by.listens) {
        throw new SessionError('SESSION_AGENT_UNSUPPORTED', `Session "${by.name}" has no agent of its own that "${name}" could have, so start() has to be given one.`)
      }
      const session = open ?? this.#add(full, { agent }, { onTurn, journal: by.journal }, by)
      try {
        if (!await session.belongsTo(by.name)) throw taken(full)
        if (open && agent !== undefined) open.reopen({ agent }, undefined)
        if (open && onTurn !== undefined) open.reopen({}, { onTurn })
        const above = await sentOut?.(full) ?? []
        // Unlike with `say`, the same id again does not set it going: as a rule it is a
        // tool that is called again after a crash, and somebody may have stopped it since.
        if (line) await session.take(line, said.id, { above })
        return session
      } catch (error) {
        // Somebody may have put it down in the meantime, and then it is opened again.
        if (this.closed() || this.find(full) === session) throw error
      }
    }
  }

  /** Those below it can go on if it was only the limit that kept them, and that has been raised. */
  async afford(name: string): Promise<void> {
    await Promise.all(this.family.below(name).map((one) => this.find(one)?.affordAgain()))
  }

  /**
   * Nobody wants these to be done any more. Settles when those who were at it have come
   * to rest. One that is not open hears of it when it is, see `SessionState.calledOff`.
   */
  async callOff(jobs: readonly Job[]): Promise<AtRest> {
    const all = await Promise.allSettled(jobs.map(({ session, key }) => this.find(session)?.callOff(key)))
    return { over: Promise.all(all.map((one) => one.status === 'fulfilled' ? one.value?.over : undefined)) }
  }

  /** One has done something, or is at rest, and those above it may have waited for that. */
  heed(name: string): void {
    for (const above of this.family.above(name)) this.find(above)?.heed()
  }

  /** It is being put down. If it is opened again before that is done, that waits for it. */
  leave(session: LiveSession, done: Promise<void>): void {
    const { name } = session
    this.#open.delete(name)
    this.#leaving.set(name, done)
    const gone = (): void => { if (this.#leaving.get(name) === done) this.#leaving.delete(name) }
    done.then(gone, gone)
  }

  /** Put down all that are open. */
  async close(): Promise<void> {
    const all = [...this.#leaving.values(), ...[...this.#open.values()].map((session) => session.close())]
    const failed = (await Promise.allSettled(all)).find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  async #stored(name: string) {
    const store = await this.setup.openStore()
    return (await store.sessions({ family: name })).find((record) => record.name === name)
  }

  #add(name: string, who: Who, options?: SessionOptions, startedBy?: LiveSession): LiveSession {
    const leaving = this.#leaving.get(name)
    const session = new LiveSession({
      ...this.setup, ...who, name, options, startedBy, sessions: this,
      ...(leaving ? { openStore: () => leaving.catch(() => {}).then(() => this.setup.openStore()) } : {}),
    })
    this.#open.set(name, session)
    return session
  }

  #assertOpen(): void {
    if (this.closed()) throw new SessionError('SESSION_CLOSED', 'This has been closed, and opens no more sessions.')
  }
}

function taken(name: string): SessionError {
  return new SessionError('SESSION_NAME_TAKEN', `There is a session "${name}" already, and it was not started by this one.`)
}
