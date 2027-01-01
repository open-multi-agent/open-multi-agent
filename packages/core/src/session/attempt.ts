/**
 * @fileoverview One try at the round under way: a run of the agent loop that goes
 * on from what is stored, and stores every step it takes. Between the steps it
 * asks the program how to go on.
 */

import { releaseThinking } from '../agent/stale-thinking.js'
import type { ModelCallPlan, ModelCallUsage, ModelDelta } from '../agent/loop-hooks.js'
import { OutputTruncatedError } from '../errors.js'
import { bindsThinkingToHistory } from '../llm/anthropic-models.js'
import { classifyRunFailure } from '../observability/status.js'
import type {
  AgentRunResult,
  ContentBlock,
  InFlightTaskCheckpoint,
  LLMMessage,
  StructuredTraceError,
} from '../types.js'
import { addUsage } from '../utils/usage.js'
import type { CurrentAgent, LiveAgent } from './live-agent.js'
import type { Change, Mirror } from './mirror.js'
import {
  fromBackground, lastTurn, readCalls, readReply, reviewAfter, textOf, turnOf, type Reply, type TurnCall,
} from './on-turn.js'
import type { Recording } from './recording.js'
import { inWords } from './report.js'
import type { CommitResult, LoopState, NewAsk, NewEntry, Review, StoredQueued } from './store.js'
import { lostAfter, refused, type ToolCalls } from './tool-calls.js'
import { SessionError, type SessionEvent, type SessionOptions } from './types.js'

/** What one model call cost. */
export type Cost = Omit<SessionEvent & { type: 'usage' }, 'type' | 'session'>

/** What is known about the conversation beyond what the mirror shows. */
export interface Notes {
  /** The entry of the history that the latest round began with. */
  round: number
  /** See `LoopState.setup`. Absent when it is not known. */
  setup?: string
  /** What the provider last counted, for estimates that go on from it. */
  lastRequest?: LoopState['lastRequest']
  /** Spent, but not stored yet: only when the store has failed. */
  owed?: readonly Cost[]
  /** What `onTurn` is told of the tools. Absent until it is asked for the first time. */
  calls?: readonly TurnCall[]
}

export interface CommitOptions {
  /** See `CommitOptions.flush` of the store. */
  readonly flush?: boolean
  /** Called when the change is stored, before anybody is told of its entries. */
  readonly first?: (result: CommitResult | undefined) => void
  /** And after that. */
  readonly then?: (result: CommitResult | undefined) => void
}

/** What an attempt needs from its session. */
export interface AttemptHost {
  readonly name: string
  readonly mirror: Mirror
  readonly notes: Notes
  readonly agents: LiveAgent
  readonly calls: ToolCalls
  readonly recording: Recording | undefined
  readonly idleTimeoutMs: number
  /** The one of this moment, since opening the session again can change it. */
  onTurn(): SessionOptions['onTurn']
  /** It has failed. Whatever was said while it was asked does not change that. */
  onTurnFailed(): void
  commit(build: (kept: Mirror) => Change | undefined, options?: CommitOptions): Promise<CommitResult | undefined>
  /** Store what is known of calls that did not end the usual way. */
  settleCalls(): Promise<unknown>
  /** Why a model call must not be made, if so. `turn` counts those of this round. */
  refuse(turn: number, agent: CurrentAgent): Error | undefined
  /** A piece of an answer arrived. */
  arrived(piece: string): void
  /** The model answered a call, whatever it said. */
  heard(): void
  /** That is stored, and with `keep` so is what had arrived of it. */
  settled(keep: boolean): void
  /** What a call cost is stored. */
  paid(cost: Cost): void
  /** The round is over. */
  answered(output: string, lastRequest: Notes['lastRequest']): void
  /** The session is at rest with this error, which is stored. */
  failed(error: Error): void
}

/** Why an attempt ended before its time. */
export type CutReason = 'said' | 'stopped' | 'closed' | 'broken'

export type Outcome =
  | { readonly kind: 'answered' }
  /** Cut short from outside, or the store says by now how it goes on, or that there is nothing to do. */
  | { readonly kind: 'cut' }
  | { readonly kind: 'failed'; readonly error: Error; readonly info: StructuredTraceError }

/** A failure on this side, which making the model call again would not mend. */
function failedHere(thrown: unknown): Outcome {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown))
  return { kind: 'failed', error, info: classifyRunFailure(error, { kind: 'callback' }).errorInfo }
}

interface Taking {
  readonly words: readonly number[]
  readonly nudge?: Review['say']
}

/** Said to the model when it is to go on after an answer of its own, because providers want to hear from somebody else first. */
const GO_ON = { words: 'Go on.' }

export class Attempt {
  /** The model is being asked, and would not know of words that come in now. */
  #asking = false
  /** All of its answer is here. What is left is to store it. */
  #complete = false
  /** What the next checkpoint holds: queued words, by their numbers, and what the program wanted to be said. */
  #taking: Taking = { words: [] }
  /** And what a model has made of the older part of the conversation, which that checkpoint does without. */
  #summary: NewEntry | undefined
  /** The agent behind the model call under way. */
  #agent: CurrentAgent | undefined
  #cut: CutReason | undefined
  /** An answer that is not stored by now must not be, and nobody is told any more of it. */
  #void = false
  /** How many turns there were before a round that nobody begins by speaking. */
  #turn = 0
  #refused: Error | undefined
  #answered = false
  /** There is nothing more to do in this attempt, and that is no failure. */
  #over = false
  readonly #controller = new AbortController()
  /** Nobody waits for it any more. */
  #left = false
  #whenLeft: (() => void) | undefined

  constructor(private readonly host: AttemptHost) {}

  /** There is an answer that counts, although it is not stored yet. */
  get complete(): boolean {
    return this.#complete && !this.#void
  }

  /** Somebody is stopping it, and that is being stored. An answer that is only on its way is void from here on. */
  hush(): void {
    this.#void ||= !this.#complete
  }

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
    // All of it may have arrived already, a moment ago.
    this.#void ||= asking || why === 'broken'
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
    const { mirror } = this.host
    let failed: Outcome = { kind: 'cut' }
    try {
      await this.#findOut()
      await this.host.settleCalls()
      if (this.#cut !== undefined) return { kind: 'cut' }
      // Unless the model was done already when the last attempt ended.
      if (mirror.loop?.phase !== 'completed') {
        const { error, output, errorInfo } = await this.#run()
        failed = {
          kind: 'failed',
          error: error instanceof Error ? error : new Error(output || 'The agent loop ended without an answer.'),
          info: errorInfo ?? classifyRunFailure(error).errorInfo,
        }
      }
      this.#asking = false
      if (mirror.loop?.phase === 'completed') await this.#review()
    } catch (error) {
      // The loop reports its failures, so this comes from getting the agent, or from the program.
      failed = failedHere(error)
    }
    this.#asking = false
    if (this.#answered) return { kind: 'answered' }
    if (this.#cut !== undefined || this.#over) return { kind: 'cut' }
    return this.#refused !== undefined ? failedHere(this.#refused) : failed
  }

  /** Ask the tools about calls that a program which has died since may have made. */
  async #findOut(): Promise<void> {
    const { mirror: { loop }, calls, agents } = this.host
    const { signal } = this.#controller
    if (loop) await calls.findOut(loop, signal, (tool, input, about) => agents.becameOf(tool, input, about, signal))
  }

  async #run(): Promise<AgentRunResult> {
    const { name, mirror, notes, agents, calls, idleTimeoutMs, recording } = this.host
    // The loop notices another agent when it changes from one to the other, so it
    // starts with the last one. After a restart there is none.
    let first = agents.current === undefined ? await agents.next() : undefined
    const { agent, setup, config } = first ?? agents.current!
    let context = mirror.context
    if (notes.setup !== setup && bindsThinkingToHistory(config.model)) {
      // It is another one than the last answer came from, and the loop cannot know.
      context = releaseThinking(context)
    }

    const { callIds, stopping: _stopping, setup: _setup, lost: _lost, review: _review, ...state } = mirror.loop ?? this.#newRound()
    if (state.pendingToolCalls) {
      calls.expect(state.pendingToolCalls, callIds)
      // Running the tools takes a while, and the agent may be another one after it.
      first = undefined
    }
    if (mirror.loop === undefined) this.#turn = await this.#turnsSoFar()
    this.#agent = agents.current
    agent.reset()
    recording?.cover(context, { taskId: name, agentName: agent.name })
    return agent.run([], {
      ...(recording ? { journal: recording.recorder } : {}),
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
        onDelta: (delta) => this.#receive(delta),
        onModelUsage: (usage) => this.#spend(usage),
        onModelCall: ({ purpose }) => {
          // Another call follows a summary, and is in time for words that come in now.
          if (purpose === 'summary') this.#asking = false
        },
        onCompaction: ({ summary, replaced }) => {
          // Without one nobody has written anything that is not in the history already.
          if (summary === undefined) return
          this.host.heard()
          this.#summary = { kind: 'summary', words: summary, detail: { replaced } }
        },
        beforeModelCall: async ({ turn }) => {
          // Asking the program takes a while too, and may be what changes the agent.
          if (mirror.loop?.review?.due && await this.#review()) first = undefined
          if (this.#cut !== undefined || this.#over) return { stop: true }
          const agent = this.#agent = first ?? await agents.next()
          first = undefined
          return this.#plan(turn, agent)
        },
      },
    })
  }

  /** Looked up only when it matters, and that is when nobody is waiting. */
  async #turnsSoFar(): Promise<number> {
    const { mirror } = this.host
    const said = wordsToTake(mirror).filter(({ kind }) => kind !== 'note')
    return said.length > 0 && said.every(fromBackground) ? lastTurn(mirror.back()) : 0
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
    const { loop, context } = this.host.mirror
    const words = wordsToTake(this.host.mirror)
    if (words.length === 0 && loop === undefined) {
      this.#over = true
      return { stop: true }
    }
    // What the program had to say about a round does not go into the next one.
    let nudge = words.some(opens) ? undefined : loop?.review?.say
    if (loop && !nudge && context.at(-1)?.role === 'assistant' && words.every(({ kind }) => kind === 'note')) nudge = GO_ON
    this.#taking = { words: words.map(({ id }) => id), nudge }
    this.#asking = true
    const say = [...(nudge ? [nudge] : []), ...words.map((item) => this.#asTold(item))].flatMap(({ words: said }) => blocks(said))
    return { agent: current.agent, ...(say.length > 0 ? { say } : {}) }
  }

  #asTold(item: StoredQueued): Pick<StoredQueued, 'words'> {
    return fromBackground(item) ? { words: inWords(item, this.host.name) } : item
  }

  #receive({ purpose, type, text }: ModelDelta): void {
    // Some may still be on their way when the call has been given up.
    if (!this.#void && purpose === 'answer' && type === 'text') this.host.arrived(text)
  }

  async #spend({ purpose, outcome, model, usage: tokens, estimated }: ModelCallUsage): Promise<void> {
    if (purpose === 'answer' && outcome === 'completed') {
      this.#asking = false
      this.#complete = true
      this.host.heard()
    }
    const { notes, paid } = this.host
    const owed = notes.owed = [...notes.owed ?? [], { model, tokens, estimated }]
    await this.#commit(({ state }) => ({
      state: { spent: owed.reduce((sum, cost) => addUsage(sum, cost.tokens), state.spent) },
    }), {
      then: () => {
        notes.owed = undefined
        owed.forEach(paid)
      },
    })
  }

  /**
   * The model has answered, and its tools are done: ask the program how to go on.
   * Its reply is stored at once, so it is asked about the same answer again only
   * if it had not replied. False when there was nobody to ask, and nothing to do.
   */
  async #review(): Promise<boolean> {
    const { name, mirror, agents, notes, answered, failed } = this.host
    const loop = mirror.loop!
    const { answer } = loop
    const done = loop.phase === 'completed'
    // Somebody has begun another round, and how to go on with this one is no question any more.
    const left = mirror.queue.some(opens)
    const onTurn = left ? undefined : this.host.onTurn()
    if (onTurn === undefined && !done) return false

    let reply: Reply = {}
    if (onTurn) {
      const calls = notes.calls ??= await readCalls(mirror.back())
      try {
        reply = readReply(await this.#unlessCut(() => onTurn(turnOf(name, loop, mirror.context, calls))))
      } catch (error) {
        this.host.onTurnFailed()
        throw error
      }
    }
    const { say, last, halt } = reply
    const goesOn = say !== undefined || halt !== undefined
    const ends = done && answer !== undefined && !goesOn
    /** The model used up its output before it came to an answer, and nobody helps it to one. */
    const nothing = done && answer === undefined && !goesOn && !left
    const { config } = nothing ? agents.current ?? await agents.next() : {}
    const error = halt ? new SessionError('SESSION_HALTED', halt.words)
      : config ? new OutputTruncatedError(config.name, config.maxTokens)
        : undefined

    await this.#commit((kept) => {
      if (this.#cut !== undefined || kept.loop === undefined) return undefined
      const { answer: _answer, finalOutput: _output, truncated: _truncated, review: { turn } = { turn: 0 }, ...rest } = kept.loop
      const entries: NewEntry[] = []
      if (ends) entries.push(answer)
      else if (answer?.words) entries.push({ ...answer, detail: { ...answer.detail, midway: true } })
      if (halt) entries.push({ kind: 'halt', ...halt })
      return {
        entries,
        loop: ends ? null : {
          state: { ...rest, phase: 'awaiting_model', review: halt ? { turn: 0 } : { turn, say, last } },
        },
        state: {
          ...(error ? { error: classifyRunFailure(error, { kind: config ? 'provider' : 'callback' }).errorInfo } : {}),
          ...(kept.state.crashes > 0 ? { crashes: 0 } : {}),
        },
      }
    }, {
      then: (result) => {
        if (result === undefined) return
        this.#over = done || error !== undefined
        if (ends) {
          this.#answered = true
          answered(answer.words as string, loop.lastRequest)
        }
        if (error) failed(error)
      },
    })
    return true
  }

  /** Not waiting for the program once this attempt is cut, because it may be waiting for that itself. */
  async #unlessCut<T>(ask: () => T | Promise<T>): Promise<T | undefined> {
    const { signal } = this.#controller
    if (signal.aborted) return undefined
    let giveUp = (): void => {}
    try {
      return await Promise.race([
        (async () => ask())(),
        new Promise<undefined>((resolve) => {
          giveUp = () => resolve(undefined)
          signal.addEventListener('abort', giveUp)
        }),
      ])
    } finally {
      signal.removeEventListener('abort', giveUp)
    }
  }

  /** Store how far the loop got, together with what that means for the history and the queue. */
  async #keep(reached: InFlightTaskCheckpoint): Promise<void> {
    const { mirror, calls, notes, settled, answered } = this.host
    const done = reached.phase === 'completed'
    const last = mirror.loop?.review?.last === true
    /** All thinking and no answer. */
    const nothing = done && reached.truncated === true && !reached.finalOutput?.trim()
    /** Calls that it wants although this was to be its last answer. */
    const unwanted = last ? reached.pendingToolCalls : undefined
    /** Something is handed in, which somebody can see as soon as it is stored. */
    const asking = reached.pendingToolCalls?.some(({ commit }, i) =>
      commit && !mirror.loop?.pendingToolCalls?.[i]?.commit && calls.newAsk(i)) === true
    const text = done ? reached.finalOutput ?? '' : textOf(reached.conversationMessages.at(-1))
    const setup = this.#agent!.setup
    /** The round is over with this. */
    let ends = false
    /** Where among the new entries a round begins, or -1. */
    let first = -1
    let heard = false
    let answer: NewEntry | undefined
    await this.#commit((kept) => {
      // The program may want more, and the history is to say whether this was the last
      // answer. But when somebody has stopped it, the program is not asked any more.
      const asks = done && !last && this.#cut !== 'stopped' && this.host.onTurn() !== undefined
      // The run says so itself, and the round stays open.
      if (nothing && !asks) return undefined
      ends = unwanted !== undefined || (done && !asks)

      const { words: taking, nudge } = this.#taking
      // The model is not going to see them in this attempt, so they stay where they are.
      if (this.#cut !== undefined && (nudge || taking.length > 0)) throw new Error('Cut before the words were taken in.')
      const words = kept.queue.filter(({ id }) => taking.includes(id))
      if (kept.loop === undefined && words.length === 0) return undefined
      heard = reached.turns > (kept.loop?.turns ?? 0)
      if (heard && this.#void) throw new Error('This answer was given up.')

      // A note is in the history from the moment it was made.
      const said = words.filter(({ kind }) => kind !== 'note')
      // A report only begins a round when nobody has said anything.
      first = kept.loop === undefined ? Math.max(0, said.findIndex(({ kind }) => kind === 'said')) : said.findIndex(opens)
      const entries: NewEntry[] = said.map(({ kind, key, words, data, at, detail }, i) => ({
        kind, key, words, data, at,
        ...(i === first ? { detail: { ...detail, opens: true } } : kind === 'report' ? { detail } : {}),
      }))
      // Never in front of words that begin a round.
      if (nudge) entries.unshift({ kind: 'nudge', ...nudge })

      if (heard && !nothing && (done || unwanted || text !== '')) {
        answer = {
          kind: 'answer',
          at: Date.now(),
          words: text,
          detail: {
            model: this.#agent!.config.model, setup, turn: (kept.loop?.review?.turn ?? 0) + 1,
            ...(done || unwanted ? {} : { midway: true }), ...(last ? { last } : {}),
          },
        }
        if (!asks) entries.push(answer)
      }
      if (this.#summary) entries.push(this.#summary)
      const before = kept.loop?.pendingToolCalls
      const newAsks: NewAsk[] = []
      reached.pendingToolCalls?.forEach(({ commit }, i) => {
        if (!commit || before?.[i]?.commit) return
        entries.push(calls.entry(i, commit, { turn: kept.loop?.review?.turn }))
        const ask = calls.newAsk(i)
        if (ask === undefined) return
        newAsks.push(ask)
        entries.push({ kind: 'ask', detail: { askId: ask.id } })
      })
      const messages = done ? withoutSilence(reached.conversationMessages)
        // Providers want a result for each call. For everybody else there was none.
        : unwanted ? [...reached.conversationMessages, { role: 'user' as const, content: unwanted.map(({ call }) => refused(call)) }]
          : reached.conversationMessages

      const progress = heard || entries.some(({ kind }) => kind === 'tool' || kind === 'summary')
      return {
        dequeue: taking,
        entries,
        newAsks,
        ...(progress && kept.state.crashes > 0 ? { state: { crashes: 0 } } : {}),
        ...difference(kept.context, messages),
        loop: ends ? null : {
          state: {
            ...this.#loopState(reached, kept.loop, heard ? setup : notes.setup),
            lost: lostAfter(kept.loop?.lost, entries),
            review: reviewAfter(kept.loop?.review ?? { turn: this.#turn }, {
              said: said.some((item) => !fromBackground(item)), nudged: nudge !== undefined, heard,
            }),
            ...(asks ? { answer } : {}),
          },
        },
      }
    }, {
      // Before tools run: what they do cannot be taken back, so neither may this.
      flush: asking || reached.pendingToolCalls?.some(({ commit }) => commit) === false,
      first: (result) => {
        this.#taking = { words: [] }
        this.#summary = undefined
        if (!result?.applied) return
        if (first >= 0) notes.round = result.entries[first]!
        if (!heard) return
        this.#complete = false
        notes.setup = setup
        settled(answer !== undefined)
      },
      then: (result) => {
        if (!result?.applied || !heard || !ends) return
        this.#answered = true
        answered(text, reached.lastRequest)
      },
    })
    // The loop would run them next, and this is how it is told not to.
    if (unwanted) throw new Error('The round is over.')
  }

  /** Once nobody waits for this attempt, what it still reports is not wanted. */
  #commit(build: (kept: Mirror) => Change | undefined, options?: CommitOptions): Promise<unknown> {
    return this.host.commit((kept) => {
      if (this.#left) throw new Error('This attempt was given up.')
      return build(kept)
    }, options)
  }

  #loopState(reached: InFlightTaskCheckpoint, before: LoopState | undefined, setup: string | undefined): LoopState {
    const { conversationMessages, conversationLineage, journalSeq, messages, toolCalls, ...state } = reached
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
 * at hand begin a round of their own, once nobody has said anything else. But a
 * report goes along with whatever somebody says, who may just have asked about it.
 */
export function wordsToTake({ queue, loop }: Mirror): readonly StoredQueued[] {
  const said = queue.filter(({ kind }) => kind !== 'note')
  const taken = said.some(({ after }) => !after) ? said.filter(({ kind, after }) => !after || kind === 'report')
    : loop === undefined ? said : []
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
