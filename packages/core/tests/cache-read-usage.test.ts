/**
 * `TokenUsage.cache_read_input_tokens`: every adapter reads it from its
 * provider, everything that adds usages keeps it, and it stays absent (not 0)
 * when the provider did not report it.
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LanguageModel } from 'ai'
import { z } from 'zod'

const sdk = vi.hoisted(() => ({
  openai: vi.fn(),
  anthropicCreate: vi.fn(),
  anthropicStream: vi.fn(),
  bedrock: vi.fn(),
  gemini: vi.fn(),
  geminiStream: vi.fn(),
  generateText: vi.fn(),
  streamText: vi.fn(),
}))

vi.mock('openai', () => {
  const Client = vi.fn(() => ({ chat: { completions: { create: sdk.openai } } }))
  return { default: Client, OpenAI: Client, AzureOpenAI: Client }
})
vi.mock('@anthropic-ai/sdk', () => {
  const Client = vi.fn(() => ({ messages: { create: sdk.anthropicCreate, stream: sdk.anthropicStream } }))
  return { default: Client, Anthropic: Client }
})
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: vi.fn(() => ({ send: sdk.bedrock })),
  ConverseCommand: vi.fn((input: unknown) => ({ input, kind: 'chat' })),
  ConverseStreamCommand: vi.fn((input: unknown) => ({ input, kind: 'stream' })),
}))
vi.mock('@google/genai', () => ({
  GoogleGenAI: vi.fn(() => ({
    models: { generateContent: sdk.gemini, generateContentStream: sdk.geminiStream },
  })),
  FunctionCallingConfigMode: { AUTO: 'AUTO' },
}))
vi.mock('ai', async (importOriginal) => ({
  ...await importOriginal<typeof import('ai')>(),
  generateText: sdk.generateText,
  streamText: sdk.streamText,
}))

import { defineEvalSet, defineScorer, InMemoryEvalStore, runEvalSet } from '../src/eval/index.js'
import { loadEvalReport, writeEvalReport } from '../src/eval/file.js'
import { Agent, OpenMultiAgent, InMemoryStore, defineTool, ToolExecutor, ToolRegistry } from '../src/index.js'
import type { RunEvent } from '../src/journal/events.js'
import { foldJournalTail } from '../src/journal/tail-replay.js'
import { AISdkAdapter } from '../src/llm/ai-sdk.js'
import { AnthropicAdapter } from '../src/llm/anthropic.js'
import { AzureOpenAIAdapter } from '../src/llm/azure-openai.js'
import { BedrockAdapter } from '../src/llm/bedrock.js'
import { CopilotAdapter } from '../src/llm/copilot.js'
import { DeepSeekAdapter } from '../src/llm/deepseek.js'
import { GeminiAdapter } from '../src/llm/gemini.js'
import { OpenAIAdapter } from '../src/llm/openai.js'
import { Checkpoint } from '../src/memory/checkpoint.js'
import {
  BatchingTraceSink,
  InMemoryTraceStore,
  TraceStoreExporter,
} from '../src/observability/index.js'
import type {
  AgentConfig,
  AgentRunResult,
  CheckpointSnapshotV4,
  InFlightTaskCheckpoint,
  LLMAdapter,
  LLMResponse,
  TaskProfiler,
  TokenUsage,
} from '../src/types.js'
import { addUsage, callUsage } from '../src/utils/usage.js'
import { evalRecord } from './helpers/eval-store-contract.js'
import { chatOpts, collectEvents, textMsg } from './helpers/llm-fixtures.js'

async function* each(items: readonly unknown[]): AsyncGenerator<unknown> {
  for (const item of items) yield item
}

beforeEach(() => vi.clearAllMocks())

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/** Answer both request styles of the OpenAI SDK with `usage`. */
function serveOpenAI(usage: unknown): void {
  sdk.openai.mockImplementation(async (body: { stream?: boolean }) => body.stream
    ? each([
        { id: 'c', model: 'm', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: null },
        { id: 'c', model: 'm', choices: [], usage },
      ])
    : {
        id: 'c', model: 'm', usage,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      })
}

function serveAnthropic(usage: unknown): void {
  const message = { id: 'm', content: [{ type: 'text', text: 'ok' }], model: 'm', stop_reason: 'end_turn', usage }
  sdk.anthropicCreate.mockResolvedValue(message)
  sdk.anthropicStream.mockReturnValue(Object.assign(each([]), { finalMessage: async () => message }))
}

function serveBedrock(usage: unknown): void {
  sdk.bedrock.mockImplementation(async (command: { kind: string }) => command.kind === 'stream'
    ? { $metadata: {}, stream: each([{ messageStop: { stopReason: 'end_turn' } }, { metadata: { usage } }]) }
    : { $metadata: {}, output: { message: { content: [{ text: 'ok' }] } }, stopReason: 'end_turn', usage })
}

function serveGemini(usageMetadata: unknown): void {
  const candidates = [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }]
  sdk.gemini.mockResolvedValue({ candidates, usageMetadata })
  sdk.geminiStream.mockResolvedValue(each([{ candidates, usageMetadata }]))
}

function serveAiSdk(usage: unknown): void {
  const response = { id: 'r', modelId: 'm' }
  sdk.generateText.mockResolvedValue({ text: 'ok', toolCalls: [], finishReason: 'stop', usage, response })
  sdk.streamText.mockReturnValue({
    fullStream: each([{ type: 'finish', finishReason: 'stop', totalUsage: usage }]),
    response: Promise.resolve(response),
    totalUsage: Promise.resolve(usage),
  })
}

const openAIFormat = (cached?: number) => ({
  prompt_tokens: 100,
  completion_tokens: 7,
  ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
})

/** Each case answers with 100 input tokens, `cached` of them read from cache. */
const ADAPTERS: Array<[string, () => LLMAdapter, (cached?: number) => void]> = [
  ['OpenAI', () => new OpenAIAdapter('key'), (cached) => serveOpenAI(openAIFormat(cached))],
  ['Azure OpenAI', () => new AzureOpenAIAdapter('key', 'https://example.openai.azure.com', 'v1'),
    (cached) => serveOpenAI(openAIFormat(cached))],
  ['Copilot', () => new CopilotAdapter('token'), (cached) => serveOpenAI(openAIFormat(cached))],
  ['DeepSeek', () => new DeepSeekAdapter('key'), (cached) => serveOpenAI({
    prompt_tokens: 100,
    completion_tokens: 7,
    ...(cached !== undefined
      ? { prompt_cache_hit_tokens: cached, prompt_cache_miss_tokens: 100 - cached }
      : {}),
  })],
  ['Moonshot over the OpenAI adapter', () => new OpenAIAdapter('key'), (cached) => serveOpenAI({
    prompt_tokens: 100, completion_tokens: 7, ...(cached !== undefined ? { cached_tokens: cached } : {}),
  })],
  // Anthropic and Bedrock report cached tokens beside the uncached ones.
  ['Anthropic', () => new AnthropicAdapter('key'), (cached) => serveAnthropic({
    input_tokens: 100 - (cached ?? 0),
    output_tokens: 7,
    cache_read_input_tokens: cached ?? null,
    cache_creation_input_tokens: null,
  })],
  ['Bedrock', () => new BedrockAdapter('us-east-1'), (cached) => serveBedrock({
    inputTokens: 100 - (cached ?? 0),
    outputTokens: 7,
    ...(cached !== undefined ? { cacheReadInputTokens: cached } : {}),
  })],
  ['Gemini', () => new GeminiAdapter('key'), (cached) => serveGemini({
    promptTokenCount: 100,
    candidatesTokenCount: 7,
    ...(cached !== undefined ? { cachedContentTokenCount: cached } : {}),
  })],
  ['AI SDK', () => new AISdkAdapter({} as LanguageModel), (cached) => serveAiSdk({
    inputTokens: 100, outputTokens: 7, inputTokenDetails: { cacheReadTokens: cached },
  })],
]

async function streamedUsage(adapter: LLMAdapter): Promise<TokenUsage> {
  const events = await collectEvents(adapter.stream([textMsg('user', 'Hi')], chatOpts()))
  const done = events.find((event) => event.type === 'done')
  return (done!.data as LLMResponse).usage
}

const chatUsage = async (adapter: LLMAdapter): Promise<TokenUsage> =>
  (await adapter.chat([textMsg('user', 'Hi')], chatOpts())).usage

describe.each(ADAPTERS)('%s adapter', (_name, create, serve) => {
  beforeEach(() => {
    // Copilot exchanges its GitHub token before the first request.
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ token: 'session', expires_at: Date.now() / 1000 + 3_600 }),
    }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each([['chat()', chatUsage], ['stream()', streamedUsage]])(
    '%s reports cache reads as part of the input, a miss as 0, and nothing when unreported',
    async (_method, usageOf) => {
      serve(80)
      expect(await usageOf(create())).toStrictEqual({
        input_tokens: 100, output_tokens: 7, cache_read_input_tokens: 80,
      })
      serve(0)
      expect(await usageOf(create())).toStrictEqual({
        input_tokens: 100, output_tokens: 7, cache_read_input_tokens: 0,
      })
      serve(undefined)
      expect(await usageOf(create())).toStrictEqual({ input_tokens: 100, output_tokens: 7 })
    },
  )
})

describe('counts an adapter leaves out', () => {
  it.each([['chat()', chatUsage], ['stream()', streamedUsage]])(
    '%s ignores the AI SDK 5 field, which may not be part of the input',
    async (_method, usageOf) => {
      serveAiSdk({ inputTokens: 3, outputTokens: 7, cachedInputTokens: 5_491 })
      expect(await usageOf(new AISdkAdapter({} as LanguageModel)))
        .toStrictEqual({ input_tokens: 3, output_tokens: 7 })
    },
  )

  it.each([
    ['more than the input', 101],
    ['negative', -1],
    ['not a number', Number.NaN],
    ['null', null],
  ])('drops a count that is %s', (_name, cached) => {
    expect(callUsage(100, 7, cached)).toStrictEqual({ input_tokens: 100, output_tokens: 7 })
  })
})

// ---------------------------------------------------------------------------
// Adding usages up
// ---------------------------------------------------------------------------

const hit = (input: number, cached: number): TokenUsage =>
  ({ input_tokens: input, output_tokens: 1, cache_read_input_tokens: cached })
const unreported = (input: number): TokenUsage => ({ input_tokens: input, output_tokens: 1 })

/** Replies in order: text, or a call to `tool` when the entry names one. */
function scripted(
  replies: ReadonlyArray<{ readonly usage: TokenUsage; readonly text?: string; readonly tool?: string }>,
): LLMAdapter {
  let index = 0
  return {
    name: 'scripted',
    async chat(): Promise<LLMResponse> {
      const reply = replies[index++]
      if (reply === undefined) throw new Error('No scripted reply left.')
      return {
        id: `r${index}`,
        content: reply.tool !== undefined
          ? [{ type: 'tool_use', id: `call-${index}`, name: reply.tool, input: {} }]
          : [{ type: 'text', text: reply.text ?? 'done' }],
        model: 'mock-model',
        stop_reason: reply.tool !== undefined ? 'tool_use' : 'end_turn',
        usage: reply.usage,
      }
    },
    async *stream() { /* unused */ },
  }
}

/** A tool that spent tokens of its own, as `delegate_to_agent` does. */
const askHelper = (usage: TokenUsage) => defineTool({
  name: 'ask_helper',
  description: 'Ask a helper.',
  inputSchema: z.object({}),
  execute: async () => ({ data: 'answer', metadata: { tokenUsage: usage } }),
})

function worker(adapter: LLMAdapter, extra: Partial<AgentConfig> = {}): AgentConfig {
  return { name: 'worker', model: 'mock-model', adapter, ...extra }
}

describe('addUsage', () => {
  it('keeps the count when either side reported it, and only then', () => {
    expect(addUsage(hit(10, 4), hit(20, 0))).toStrictEqual({
      input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 4,
    })
    expect(addUsage(unreported(10), hit(20, 5))).toStrictEqual({
      input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 5,
    })
    expect(addUsage(unreported(10), unreported(20))).toStrictEqual({ input_tokens: 30, output_tokens: 2 })
  })

  it('reads null as unreported, since raw Anthropic usage has it', () => {
    const raw = { ...unreported(10), cache_read_input_tokens: null } as unknown as TokenUsage
    expect(addUsage(raw, unreported(20))).toStrictEqual({ input_tokens: 30, output_tokens: 2 })
  })
})

describe('usage totals', () => {
  it('sums model calls and tool-reported usage in one agent run', async () => {
    const result = await new OpenMultiAgent().runAgent(worker(scripted([
      { usage: hit(100, 80), tool: 'ask_helper' },
      { usage: unreported(50) },
    ]), { customTools: [askHelper(hit(40, 30))] }), 'go')

    expect(result.tokenUsage).toStrictEqual({
      input_tokens: 190, output_tokens: 3, cache_read_input_tokens: 110,
    })
  })

  it('sums both attempts of a structured-output retry', async () => {
    const registry = new ToolRegistry()
    const agent = new Agent(worker(scripted([
      { usage: hit(100, 10), text: 'not json' },
      { usage: hit(120, 100), text: '{"ok":true}' },
    ]), { outputSchema: z.object({ ok: z.boolean() }) }), registry, new ToolExecutor(registry))

    const result = await agent.run('go')

    expect(result.structured).toEqual({ ok: true })
    expect(result.tokenUsage).toStrictEqual({
      input_tokens: 220, output_tokens: 2, cache_read_input_tokens: 110,
    })
    expect(agent.getState().tokenUsage).toStrictEqual(result.tokenUsage)
  })

  it('sums tasks and retries of a team run, and shows the count to estimateCost', async () => {
    const priced: TokenUsage[] = []
    let attempts = 0
    const oma = new OpenMultiAgent({
      maxCostBudget: 100,
      estimateCost: (usage) => { priced.push(usage); return 0 },
    })
    const flaky: AgentConfig = {
      ...worker(scripted([{ usage: hit(60, 50) }, { usage: hit(70, 60) }])),
      name: 'flaky',
      // The first attempt spends tokens and then fails, so the task retries.
      afterRun: (result: AgentRunResult): AgentRunResult => ++attempts === 1
        ? { ...result, success: false, output: 'try again' }
        : result,
    }
    const team = oma.createTeam('team', {
      name: 'team', agents: [worker(scripted([{ usage: hit(30, 20) }])), flaky], sharedMemory: false,
    })
    const result = await oma.runTasks(team, [
      { title: 'steady', description: 'go', assignee: 'worker' },
      { title: 'flaky', description: 'go', assignee: 'flaky', maxRetries: 1, retryDelayMs: 0 },
    ])

    const total = { input_tokens: 160, output_tokens: 3, cache_read_input_tokens: 130 }
    expect(attempts).toBe(2)
    expect(result.totalTokenUsage).toStrictEqual(total)
    expect(result.metrics?.totalTokens).toStrictEqual(total)
    expect(priced.reduce((sum, usage) => sum + (usage.cache_read_input_tokens ?? 0), 0)).toBe(130)
  })

  it('leaves the count out of every total when no call reported it', async () => {
    const oma = new OpenMultiAgent()
    const team = oma.createTeam('team', {
      name: 'team', agents: [worker(scripted([{ usage: unreported(30) }]))], sharedMemory: false,
    })
    const result = await oma.runTasks(team, [{ title: 't', description: 'go', assignee: 'worker' }])

    const total = { input_tokens: 30, output_tokens: 1 }
    expect(result.totalTokenUsage).toStrictEqual(total)
    expect(result.metrics?.totalTokens).toStrictEqual(total)
    expect(result.agentResults.get('worker')?.tokenUsage).toStrictEqual(total)
  })

  it.each([
    ['an agent run', (oma: OpenMultiAgent, agent: AgentConfig) => oma.runAgent(agent, 'go')],
    ['a task run', (oma: OpenMultiAgent, agent: AgentConfig) => oma.runTasks(
      oma.createTeam('team', { name: 'team', agents: [agent], sharedMemory: false }),
      [{ title: 't', description: 'go', assignee: 'worker' }],
    )],
  ])('does not count cached tokens twice against the token budget of %s', async (_name, run) => {
    const statusWith = async (maxTokenBudget: number) =>
      (await run(new OpenMultiAgent({ maxTokenBudget }), worker(scripted([{ usage: hit(100, 90) }]))))
        .status?.code

    expect(await statusWith(101)).toBe('ok')
    expect(await statusWith(100)).toBe('budget_exhausted')
  })
})

describe('stored usage', () => {
  it('survives a checkpoint, and a restored task keeps adding to it', async () => {
    const store = new InMemoryStore()
    const abort = new AbortController()
    const team = (oma: OpenMultiAgent, adapter: LLMAdapter) => oma.createTeam('team', {
      name: 'team',
      agents: [worker(adapter, {
        customTools: [defineTool({
          name: 'step',
          description: 'One step.',
          inputSchema: z.object({}),
          execute: async () => { abort.abort(); return { data: 'ok' } },
        })],
      })],
      sharedMemory: false,
    })
    const first = new OpenMultiAgent()
    await first.runTasks(
      team(first, scripted([{ usage: hit(100, 80), tool: 'step' }])),
      [{ title: 't', description: 'go', assignee: 'worker' }],
      { checkpoint: { store }, abortSignal: abort.signal },
    )
    const snapshot = await new Checkpoint(store).loadLatest() as CheckpointSnapshotV4
    expect(snapshot.inFlightTasks[0]!.tokenUsage).toStrictEqual(hit(100, 80))

    const second = new OpenMultiAgent()
    const result = await second.restore(
      team(second, scripted([{ usage: hit(120, 100) }])), { checkpoint: { store } },
    )
    expect(result.totalTokenUsage).toStrictEqual({
      input_tokens: 220, output_tokens: 2, cache_read_input_tokens: 180,
    })
  })

  it('refuses a checkpoint whose count is not a token count', async () => {
    const store = new InMemoryStore()
    const checkpoint = new Checkpoint(store)
    const state = inFlight({ ...hit(10, 1), cache_read_input_tokens: -1 })
    await checkpoint.save({
      version: 3,
      mode: 'runTasks',
      createdAt: new Date(0).toISOString(),
      identity: { runId: 'run-1', attempt: 1, lastTraceId: 't', lastRootSpanId: 's' },
      queue: { version: 1, tasks: [], pending: [], inProgress: [], completed: [], failed: [], blocked: [], skipped: [] },
      completedTaskResults: [],
      inFlightTasks: [state],
    } as never)

    await expect(checkpoint.loadLatest()).rejects.toThrow('is not a checkpoint snapshot')
  })

  it('is added from the journal when a restore replays its tail', () => {
    const event = {
      seq: 5, timestampUnixMs: 0, runId: 'run-1', attempt: 1, taskId: 'task-1', agentName: 'worker',
      type: 'assistant/message',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'step', input: {} }] },
      origin: 'response',
      usage: hit(20, 15),
    }
    const call = {
      ...event, seq: 6, type: 'tool/call', call: { type: 'tool_use', id: 'c1', name: 'step', input: {} },
    }
    const fold = foldJournalTail([inFlight(hit(10, 5))], [event, call] as unknown as RunEvent[], 4)

    expect(fold.discardReason).toBeUndefined()
    expect(fold.tasks[0]!.tokenUsage).toStrictEqual({
      input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 20,
    })
  })

  it('is summed in an evaluation report and read back from its file', async () => {
    const usages = [hit(10, 5), hit(20, 15)]
    const report = await runEvalSet(
      defineEvalSet({ name: 'set', version: '1', cases: [{ id: 'a', input: 'a' }, { id: 'b', input: 'b' }] }),
      async () => ({
        output: 'ok',
        result: { success: true, output: 'ok', messages: [], toolCalls: [], tokenUsage: usages.pop()! },
      }),
      { scorers: [defineScorer({ name: 'any', version: '1', score: () => ({ score: 1 }) })], concurrency: 1 },
    )
    const total = { input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 20 }
    expect(report.totals.tokens).toStrictEqual(total)

    const path = join(await mkdtemp(join(tmpdir(), 'oma-cache-read-')), 'report.json')
    await writeEvalReport(report, { format: 'json', path })
    expect((await loadEvalReport(path)).totals.tokens).toStrictEqual(total)
  })

  it('is kept in an evaluation record, and refused when it is not a token count', async () => {
    const store = new InMemoryEvalStore()
    await store.append([{ ...evalRecord(), usage: { tokens: hit(10, 5) } }])
    expect((await store.query({})).items[0]?.usage?.tokens).toStrictEqual(hit(10, 5))

    await expect(store.append([{ ...evalRecord(), usage: { tokens: hit(10, -5) } }]))
      .rejects.toThrow('usage.tokens.cache_read_input_tokens')
  })

  function inFlight(tokenUsage: TokenUsage): InFlightTaskCheckpoint {
    return {
      taskId: 'task-1',
      assignee: 'worker',
      phase: 'awaiting_model',
      conversationMessages: [textMsg('user', 'go')],
      messages: [],
      tokenUsage,
      toolCalls: [],
      turns: 1,
    }
  }
})

// ---------------------------------------------------------------------------
// Traces
// ---------------------------------------------------------------------------

describe('traced usage', () => {
  async function traced(run: (oma: OpenMultiAgent) => Promise<{ readonly identity?: { readonly runId: string } }>, config = {}) {
    const store = new InMemoryTraceStore()
    const sink = new BatchingTraceSink(new TraceStoreExporter(store), {
      diagnostics: 'silent', scheduledDelayMs: 60_000,
    })
    const result = await run(new OpenMultiAgent({ ...config, observability: { sinks: [sink] } }))
    await sink.forceFlush({ timeoutMs: 500 })
    const stored = await store.getRun(result.identity!.runId)
    await sink.shutdown({ timeoutMs: 500 })
    return stored!
  }
  const KEY = 'oma.usage.cache_read_input_tokens'

  it('is on each model-call span that reported it, on the agent span, and in the stored total', async () => {
    const stored = await traced((oma) => oma.runAgent(worker(scripted([
      { usage: hit(100, 80), tool: 'ask_helper' },
      { usage: unreported(50) },
    ]), { customTools: [askHelper(unreported(1))] }), 'go'))

    const spans = (kind: string) => stored.spans.filter((span) => span.kind === kind)
    // Two calls can start in the same millisecond, so match them by turn.
    expect(new Map(spans('llm').map((span) => [span.attributes['oma.llm.turn'], span.attributes[KEY]])))
      .toEqual(new Map([[1, 80], [2, undefined]]))
    expect(spans('agent').map((span) => span.attributes[KEY])).toEqual([80])
    expect(stored.tokens).toStrictEqual({
      input_tokens: 150, output_tokens: 2, cache_read_input_tokens: 80,
    })
  })

  it('stores a reported miss as 0 and an unreported count as nothing', async () => {
    const run = (usage: TokenUsage) => traced((oma) => oma.runAgent(worker(scripted([{ usage }])), 'go'))

    expect((await run(hit(10, 0))).tokens).toStrictEqual({
      input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0,
    })
    const silent = await run(unreported(10))
    expect(silent.tokens).toStrictEqual({ input_tokens: 10, output_tokens: 1 })
    expect(silent.spans.every((span) => !(KEY in span.attributes))).toBe(true)
  })

  it.each([
    ['a usable profile', 0.9],
    ['a rejected profile', 2],
  ])('is on the routing span of the model call that profiled the goal, with %s', async (_name, confidence) => {
    const profiler: TaskProfiler = {
      version: 'test',
      profile: async () => ({
        profile: {
          evidenceSources: 'single', independentReview: 'none', conflictingObjectives: false,
          sideEffectIntent: 'none', permissionIsolation: 'none', decomposable: false,
          parallelizable: false, complexity: 'low', confidence, reasons: ['simple'], source: 'inferred',
        },
        usage: hit(40, 30),
      }),
    }
    const stored = await traced((oma) => oma.runTeam(oma.createTeam('team', {
      name: 'team', agents: [worker(scripted([{ usage: hit(10, 5) }]))], sharedMemory: false,
    }), 'Say hello'), {
      defaultModel: 'mock-model',
      executionRouting: { strategy: 'hybrid', profiler },
    })

    const span = stored.spans.find((candidate) => candidate.name === 'profile_execution_route')
    expect(span?.status).toBe(confidence === 2 ? 'error' : 'ok')
    expect(span?.attributes[KEY]).toBe(30)
    expect(stored.tokens.cache_read_input_tokens).toBe(35)
  })
})
