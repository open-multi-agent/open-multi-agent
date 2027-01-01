/**
 * @fileoverview What a session looks like to whoever uses it.
 *
 * Experimental and internal: nothing here is exported from the package yet, and
 * all of it may still change.
 */

import type {
  AgentConfig,
  TokenUsage,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
  ToolResultContent,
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
  | {
      readonly action: 'deny'
      /** For the model. */
      readonly reason?: string
      /** For a screen: kept as the `data` of the call in the history. Plain JSON data. */
      readonly data?: unknown
    }

/**
 * What a tool is told about the work it is for, which is all the same again after
 * a restart, and how it says how far it is.
 */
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
  /**
   * Tells whoever watches how far it is, in a few words. They are not stored, and
   * nobody hears them once the tool has returned or has been told to stop.
   */
  readonly progress: (text: string) => void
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
  /**
   * Asked how to go on each time the model has answered and the tools it wanted
   * are done, also when it wanted none and would be finished. That answer is not
   * in the history yet then, because the history says whether the round was over.
   *
   * It can use the session, and even stop or close it, after which nobody waits
   * for its reply. An error it throws fails the session. When the program dies
   * before the reply is stored, it is asked about the same answer again, so it can
   * be asked twice.
   */
  readonly onTurn?: (turn: Turn) => AfterTurn | Promise<AfterTurn>
}

/** An answer of the model, when the tools it wanted are done. */
export interface Turn {
  /**
   * How many there were, this one included, since somebody last spoke. Notes and
   * what this function had to say do not count as speaking. It goes on counting
   * after a restart, a stop, or a failure, but not after this function said to stop.
   */
  readonly turns: number
  /** What the model said this time. */
  readonly text: string
  /** It reached the output limit and broke off. */
  readonly truncated: boolean
  /**
   * All tool calls since then, as the history has them, and in which turn each was
   * asked for. Not copied again for every turn, so leave them as they are.
   */
  readonly calls: readonly (ToolEntry & { readonly turn: number })[]
}

export type AfterTurn =
  /** Go on as if nobody had asked. */
  | void
  | {
      /** Tell the model this, and go on, also when it was finished. */
      readonly say: string
      /**
       * And what it answers is the last of the round: tools it still wants are not
       * run. It is shown them all the same, because providers want to see the tools
       * that a conversation has used. Lifted when somebody speaks before that.
       */
      readonly last?: boolean
      /** For a screen: kept in the history with the words. Plain JSON data. */
      readonly data?: unknown
    }
  | {
      /**
       * Fail, for this reason, until somebody speaks or says to go on. The round is
       * not over then, and the model is asked again.
       */
      readonly stop: string
      /** For a screen: kept in the history with the reason. Plain JSON data. */
      readonly data?: unknown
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

/** A tool call that the model wants and that has no result yet. It may not have begun. */
export interface PendingCall {
  readonly callId: string
  readonly tool: string
  readonly input: unknown
}

export interface State {
  readonly doing:
    /** There is work, and it goes on by itself. */
    | 'working'
    /** Somebody stopped it. Tools may still need a moment to come to rest. */
    | 'stopped'
    /** It could not go on, see `error`. */
    | 'failed'
    | 'idle'
  /** What has arrived of an answer that is not in the history yet. Absent when nothing has. */
  readonly text?: string
  /**
   * Those that are there when it has failed did not get done. After a stop they
   * are there until they have come to rest.
   */
  readonly calls: readonly PendingCall[]
  readonly unread: readonly Said[]
  /** Used by this session in its whole life, also by calls that failed or were cancelled. */
  readonly spent: TokenUsage
  readonly error?: Error
  /** When the next try is, in milliseconds since the epoch. Only while waiting for it. */
  readonly retryAt?: number
}

interface EntryOf<Kind extends string> {
  /** Its number for good. Later entries have higher ones, and none is used twice. */
  readonly id: number
  /** Milliseconds since the epoch. Words have the time they were said, not seen. */
  readonly at: number
  readonly kind: Kind
}

interface Spoken {
  readonly words: Words
  /** The `id` they were given by whoever said them. */
  readonly key?: string
  readonly data?: unknown
}

export interface ToolEntry extends EntryOf<'tool'> {
  /** What the model was given. */
  readonly words: ToolResultContent
  /** What the tool, or whoever denied the call, had for a screen. */
  readonly data?: unknown
  readonly callId: string
  readonly tool: string
  readonly input: unknown
  /** False when it failed, was denied, or was stopped. */
  readonly ok: boolean
  /** Somebody stopped it. `words` has what is known about how far it got. */
  readonly stopped?: true
}

/** One thing that happened in a session. It never changes. */
export type Entry =
  | EntryOf<'said'> & Spoken & {
      /** A round begins with these words, see {@link ToolContext.round}. */
      readonly opens?: true
    }
  | EntryOf<'note'> & Spoken
  | EntryOf<'answer'> & {
      /** Empty when the model was finished without a word. */
      readonly words: string
      /** The round was not over with it. Without this and `cut`, it was the last of its round. */
      readonly midway?: true
      /** Somebody stopped it here, in the middle. The model does not know of it. */
      readonly cut?: 'stopped'
    }
  | ToolEntry
  /** Told to the model, but not by a person: what `onTurn` had to say, or that it is to go on after a `halt`. */
  | EntryOf<'nudge'> & { readonly words: string; readonly data?: unknown }
  /** Stopped by the program, and why, see `onTurn`. */
  | EntryOf<'halt'> & { readonly words: string; readonly data?: unknown }
  /**
   * The conversation had become too long, so from here on the model is told this
   * instead of the oldest part of it. The history still has that part. Only with
   * a `contextStrategy` that lets a model write summaries.
   */
  | EntryOf<'summary'> & {
      readonly words: string
      /** How many messages it stands for, apart from the summary before it, which it replaces. */
      readonly replaced: number
    }
  /** Stopped by a person. */
  | EntryOf<'stopped'>
  /** From here on the model knows nothing of what came before, see {@link Session.startOver}. */
  | EntryOf<'fresh'>

export interface HistoryPage {
  /** Oldest first. */
  readonly items: readonly Entry[]
  /** Pass as `before` for the page before this one. Absent when there is none. */
  readonly earlier?: number
}

/**
 * What a session tells its listeners. Whatever has to be stored is stored first
 * and told after, and what is stored together is told in one go: the new entries
 * of the history, then an `answer` or an `error`, and then the `state` if it is
 * another one. It is that state already when the first of them is told, so they
 * never contradict it.
 *
 * To show an answer while it is written, begin with the `text` of the first
 * `state` and add the pieces as they come. That ends in one of two ways: with the
 * `entry` of the answer, which has all of it, or with a `cut`.
 */
export type SessionEvent =
  /** A piece of the answer under way, as it arrives. Summaries and thinking are left out. */
  | { readonly type: 'text'; readonly piece: string }
  /**
   * What had arrived of an answer is void, if anything had: the model is asked
   * again, or not at all. If that is because of an `error`, it comes after this.
   * After a {@link Session.stop} the history keeps what had arrived, and the entry
   * of that comes after this.
   */
  | { readonly type: 'cut'; readonly why: 'said' | 'stopped' | 'retry' | 'failed' | 'closed' }
  /** The history has one more entry, and this is how {@link Session.history} returns it. */
  | { readonly type: 'entry'; readonly entry: Entry }
  /** The round is over. */
  | { readonly type: 'answer'; readonly output: string }
  /** As the tool put it, see {@link ToolContext.progress}. */
  | { readonly type: 'progress'; readonly callId: string; readonly tool: string; readonly text: string }
  | {
      /** What one model call cost, also when it failed, was cancelled, or wrote a summary. */
      readonly type: 'usage'
      /** The name of the session. */
      readonly session: string
      readonly model: string
      readonly tokens: TokenUsage
      /** The provider did not report all of it. */
      readonly estimated: boolean
    }
  | { readonly type: 'state'; readonly state: State }
  | { readonly type: 'error'; readonly error: Error }

/**
 * One conversation. It works by itself, one round after the other: nothing here
 * waits for an answer, which arrives as an event.
 */
export interface Session {
  /**
   * Returns when the words are stored, not when they are answered. Work under way
   * takes them in before its next model call, and an answer that is being waited
   * for is asked for again with them. They also set a session going that was
   * stopped or had failed.
   *
   * With `after` they wait for the work at hand to be done, are not handed back
   * by {@link stop}, and do not set a session going that was stopped or had failed.
   */
  say(words: Words, options?: SayOptions & { readonly after?: boolean }): Promise<void>
  /** Only takes it down. The model sees it with the next words it is asked about. */
  note(words: Words, options?: SayOptions): Promise<void>
  /**
   * Returns once the work at hand has come to rest, with the words the model had
   * not seen when it was called. Tools are told and waited for, but only for a few
   * seconds, and a call that did not finish is never made again. What had arrived
   * of an answer stays in the history, for people and not for the model. It stays
   * stopped, also after a restart, until somebody speaks or {@link goOn} is called.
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
  /**
   * One page of what happened, the newest 100 entries unless told otherwise.
   *
   * To miss nothing, listen first, then ask for the history, and then go by `id`:
   * an entry may come both ways, and is the same in both, but none is left out.
   */
  history(page?: { readonly before?: number; readonly limit?: number }): Promise<HistoryPage>
  /**
   * A listener is told the `state` to begin with: before this returns, or as soon
   * as the session has been read from the store. If that fails, there is only an
   * `error`, and not another one each time somebody tries again. What happened
   * before is not told again, also not after a restart. Errors in a listener are
   * ignored. Returns how to stop listening.
   */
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
  /** `onTurn` said to stop. The message is the reason it gave. */
  | 'SESSION_HALTED'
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
