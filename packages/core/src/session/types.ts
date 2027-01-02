/**
 * @fileoverview What a session looks like to whoever uses it.
 *
 * Experimental: programs get these from `@open-multi-agent/core/next`, and all of it
 * may still change.
 */

import type {
  AgentConfig,
  TokenUsage,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
  ToolResultContent,
  ToolUseContext,
  ZodSchema,
} from '../types.js'
import type { JournalSource } from './recording.js'
import type { Step, StepErrorCode, StepStands } from './steps.js'
import type { Words } from './store.js'

export type { Step, StepStands, Words }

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
  /** Somebody has to agree first. The call is handed in, and the conversation goes on, see {@link Ask}. */
  | {
      readonly action: 'suspend'
      /** Why somebody is asked: for them, and for the model. */
      readonly reason?: string
      /**
       * What somebody is shown, and word for word what the tool's `carryOut` does
       * once they agree. Left out, it is the input. Plain JSON data.
       */
      readonly plan?: Plan
      /** For a screen: kept with the ask, and as the `data` of the call in the history. Plain JSON data. */
      readonly data?: unknown
    }

/**
 * What a tool is told about the work it is for, which is all the same again after
 * a restart, and how it says how far it is.
 */
export interface ToolContext extends ToolUseContext {
  /** The name of the session. */
  readonly session: string
  /** The step that it is for, in a list of steps. Its round is the one that the list was handed in with. */
  readonly step?: string
  /**
   * The entry of the history this round began with. A round goes from the first
   * words to their answer. Words put in on the way do not begin another, but the
   * first ones after a stop or a failure do.
   */
  readonly round: number
  /**
   * This one call, and no other. Unlike `toolCallId`, which comes from the
   * provider, it is never given twice. A call that waits for somebody keeps it, so
   * it is the id of the ask as well.
   */
  readonly callId: string
  /**
   * Tells whoever watches how far it is, in a few words. They are not stored, and
   * nobody hears them once the tool has returned or has been told to stop.
   */
  readonly progress: (text: string) => void
  /**
   * Starts another session in the background, see {@link Session.start}. Unless it
   * is given an `id`, that is the `callId`. So a call that is made again after a
   * crash starts nothing twice, and a tool that does nothing else is `repeatable`.
   * One that tells the same session two things has to give the second an `id`.
   *
   * The tool can also wait for what it has that session {@link Session.do}. This is
   * given up when the call is told to stop. Without an `id` it has the `callId`, the
   * next one `callId/2`, and so on. So when the call is made again, it waits for the
   * same piece of work, or gets what has come of it, even if that is that somebody
   * has stopped it. But only a tool that is `repeatable` is called again. So what this
   * returns belongs to the call, and is not the object that `openSession()` returns
   * for the same session.
   */
  readonly start: Session['start']
}

export interface Tool<I = Record<string, unknown>> extends Omit<ToolDefinition<I, unknown>, 'execute' | 'consequential'> {
  execute(input: I, context: ToolContext): Promise<ToolResult<unknown>>
  /**
   * `false` when a call changes nothing, such as one that only reads. Then nobody
   * has to agree to it, and it is made again when a crash cuts it off. Left out is
   * not the same as `false`: nobody knows what the tool does, so unless the agent
   * has an `onToolCall` that decides, somebody has to agree to each call.
   */
  readonly consequential?: boolean
  /**
   * Making a call twice does no harm, so one that a crash cut off is made again.
   * That goes without saying for a tool that has `consequential: false`. Any other
   * is not made again, and the session says that it does not know how far it got.
   */
  readonly repeatable?: boolean
  /**
   * Does exactly what somebody agreed to. Without it a plan can only be the input,
   * and that is what `execute` is given then.
   */
  carryOut?(plan: Plan, context: ToolContext): Promise<ToolResult<unknown>>
  /**
   * After a crash: finds out what became of a call, and changes nothing. It is given
   * what `execute` or `carryOut` was given, and the same `callId`. When it fails, it
   * could not tell.
   */
  lookBack?(given: Plan, context: ToolContext): Promise<LookedBack>
}

export type LookedBack =
  | { readonly done: true; readonly result: ToolResult<unknown> }
  /** Then it is done now. */
  | { readonly done: false }
  /** It cannot tell. */
  | undefined

/**
 * Fields of an agent that mean nothing in a session, or something else than they
 * say. They are refused, because ignoring them would go unnoticed.
 */
export const REFUSED_AGENT_FIELDS = {
  backend: 'an external agent takes one text at a time, not a conversation',
  history: 'a session keeps its own history',
  beforeRun: 'a session has no run to wrap',
  afterRun: 'a session has no run to wrap',
  timeoutMs: 'a session has no end to time; use callTimeoutMs for one model call',
  loopDetection: 'sessions do not watch for loops yet',
  maxTokenBudget: 'the budget belongs to the session; pass it in the options of openSession()',
} as const satisfies Partial<Record<keyof AgentConfig, string>>

export interface SessionToolCall extends ToolCallContext {
  /** The name of the session: one that runs in the background may use the agent of the one that started it. */
  readonly session: string
}

/**
 * An agent as a session takes it. `maxTurns` counts per round, and there is no limit
 * without it. An answer that does not fit `outputSchema` is given once more, and
 * then the session fails. Only the one that is handed over has to fit, and not
 * those before something is done that they wait for.
 */
export type SessionAgent =
  Omit<AgentConfig, 'onToolCall' | 'customTools' | 'outputSchema' | keyof typeof REFUSED_AGENT_FIELDS> & {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly customTools?: readonly Tool<any>[]
    /** Of what it makes of an answer, nobody knows the type unless the type of the agent says so. */
    readonly outputSchema?: ZodSchema<unknown>
    /** Sends the requests to the provider. An address that `egressPolicy` denies never reaches it. */
    readonly fetch?: typeof globalThis.fetch
    /**
     * Asked before each call. Without it, somebody has to agree to each call of a
     * tool that does not say `consequential: false`. It is asked about the same call
     * again when the program dies before the answer is stored.
     */
    readonly onToolCall?: (call: SessionToolCall) => Decision | Promise<Decision>
  }

/** An agent whose answers come to a `T`, if its `outputSchema` says so. */
export type AgentFor<T> = SessionAgent & { readonly outputSchema?: ZodSchema<T> }

/**
 * An agent that does steps, each in a conversation of its own. It can be one that is
 * a program of its own, too. Without `maxTurns` there is no limit to how long it gets,
 * and nobody sees whether another program still does something, so that has `timeoutMs`.
 */
export type TeamAgent = SessionAgent & Pick<AgentConfig, 'backend' | 'timeoutMs'>

// ---------------------------------------------------------------------------
// Asks
// ---------------------------------------------------------------------------

/** Plain JSON data. */
export type Plan = Readonly<Record<string, unknown>>

/** Something that is done once somebody agrees to it, at any later time. */
export interface Ask {
  /** The `callId` of the call that handed it in, and of the one that does it. */
  readonly id: string
  /** The name of the session. */
  readonly session: string
  /** The step that waits for it, if it is for one. */
  readonly step?: string
  readonly tool: string
  /** What somebody agrees to, and word for word what is done then. */
  readonly plan: Plan
  /** Why somebody is asked. */
  readonly reason?: string
  /** The program's own, returned as it came. */
  readonly data?: unknown
  /** When it was handed in, in milliseconds since the epoch. */
  readonly at: number
  readonly state: AskState
  /** One for each answer that counted, in their order. */
  readonly answers: readonly Answer[]
  /** What came of it, or what is known of that. */
  readonly result?: AskResult
}

export type AskState =
  /** For somebody to answer. */
  | 'waiting'
  /** Somebody agreed. */
  | 'doing'
  | 'done'
  | 'failed'
  | 'refused'
  /** Withdrawn, or stopped while it was being done. */
  | 'cancelled'
  /**
   * The program died while it was being done, and somebody has to find out how far
   * it got. They can agree once more, or say that it was done.
   */
  | 'unsure'

export interface AskPage {
  /** Newest first. */
  readonly items: readonly Ask[]
  /** Pass as `before` for the page before this one. Absent when there is none. */
  readonly earlier?: string
}

export interface AskResult {
  readonly at: number
  readonly words: ToolResultContent
  /** What the tool had for a screen, if that was something else. */
  readonly data?: unknown
}

export interface Answer extends AnswerOptions {
  readonly kind: 'approved' | 'rejected' | 'cancelled' | 'already done'
  /** When it was stored, in milliseconds since the epoch. */
  readonly at: number
}

export interface AnswerOptions {
  /** When it is left out, the answer does not have it either. */
  readonly by?: Who
  /** A few words, which the model is told. */
  readonly note?: string
}

/** Somebody who answers. Who that is, is for the caller to know. */
export interface Who {
  readonly id: string
  readonly name?: string
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionOptions {
  /**
   * Tokens, input and output, that the session and all that it has started may use
   * in their whole life. Checked before each model call, so several that are under
   * way at the same moment can go beyond it. It is stored: left out, it stays what
   * it was. `Infinity` lifts it. What has failed for want of it goes on by itself once
   * it is raised.
   */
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
  /**
   * Keeps what the model was told and what was done, for `verifyRun()` to check. A
   * journal holds one session, from its first words on and however often it is
   * opened. A function is asked for the journal of each session, by its full name.
   * What cannot be written is told as `unrecorded`, and the session goes on. Opening
   * a session that is open already does not change its journal.
   */
  readonly journal?: JournalSource
}

/** An answer of the model, when the tools it wanted are done. */
export interface Turn {
  /** The name of the session: one that runs in the background may use the `onTurn` of the one that started it. */
  readonly session: string
  /**
   * How many there were, this one included, since somebody last spoke. Notes, what
   * this function had to say, what background sessions report, and what came of an ask
   * in the middle of a round do not count as speaking. It goes on counting after a
   * restart, a stop, or a failure, but not after this function said to stop.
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

/** What a session in the background is opened with. */
export interface BackgroundOptions<T = unknown> {
  /**
   * Left out, it is whatever agent the session has that starts it, or the one whose
   * step it is for, but without the `outputSchema`, which is for the answers of that.
   */
  readonly agent?: AgentFor<T> | (() => AgentFor<T>)
  /** Left out, it is the one of the session that starts it. */
  readonly onTurn?: SessionOptions['onTurn']
}

export interface StartOptions<T = unknown> extends SayOptions, BackgroundOptions<T> {}

export interface DoOptions {
  /**
   * The same id again is the same piece of work. When it is done, what came of it is
   * returned again, also after a restart. When it is under way, this waits along.
   * When the session had come to rest before that, it goes on, but not when that was
   * because the program kept dying: every program that is started again may hand it in.
   */
  readonly id?: string
  /** See {@link SayOptions.data}. */
  readonly data?: unknown
  /**
   * It is not wanted any more. The model and its tools are told to stop, and so are the
   * sessions it has sent out for this. What was handed in for it and waits for a person
   * is withdrawn, but what a person has agreed to is still done, and waited for. All of
   * that is stored before anybody is told, so it holds even when the program ends in the
   * middle of it.
   *
   * The session goes on with what else there is to do, such as other work or what somebody
   * has said in the meantime, and is stopped when there is nothing. While somebody else
   * waits for the same piece of work, nothing happens to it. To go on with it at a later
   * time, close the session instead.
   */
  readonly abortSignal?: AbortSignal
}

/** Who does the steps of a list. */
export interface Team {
  readonly agents: readonly TeamAgent[]
  /**
   * How many steps are done at the same time: 5 unless this says otherwise. One that
   * waits for a person, or for what a person has agreed to, does not count.
   */
  readonly maxAtOnce?: number
  /**
   * Who listens, says who does what, and answers in the end. It is given two tools for
   * that, `start_steps` and `check_steps`, so it must not have any of these names. To
   * see a plan before anything of it is done, suspend `start_steps` in its `onToolCall`.
   *
   * Without it one is made that asks the model of the first agent that is not a program
   * of its own, in the same way and under the same `egressPolicy`. What the others have
   * made is sent there. When there is none either, nobody listens, and the team only
   * does the lists that it is given.
   */
  readonly lead?: SessionAgent
}

/** What came of a list of steps. */
export interface ListResult extends Omit<Result, 'structured'> {
  /**
   * The results of those steps that no other comes after, in the order of the list,
   * with an empty line in between. When it is not `ok`, it has those that are done.
   */
  readonly output: string
  /** How each step stands, in the order they were given. */
  readonly steps: readonly StepStands[]
}

/** What came of a piece of work. */
export interface Result<T = unknown> {
  readonly ok: boolean
  /**
   * What the model said in the end. When it is not `ok`, it is that only if it did
   * not fit the `outputSchema`, or was said to be the last by `onTurn`, and empty
   * otherwise.
   */
  readonly output: string
  /**
   * What the agent's `outputSchema` made of it. Without a name the session returns it
   * as it is. With a name it is what JSON can hold, and the work is not done when that
   * is not all of it.
   */
  readonly structured?: T
  /** Used from the moment it was handed in, by this session and all it has sent out. */
  readonly tokens: TokenUsage
  /** Why it is not done. Always there then. */
  readonly error?: Error
  /** It was done before this call, and when, in milliseconds since the epoch. Nothing was done now. */
  readonly doneBefore?: number
}

/** Words the model has not seen yet. */
export interface Said extends FromBackground {
  readonly id?: string
  readonly words: Words
  readonly data?: unknown
}

/** Absent from what a person said. */
interface FromBackground {
  /** The name of a session that this one has started, and that says this. */
  readonly from?: string
  /** With `from` or `steps`: whether it has done what it was to do. Absent while it waits for somebody to agree to something. */
  readonly ok?: boolean
}

/** A tool call that the model wants and that has no result yet. It may not have begun. */
export interface PendingCall {
  /** The step that it is for, if it is for one. */
  readonly step?: string
  readonly callId: string
  readonly tool: string
  readonly input: unknown
  /** The ask that it waits for. That can be the one of another step that has asked for the very same before. */
  readonly askId?: string
}

export interface State {
  readonly doing:
    /** There is work, and it goes on by itself. */
    | 'working'
    /** Somebody stopped it. Tools may still need a moment to come to rest. */
    | 'stopped'
    /** It could not go on, see `error`. */
    | 'failed'
    /** There is nothing to do until somebody answers an ask. */
    | 'waiting'
    | 'idle'
  /** What has arrived of an answer that is not in the history yet. Absent when nothing has. */
  readonly text?: string
  /**
   * Those that are there when it has failed did not get done. After a stop they
   * are there until they have come to rest.
   */
  readonly calls: readonly PendingCall[]
  /** The list of steps it works on, or the last one it did. Absent when it has never had one, or was started over since. */
  readonly steps?: readonly StepStands[]
  readonly unread: readonly Said[]
  /** Used by this session in its whole life, also by calls that failed or were cancelled. */
  readonly spent: TokenUsage
  /** The same together with all that it has started, and all that those have. */
  readonly spentInAll: TokenUsage
  readonly error?: Error
  /** When the next try is, in milliseconds since the epoch. Only while waiting for it. */
  readonly retryAt?: number
}

interface EntryOf<Kind extends string> {
  /** Its number for good. Later entries have higher ones, and none is used twice. */
  readonly id: number
  /** The step of a list that it belongs to, if it belongs to one. */
  readonly step?: string
  /** Milliseconds since the epoch. Words have the time they were said, not seen. */
  readonly at: number
  readonly kind: Kind
}

/** Absent from what is not about a list of steps. */
interface OfList {
  /** The list that it is about, which is the `callId` of the call that began it if that was the lead. */
  readonly steps?: string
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
  /** It was not made but handed in, as the ask of this id. */
  readonly askId?: string
  /** The program died while it was being done, and nobody knows how far it got. */
  readonly unsure?: true
}

/** One thing that happened in a session. It never changes, and only an ask goes on from there. */
export type Entry =
  | EntryOf<'said'> & Spoken & {
      /** A round begins with these words, see {@link ToolContext.round}. */
      readonly opens?: true
    }
  | EntryOf<'note'> & Spoken & OfList
  | EntryOf<'answer'> & {
      /** Empty when the model was finished without a word. */
      readonly words: string
      /** The round was not over with it. Without this and `cut`, it was the last of its round, or with a `step`, what came of that. */
      readonly midway?: true
      /** Somebody stopped it here, in the middle. The model does not know of it. */
      readonly cut?: 'stopped'
    }
  | ToolEntry
  /**
   * Told to the model, but not by a person: what `onTurn` had to say, what is wrong
   * with an answer that has to fit a schema, or that it is to go on, after a `halt` or
   * because nothing it waits for is open any more. A round can begin with the last.
   */
  | EntryOf<'nudge'> & { readonly words: string; readonly data?: unknown; readonly opens?: true }
  /** Stopped by the program, and why, see `onTurn`. */
  | EntryOf<'halt'> & { readonly words: string; readonly data?: unknown }
  /** Somebody was asked. This is how the ask stands by now. Whoever has an `onAsk` hears when that changes. */
  | EntryOf<'ask'> & { readonly ask: Ask }
  /**
   * Told to the model, but not by a person. A round can begin with it. What came of an
   * ask also comes in the middle of the round that it was handed in for.
   */
  | EntryOf<'report'> & FromBackground & OfList & {
      /**
       * What came of an ask, or with `steps`, of a list of steps. With `from`, the last
       * answer of that session, or why it has none, or with an `askId`, what it waits
       * for somebody to agree to. The model is told whose words these are.
       */
      readonly words: string
      /** The ask this is about. */
      readonly askId?: string
      readonly opens?: true
    }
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
  /**
   * A list of steps was handed in. With `again` it is the one from before, and something
   * in it has been changed. With a `callId` it was the lead that did it, by that call.
   */
  | EntryOf<'steps'> & { readonly steps: readonly Step[]; readonly key?: string; readonly callId?: string; readonly again?: true }
  /**
   * A step has failed, and is not tried again by itself. Those that come after it are not
   * begun then. When somebody has the list go on, there can be more of these for the same
   * step, or an `answer`.
   */
  | EntryOf<'failed'> & {
      /** Why. */
      readonly words: string
      readonly code: StepErrorCode
      /** What its agent had come to, when others did not accept that. */
      readonly output?: string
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
 * of the history, then each `step` that is not what it was, then an `answer` or an
 * `error`, and then the `state` if it is another one. It is that state already when
 * the first of them is told, so they never contradict it.
 *
 * To show an answer while it is written, begin with the `text` of the first
 * `state` and add the pieces as they come. That ends in one of two ways: with the
 * `entry` of the answer, which has all of it, or with a `cut`. An `entry` that has a
 * `step` is not about it, because what steps say is only told when they are done.
 */
export type SessionEvent =
  /** A piece of the answer under way, as it arrives. Summaries and thinking are left out. */
  | { readonly type: 'text'; readonly piece: string }
  /**
   * What had arrived of an answer is void, if anything had: the model is asked
   * again, or not at all. If that is because of an `error`, it comes after this.
   * After a {@link Session.stop} the history keeps what had arrived, and the entry
   * of that comes after this. Whoever began to listen in between only gets the entry.
   */
  | { readonly type: 'cut'; readonly why: 'said' | 'stopped' | 'retry' | 'failed' | 'closed' }
  /** The history has one more entry, and this is how {@link Session.history} returns it. */
  | { readonly type: 'entry'; readonly entry: Entry }
  /** The round is over, or all steps of a list are done. */
  | { readonly type: 'answer'; readonly output: string }
  /** A step of a list is new, has come to another state or has another title, or begins or ends to wait before it is tried again. */
  | { readonly type: 'step'; readonly step: StepStands }
  /** As the tool put it, see {@link ToolContext.progress}. */
  | { readonly type: 'progress'; readonly step?: string; readonly callId: string; readonly tool: string; readonly text: string }
  | {
      /** What one model call cost, also when it failed, was cancelled, or wrote a summary. */
      readonly type: 'usage'
      /** The name of the session. */
      readonly session: string
      /** The step that it was for, if it was for one. */
      readonly step?: string
      readonly model: string
      readonly tokens: TokenUsage
      /** The provider did not report all of it. */
      readonly estimated: boolean
    }
  | { readonly type: 'state'; readonly state: State }
  /**
   * It could not go on, and has failed. Only a session that is stopped stays so,
   * when this is about something that somebody agreed to. And when it is about steps
   * while their lead is still at something, the `state` has it once that is over.
   */
  | { readonly type: 'error'; readonly error: Error }
  /** Something is missing in the `journal`. The session is not affected. */
  | { readonly type: 'unrecorded'; readonly error: Error }

/**
 * One conversation. It works by itself, one round after the other. Nothing here but
 * {@link do} waits for an answer, which arrives as an event.
 */
export interface Session<T = unknown> {
  /**
   * Of a session in the background, it begins with the name of the one that started
   * it, as in `main/prices`. One that was opened without a name has a random one.
   */
  readonly name: string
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
   * Hand in a piece of work, and wait until it is done. That is when the model has
   * answered, what it has handed in for this is settled, whom it has sent out for this
   * is finished, and it has heard of all that. What was open before does not count.
   *
   * One is done after the other, each in rounds of its own, and waits until nothing
   * else is at hand. But one that only waits for somebody does not hold up the next.
   * When somebody says something in the meantime, the answer after that is the one. A
   * tool or an `onTurn` that hands work to the very session that has called it waits
   * for ever, because that is at hand.
   *
   * Like words it sets a session going that was stopped or had failed. It returns as
   * well when it is not done, and says why: somebody stopped the session or started
   * it over, or it has failed. One that the model knows of can then go on with
   * {@link goOn}, or when it is handed in again with the same id. Once somebody has
   * said something else instead, it does not go on any more, and its id begins anew.
   * It only throws when the words or the id are wrong, or the session is closed.
   */
  do(words: Words, options?: DoOptions): Promise<Result<T>>
  /**
   * Returns once the work at hand has come to rest, with the words the model had
   * not seen when it was called. Tools are told and waited for, but only for a few
   * seconds, and a call that did not finish is never made again. What had arrived
   * of an answer stays in the history, for people and not for the model. It stays
   * stopped, also after a restart, until somebody speaks or {@link goOn} is called.
   *
   * Asks are not touched, not even what somebody has agreed to and is being done:
   * `cancel()` is for that. They can be answered as before, and the model is told
   * what came of them once the session goes on.
   */
  stop(): Promise<readonly Said[]>
  /** Go on after a stop or a failure. */
  goOn(): Promise<void>
  /**
   * The model starts from nothing. What was said so far stays in the history, and
   * words it has not seen yet are the first ones it sees.
   */
  startOver(): Promise<void>
  /**
   * Have another session do something in the background, and go on meanwhile. It is
   * a session like any other, which can be talked to and stopped by itself, and only
   * its own listeners hear what it does. Returns when the words are stored. Starting
   * the same name again says more to the same one, which hears that at once, but not
   * while it is at something for another piece of work, see {@link do}.
   *
   * Whenever it comes to an end, be it an answer or a failure, that is reported
   * here as soon as the work at hand is done, and sets a session going that has
   * nothing to do. Not when somebody stops it. It goes on after a restart once it is
   * opened again under its full name, and also when this one is stopped or starts over.
   *
   * Without words it is only opened, to {@link do} something. What comes of that is for
   * whoever waits for it, and is not reported here.
   */
  start<T = unknown>(name: string, words: Words, options?: StartOptions<T>): Promise<Session<T>>
  start<T = unknown>(name: string, options?: BackgroundOptions<T>): Promise<Session<T>>
  state(): Promise<State>
  /**
   * One page of what happened, the newest 100 entries unless told otherwise.
   *
   * To miss nothing, listen first, then ask for the history, and then go by `id`:
   * an entry may come both ways, and is the same in both, but none is left out.
   */
  history(page?: { readonly before?: number; readonly limit?: number }): Promise<HistoryPage>
  /**
   * Put only this one down, as `OpenMultiAgent.close()` does with all of them,
   * and let go of the memory it takes. It is not stopped: what is left goes on when
   * it is opened again under its name, and if that is before this has returned, as
   * soon as it is down. Sessions in the background go on by themselves, and what
   * they report is there when it is opened again. If it is one of those itself, work
   * that waits for it waits until then. Whatever is asked of this object from now on
   * fails.
   */
  close(): Promise<void>
  /**
   * A listener is told the `state` to begin with: before this returns, or as soon
   * as the session has been read from the store. If that fails, there is only an
   * `error`, and not another one each time somebody tries again. What happened
   * before is not told again, also not after a restart. Errors in a listener are
   * ignored. Returns how to stop listening.
   */
  on(listener: (event: SessionEvent) => void): () => void
}

/**
 * A conversation with the lead of a team, see {@link Team.lead}. It answers by itself,
 * or divides the work into steps, which go on while it can be talked to. When all of
 * them are over it is told what came of them, and answers, or starts more. What is
 * handed in with `do()` is done after that, and not before.
 *
 * `stop()` stops the steps as well. Words after that only set the lead going, which is
 * told where the steps stand, and so does any other piece of work, also one that is
 * handed in again. The lead can go on with them, or start others in their place, and
 * {@link Session.goOn} sets both going. It cannot stop or change steps that are under
 * way. When it has failed itself, they go on.
 *
 * As long as the steps for a piece of work are not over, that is still at hand, even
 * when somebody has said something else since. So its id waits for it, or goes on with
 * steps that stand still, and does not say its words again. But it says at once that it
 * is not done when one of the steps kept taking the program down. Only {@link Session.goOn}
 * or the lead sets those going.
 *
 * The session also does lists of steps that the program has written down. The lead is not
 * woken when they are over, but knows of it when somebody speaks. When nobody leads the
 * team, `say()`, `note()`, and `do()` with words fail, and store nothing.
 */
export interface TeamSession extends Session {
  do(words: Words, options?: DoOptions): Promise<Result>
  /**
   * Do a list of steps, or go on with one. It returns when all of them are done, or
   * when that has come to an end before, such as because one has failed. Then the
   * same list again goes on with it: what was done stays done, and what failed is
   * done from the start, together with what comes after it.
   *
   * There is one list at a time. With an `id` it is the same list whenever the `id` is
   * the same. If it had come to rest, what is different in it counts for steps that are
   * still to be begun, and a new title for any of them. If it is under way or done, that
   * makes no difference. Without an `id` it is the same when its steps are, apart from
   * their titles and retries. When all of them are done already, nothing is done again,
   * and the result says when that was. When a step kept taking the program down, handing
   * the list in again does not set it going. But what was changed in it is kept for
   * {@link goOn}.
   *
   * @throws StepListError when something is wrong with the list, or it is none to go
   *   on with. Nothing has been stored or done then.
   */
  do(steps: readonly Step[], options?: Omit<DoOptions, 'data'>): Promise<ListResult>
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type SessionErrorCode =
  /**
   * The program died several times in a row while it worked on the same step. It only
   * goes on with `goOn()`, or when something new is said. Saying or handing in the
   * same again, by its id, is not enough.
   */
  | 'SESSION_KEEPS_CRASHING'
  /** The agent's `maxTurns` was reached without an answer. */
  | 'SESSION_MAX_TURNS'
  /** `onTurn` said to stop, and the message is the reason it gave. Or it let the model answer one last time. */
  | 'SESSION_HALTED'
  /** A piece of work is not done, because somebody stopped the session. */
  | 'SESSION_STOPPED'
  /** The same, because somebody started it over. */
  | 'SESSION_STARTED_OVER'
  /** A piece of work was handed in with an id that words of `say()` or `note()` have already. */
  | 'SESSION_ID_TAKEN'
  /** Not all steps of a list are done. The message has the reason of each that failed. */
  | 'SESSION_STEPS_FAILED'
  /** Something was said in the session of a team that nobody leads. */
  | 'SESSION_NOBODY_LISTENS'
  /** The agent cannot be used in a session, see the message. */
  | 'SESSION_AGENT_UNSUPPORTED'
  /** An answer to an ask that there never was. */
  | 'SESSION_ASK_UNKNOWN'
  /** An answer to an ask of a session that has to be opened first, because its agent has the tool. */
  | 'SESSION_NOT_OPEN'
  /** A yes to something that the tool would no longer do the way it was handed in. It goes on waiting. */
  | 'SESSION_ASK_STALE'
  /** There is a session of this name already, and it was not started by the one that wants to start it now. */
  | 'SESSION_NAME_TAKEN'
  /** Too many sessions have started one another. */
  | 'SESSION_TOO_DEEP'
  /** Used after `close()`. */
  | 'SESSION_CLOSED'
  /** The `journal` it was opened with is the one of another session that is open. */
  | 'SESSION_JOURNAL_TAKEN'

export class SessionError extends Error {
  constructor(readonly code: SessionErrorCode, message: string) {
    super(message)
    this.name = 'SessionError'
  }
}
