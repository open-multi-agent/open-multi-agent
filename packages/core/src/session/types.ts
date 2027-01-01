/**
 * @fileoverview What a session looks like to whoever uses it.
 *
 * Experimental and internal: nothing here is exported from the package yet, and
 * all of it may still change.
 */

import type {
  AgentConfig,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
  ToolUseContext,
} from '../types.js'
import type { Words } from './store.js'

export type { Words }

// ---------------------------------------------------------------------------
// Agents and tools
// ---------------------------------------------------------------------------

/** What the program decides about one tool call. */
export type Decision =
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason?: string }

/** What a tool is told about the work it is for. All of it is the same again after a restart. */
export interface ToolContext extends ToolUseContext {
  /** The name of the session. */
  readonly session: string
  /**
   * The entry of the history this round began with. A round goes from the first
   * words to their answer. Words put in on the way do not begin another, but the
   * first ones after a stop or a failure do.
   */
  readonly round: number
  /**
   * This one call, and no other. Unlike `toolCallId`, which comes from the
   * provider, it is never given twice.
   */
  readonly callId: string
}

export interface Tool<I = Record<string, unknown>> extends Omit<ToolDefinition<I, unknown>, 'execute'> {
  execute(input: I, context: ToolContext): Promise<ToolResult<unknown>>
}

/**
 * Fields of an agent that mean nothing in a session, or something else than they
 * say. They are refused, because ignoring them would go unnoticed.
 */
export const REFUSED_AGENT_FIELDS = {
  backend: 'an external agent takes one text at a time, not a conversation',
  history: 'a session keeps its own history',
  outputSchema: 'sessions do not check answers against a schema yet',
  beforeRun: 'a session has no run to wrap',
  afterRun: 'a session has no run to wrap',
  timeoutMs: 'a session has no end to time; use callTimeoutMs for one model call',
  loopDetection: 'sessions do not watch for loops yet',
  maxTokenBudget: 'the budget belongs to the session; pass it in the options of openSession()',
} as const satisfies Partial<Record<keyof AgentConfig, string>>

/** An agent as a session takes it. `maxTurns` counts per round, and there is no limit without it. */
export type SessionAgent =
  Omit<AgentConfig, 'onToolCall' | 'customTools' | keyof typeof REFUSED_AGENT_FIELDS> & {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly customTools?: readonly Tool<any>[]
    /** Sends the requests to the provider. An address that `egressPolicy` denies never reaches it. */
    readonly fetch?: typeof globalThis.fetch
    readonly onToolCall?: (call: ToolCallContext) => Decision | Promise<Decision>
  }

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionOptions {
  /** Tokens, input and output, for the whole life of the session. Kept across restarts. */
  readonly maxTokenBudget?: number
}

export interface SayOptions {
  /** The same id again is the same words, and counts once. */
  readonly id?: string
  /** The caller's own, kept with the words and returned as it came. Plain JSON data. */
  readonly data?: unknown
}

/** Words the model has not seen yet. */
export interface Said {
  readonly id?: string
  readonly words: Words
  readonly data?: unknown
}

export interface State {
  readonly doing:
    /** There is work, and it goes on by itself. */
    | 'working'
    /** Somebody stopped it. */
    | 'stopped'
    /** It could not go on, see `error`. */
    | 'failed'
    | 'idle'
  readonly unread: readonly Said[]
  readonly error?: Error
  /** When the next try is, in milliseconds since the epoch. Only while waiting for it. */
  readonly retryAt?: number
}

export type SessionEvent =
  /** What had arrived of the answer so far is void: the model is asked again, or not at all. */
  | { readonly type: 'cut'; readonly why: 'said' | 'stopped' | 'retry' }
  | { readonly type: 'answer'; readonly output: string }
  | { readonly type: 'state'; readonly state: State }
  | { readonly type: 'error'; readonly error: Error }

/**
 * One conversation. It works by itself, one round after the other: nothing here
 * waits for an answer, which arrives as an event.
 */
export interface Session {
  /**
   * Returns when the words are stored, not when they are answered. Work under way
   * takes them in before its next model call, and a call that is being waited for
   * is made again with them. They also set a session going that was stopped or
   * had failed.
   *
   * With `after` they wait for the work at hand to be done, are not handed back
   * by {@link stop}, and do not set a session going that is at rest.
   */
  say(words: Words, options?: SayOptions & { readonly after?: boolean }): Promise<void>
  /** Only takes it down. The model sees it with the next words it is asked about. */
  note(words: Words, options?: SayOptions): Promise<void>
  /**
   * Returns once the work at hand has come to rest, with the words the model had
   * not seen when it was called. Tools are told and waited for, but only for a few
   * seconds, and a call that did not finish is never made again. It stays stopped,
   * also after a restart, until somebody speaks or {@link goOn} is called.
   */
  stop(): Promise<readonly Said[]>
  /** Go on after a stop or a failure. */
  goOn(): Promise<void>
  /**
   * The model starts from nothing. What was said so far stays in the history, and
   * words it has not seen yet are the first ones it sees.
   */
  startOver(): Promise<void>
  state(): Promise<State>
  /** Returns how to stop listening. An error in a listener is ignored. */
  on(listener: (event: SessionEvent) => void): () => void
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type SessionErrorCode =
  /** The program died several times in a row while it worked on the same step. */
  | 'SESSION_KEEPS_CRASHING'
  /** The agent's `maxTurns` was reached without an answer. */
  | 'SESSION_MAX_TURNS'
  /** The agent cannot be used in a session, see the message. */
  | 'SESSION_AGENT_UNSUPPORTED'
  /** Used after `close()`. */
  | 'SESSION_CLOSED'

export class SessionError extends Error {
  constructor(readonly code: SessionErrorCode, message: string) {
    super(message)
    this.name = 'SessionError'
  }
}
