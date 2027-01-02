/**
 * @fileoverview One agent at work for a step: a run of the agent loop in which
 * every model call and every tool call passes through the list.
 *
 * The loop is opened with its own hooks, and not by wrapping the model adapter,
 * so an egress policy holds as anywhere.
 */

import { createHash, randomUUID } from 'node:crypto'
import { Agent } from '../agent/agent.js'
import { LOOP_RUNNER } from '../agent/loop-hooks.js'
import type { AgentBackend, RunOptions } from '../agent/runner.js'
import { releaseThinking } from '../agent/stale-thinking.js'
import { StructuredOutputValidationError } from '../errors.js'
import { createAdapter } from '../llm/adapter.js'
import { bindsThinkingToHistory } from '../llm/anthropic-models.js'
import { honorsCallTransport } from '../llm/call-transport.js'
import { BUILT_IN_TOOLS } from '../tool/built-in/index.js'
import { ToolExecutor, type ToolExecutorExecutionOptions, type ToolExecutorOptions } from '../tool/executor.js'
import { ToolRegistry, zodToJsonSchema } from '../tool/framework.js'
import { RunScopedShellExecutor } from '../tool/shell/lifecycle.js'
import type {
  AgentConfig,
  AgentRunResult,
  InFlightTaskCheckpoint,
  LLMAdapter,
  PendingToolCallCheckpoint,
  ToolCallGate,
  ToolResult,
  ToolUseContext,
} from '../types.js'
import { abortableDelay } from '../utils/abort.js'
import { withoutSilence } from './attempt.js'
import type { Recording } from './recording.js'
import { isPassing, retryDelay } from './retry.js'
import {
  StepError,
  type AnyTool,
  type StepAgent,
  type StepCall,
  type StepLimits,
  type StepModelCall,
  type StepToolContext,
  type StepToolOutcome,
  type StepUsage,
} from './steps.js'
import { commitOf } from './tool-calls.js'

/** What an agent at work needs from its list. */
export interface StepHost {
  /** Aborted when it has to stop where it is. */
  readonly signal: AbortSignal
  /** Aborted when no model is asked any more, which can be before that. */
  readonly ending: AbortSignal
  readonly limits: StepLimits
  readonly recording?: Recording
  /** Whether this model call may be made. */
  mayAsk(call: StepModelCall): Promise<boolean>
  spent(usage: StepUsage): Promise<void>
  /** It waits before it asks its model again, or is done with that. */
  waits(at?: number): void
  /** What came of a call from before, if anybody knows. */
  cameOf(call: StepCall): Promise<StepCall['result']>
  /** Who decides about a tool call, in place of the agent's own `onToolCall`. */
  gateOf(agent: string, callId: string): ToolCallGate | undefined
  /** Runs a tool, sooner or later. */
  use(agent: string, tool: AnyTool, input: unknown, context: StepToolContext): Promise<StepToolOutcome>
}

/** How far a run got, to go on from there. */
export interface RunProgress {
  readonly loop: InFlightTaskCheckpoint
  /** Our own ids for the tool calls it waits for, by position. */
  readonly callIds?: readonly string[]
  /** How often the model has answered. The loop begins to count anew when it has an answer corrected. */
  readonly answers: number
  /** An answer that did not fit the schema is being corrected. That is done once. */
  readonly corrected?: boolean
  /** Digest of what its thinking is signed for: the model, the prompt, and the tools. */
  readonly setup: string
}

export interface AgentRun {
  readonly step: string
  readonly agent: StepAgent
  readonly prompt: string
  /** What tools and `onToolCall` are told of the work they belong to. */
  readonly ids: Pick<RunOptions, 'runId' | 'executionId'>
  /** Go on from here. Without it the agent begins with the prompt. */
  readonly progress?: RunProgress
  /** It is told this first when it goes on. */
  readonly say?: string
  /**
   * Called each time it has got further, and waited for. With `flush` tools are
   * about to run, and what they do cannot be taken back.
   */
  readonly keep: (progress: RunProgress, flush: boolean, calls: readonly StepCall[]) => Promise<void>
}

/** With an answer, also how far it got with that, unless it was another program. */
export interface AgentAnswer extends AgentRunResult {
  readonly reached?: RunProgress
}

/**
 * Work until there is an answer, or a reason why there is none. A model call that
 * fails is made again when what was wrong may pass, from where the run was then.
 */
export async function askAgent(
  { step, agent: config, prompt, ids, progress, say, keep }: AgentRun, host: StepHost,
): Promise<AgentAnswer> {
  const { name, model, backend, maxToolOutputChars, maxTurns = Infinity } = config
  const { idleTimeoutMs, retryDelaysMs } = host.limits
  let adapter: LLMAdapter | undefined
  try {
    if (!backend) adapter = await adapterFor(config)
  } catch (error) {
    return resultOf({ error })
  }

  const call: StepModelCall = { step, agent: name, ...(model !== undefined ? { model } : {}) }
  const calls = new Calls(progress)
  const registry = register(config, host)
  const setup = setupOf(config, registry)
  // It can stand for a session, such as a container, which has to outlive a model call that fails.
  const shell = config.shellExecutor && new RunScopedShellExecutor(config.shellExecutor)
  const agent = new Agent(
    {
      ...config,
      adapter,
      // The adapter keeps to it. One that somebody else has made cannot, and is refused.
      egressPolicy: config.adapter && config.egressPolicy,
      shellExecutor: shell,
      customTools: undefined,
      // Our own count takes the place of the loop's, which takes running out of turns for an answer.
      maxTurns: Infinity,
    } satisfies AgentConfig,
    registry,
    new StepToolExecutor(
      registry,
      maxToolOutputChars !== undefined ? { maxToolOutputChars } : {},
      (toolName, input, { toolCallId }) => ({ step, callId: calls.take(toolName, input, toolCallId) }),
      (callId) => host.gateOf(name, callId),
    ),
  )
  const program = backend && await agent[LOOP_RUNNER]()
  if (program) watch(program, call, host)

  let reached = progress && takenUp(progress, config, setup)
  /** With its last answer. */
  let end: RunProgress | undefined
  let answers = progress?.answers ?? 0
  let corrected = false
  /** The last answer was meant to be the end. */
  let finished = false
  /** Why the model is not asked again, when that is not up to the list. */
  let over: Error | undefined
  /** How many times in a row it has failed to get any further. */
  let tries = 0
  /** What it is told before its model is asked next. */
  let toSay: string | undefined
  /** Nobody can tell whether a request leaves. Of another program's, none leaves from here. */
  const unseen = adapter !== undefined && !honorsCallTransport(adapter)
  /** The last model call got as far as sending one, or may have. */
  let sent = unseen
  const send: typeof globalThis.fetch = (...request) => {
    sent = true
    return (config.fetch ?? globalThis.fetch)(...request)
  }
  const go = (): Promise<AgentRunResult> => agent.run(prompt, {
    ...ids,
    taskId: step,
    ...(host.recording ? { journal: host.recording.recorder } : {}),
    abortSignal: host.signal,
    ...(reached ? { resumeState: reached.loop } : {}),
    onCheckpoint: async ({ conversationLineage, journalSeq, ...loop }) => {
      const callIds = calls.expect(loop.pendingToolCalls)
      finished = loop.phase === 'completed'
      const now: RunProgress = {
        // What a run adds up to is of no use here, and would be stored a second time.
        loop: { ...loop, messages: [], toolCalls: [] },
        ...(callIds.length > 0 ? { callIds } : {}),
        answers,
        ...(corrected ? { corrected } : {}),
        setup,
      }
      if (finished) end = now
      // Before the first answer there is nothing to go on from. Whether the last one
      // fits a schema is not known yet, and it is stored by whoever gets it.
      if (answers === 0 || finished) return
      // A loop that is told to stop hands in what it has once more.
      if (reached && same(reached.loop, loop)) return
      // An answer that nothing can go on from would have it try for ever.
      if (answers > (reached?.answers ?? 0)) tries = 0
      reached = now
      await keep(reached, flushes(loop), callsOf(loop, callIds, { step, agent: name }))
    },
    loopHooks: {
      idleTimeoutMs,
      strictCheckpoints: true,
      // What there is to do, and what the steps before it came to.
      keepFirstMessage: true,
      maxRetries: 0,
      ...(config.fetch !== undefined || !unseen ? { fetch: send } : {}),
      beforeModelCall: async () => {
        sent = unseen
        // It is asked after its last answer only when that did not fit the schema. The
        // agent sees to it that this happens once, but begins anew with every try.
        if (finished && corrected) over = new StructuredOutputValidationError()
        corrected ||= finished
        finished = false
        if (answers >= maxTurns) {
          over = new StepError('STEP_MAX_TURNS', step, `Step "${step}" failed: agent "${name}" asked the model `
            + `${maxTurns} times, which is its maxTurns, and there is still no answer.`)
        }
        if (over || !await host.mayAsk(call)) return { stop: true }
        const words = toSay
        toSay = undefined
        return words !== undefined ? { say: words } : undefined
      },
      onModelUsage: ({ purpose, model, usage, estimated, outcome }) => {
        if (purpose === 'answer' && outcome === 'completed') answers++
        return host.spent({ ...call, model, purpose, usage, estimated, outcome })
      },
    },
  })

  /** What is known of calls from before is their result, and the loop does not look at them, or at their tools, again. */
  const withResults = async (from: RunProgress): Promise<RunProgress> => {
    const { loop, callIds = [] } = from
    const of = { step, agent: name }
    const results = await Promise.all(callsOf(loop, callIds, of).map((one) => one.result ? undefined : host.cameOf(one)))
    // What was found out while it was told to stop may not be all there is to know.
    if (host.signal.aborted || !results.some(Boolean)) return from
    const pendingToolCalls = loop.pendingToolCalls!.map((pending, i) => {
      const result = results[i]
      return result ? { ...pending, commit: commitOf({ block: pending.call }, result.words, !result.ok) } : pending
    })
    const next = { ...from, loop: { ...loop, pendingToolCalls } }
    await keep(next, false, callsOf(next.loop, callIds, of))
    return next
  }

  try {
    if (reached && !host.ending.aborted) reached = await withResults(reached)
    const beginning = reached
    for (;;) {
      // Nothing begins any more then, not even a tool that was asked for before a restart.
      if (host.ending.aborted) return resultOf()
      // Before its time begins to run.
      if (program && !await host.mayAsk(call)) return resultOf()
      corrected = reached?.corrected ?? false
      finished = false
      // It is not stored before there is an answer after it that it goes on from.
      toSay = reached === beginning ? say : undefined
      if (reached) host.recording?.cover(reached.loop.conversationMessages, { taskId: step, agentName: name })
      const result = await go()
      if (over) return resultOf({ error: over })
      const { error, errorInfo } = result
      // What was cut off looks like a failure that may pass, but nobody tries again.
      const wait = !host.ending.aborted && error instanceof Error && isPassing(error, errorInfo, sent)
        ? retryDelay(error, ++tries, retryDelaysMs)
        : undefined
      if (wait === undefined) return { ...result, reached: end }
      host.waits(Date.now() + wait)
      await abortableDelay(Math.min(wait, MAX_TIMER_MS), host.ending)
      host.waits()
    }
  } finally {
    // Both were started for this run alone, and may not end by themselves.
    if (program) await dispose(program)
    await shell?.release()
  }
}

/** A timer that is set for longer than this goes off at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1

/** What the agent would make for itself. It is made here because the agent does not say which one it has. */
async function adapterFor(
  { adapter, provider = 'anthropic', apiKey, baseURL, region, egressPolicy }: StepAgent,
): Promise<LLMAdapter> {
  return adapter ?? createAdapter(provider, apiKey, baseURL, region, egressPolicy)
}

/** A result with nothing but this in it. Without anything, it is that of work that was ended from outside. */
export function resultOf(more: Partial<AgentRunResult> = {}): AgentRunResult {
  return { ...NOTHING, messages: [], toolCalls: [], success: false, ...more }
}

const NOTHING = { output: '', tokenUsage: { input_tokens: 0, output_tokens: 0 } } as const

// ---------------------------------------------------------------------------
// Other programs
// ---------------------------------------------------------------------------

/**
 * Another program asks its models as it likes. So it is asked about before each
 * time it is started, and what it says it has used is counted afterwards. The
 * first time has been asked about already.
 */
function watch(program: AgentBackend, call: StepModelCall, host: StepHost): void {
  const run = program.run.bind(program)
  let starts = 0
  program.run = async (messages, options = {}) => {
    const nothing = { ...NOTHING, messages: [], toolCalls: [], turns: 0 }
    if (starts++ > 0 && !await host.mayAsk(call)) return { ...nothing, stopped: true }
    const signal = options.abortSignal ?? host.signal
    if (signal.aborted) return { ...nothing, aborted: true }
    let timer: NodeJS.Timeout | undefined
    /** One that does not listen would go on without us. */
    const end = (): void => { timer = setTimeout(() => void dispose(program), host.limits.stopWaitMs) }
    signal.addEventListener('abort', end, { once: true })
    try {
      const result = await run(messages, options).catch((error: unknown) => {
        // That it was ended says more than how it took it.
        if (signal.aborted) return nothing
        throw error
      })
      const { aborted } = signal
      const { tokenUsage: usage } = result
      if (usage.input_tokens + usage.output_tokens > 0) {
        await host.spent({ ...call, purpose: 'answer', usage, estimated: false, outcome: aborted ? 'cancelled' : 'completed' })
      }
      // Some hand in what they have when they are told to stop, as if it were an answer.
      return aborted ? { ...result, aborted } : result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', end)
    }
  }
}

async function dispose(program: AgentBackend & { dispose?(): unknown }): Promise<void> {
  await program.dispose?.()
}

// ---------------------------------------------------------------------------
// Going on
// ---------------------------------------------------------------------------

/** Nothing has happened between the two. Messages are never changed in place, so the same object is the same message. */
function same(a: InFlightTaskCheckpoint, b: InFlightTaskCheckpoint): boolean {
  const done = ({ pendingToolCalls = [] }: InFlightTaskCheckpoint): number =>
    pendingToolCalls.filter(({ commit }) => commit).length
  return a.phase === b.phase && a.turns === b.turns && done(a) === done(b)
    && a.conversationMessages.length === b.conversationMessages.length
    && a.conversationMessages.every((message, i) => message === b.conversationMessages[i])
}

/** Tools are about to run, and none of them has a result yet. */
function flushes({ pendingToolCalls }: InFlightTaskCheckpoint): boolean {
  return pendingToolCalls?.some(({ commit }) => commit) === false
}

/** Providers refuse thinking that was signed for another prompt, or for other tools. */
function takenUp(progress: RunProgress, { model }: StepAgent, setup: string): RunProgress {
  if (progress.setup === setup || !bindsThinkingToHistory(model)) return progress
  const { loop } = progress
  return { ...progress, setup, loop: { ...loop, conversationMessages: releaseThinking(loop.conversationMessages) } }
}

/** To go on from an answer, because there is something to say to it. */
export function afterAnswer({ loop: { finalOutput: _output, truncated: _truncated, ...loop }, setup }: RunProgress): RunProgress {
  return { loop: { ...loop, phase: 'awaiting_model', conversationMessages: withoutSilence(loop.conversationMessages) }, answers: 0, setup }
}

function setupOf(
  { model, systemPrompt, toolPreset, tools, disallowedTools, outputSchema }: StepAgent, registry: ToolRegistry,
): string {
  const shown = [
    model, systemPrompt, toolPreset, tools, disallowedTools,
    outputSchema && zodToJsonSchema(outputSchema), registry.toToolDefs(),
  ]
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex')
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** The calls that the loop waits for, as others see them. */
function callsOf(
  { pendingToolCalls = [] }: InFlightTaskCheckpoint, ids: readonly string[], of: Pick<StepCall, 'step' | 'agent'>,
): readonly StepCall[] {
  return pendingToolCalls.map(({ call, commit }, i) => ({
    ...of,
    callId: ids[i]!,
    tool: call.name,
    input: call.input,
    ...(commit ? { result: { words: commit.result.content, ok: commit.result.is_error !== true } } : {}),
  }))
}

/** All of its tools, built-in ones too, each of them handed to the list instead of being run. */
function register({ name: agent, customTools = [] }: StepAgent, host: StepHost): ToolRegistry {
  const registry = new ToolRegistry()
  const handed = (tool: AnyTool): AnyTool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    llmInputSchema: tool.llmInputSchema,
    maxOutputChars: tool.maxOutputChars,
    consequential: tool.consequential,
    // The executor below has added what is missing in the type.
    execute: async (input, context) => {
      const given = await host.use(agent, tool, input, context as StepToolContext)
      if (!('settled' in given)) return given
      ;(context as Told).settle(given.settled)
      return { data: '' }
    },
  })
  for (const tool of BUILT_IN_TOOLS) registry.register(handed(tool))
  for (const tool of customTools) registry.register(handed(tool as AnyTool), { runtimeAdded: true })
  return registry
}

/** The tool calls of the model's last answer, each with an id of our own. */
class Calls {
  #calls: readonly { readonly id: string; readonly call: PendingToolCallCheckpoint['call']; taken: boolean }[] = []

  /** Calls that were waited for when the program ended keep the ids they were stored with. */
  constructor(progress?: RunProgress) {
    this.expect(progress?.loop.pendingToolCalls, progress?.callIds)
  }

  /** The loop waits for these. Between two answers it waits for none, so those of one answer get their ids once. */
  expect(pending: readonly PendingToolCallCheckpoint[] = [], ids: readonly string[] = []): readonly string[] {
    if (pending[0]?.call !== this.#calls[0]?.call) {
      this.#calls = pending.map(({ call }, i) => ({ id: ids[i] ?? randomUUID(), call, taken: false }))
    }
    return this.#calls.map(({ id }) => id)
  }

  /** The id of the call that is being made. Its input is the very object the model's answer had. */
  take(name: string, input: unknown, toolCallId: string | undefined): string {
    const found = this.#calls.find(({ taken, call }) =>
      !taken && call.input === input && call.name === name && call.id === toolCallId)
    if (found === undefined) throw new Error('This tool call is not one the step is waiting for.')
    found.taken = true
    return found.id
  }
}

/** What a handed tool is told beyond what the tool behind it is. */
interface Told extends StepToolContext {
  /** This is what came of the call, and nothing of it is checked or changed any more. */
  settle(result: ToolResult<unknown>): void
}

class StepToolExecutor extends ToolExecutor {
  constructor(
    registry: ToolRegistry,
    options: ToolExecutorOptions,
    private readonly about: (
      toolName: string, input: unknown, context: ToolUseContext,
    ) => Pick<StepToolContext, 'step' | 'callId'>,
    private readonly gateOf: (callId: string) => ToolCallGate | undefined,
  ) {
    super(registry, options)
  }

  override async execute(
    toolName: string,
    input: Record<string, unknown>,
    context: ToolUseContext,
    options?: ToolExecutorExecutionOptions,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<ToolResult<any>> {
    const about = this.about(toolName, input, context)
    const onToolCall = this.gateOf(about.callId)
    let settled: ToolResult<unknown> | undefined
    const told: Told = { ...context, ...about, settle: (result) => { settled = result } }
    // A copy, because a tool may use it up, and the call may have to be made again.
    const executed = await super.execute(toolName, structuredClone(input), told, { ...options, ...(onToolCall ? { onToolCall } : {}) })
    return settled ?? executed
  }
}
