/**
 * @fileoverview The run journal of a session: one from its first words on, however
 * often it is opened, and each opening is an attempt.
 *
 * The journal and the store of the session are written apart, so after a crash
 * either may be ahead. The store decides how the session goes on, and nothing in it
 * points into the journal. Opening a session instead looks up in the journal where
 * each block of the conversation came from, and enters those it does not have.
 */

import type { RunEvent } from '../journal/events.js'
import { isMessageEvent } from '../journal/events.js'
import { canonicalContentHash, canonicalJsonHash } from '../journal/hash.js'
import {
  JournalRecorder, resolveRunJournal, type ResolvedRunJournal, type RunJournal, type RunJournalConfig,
} from '../journal/journal.js'
import { statusOnly } from '../observability/status.js'
import { copyToolResultContent } from '../tool/result.js'
import type { ApprovalRequest, ContentBlock, LLMMessage, RunStatusCode } from '../types.js'
import type { Outcome } from './asks.js'
import type { StepState, StoredStep } from './steps.js'
import type { StoredAsk } from './store.js'
import { SessionError } from './types.js'

// ---------------------------------------------------------------------------
// Whose journal it is
// ---------------------------------------------------------------------------

/** A journal for one session, or how to get the one for the session of this full name. */
export type JournalSource = RunJournalConfig | ((session: string) => RunJournalConfig | undefined)

/** The sessions that have a journal, for as long as they are open. One that is opened again has another object. */
const holders = new WeakMap<RunJournal, { readonly session: string }>()

/** What is still being written to a journal, which whoever reads it next has to wait for. */
const writing = new WeakMap<RunJournal, Promise<unknown>>()

export interface TakenJournal extends ResolvedRunJournal {
  letGo(): void
}

/** The journal of this session. No other can have it before this one has let it go. */
export function takeJournal(source: JournalSource | undefined, session: string): TakenJournal | undefined {
  const resolved = resolveRunJournal(typeof source === 'function' ? source(session) : source, undefined)
  if (!resolved) return undefined
  const { journal } = resolved
  const holder = { session }
  const before = holders.get(journal) ?? holder
  if (before.session !== session) {
    throw new SessionError('SESSION_JOURNAL_TAKEN', `Session "${before.session}" writes to this journal, and a journal holds only one. `
      + 'Pass a function that returns another journal for each name.')
  }
  holders.set(journal, holder)
  // It may have been opened again before it was down.
  return { ...resolved, letGo: () => { if (holders.get(journal) === holder) holders.delete(journal) } }
}

// ---------------------------------------------------------------------------
// Writing it
// ---------------------------------------------------------------------------

/** Who does something, and for what: the session, or the step of a list. */
export interface Scope {
  readonly taskId: string
  readonly agentName?: string
}

const TASK_STATUS = {
  waiting: undefined,
  working: 'in_progress',
  // For whoever waits for the step nothing has changed.
  asking: undefined,
  done: 'completed',
  failed: 'failed',
  skipped: 'skipped',
} as const satisfies Record<StepState, string | undefined>

export class Recording {
  /** The ids of the asks that are in the journal, and how many decisions about each. */
  readonly #decisions = new Map<string, number>()

  private constructor(
    /** For the runs of the agent loop, which enter by themselves what they do. */
    readonly recorder: JournalRecorder,
    private readonly session: string,
    /** Nothing is written any more. */
    readonly end: () => void,
  ) {}

  /**
   * Go on with the journal of a session. `conversations` is what its models have
   * been told so far, in the session and in the steps it has under way. Without a
   * result nothing can be recorded, and `onError` has been told why.
   */
  static async open(
    { journal, enforceLineage }: ResolvedRunJournal,
    session: string,
    conversations: readonly (readonly LLMMessage[])[],
    onError: (error: unknown) => void,
  ): Promise<Recording | undefined> {
    let events: readonly RunEvent[]
    try {
      await writing.get(journal)
      events = await journal.readFrom(0)
      const other = events.find(({ runId }) => runId !== session)
      if (other) throw new Error(`This is the journal of "${other.runId}", and a journal holds only one session.`)
    } catch (error) {
      // Without the last number, the next ones would be given twice, and spoil what is there.
      onError(error)
      return undefined
    }
    let ended = false
    // Nothing that stays may hold on to the events, which can be very many.
    const last = events.reduce(({ seq, attempt }, event) =>
      ({ seq: Math.max(seq, event.seq), attempt: Math.max(attempt, event.attempt) }), { seq: 0, attempt: 0 })
    const recorder = await JournalRecorder.open({
      journal: {
        append: async (added) => {
          // A tool that did not listen may still report something, when the next one is writing already.
          if (ended) return
          const written = journal.append(added)
          writing.set(journal, written.catch(() => {}))
          await written
        },
        // It has been read, and the recorder only wants its last number.
        readFrom: async () => [],
        close: async () => {},
      },
      runId: session,
      startSeqFloor: last.seq,
      attempt: last.attempt + 1,
      enforceLineage,
      onError,
    })
    const recording = new Recording(recorder, session, () => { ended = true })
    recognize(recorder, events, conversations)
    for (const event of events) {
      if (event.type === 'approval/request') recording.#decisions.set(event.request.id, 0)
      if (event.type !== 'approval/decision') continue
      const { requestId } = event.decision
      recording.#decisions.set(requestId, (recording.#decisions.get(requestId) ?? 0) + 1)
    }
    recorder.emit({ type: 'run/start', mode: 'session' })
    return recording
  }

  /** Returns when all of it is written. */
  async close(code: RunStatusCode): Promise<void> {
    this.recorder.emit({ type: 'run/end', status: statusOnly(code) })
    await this.recorder.flush()
    this.end()
  }

  /**
   * A model is about to be told this. Enter what the journal does not explain: what
   * it has lost, what was there before it, and what was put into the conversation
   * outside of the loop.
   */
  cover(messages: readonly LLMMessage[], scope: Scope): void {
    for (const { role, content } of messages) {
      const unknown = content.filter((block) => this.recorder.lineageFor(block) === null)
      if (unknown.length === 0) continue
      const message = { role, content: unknown }
      const seq = this.recorder.emit(role === 'user'
        ? { type: 'user/message', ...scope, message, origin: 'seed' }
        : { type: 'assistant/message', ...scope, message, origin: 'seed' })
      this.recorder.registerBlocks(unknown, [seq])
    }
  }

  /** From here on the model is told nothing of this. */
  forget(messages: readonly LLMMessage[], scope: Scope): void {
    const seqs = messages.flatMap(({ content }) => content.flatMap((block) => this.recorder.lineageFor(block) ?? []))
    if (seqs.length === 0) return
    this.recorder.emit({
      type: 'context/replace', ...scope, strategy: 'custom', replacements: [], detail: { reason: 'started over' },
      dropped: { sourceEventSeqs: [...new Set(seqs)].sort((a, b) => a - b) },
    })
  }

  /** What somebody agreed to is done, which is a tool call outside of the loop. */
  async carriedOut({ id, tool, plan }: StoredAsk, scope: Scope, act: () => Promise<Outcome>): Promise<Outcome> {
    const call = this.recorder.emit({ type: 'tool/call', ...scope, call: { type: 'tool_use', id, name: tool, input: plan } })
    const outcome = await act()
    this.recorder.emit({
      type: 'tool/result', ...scope, toolCallId: id, sourceEventSeqs: [call],
      result: { type: 'tool_result', tool_use_id: id, content: copyToolResultContent(outcome.words), is_error: !outcome.ok },
    })
    return outcome
  }

  /** An ask as it is by now. Of the answers to it, only a yes and a no have a word in the journal. */
  asked(ask: StoredAsk, scope: Scope): void {
    const request = requestOf(ask, scope, this.session)
    const before = this.#decisions.get(ask.id)
    if (before === undefined) this.recorder.emit({ type: 'approval/request', ...scope, request })
    const decisions = ask.answers.flatMap(({ kind, ...answer }) => kind === 'approved' || kind === 'rejected' ? [{ kind, ...answer }] : [])
    this.#decisions.set(ask.id, decisions.length)
    for (const { kind, at, by, note } of decisions.slice(before)) {
      this.recorder.emit({
        type: 'approval/decision', ...scope,
        decision: {
          version: 1, requestId: ask.id, runId: this.session, scope: request.scope, requestHash: request.requestHash,
          decision: kind, decidedAt: new Date(at).toISOString(),
          reviewer: { id: by?.id ?? '(not given)', ...(by?.name !== undefined ? { displayName: by.name } : {}) },
          ...(note !== undefined ? { reason: note } : {}),
        },
      })
    }
  }

  /** A list of steps begins, or goes on. */
  planned(steps: readonly StoredStep[]): void {
    this.recorder.emit({
      type: 'plan/set', revision: 0, source: 'initial',
      tasks: steps.map(({ id, description, assignee, dependsOn }) =>
        ({ taskId: id, description, assignee, ...(dependsOn ? { dependsOn } : {}) })),
    })
  }

  /** A step has come to another state. */
  stepped({ id, assignee, state, error }: StoredStep): void {
    const status = TASK_STATUS[state]
    if (status === undefined) return
    this.recorder.emit({
      type: 'task/status', taskId: id, agentName: assignee, status, ...(error ? { reason: error.message } : {}),
    })
  }
}

function requestOf({ id, tool, plan, at, reason }: StoredAsk, { taskId, agentName = '' }: Scope, runId: string): ApprovalRequest {
  const boundary = id
  const scope = 'tool_call'
  const content = {
    kind: scope, toolName: tool, rawInput: plan, input: plan, agentName, taskId, toolCallId: id, consequential: true,
  } as const
  return {
    version: 1, id, runId, scope, boundary, requestedAt: new Date(at).toISOString(),
    requestHash: canonicalJsonHash({ scope, boundary, content }),
    ...(reason !== undefined ? { reason } : {}),
    content,
  }
}

// ---------------------------------------------------------------------------
// Looking things up
// ---------------------------------------------------------------------------

/**
 * Find out which events these blocks came from. They are told apart by what is in
 * them. Both sides are gone through from the end, where the conversation is, so of
 * equal blocks the later one goes with the later event.
 */
function recognize(
  recorder: JournalRecorder, events: readonly RunEvent[], conversations: readonly (readonly LLMMessage[])[],
): void {
  const wanted = new Map<string, { readonly blocks: ContentBlock[]; seq?: number }>()
  /** Hashing every block of a long journal would take seconds. */
  const likely = new Set<string>()
  let missing = 0
  for (const { content } of conversations.flat().reverse()) {
    for (const block of [...content].reverse()) {
      const hash = canonicalContentHash(block)
      const same = wanted.get(hash)
      if (same) same.blocks.push(block)
      else wanted.set(hash, { blocks: [block] })
      likely.add(outline(block))
      missing++
    }
  }
  for (let i = events.length - 1; i >= 0 && missing > 0; i--) {
    const event = events[i]!
    for (const block of blocksIn(event).reverse()) {
      const same = likely.has(outline(block)) ? wanted.get(canonicalContentHash(block)) : undefined
      if (!same) continue
      same.seq = event.seq
      const found = same.blocks.shift()
      if (!found) continue
      recorder.registerBlocks([found], [event.seq])
      missing--
    }
  }
  // An event explains any number of blocks that are the same.
  for (const { blocks, seq } of wanted.values()) if (seq !== undefined) recorder.registerBlocks(blocks, [seq])
}

/** What `verifyRun()` takes as the source of a block. */
function blocksIn(event: RunEvent): ContentBlock[] {
  return isMessageEvent(event) ? [...event.message.content]
    : event.type === 'context/replace' ? event.replacements.map(({ block }) => block) : []
}

/** The same for equal blocks, and cheap. */
function outline(block: ContentBlock): string {
  return block.type === 'text' ? `text ${block.text.length}`
    : block.type === 'tool_use' ? `use ${block.id}`
      : block.type === 'tool_result' ? `result ${block.tool_use_id}` : block.type
}
