/**
 * @fileoverview What a session keeps, and the seam it is kept behind.
 *
 * Internal: nothing here is exported from the package, so this may change. What a
 * file has in it may not, other than with a new format, see `sqlite-format.ts`.
 *
 * Two implementations run the same contract suite: {@link MemorySessionStore}
 * for sessions that end with the process, and {@link SqliteSessionStore} for
 * those that have to outlive it. Every method returns a promise, although
 * neither of the two needs one, so that a database shared by several servers
 * can stand behind the same interface.
 */

import type {
  ContentBlock,
  InFlightTaskCheckpoint,
  LLMMessage,
  StructuredTraceError,
  TokenUsage,
  ToolCallRecord,
  ToolResultContent,
} from '../types.js'
import type { Act } from './acts.js'
import type { StepCall, StoredStep } from './steps.js'
import type { Answer, Ask, AskResult, AskState } from './types.js'
import type { Job, Work } from './work.js'

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type SessionStoreErrorCode =
  /** Something has the file open already: another program, or this one. */
  | 'SESSION_STORE_IN_USE'
  /** The file is not SQLite, or is SQLite but belongs to something else. */
  | 'SESSION_STORE_NOT_A_STORE'
  /** A newer version of this package wrote the file. */
  | 'SESSION_STORE_TOO_NEW'
  /** This version of Node has no `node:sqlite`. */
  | 'SESSION_STORE_UNSUPPORTED'
  /** No room left. */
  | 'SESSION_STORE_FULL'
  /** The path cannot be opened or written: permissions, or no such place. */
  | 'SESSION_STORE_NO_ACCESS'
  /** The file is damaged. */
  | 'SESSION_STORE_CORRUPT'
  /** The disk failed in some other way. */
  | 'SESSION_STORE_IO'
  /** What was asked for makes no sense, or cannot be stored as it is. */
  | 'SESSION_STORE_INVALID'
  /** The store has been closed. */
  | 'SESSION_STORE_CLOSED'

/** Every failure of a session store. A commit that throws one has written nothing. */
export class SessionStoreError extends Error {
  constructor(readonly code: SessionStoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SessionStoreError'
  }
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/** Words, or words with pictures. */
export type Words = string | readonly ContentBlock[]

export type EntryKind =
  | 'said' | 'note' | 'answer' | 'tool' | 'nudge' | 'halt' | 'ask' | 'report' | 'summary' | 'fresh' | 'stopped' | 'steps' | 'failed'

/** One thing that happened, before it has a number. */
export interface NewEntry {
  readonly kind: EntryKind
  /** Milliseconds since the epoch. Left out, it is the moment of the commit. */
  readonly at?: number
  /** The step of a list of steps this belongs to, by its id. Absent when it belongs to none. */
  readonly step?: string
  /** The caller's own id for it, see {@link SessionChange.claim}. */
  readonly key?: string
  /** What was said. For a tool, what the model was given back. */
  readonly words?: Words | ToolResultContent
  /** The caller's own, returned as it came. For a tool, what is meant for a screen. */
  readonly data?: unknown
  /** What the engine notes down about it, such as the tool and its input. */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** An entry of the history. It is never changed or removed. */
export interface StoredEntry extends NewEntry {
  /** Its number for good. Later entries have higher ones, and none is used twice. */
  readonly id: number
  readonly at: number
}

export interface EntryPage {
  /** Newest first. */
  readonly items: readonly StoredEntry[]
  /** Pass as `before` for the next page back. Absent when there is none. */
  readonly earlier?: number
}

/** Something the model has not seen yet. */
export interface NewQueued extends NewEntry {
  /** Wait until the work at hand is done. */
  readonly after?: boolean
}

export interface StoredQueued extends NewQueued {
  /** Numbered like entries, but apart from them. */
  readonly id: number
  readonly at: number
  readonly after: boolean
}

// ---------------------------------------------------------------------------
// Asks
// ---------------------------------------------------------------------------

/** An ask, with what it takes to do it. */
export interface StoredAsk extends Ask {
  /** In a step: the name of the agent that has the tool. */
  readonly agent?: string
  /** The round of the call that handed it in, see `ToolContext.round`. */
  readonly round: number
  /** The program made the plan. Otherwise it is the input of the call. */
  readonly own: boolean
}

/** One that is handed in, and waits for somebody. */
export type NewAsk = Omit<StoredAsk, 'session' | 'state' | 'answers' | 'result'>

/** What happens to one that is open. What is asked never changes. */
export interface AskChange {
  readonly id: string
  readonly state: AskState
  /** One more. Those before it stay. */
  readonly answer?: Answer
  readonly result?: AskResult
}

export interface StoredAskPage {
  /** Newest first. */
  readonly items: readonly StoredAsk[]
  /** Pass as `before` for the next page back. Absent when there is none. */
  readonly earlier?: number
}

// ---------------------------------------------------------------------------
// Lists of steps
// ---------------------------------------------------------------------------

/** The list of steps that a session works on, or the last one it did, apart from the steps. */
export interface ListRecord {
  /** The id it was handed in with, or else one of ours. */
  readonly id: string
  /** That is the caller's id, see {@link SessionChange.claim}. */
  readonly named?: boolean
  readonly state:
    /** It goes on by itself. */
    | 'working'
    /** Somebody stopped it, which is apart from the session being stopped. */
    | 'stopped'
    /** It came to an end before all of its steps were done, see `error`. */
    | 'failed'
    /** The same, because of its steps, and the lead has been told. So nobody else has to see to that. */
    | 'ended'
    | 'done'
  /** The lead has handed it in, or has gone on with it, and is told when it is over. */
  readonly forLead?: boolean
  /** What steps of the lists before it had sent out that may still report. The lead is not woken by that. */
  readonly jobsBefore?: readonly Job[]
  /** What the session and all it had sent out had used when it was handed in. */
  readonly before: TokenUsage
  /** What was used for it. Only when it is `done`. */
  readonly tokens?: TokenUsage
  readonly doneAt?: number
  readonly error?: StructuredTraceError
  /** What its tools have others do. */
  readonly jobs?: readonly Job[]
  /** Somebody has changed what its steps say since it came to rest, which the history has once it goes on. */
  readonly edited?: boolean
}

/** A step of that list, without the conversations it has had. */
export interface StepRecord {
  readonly step: StoredStep
  /** How many times in a row the process died while it worked on this step. */
  readonly crashes?: number
  /** Calls of its agents that have no result, as far as its progress says. */
  readonly calls?: readonly PendingStepCall[]
  /**
   * An agent that begins this step from the start has to be told what was done for it
   * before, because some of that must not be done twice. The history has all of it.
   */
  readonly did?: boolean
  /** See `LoopState.lost`. */
  readonly lost?: readonly string[]
}

export interface PendingStepCall extends Omit<StepCall, 'step' | 'result'> {
  /** The ask that it was handed in as, or one from before that asks for the very same. */
  readonly askId?: string
  /** It was told to stop, and is not to be made again. */
  readonly stopping?: boolean
  /** What it is given when it is gone through again, instead of being made. That is in the history already. */
  readonly given?: NonNullable<StepCall['result']>
}

/** One that is read from the store. */
export interface StoredStepRecord extends StepRecord {
  /** One for each run of an agent, and empty when that is over, see `takeApart()`. */
  readonly talks: readonly (readonly LLMMessage[])[]
}

/** What happens to a step. All but its conversations takes the place of what was there. */
export interface StepChange extends StepRecord {
  readonly talks?: readonly (Splice<LLMMessage> & { readonly run: number })[]
}

// ---------------------------------------------------------------------------
// Where a session stands
// ---------------------------------------------------------------------------

/** The part of a session that is overwritten as it goes. */
export interface SessionState {
  /** Somebody stopped it, and it stays so until somebody speaks again. */
  readonly stopped: boolean
  /** The last program to have it open put it down properly. False from the start. */
  readonly closedCleanly: boolean
  /** How many times in a row the process died on the same step. */
  readonly crashes: number
  /** The latest error. `null` in a change clears it. */
  readonly error?: StructuredTraceError | null
  readonly spent: TokenUsage
  /**
   * What it and all that it has started may spend together, in tokens. Absent
   * when there is no limit. `null` in a change lifts it.
   */
  readonly budget?: number | null
  /** Pieces of work that the model knows of and that are not done. */
  readonly work?: readonly Work[]
  /**
   * What sessions that it has started need not do any more. They are told at once. But
   * one that was not open then, or whose program ended before it had stored that, looks
   * here when it is opened.
   */
  readonly calledOff?: readonly Job[]
}

export interface SessionRecord extends SessionState {
  readonly name: string
  /** The session that started this one. */
  readonly parent?: string
  readonly createdAt: number
}

/**
 * Keep the first `from` items and put these after them. At the end of a list
 * that appends; anywhere before it, the rest is replaced.
 */
export interface Splice<T> {
  readonly from: number
  readonly items: readonly T[]
}

/** One entry per message of the context, see {@link InFlightTaskCheckpoint.conversationLineage}. */
export type Lineage = NonNullable<InFlightTaskCheckpoint['conversationLineage']>[number]

/**
 * {@link InFlightTaskCheckpoint} without the arrays that grow with the work.
 * Those are stored item by item, so that one more step writes one more step
 * instead of the whole conversation again. The rest is what a session adds.
 */
export type LoopState = Omit<
  InFlightTaskCheckpoint,
  'conversationMessages' | 'conversationLineage' | 'messages' | 'toolCalls'
> & {
  /** Our own ids for `pendingToolCalls`, by position. */
  readonly callIds?: readonly string[]
  /** The pending calls without a result were told to stop, and are not to be made again. */
  readonly stopping?: boolean
  /** Nobody wants this round any more, so it is over as soon as its calls are. */
  readonly left?: boolean
  /** Digest of the model, prompt, and tools behind the last answer in the context. */
  readonly setup?: string
  /** Tools that were at work when the program died, once for each time, until they return. */
  readonly lost?: readonly string[]
  readonly review?: Review
  /**
   * With the phase `completed`: the answer that ends the round unless the program
   * wants more. The history is to say which of the two it was, and is never
   * changed, so it is kept here until that is known. Absent when the model used
   * up its output before it said anything.
   */
  readonly answer?: NewEntry
}

/** How far the loop has got with asking the program about the answers of the model. */
export interface Review {
  /** Answers since somebody last spoke, or the program halted it. */
  readonly turn: number
  /** The program has not been asked about the last one. */
  readonly due?: boolean
  /** What it wants the model to be told next. */
  readonly say?: Pick<NewEntry, 'data'> & { readonly words: string }
  /** What the model answers next is the last of the round. */
  readonly last?: boolean
  /** An answer did not fit the agent's `outputSchema`, and the model has been told what is wrong with it. That is done once. */
  readonly corrected?: boolean
}

export interface LoopChange {
  readonly state: LoopState
  readonly messages?: Splice<LLMMessage>
  readonly toolCalls?: Splice<ToolCallRecord>
  readonly lineage?: Splice<Lineage>
}

export interface StoredLoop {
  readonly state: LoopState
  readonly messages: readonly LLMMessage[]
  readonly toolCalls: readonly ToolCallRecord[]
  readonly lineage: readonly Lineage[]
}

/** All it takes to go on with a session, read at one moment. */
export interface StoredSession {
  readonly record: SessionRecord
  /** In the order it was put there. */
  readonly queue: readonly StoredQueued[]
  /** The messages the model is shown. They outlive the loop that made them. */
  readonly context: readonly LLMMessage[]
  /** Absent when no work is under way. */
  readonly loop?: StoredLoop
  /** Those that are open: for somebody to answer, or agreed to and not done. In the order they were handed in. */
  readonly asks: readonly StoredAsk[]
  readonly acts: readonly Act[]
  /** Absent when it has never had one, or was started over since. The steps are in the order they were given. */
  readonly list?: ListRecord & { readonly steps: readonly StoredStepRecord[] }
}

/** That an id of the caller's was accepted, and what came of it. */
export interface Receipt {
  readonly session: string
  readonly key: string
  readonly at: number
  /** Absent until there is one. */
  readonly result?: unknown
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** What one commit does to one session. A session nobody has written to is created. */
export interface SessionChange {
  readonly session: string
  /** Only with the change that creates the session. */
  readonly parent?: string
  readonly state?: Partial<SessionState>
  /**
   * An id of the caller's, good for one use in this session. If it was claimed
   * before, the commit does nothing at all and returns the earlier receipt.
   */
  readonly claim?: string
  /** Claimed ids that may be used again, because what they came with was taken back. */
  readonly release?: readonly string[]
  /** What came of earlier claims. */
  readonly results?: readonly { readonly key: string; readonly result: unknown }[]
  /** Numbers to take off the queue. */
  readonly dequeue?: readonly number[]
  readonly enqueue?: readonly NewQueued[]
  readonly entries?: readonly NewEntry[]
  readonly context?: Splice<LLMMessage>
  /** `null` when the work is done: the loop goes, the context stays. */
  readonly loop?: LoopChange | null
  readonly newAsks?: readonly NewAsk[]
  readonly asks?: readonly AskChange[]
  /** Each takes the place of an earlier one with the same id. */
  readonly acts?: readonly Act[]
  /** Ids of acts that are over, and need not be known any more. */
  readonly over?: readonly string[]
  /** Takes the place of the list that was there, whatever became of it. `null`: there is none any more. */
  readonly newList?: { readonly list: ListRecord; readonly steps: readonly StepRecord[] } | null
  /** How the list stands now. */
  readonly list?: ListRecord
  /** Steps of the list that are not what they were. */
  readonly steps?: readonly StepChange[]
  /** See {@link SessionStore.acquire}. */
  readonly lease?: SessionLease
}

export interface CommitOptions {
  /**
   * Return only when this commit, and every one before it, would survive a
   * power cut. Without it a commit survives the death of the process, which
   * costs far less.
   */
  readonly flush?: boolean
}

export type CommitResult =
  | {
      readonly applied: true
      /** The numbers of the new entries, in the order they were given. */
      readonly entries: readonly number[]
      /** The numbers of what was put on the queue, in the order it was given. */
      readonly queued: readonly number[]
    }
  | { readonly applied: false; readonly receipt: Receipt }

/** The right to write to one session, for a store that several programs share. */
export interface SessionLease {
  readonly token: number
  release(): Promise<void>
}

/** Where sessions are kept. */
export interface SessionStore {
  readonly kind: string
  /**
   * Take one session for this program. Only for stores that several programs
   * can have open at once. Both of ours are held whole by whoever opened them,
   * so they do not have it.
   */
  acquire?(session: string): Promise<SessionLease>
  /** All of it is stored, or none of it. The changes may be to several sessions. */
  commit(changes: readonly SessionChange[], options?: CommitOptions): Promise<CommitResult>
  load(session: string): Promise<StoredSession | undefined>
  /**
   * In the order they were created. `asking` leaves those with an open ask, and
   * `unfinished` these and the ones with a loop, with something other than a note on
   * the queue, with a list that is not done, or with work that somebody can still ask
   * for by its id, stopped ones included. `family` leaves the one of that name and all
   * that are related to it by one having started the other.
   */
  sessions(filter?: {
    readonly parent?: string
    readonly unfinished?: boolean
    readonly asking?: boolean
    readonly family?: string
  }): Promise<readonly SessionRecord[]>
  /** One page of the history. 100 entries unless `limit` says otherwise. */
  entries(
    session: string,
    page?: { readonly before?: number; readonly limit?: number },
  ): Promise<EntryPage>
  receipt(session: string, key: string): Promise<Receipt | undefined>
  /** One page of what was asked, by one session or by all. Only open ones without `all`. 100 unless `limit` says otherwise. */
  asks(page?: {
    readonly all?: boolean
    readonly session?: string
    readonly before?: number
    readonly limit?: number
  }): Promise<StoredAskPage>
  ask(id: string): Promise<StoredAsk | undefined>
  /** Let go of it. Closing twice is fine; anything else afterwards is an error. */
  close(): Promise<void>
}
