/**
 * @fileoverview The way in to sessions.
 *
 * Experimental and internal: not exported from the package yet. It shares its
 * name with the orchestrator it is meant to replace, and nothing else.
 */

import { randomUUID } from 'node:crypto'
import type { AgentSource } from './live-agent.js'
import { MemorySessionStore } from './memory-store.js'
import { RETRY_DELAYS_MS } from './retry.js'
import { LiveSession, type SessionTiming } from './session.js'
import { SqliteSessionStore } from './sqlite-store.js'
import type { SessionStore } from './store.js'
import { SessionError, type Session, type SessionAgent, type SessionOptions } from './types.js'

const TIMING: SessionTiming = {
  idleTimeoutMs: 120_000,
  retryDelaysMs: RETRY_DELAYS_MS,
  closeWaitMs: 5_000,
}

export interface OpenMultiAgentOptions {
  /**
   * A file to keep sessions in, or a store, which is closed together with this.
   * Without it, sessions are gone when the program ends. One program at a time
   * can have a file open.
   */
  readonly store?: string | SessionStore
}

export class OpenMultiAgent {
  readonly #options: OpenMultiAgentOptions
  readonly #timing: SessionTiming
  #store: Promise<SessionStore> | undefined
  readonly #named = new Map<string, LiveSession>()
  /** Those without a name, while they work. At rest they belong to whoever holds them. */
  readonly #nameless = new Set<LiveSession>()
  #closing: Promise<void> | undefined

  /** `timing` is there for tests. */
  constructor(options: OpenMultiAgentOptions = {}, timing: Partial<SessionTiming> = {}) {
    this.#options = options
    this.#timing = { ...TIMING, ...timing }
  }

  /** Without a name: kept in memory, holds no lock, and gone when nobody holds it. */
  openSession(agent: SessionAgent): Session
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
    nameOrAgent: string | SessionAgent, agent?: AgentSource, options?: SessionOptions,
  ): Session {
    if (this.#closing) throw new SessionError('SESSION_CLOSED', 'This has been closed, and opens no more sessions.')
    if (typeof nameOrAgent !== 'string') return this.#openNameless(nameOrAgent)
    const open = this.#named.get(nameOrAgent)
    if (open) {
      open.reopen(agent!, options)
      return open
    }
    const session = new LiveSession({
      name: nameOrAgent,
      agent: agent!,
      options,
      timing: this.#timing,
      openStore: () => this.#openStore(),
    })
    this.#named.set(nameOrAgent, session)
    return session
  }

  /**
   * Names of the stored sessions that have something left to do, for a program to
   * open when it starts. Those somebody stopped are not among them. Those that
   * failed are, and stay failed until somebody says to go on.
   */
  async unfinished(): Promise<readonly string[]> {
    const store = await this.#openStore()
    const sessions = await store.sessions({ unfinished: true })
    return sessions.filter(({ stopped }) => !stopped).map(({ name }) => name)
  }

  /**
   * Put everything down properly and let go of the store. Model calls are
   * cancelled, and tools are told to stop and given a few seconds to. What is left
   * goes on when the session is opened again.
   */
  close(): Promise<void> {
    return this.#closing ??= this.#close()
  }

  async #close(): Promise<void> {
    const sessions = [...this.#named.values(), ...this.#nameless]
    const results = await Promise.allSettled(sessions.map((session) => session.close()))
    const store = await this.#store?.catch(() => undefined)
    await store?.close()
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  #openNameless(agent: SessionAgent): Session {
    const store = new MemorySessionStore()
    const session: LiveSession = new LiveSession({
      name: randomUUID(),
      agent,
      timing: this.#timing,
      openStore: () => Promise.resolve(store),
      onWork: (working) => {
        if (working) this.#nameless.add(session)
        else this.#nameless.delete(session)
      },
    })
    return session
  }

  /** Opened by the first who needs it, and again after a failure. */
  #openStore(): Promise<SessionStore> {
    if (this.#closing) return Promise.reject(new SessionError('SESSION_CLOSED', 'This has been closed.'))
    const { store } = this.#options
    return this.#store ??= Promise.resolve(
      typeof store === 'string' ? SqliteSessionStore.open(store) : store ?? new MemorySessionStore(),
    ).catch((error: unknown) => {
      this.#store = undefined
      throw error
    })
  }
}
