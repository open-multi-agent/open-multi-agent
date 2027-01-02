/**
 * @fileoverview Internal hooks into the agent loop, for an experimental session
 * layer that drives one conversation over many runs.
 *
 * A run without `RunOptions.loopHooks` does not touch this module. With it, each
 * model call goes through a {@link HookedCall}: streamed when asked to, cut when
 * it goes silent, sent through the caller's `fetch`, and accounted for whether
 * it completes, fails, or is cancelled.
 */

import type {
  AgentPromptInput,
  ContentBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  StreamEvent,
  TokenUsage,
} from '../types.js'
import { incompleteStreamError, LLMIdleTimeoutError } from '../errors.js'
import type { ContextStrategyKind } from '../journal/events.js'
import { honorsCallTransport, withCallTransport } from '../llm/call-transport.js'
import { mergeAbortSignals } from '../utils/abort.js'
import { estimateTokens } from '../utils/tokens.js'
import { addUsage, callUsage } from '../utils/usage.js'
import type { AgentBackend, RunResult } from './runner.js'
import { findRewrite } from './stale-thinking.js'

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** One request to a model, as the hooks see it. */
export interface ModelCall {
  /** `answer` is a turn of the conversation, `summary` is the loop compacting its history. */
  readonly purpose: 'answer' | 'summary'
  /** One-based turn the call belongs to. A summary belongs to the turn it makes room for. */
  readonly turn: number
  readonly model: string
}

/** A piece of a response, in the order it arrived. */
export interface ModelDelta extends ModelCall {
  readonly type: 'text' | 'reasoning'
  readonly text: string
}

/** What one model call cost. */
export interface ModelCallUsage extends ModelCall {
  readonly usage: TokenUsage
  /** True when some of `usage` is an estimate, because the provider did not report it. */
  readonly estimated: boolean
  readonly outcome: 'completed' | 'failed' | 'cancelled'
}

/** What the loop did to shorten its history. */
export interface Compaction {
  /** One-based turn it made room for. */
  readonly turn: number
  readonly strategy: ContextStrategyKind
  /** How many messages are gone, or are not what they were. */
  readonly replaced: number
  /** What the model is told instead of them, when a model summarized them. */
  readonly summary?: string
}

/** Key under which an `Agent` hands its runner to the loop that continues with it. */
export const LOOP_RUNNER = Symbol('oma.loopRunner')

/** An `Agent`, as far as the loop needs to know it. */
export interface LoopAgent {
  [LOOP_RUNNER](): Promise<AgentBackend>
}

/** What to do about the next model call. Nothing means: make it as planned. */
export type ModelCallPlan =
  /** Do not make it. The run ends `cancelled`, at a checkpoint it can resume from. */
  | { readonly stop: true }
  | {
      readonly stop?: undefined
      /**
       * New user input. It joins the last message when that one is the user's, and
       * starts a new one otherwise. It is in a checkpoint before the model is asked.
       */
      readonly say?: AgentPromptInput
      /**
       * Continue with this agent's model, tools, and prompts, from this call on.
       * Returning the agent that is already running changes nothing.
       */
      readonly agent?: LoopAgent
    }

/**
 * Hooks for one run, each independent of the others. An error thrown by one of
 * them ends the run with that error.
 *
 * With any of them set, a failed run also reports what it had reached: its
 * result carries the messages and tool calls so far, and not only the usage. A
 * conversation is then expected to go on from the history the loop has shortened,
 * so a summary is in a checkpoint before the next model call, and neither
 * summaries nor sliding windows spare the first user message for good, unless
 * that is asked for with {@link LoopHooks.keepFirstMessage}. See `compaction.ts`.
 */
export interface LoopHooks {
  /** Receives each piece of a response as it arrives. Makes the loop stream. */
  readonly onDelta?: (delta: ModelDelta) => void
  /**
   * Fail a model call with `LLMIdleTimeoutError` after this long without a sign
   * of life. Network data counts, including keep-alive comments, for adapters
   * that honor the call transport. Others are judged by their stream events.
   * Makes the loop stream.
   */
  readonly idleTimeoutMs?: number
  /** A checkpoint that cannot be saved ends the run instead of being ignored. */
  readonly strictCheckpoints?: boolean
  /**
   * The first user message stays as it is when the history is shortened, however
   * long it is. For a conversation that is all about what was said there. A custom
   * strategy has to see to that by itself.
   */
  readonly keepFirstMessage?: boolean
  /**
   * Called right before each request to a model, and says what it is for. Whoever
   * has new input can let a summary finish, because {@link beforeModelCall} is
   * asked again after it. An answer would not know of that input.
   */
  readonly onModelCall?: (call: ModelCall) => void | Promise<void>
  /**
   * Called after every model call that cost something, and awaited before the loop
   * goes on. The reports of a run add up to its `tokenUsage`, apart from what
   * delegated agents used. A call refused before it began is not reported.
   */
  readonly onModelUsage?: (usage: ModelCallUsage) => void | Promise<void>
  /**
   * Called when the loop has shortened its history. The next checkpoint is the
   * first to hold the result. It follows at once when that had a price, and with
   * the next step otherwise, so there can be several of these before it.
   */
  readonly onCompaction?: (compaction: Compaction) => void | Promise<void>
  /**
   * Asked before every model call, so also between a summary and whatever it made
   * room for: another summary, or the turn. A call repeated because the provider
   * refused its response format is not asked about twice.
   */
  readonly beforeModelCall?: (next: {
    readonly turn: number
    /** Used by this run so far. */
    readonly tokenUsage: TokenUsage
  }) => ModelCallPlan | undefined | void | Promise<ModelCallPlan | undefined | void>
  /**
   * Sends the provider's HTTP requests instead of the global `fetch`. An egress
   * policy is checked first. Fails the run for an adapter that cannot use it.
   */
  readonly fetch?: typeof globalThis.fetch
  /** Retries the provider SDK makes on its own, `0` for none. Ignored where `fetch` cannot be used. */
  readonly maxRetries?: number
  /**
   * What a failed run had reached. `source` is `callback` when a hook or a strict
   * checkpoint failed, rather than the model.
   */
  readonly onFailure?: (reached: RunResult, source: 'callback' | undefined) => void
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

/** The hooks of one run, with the state the loop keeps for them. */
export class HookedRun {
  /** First error that came from a hook rather than from the model. */
  failure: { readonly error: unknown } | undefined

  constructor(
    readonly hooks: LoopHooks,
    private readonly adapter: LLMAdapter,
    private readonly agentName: string | undefined,
    private readonly run: {
      /** Count usage that reaches the loop without a response. */
      readonly spend: (usage: TokenUsage) => void
      /** See `tokenEstimateShortfall`; applies to the conversation, not to a summary. */
      readonly shortfall: () => number
    },
  ) {}

  /** Call a hook, remembering that a failure was its own. */
  async guard<T>(hook: () => T | Promise<T>): Promise<T> {
    try {
      return await hook()
    } catch (error) {
      throw this.fail(error)
    }
  }

  /** Record `error` as a hook's own and return it for throwing. */
  fail(error: unknown): unknown {
    this.failure ??= { error }
    return error
  }

  /** Make one model call and report what it cost, however it ends. */
  async call(
    call: ModelCall,
    signal: AbortSignal | undefined,
    send: (hooked: HookedCall) => Promise<LLMResponse>,
  ): Promise<LLMResponse> {
    if (this.hooks.fetch !== undefined && !honorsCallTransport(this.adapter)) {
      throw this.fail(new Error(
        `The "${this.adapter.name}" adapter does not let OMA replace its fetch. `
        + 'Only the Anthropic and OpenAI-compatible adapters do.',
      ))
    }
    await this.guard(() => this.hooks.onModelCall?.(call))
    const hooked = new HookedCall(
      this, this.adapter, call, this.agentName,
      call.purpose === 'answer' ? this.run.shortfall() : 0,
    )
    let response: LLMResponse
    try {
      response = await send(hooked)
    } catch (error) {
      const spent = hooked.spentWithoutResponse()
      if (spent !== undefined) {
        this.run.spend(spent.usage)
        await this.report({ ...call, ...spent, outcome: signal?.aborted ? 'cancelled' : 'failed' })
      }
      throw error
    }
    try {
      await this.report({
        ...call, usage: response.usage, estimated: hooked.estimated, outcome: 'completed',
      })
    } catch (error) {
      // The loop counts a response it receives, and this one it will not.
      this.run.spend(response.usage)
      throw error
    }
    return response
  }

  private async report(usage: ModelCallUsage): Promise<void> {
    await this.guard(() => this.hooks.onModelUsage?.(usage))
  }

  /** Report that a strategy made `after` of `before`. False when that is the same. */
  async compacted(
    turn: number,
    strategy: ContextStrategyKind,
    before: readonly LLMMessage[],
    after: readonly LLMMessage[],
    summary?: { readonly text: string; readonly replaced: number },
  ): Promise<boolean> {
    if (before === after || findRewrite(before, after) === null) return false
    const left = new Set(after)
    await this.guard(() => this.hooks.onCompaction?.({
      turn,
      strategy,
      replaced: summary?.replaced ?? before.filter((message) => !left.has(message)).length,
      ...(summary !== undefined ? { summary: summary.text } : {}),
    }))
    return true
  }
}

// ---------------------------------------------------------------------------
// One call
// ---------------------------------------------------------------------------

const MAX_TIMER_MS = 2 ** 31 - 1

/** Sends one request for a {@link HookedRun} and keeps track of what it cost. */
export class HookedCall {
  /** True when the response's usage is an estimate. */
  estimated = false

  private request: { readonly messages: LLMMessage[]; readonly options: LLMChatOptions } | undefined
  /** The provider took the request, which says nothing yet about an answer. */
  private accepted = false
  /** Part of an answer arrived. */
  private answered = false
  private wentSilent = false
  private reported: TokenUsage | undefined
  /** Received after the last report, so no report covers it. */
  private unreported: ContentBlock[] = []

  constructor(
    private readonly run: HookedRun,
    private readonly adapter: LLMAdapter,
    private readonly call: ModelCall,
    private readonly agentName: string | undefined,
    private readonly shortfall: number,
  ) {}

  async send(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    this.request = { messages, options }
    const { onDelta, idleTimeoutMs = 0 } = this.run.hooks
    const response = onDelta !== undefined || idleTimeoutMs > 0
      ? await this.stream(messages, options, idleTimeoutMs)
      : await this.adapter.chat(messages, this.withTransport(options))
    if (response.usage.input_tokens > 0 || response.usage.output_tokens > 0) return response
    this.estimated = true
    return {
      ...response,
      usage: callUsage(this.estimateInput(), estimateOutput(response.content), undefined),
    }
  }

  /**
   * Cost of a call that returned no response, or nothing when it was refused.
   *
   * A provider that fails before its first word refused the call. One that was
   * cut off from this side had already taken the request and was working on it.
   */
  spentWithoutResponse(): { readonly usage: TokenUsage; readonly estimated: boolean } | undefined {
    const { reported } = this
    const cutOff = this.wentSilent || this.request?.options.abortSignal?.aborted === true
    if (!this.answered && reported === undefined && !(this.accepted && cutOff)) return undefined
    const inputReported = reported !== undefined && reported.input_tokens > 0
    const input = inputReported ? reported : callUsage(this.estimateInput(), 0, undefined)
    return {
      usage: addUsage(
        { ...input, output_tokens: reported?.output_tokens ?? 0 },
        callUsage(0, estimateOutput(this.unreported), undefined),
      ),
      estimated: !inputReported || this.unreported.length > 0,
    }
  }

  /**
   * Read one streamed response. The adapter's `done` event carries the response
   * it assembled, which is what `chat()` would have returned.
   */
  private async stream(
    messages: LLMMessage[],
    options: LLMChatOptions,
    idleTimeoutMs: number,
  ): Promise<LLMResponse> {
    const caller = options.abortSignal
    const cut = new AbortController()
    const merged = caller ? mergeAbortSignals(caller, cut.signal) : undefined
    const signal = merged?.signal ?? cut.signal
    const cutOffError = (): Error => caller?.aborted
      ? incompleteStreamError('The model call was cancelled.', caller)
      : new LLMIdleTimeoutError(idleTimeoutMs, this.agentName)
    let interrupt = (): void => {}
    const onAbort = (): void => interrupt()
    signal.addEventListener('abort', onAbort, { once: true })
    const idle = idleTimeoutMs > 0
      ? startIdleTimer(idleTimeoutMs, () => {
          this.wentSilent = true
          cut.abort()
        })
      : undefined

    let iterator: AsyncIterator<StreamEvent> | undefined
    let completed = false
    try {
      if (signal.aborted) throw cutOffError()
      const events = this.adapter.stream(messages, this.withTransport(
        { ...options, abortSignal: signal }, idle?.touch,
      ))[Symbol.asyncIterator]()
      iterator = events
      for (;;) {
        // Raced by hand, because an adapter may ignore its signal and a long-lived
        // promise in Promise.race would collect a reaction per event.
        const next = await new Promise<IteratorResult<StreamEvent>>((resolve, reject) => {
          interrupt = () => reject(cutOffError())
          if (signal.aborted) interrupt()
          else events.next().then(resolve, reject)
        })
        if (next.done) {
          throw incompleteStreamError(
            `The ${this.adapter.name} stream ended without a final event; the response is incomplete.`,
            signal,
          )
        }
        idle?.touch()
        const event = next.value
        if (event.type === 'error') throw event.data
        if (event.type === 'done') {
          completed = true
          return event.data as LLMResponse
        }
        if (event.type === 'tool_use') {
          // Behind the call transport its arguments were counted as they came.
          if (honorsCallTransport(this.adapter)) this.answered = true
          else this.receive(event.data as ContentBlock)
        } else if ((event.type === 'text' || event.type === 'reasoning') && event.data !== '') {
          const text = event.data as string
          this.receive({ type: event.type, text })
          this.deliver(event.type, text)
        }
      }
    } finally {
      idle?.stop()
      signal.removeEventListener('abort', onAbort)
      if (!completed) cut.abort()
      merged?.dispose()
      // Not awaited: an adapter that is stuck would hold the run here.
      void (async () => iterator?.return?.())().catch(() => {})
    }
  }

  private receive(block: ContentBlock): void {
    this.answered = true
    this.unreported.push(block)
  }

  private deliver(type: ModelDelta['type'], text: string): void {
    try {
      this.run.hooks.onDelta?.({ ...this.call, type, text })
    } catch (error) {
      throw this.run.fail(error)
    }
  }

  private withTransport(options: LLMChatOptions, onActivity?: () => void): LLMChatOptions {
    const { fetch, maxRetries } = this.run.hooks
    return withCallTransport(options, {
      ...(fetch !== undefined ? { fetch } : {}),
      ...(maxRetries !== undefined ? { maxRetries } : {}),
      ...(onActivity !== undefined ? { onActivity } : {}),
      onAccepted: () => { this.accepted = true },
      onToolInput: (piece) => {
        if (piece !== '') this.receive({ type: 'text', text: piece })
      },
      onUsage: (usage) => {
        this.reported = usage
        this.unreported = []
      },
    })
  }

  private estimateInput(): number {
    if (this.request === undefined) return 0
    const { messages, options } = this.request
    const fixedChars = (options.systemPrompt?.length ?? 0)
      + (options.tools !== undefined ? JSON.stringify(options.tools).length : 0)
    // The shortfall was measured against a reported count, so it holds these too.
    return estimateTokens(messages) + Math.max(this.shortfall, Math.ceil(fixedChars / 4))
  }
}

function estimateOutput(content: ContentBlock[]): number {
  return estimateTokens([{ role: 'assistant', content }])
}

/** Calls `onIdle` once `ms` pass without a `touch`. */
function startIdleTimer(ms: number, onIdle: () => void): { touch(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined
  let grace: NodeJS.Immediate | undefined
  let stopped = false
  const clear = (): void => {
    clearTimeout(timer)
    clearImmediate(grace)
  }
  const touch = (): void => {
    if (stopped) return
    clear()
    timer = setTimeout(() => {
      // When the process was busy, this runs before data that has already arrived
      // is read. Let that happen first: it may be the sign of life.
      grace = setImmediate(onIdle)
    }, Math.min(ms, MAX_TIMER_MS))
  }
  touch()
  return {
    touch,
    stop() {
      stopped = true
      clear()
    },
  }
}

// ---------------------------------------------------------------------------
// Loop helpers
// ---------------------------------------------------------------------------

/**
 * Append a user message, or extend the last one when it is the user's already,
 * so that no two user messages follow each other. Messages are never mutated.
 */
export function addUserMessage(messages: LLMMessage[], message: LLMMessage): void {
  const last = messages.at(-1)
  if (last?.role !== 'user') {
    messages.push(message)
    return
  }
  messages[messages.length - 1] = { role: 'user', content: [...last.content, ...message.content] }
}

/** A controller that also aborts, with the same reason, when `source` does. */
export function followingController(
  source: AbortSignal | undefined,
): { readonly controller: AbortController; dispose(): void } {
  const controller = new AbortController()
  const follow = (): void => controller.abort(source?.reason)
  if (source?.aborted) follow()
  else source?.addEventListener('abort', follow, { once: true })
  return { controller, dispose: () => source?.removeEventListener('abort', follow) }
}
