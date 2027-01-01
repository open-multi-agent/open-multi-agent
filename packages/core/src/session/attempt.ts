/**
 * @fileoverview One try at the round under way: a run of the agent loop that goes
 * on from what is stored, and stores every step it takes.
 */

import { releaseThinking } from '../agent/stale-thinking.js'
import type { ModelCallPlan, ModelCallUsage } from '../agent/loop-hooks.js'
import { bindsThinkingToHistory } from '../llm/anthropic-models.js'
import { classifyRunFailure } from '../observability/status.js'
import type {
  AgentRunResult,
  ContentBlock,
  InFlightTaskCheckpoint,
  LLMMessage,
  StructuredTraceError,
  TokenUsage,
} from '../types.js'
import { addUsage } from '../utils/usage.js'
import type { CurrentAgent, LiveAgent } from './live-agent.js'
import type { Change, ChangeOptions, Mirror } from './mirror.js'
import type { CommitResult, LoopState, NewEntry, StoredQueued } from './store.js'
import type { ToolCalls } from './tool-calls.js'

/** What is known about the conversation beyond what the mirror shows. */
export interface Notes {
  /** The entry of the history that the latest round began with. */
  round: number
  /** See `LoopState.setup`. Absent when it is not known. */
  setup?: string
  /** What the provider last counted, for estimates that go on from it. */
  lastRequest?: LoopState['lastRequest']
  /** Spent, but not stored yet: only when the store has failed. */
  owed?: TokenUsage
}

/** What an attempt needs from its session. */
export interface AttemptHost {
  readonly name: string
  readonly mirror: Mirror
  readonly notes: Notes
  readonly agents: LiveAgent
  readonly calls: ToolCalls
  readonly idleTimeoutMs: number
  commit(build: (kept: Mirror) => Change | undefined, options?: ChangeOptions): Promise<CommitResult | undefined>
  /** Why a model call must not be made, if so. `turn` counts those of this round. */
  refuse(turn: number, agent: CurrentAgent): Error | undefined
  /** The model answered a call, whatever it said. */
  heard(): void
  /** The round is over. */
  answered(output: string): void
}

/** Why an attempt ended before its time. */
export type CutReason = 'said' | 'stopped' | 'closed' | 'broken'

export type Outcome =
  | { readonly kind: 'answered' }
  /** Cut short from outside, or there was nothing to do after all. */
  | { readonly kind: 'cut' }
  | { readonly kind: 'failed'; readonly error: Error; readonly info: StructuredTraceError }

/** A failure on this side, which making the model call again would not mend. */
function failedHere(thrown: unknown): Outcome {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown))
  return { kind: 'failed', error, info: classifyRunFailure(error, { kind: 'callback' }).errorInfo }
}

export class Attempt {
  /** The model is being asked, and would not know of words that come in now. */
  #asking = false
  /** Numbers of the queued words that the next checkpoint holds. */
  #taking: readonly number[] = []
  /** The agent behind the model call under way. */
  #agent: CurrentAgent | undefined
  #cut: CutReason | undefined
  #refused: Error | undefined
  #answered = false
  #idle = false
  readonly #controller = new AbortController()
  /** Nobody waits for it any more. */
  #left = false
  #whenLeft: (() => void) | undefined

  constructor(private readonly host: AttemptHost) {}

  /**
   * End it. New words only cut a model call that does not know of them. Returns
   * true when a model call was under way, whose answer is void now.
   */
  cut(why: CutReason): boolean {
    const asking = this.#asking
    if (why === 'said' && !asking) return false
    this.#asking = false
    // Calls that were stopped stay so, whatever else ends the attempt.
    if (this.#cut !== 'stopped') this.#cut = why
    this.#controller.abort()
    return asking
  }

  /** Do not wait for its tools any longer, and take nothing from it from now on. */
  leave(): void {
    this.#left = true
    this.#whenLeft?.()
  }

  run(): Promise<Outcome> {
    return Promise.race([
      this.#toTheEnd(),
      new Promise<Outcome>((resolve) => { this.#whenLeft = () => resolve({ kind: 'cut' }) }),
    ])
  }

  async #toTheEnd(): Promise<Outcome> {
    if (this.#cut !== undefined) return { kind: 'cut' }
    let failed: Outcome
    try {
      const { error, output, errorInfo } = await this.#run()
      failed = {
        kind: 'failed',
        error: error instanceof Error ? error : new Error(output || 'The agent loop ended without an answer.'),
        info: errorInfo ?? classifyRunFailure(error).errorInfo,
      }
    } catch (error) {
      // The loop reports its failures, so this comes from getting the agent.
      failed = failedHere(error)
    }
    this.#asking = false
    if (this.#answered) return { kind: 'answered' }
    if (this.#cut !== undefined || this.#idle) return { kind: 'cut' }
    return this.#refused !== undefined ? failedHere(this.#refused) : failed
  }

  async #run(): Promise<AgentRunResult> {
    const { name, mirror, notes, agents, calls, idleTimeoutMs } = this.host
    // The loop notices another agent when it changes from one to the other, so it
    // starts with the last one. After a restart there is none.
    let first = agents.current === undefined ? await agents.next() : undefined
    const { agent, setup, config } = first ?? agents.current!
    let context = mirror.context
    if (notes.setup !== setup && bindsThinkingToHistory(config.model)) {
      // It is another one than the last answer came from, and the loop cannot know.
      context = releaseThinking(context)
    }

    const { callIds, stopping: _stopping, setup: _setup, ...state } = mirror.loop ?? this.#newRound()
    if (state.pendingToolCalls) {
      calls.expect(state.pendingToolCalls, callIds)
      // Running the tools takes a while, and the agent may be another one after it.
      first = undefined
    }
    this.#agent = agents.current
    agent.reset()
    return agent.run([], {
      taskId: name,
      traceAgent: agent.name,
      abortSignal: this.#controller.signal,
      // What a run adds up to is of no use here: the history has it all.
      resumeState: { ...state, conversationMessages: context, messages: [], toolCalls: [] },
      onCheckpoint: (reached) => this.#keep(reached),
      loopHooks: {
        idleTimeoutMs,
        strictCheckpoints: true,
        maxRetries: 0,
        onModelUsage: (usage) => this.#spend(usage),
        beforeModelCall: async ({ turn }) => {
          const agent = this.#agent = first ?? await agents.next()
          first = undefined
          return this.#plan(turn, agent)
        },
      },
    })
  }

  #newRound(): LoopState {
    const { name, notes: { lastRequest } } = this.host
    return {
      taskId: name,
      assignee: name,
      phase: 'awaiting_model',
      turns: 0,
      tokenUsage: { input_tokens: 0, output_tokens: 0 },
      ...(lastRequest !== undefined ? { lastRequest } : {}),
    }
  }

  /** Right before a model call: whether to make it, and what to add to it. */
  #plan(turn: number, current: CurrentAgent): ModelCallPlan {
    if (this.#cut !== undefined) return { stop: true }
    this.#refused = this.host.refuse(turn, current)
    if (this.#refused !== undefined) return { stop: true }
    const words = wordsToTake(this.host.mirror)
    if (words.length === 0 && this.host.mirror.loop === undefined) {
      this.#idle = true
      return { stop: true }
    }
    this.#taking = words.map(({ id }) => id)
    this.#asking = true
    return {
      agent: current.agent,
      ...(words.length > 0 ? { say: words.flatMap(({ words: said }) => blocks(said)) } : {}),
    }
  }

  async #spend({ purpose, outcome, usage }: ModelCallUsage): Promise<void> {
    if (purpose === 'answer' && outcome === 'completed') {
      this.#asking = false
      this.host.heard()
    }
    const { notes } = this.host
    const owed = notes.owed = notes.owed ? addUsage(notes.owed, usage) : usage
    await this.#commit(({ state }) => ({ state: { spent: addUsage(state.spent, owed) } }), {
      then: () => { notes.owed = undefined },
    })
  }

  /** Store how far the loop got, together with what that means for the history and the queue. */
  async #keep(reached: InFlightTaskCheckpoint): Promise<void> {
    const { calls, notes, answered } = this.host
    const done = reached.phase === 'completed'
    // All thinking and no answer. The run says so itself, and the round stays open.
    if (done && reached.truncated && !reached.finalOutput?.trim()) return

    const response = reached.conversationMessages.at(-1)
    const text = done ? reached.finalOutput ?? '' : textOf(response)
    const setup = this.#agent!.setup
    /** Where among the new entries a round begins, or -1. */
    let first = -1
    let heard = false
    await this.#commit((kept) => {
      // The model is not going to see them, and whoever stopped it gets them back.
      if (this.#taking.length > 0 && this.#cut === 'stopped') throw new Error('Stopped before the words were taken in.')
      const words = kept.queue.filter(({ id }) => this.#taking.includes(id))
      if (kept.loop === undefined && words.length === 0) return undefined
      heard = reached.turns > (kept.loop?.turns ?? 0)

      // A note is in the history from the moment it was made.
      const said = words.filter(({ kind }) => kind !== 'note')
      first = kept.loop === undefined ? 0 : said.findIndex(opens)
      const entries: NewEntry[] = said.map(({ kind, key, words, data, at }, i) =>
        ({ kind, key, words, data, at, ...(i === first ? { detail: { opens: true } } : {}) }))
      if (heard && (done || text !== '')) {
        entries.push({
          kind: 'answer',
          words: text,
          detail: { model: this.#agent!.config.model, setup, ...(done ? {} : { midway: true }) },
        })
      }
      const before = kept.loop?.pendingToolCalls
      reached.pendingToolCalls?.forEach(({ commit }, i) => {
        if (commit && !before?.[i]?.commit) entries.push(calls.entry(i, commit))
      })

      const progress = heard || entries.some(({ kind }) => kind === 'tool')
      return {
        dequeue: this.#taking,
        entries,
        ...(progress && kept.state.crashes > 0 ? { state: { crashes: 0 } } : {}),
        ...difference(kept.context, done ? withoutSilence(reached.conversationMessages) : reached.conversationMessages),
        loop: done ? null : { state: this.#loopState(reached, kept.loop, heard ? setup : notes.setup) },
      }
    }, {
      // Before tools run: what they do cannot be taken back, so neither may this.
      flush: reached.pendingToolCalls?.some(({ commit }) => commit) === false,
      then: (result) => {
        this.#taking = []
        if (!result?.applied) return
        if (first >= 0) notes.round = result.entries[first]!
        if (heard) notes.setup = setup
        if (!done) return
        this.#answered = true
        notes.lastRequest = reached.lastRequest
        answered(text)
      },
    })
  }

  /** Once nobody waits for this attempt, what it still reports is not wanted. */
  #commit(build: (kept: Mirror) => Change | undefined, options?: ChangeOptions): Promise<unknown> {
    return this.host.commit((kept) => {
      if (this.#left) throw new Error('This attempt was given up.')
      return build(kept)
    }, options)
  }

  #loopState(reached: InFlightTaskCheckpoint, before: LoopState | undefined, setup: string | undefined): LoopState {
    const { conversationMessages, conversationLineage, messages, toolCalls, ...state } = reached
    const { pendingToolCalls } = state
    if (pendingToolCalls === undefined) return { ...state, setup }
    return {
      ...state,
      setup,
      callIds: before?.pendingToolCalls ? before.callIds : this.host.calls.expect(pendingToolCalls),
      ...(before?.stopping || this.#cut === 'stopped' ? { stopping: true } : {}),
    }
  }
}

/**
 * The queued words that go into the next model call. Those that wait for the work
 * at hand begin a round of their own, once nobody has said anything else.
 */
export function wordsToTake({ queue, loop }: Mirror): readonly StoredQueued[] {
  const said = queue.filter(({ kind }) => kind !== 'note')
  const now = said.filter(({ after }) => !after)
  const taken = loop !== undefined || now.length > 0 ? now : said
  if (loop === undefined && taken.length === 0) return []
  return queue.filter((item) => item.kind === 'note' || taken.includes(item))
}

/** A round begins here. */
export function opens({ detail }: NewEntry): boolean {
  return detail?.['opens'] === true
}

function blocks(words: StoredQueued['words']): readonly ContentBlock[] {
  return typeof words === 'string' ? [{ type: 'text', text: words }] : words as readonly ContentBlock[]
}

function textOf(message: LLMMessage | undefined): string {
  return (message?.content ?? []).map((block) => block.type === 'text' ? block.text : '').join('')
}

/**
 * Leave out an answer the model did not give. Providers refuse an empty message
 * or drop it, and then two messages of the user's would follow each other.
 */
function withoutSilence(messages: readonly LLMMessage[]): readonly LLMMessage[] {
  const last = messages.at(-1)
  const silent = last?.role === 'assistant'
    && last.content.every((block) => block.type === 'reasoning' || (block.type === 'text' && block.text.trim() === ''))
  return silent ? messages.slice(0, -1) : messages
}

/** Messages are never changed in place, so the same object is the same message. */
function difference(
  kept: readonly LLMMessage[], reached: readonly LLMMessage[],
): Pick<Change, 'context'> {
  let from = 0
  while (from < kept.length && kept[from] === reached[from]) from++
  return from === kept.length && from === reached.length ? {} : { context: { from, items: reached.slice(from) } }
}
