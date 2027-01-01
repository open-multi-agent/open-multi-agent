/**
 * @fileoverview The way in to sessions.
 *
 * Experimental and internal: not exported from the package yet. It shares its
 * name with the orchestrator it is meant to replace, and nothing else.
 */

import { randomUUID } from 'node:crypto'
import { OPEN_STATES } from './encoding.js'
import { asAsk } from './entries.js'
import type { AgentSource } from './live-agent.js'
import { MemorySessionStore } from './memory-store.js'
import { RETRY_DELAYS_MS } from './retry.js'
import { LiveSession, type SessionTiming } from './session.js'
import { SqliteSessionStore } from './sqlite-store.js'
import type { SessionStore } from './store.js'
import {
  SessionError,
  type Answer,
  type AnswerOptions,
  type Ask,
  type AskPage,
  type Session,
  type SessionAgent,
  type SessionOptions,
} from './types.js'

const TIMING: SessionTiming = {
  idleTimeoutMs: 120_000,
  retryDelaysMs: RETRY_DELAYS_MS,
  stopWaitMs: 5_000,
}

export interface OpenMultiAgentOptions {
  /**
   * A file to keep sessions in, or a store, which is closed together with this.
   * Without it, sessions are gone when the program ends. One program at a time
   * can have a file open.
   */
  readonly store?: string | SessionStore
  /**
   * Told of every ask when it is handed in and each time it changes, in whatever
   * session, with all there is to know of it by then. Ask {@link OpenMultiAgent.asks}
   * for those from before. Without this nobody hears of them, so nobody is asked,
   * and what somebody would have to agree to is not done. Errors are ignored.
   */
  readonly onAsk?: (ask: Ask) => void
}

export class OpenMultiAgent {
  readonly #options: OpenMultiAgentOptions
  readonly #timing: SessionTiming
  #store: Promise<SessionStore> | undefined
  readonly #named = new Map<string, LiveSession>()
  /** Those without a name, while they work or wait for somebody. At rest they belong to whoever holds them. */
  readonly #nameless = new Set<LiveSession>()
  /** The ids of what they have asked and is settled, for whoever answers when they are gone. */
  readonly #settled = new Set<string>()
  /** Answers that are being stored. */
  readonly #answering = new Set<Promise<boolean>>()
  #closing: Promise<void> | undefined

  /** `timing` is there for tests. */
  constructor(options: OpenMultiAgentOptions = {}, timing: Partial<SessionTiming> = {}) {
    this.#options = options
    this.#timing = { ...TIMING, ...timing }
  }

  /** Without a name: kept in memory, holds no lock, and gone when nobody holds it. */
  openSession(agent: SessionAgent, options?: SessionOptions): Session
  /**
   * With a name: stored. The same name is the same session, and goes on at once
   * with what was left. `agent` may be a function, which is asked before every
   * model call.
   *
   * Opening it a second time while it is open gives the same session back, with
   * this agent from its next model call on, and with these options if there are any.
   */
  openSession(name: string, agent: SessionAgent | (() => SessionAgent), options?: SessionOptions): Session
  openSession(
    nameOrAgent: string | SessionAgent, agentOrOptions?: AgentSource | SessionOptions, options?: SessionOptions,
  ): Session {
    if (this.#closing) throw new SessionError('SESSION_CLOSED', 'This has been closed, and opens no more sessions.')
    if (typeof nameOrAgent !== 'string') return this.#openNameless(nameOrAgent, agentOrOptions as SessionOptions | undefined)
    const agent = agentOrOptions as AgentSource
    const open = this.#named.get(nameOrAgent)
    if (open) {
      open.reopen(agent, options)
      return open
    }
    const session = new LiveSession({
      name: nameOrAgent,
      agent,
      options,
      timing: this.#timing,
      openStore: () => this.#openStore(),
      onAsk: this.#options.onAsk,
    })
    this.#named.set(nameOrAgent, session)
    return session
  }

  /**
   * Names of the stored sessions that have something left to do, for a program to
   * open when it starts. Those somebody stopped are not among them, unless they have
   * asks that are not settled, which can only be answered while they are open. They
   * stay stopped all the same. Those that failed are among them, and stay failed
   * until somebody says to go on.
   */
  async unfinished(): Promise<readonly string[]> {
    const store = await this.#openStore()
    const sessions = await store.sessions({ unfinished: true })
    const asking = new Set((await store.sessions({ asking: true })).map(({ name }) => name))
    return sessions.filter(({ name, stopped }) => !stopped || asking.has(name)).map(({ name }) => name)
  }

  /**
   * One page of what has been asked, the newest first, and 100 unless told
   * otherwise. Only what is not settled, unless it is to be `all`. Asks of sessions
   * without a name come with the first page, whatever its limit, for as long as
   * those sessions have something to do.
   */
  async asks({ all = false, session, before, limit }: {
    readonly all?: boolean
    /** The name of the only session to look at. */
    readonly session?: string
    /** What the page before this one had as `earlier`. */
    readonly before?: string
    readonly limit?: number
  } = {}): Promise<AskPage> {
    const store = await this.#openStore()
    const { items, earlier } = await store.asks({
      all, session, limit, ...(before !== undefined ? { before: Number(before) } : {}),
    })
    const nameless = before === undefined ? [...this.#nameless] : []
    const others = (await Promise.all(nameless.map((one) => one.asked(all)))).flat()
      .filter((ask) => session === undefined || ask.session === session)
    return {
      items: (others.length > 0 ? [...others, ...items].sort((a, b) => b.at - a.at) : items).map(asAsk),
      ...(earlier !== undefined ? { earlier: String(earlier) } : {}),
    }
  }

  /**
   * Agree to an ask: it is done, once and exactly as it says. Also when it is
   * `unsure` and somebody has found out that it was not done before.
   *
   * Like all answers, this returns as soon as it is stored, and whether it counts.
   * It does not when somebody else has settled the ask, or has said the same.
   * The session must be open, because its agent has the tool.
   */
  approve(id: string, options?: AnswerOptions): Promise<boolean> {
    return this.#answer(id, 'approved', options)
  }

  /** Say no. The model is told, with the `note` that says why. */
  reject(id: string, options?: AnswerOptions): Promise<boolean> {
    return this.#answer(id, 'rejected', options)
  }

  /**
   * Withdraw an ask, or tell what is being done to stop. Then it still says by
   * itself how far it got, and it is `done` if it was faster.
   */
  cancel(id: string, options?: AnswerOptions): Promise<boolean> {
    return this.#answer(id, 'cancelled', options)
  }

  /** Say of an ask that is `unsure` that it was done. */
  alreadyDone(id: string, options?: AnswerOptions): Promise<boolean> {
    return this.#answer(id, 'already done', options)
  }

  /**
   * Put everything down properly and let go of the store. Model calls are
   * cancelled, and tools are told to stop and given a few seconds to. What somebody
   * agreed to gets these seconds to be done. What is left goes on when the session
   * is opened again.
   */
  close(): Promise<void> {
    return this.#closing ??= this.#close()
  }

  async #close(): Promise<void> {
    // What somebody has answered by now counts.
    await Promise.allSettled(this.#answering)
    const sessions = [...this.#named.values(), ...this.#nameless]
    const results = await Promise.allSettled(sessions.map((session) => session.close()))
    const store = await this.#store?.catch(() => undefined)
    await store?.close()
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  #openNameless(agent: SessionAgent, options: SessionOptions | undefined): Session {
    const store = new MemorySessionStore()
    const { onAsk } = this.#options
    const session: LiveSession = new LiveSession({
      name: randomUUID(),
      agent,
      options,
      timing: this.#timing,
      openStore: () => Promise.resolve(store),
      onAsk: onAsk && ((ask) => {
        if (!OPEN_STATES.includes(ask.state)) this.#settled.add(ask.id)
        return onAsk(ask)
      }),
      onBusy: (busy) => {
        if (busy) this.#nameless.add(session)
        else this.#nameless.delete(session)
      },
    })
    return session
  }

  #answer(id: string, kind: Answer['kind'], options?: AnswerOptions): Promise<boolean> {
    if (this.#closing) return Promise.reject(closedError())
    const answering = this.#take(id, kind, options)
    this.#answering.add(answering)
    const stored = (): void => void this.#answering.delete(answering)
    answering.then(stored, stored)
    return answering
  }

  async #take(id: string, kind: Answer['kind'], options?: AnswerOptions): Promise<boolean> {
    // Right away, because this may be closing by the time it is needed.
    const store = this.#openStore()
    store.catch(() => {})
    for (const session of this.#nameless) {
      if (await session.ask(id)) return session.answer(id, kind, options)
    }
    if (this.#settled.has(id)) return false
    const ask = await (await store).ask(id)
    if (ask === undefined) throw new SessionError('SESSION_ASK_UNKNOWN', `There is no ask "${id}".`)
    const session = this.#named.get(ask.session)
    if (session) return session.answer(id, kind, options)
    if (!OPEN_STATES.includes(ask.state)) return false
    throw new SessionError('SESSION_NOT_OPEN', `Ask "${id}" comes from session "${ask.session}", which is not open. `
      + 'Open it with its agent first, which has the tool.')
  }

  /** Opened by the first who needs it, and again after a failure. */
  #openStore(): Promise<SessionStore> {
    if (this.#closing) return Promise.reject(closedError())
    const { store } = this.#options
    return this.#store ??= Promise.resolve(
      typeof store === 'string' ? SqliteSessionStore.open(store) : store ?? new MemorySessionStore(),
    ).catch((error: unknown) => {
      this.#store = undefined
      throw error
    })
  }
}

function closedError(): SessionError {
  return new SessionError('SESSION_CLOSED', 'This has been closed.')
}
