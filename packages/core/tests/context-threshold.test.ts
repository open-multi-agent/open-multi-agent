/**
 * When a context strategy's token threshold is reached. `MeteredProvider`
 * stands in for a provider with a real tokenizer: it counts the whole request,
 * system prompt and tool definitions included, and charges a full token per
 * Chinese character, which the four-characters-per-token estimate undercounts.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Agent } from '../src/agent/agent.js'
import { AgentRunner, type RunnerOptions } from '../src/agent/runner.js'
import { foldJournalTail } from '../src/journal/tail-replay.js'
import type { RunEvent } from '../src/journal/events.js'
import { Checkpoint } from '../src/memory/checkpoint.js'
import { InMemoryStore } from '../src/memory/store.js'
import { OpenMultiAgent, decideApproval } from '../src/index.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { defineTool, ToolRegistry } from '../src/tool/framework.js'
import { estimateTokens, tokenEstimateShortfall } from '../src/utils/tokens.js'
import type {
  CheckpointSnapshotV4,
  ContentBlock,
  ContextStrategy,
  InFlightTaskCheckpoint,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  ToolResultContent,
} from '../src/types.js'

const SENTENCE = '今天天气很好适合出门散步看书喝茶'
/** `length` Chinese characters: that many tokens, estimated at a quarter of it. */
const chinese = (length: number): string =>
  SENTENCE.repeat(Math.ceil(length / SENTENCE.length)).slice(0, length)

function countTokens(text: string): number {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0
  return han + Math.ceil((text.length - han) / 4)
}

interface MeteredRequest {
  readonly messages: LLMMessage[]
  /** Input tokens this request really used. */
  readonly tokens: number
}

/** One scripted reply: a tool call, the final text, or a failed request. */
type Reply = { readonly say?: string; readonly call?: string; readonly fail?: string }

class MeteredProvider implements LLMAdapter {
  readonly name = 'metered'
  /** Agent turns, in order. Summary calls are counted separately. */
  readonly requests: MeteredRequest[] = []
  summaries = 0

  constructor(
    private readonly replies: readonly Reply[],
    /** What the provider puts in `usage.input_tokens` for turn `index`. */
    private readonly report: (tokens: number, index: number) => number = (tokens) => tokens,
  ) {}

  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    const first = messages[0]?.content[0]
    if (first?.type === 'text' && first.text.startsWith('Summarize the following conversation')) {
      this.summaries++
      return this.respond([{ type: 'text', text: 'condensed' }], 1)
    }
    const index = this.requests.length
    const tokens = countTokens(JSON.stringify([options.systemPrompt, options.tools, messages]))
    this.requests.push({ messages: structuredClone(messages), tokens })
    const reply = this.replies[index] ?? { say: 'done' }
    if (reply.fail !== undefined) throw new Error(reply.fail)
    return this.respond([
      ...(reply.say !== undefined ? [{ type: 'text' as const, text: reply.say }] : []),
      ...(reply.call !== undefined
        ? [{ type: 'tool_use' as const, id: `call-${index}`, name: 'lookup', input: { q: reply.call } }]
        : []),
    ], this.report(tokens, index))
  }

  async *stream(): AsyncIterable<never> { /* unused: the runner calls chat() */ }

  private respond(content: ContentBlock[], inputTokens: number): LLMResponse {
    return {
      id: 'reply',
      content,
      model: 'mock-model',
      stop_reason: content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
      usage: { input_tokens: inputTokens, output_tokens: 1 },
    }
  }
}

/** A `lookup` tool that returns the next of `outputs` on each call. */
function lookupTool(outputs: ReadonlyArray<string | ToolResultContent>) {
  let calls = 0
  return defineTool({
    name: 'lookup',
    description: 'Look something up.',
    inputSchema: z.object({ q: z.string() }),
    execute: async () => {
      const output = outputs[Math.min(calls++, outputs.length - 1)]!
      return typeof output === 'string' ? { data: output } : { data: 'media', modelOutput: output }
    },
  })
}

function runnerWith(
  adapter: LLMAdapter,
  outputs: ReadonlyArray<string | ToolResultContent>,
  options: Partial<RunnerOptions>,
): AgentRunner {
  const registry = new ToolRegistry()
  registry.register(lookupTool(outputs))
  return new AgentRunner(adapter, registry, new ToolExecutor(registry), {
    model: 'mock-model',
    allowedTools: ['lookup'],
    maxTurns: 20,
    ...options,
  })
}

/** A strategy that rewrites nothing and records the size it was given. */
function recordSizes(sizes: number[]): ContextStrategy {
  return {
    type: 'custom',
    compress: (messages, estimatedTokens) => {
      sizes.push(estimatedTokens)
      return messages
    },
  }
}

const user = (text: string): LLMMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const calls = (count: number): Reply[] => Array.from({ length: count }, () => ({ call: 'next' }))

/** The reported size of `previous`, plus the estimated change up to `next`. */
function reportedPlusChange(previous: MeteredRequest, next: MeteredRequest): number {
  return previous.tokens + estimateTokens(next.messages) - estimateTokens(previous.messages)
}

const holds = (request: MeteredRequest, marker: string): boolean =>
  JSON.stringify(request.messages).includes(marker)

/** One result: about 1,000 tokens to the provider, 250 to the estimate. */
const results = [chinese(1_000)]

describe('token thresholds use reported input tokens', () => {
  it('compacts long Chinese history once its real size passes the threshold', async () => {
    const provider = new MeteredProvider(calls(5))
    await runnerWith(provider, results, {
      contextStrategy: { type: 'compact', maxTokens: 3_500, preserveRecentTurns: 1 },
    }).run([user('go')])

    /** Reported size of the request before `index`, plus the turn added since. */
    const sizeAt = (index: number): number =>
      provider.requests[index - 1]!.tokens + estimateTokens(provider.requests[index]!.messages.slice(-2))
    const compacted = provider.requests.findIndex((request) => holds(request, '[Tool result: lookup'))
    expect(compacted).toBeGreaterThan(1)
    expect(sizeAt(compacted - 1)).toBeLessThanOrEqual(3_500)
    expect(sizeAt(compacted)).toBeGreaterThan(3_500)
    // The estimate alone never gets there.
    expect(provider.requests.every((request) => estimateTokens(request.messages) < 1_500)).toBe(true)
  })

  it('leaves the same history alone while its real size is under the threshold', async () => {
    const provider = new MeteredProvider(calls(5))
    await runnerWith(provider, results, {
      contextStrategy: { type: 'compact', maxTokens: 7_000, preserveRecentTurns: 1 },
    }).run([user('go')])

    expect(provider.requests).toHaveLength(6)
    expect(provider.requests.at(-1)!.tokens).toBeGreaterThan(5_000)
    expect(provider.requests.some((request) => holds(request, 'compacted'))).toBe(false)
  })

  it('summarizes once, then waits until the shortened history has grown back', async () => {
    const provider = new MeteredProvider(calls(8))
    await runnerWith(provider, results, {
      contextStrategy: { type: 'summarize', maxTokens: 5_500 },
    }).run([user('go')])

    expect(provider.requests).toHaveLength(9)
    const summarized = provider.requests.findIndex((request) => holds(request, '[Conversation summary]'))
    expect(summarized).toBeGreaterThan(0)
    expect(provider.requests.slice(summarized).every((request) => request.tokens < 5_500)).toBe(true)
    expect(provider.summaries).toBe(1)
  })

  it('does not apply a count taken before a rewrite when later calls report none', async () => {
    // Reports stop with the first summarized request, so nothing measures the
    // shortened history. Applied to it, the last count is over the threshold
    // again on every later turn.
    const provider: MeteredProvider = new MeteredProvider(
      calls(6),
      (tokens) => provider.summaries > 0 ? 0 : tokens,
    )
    await runnerWith(provider, results, {
      contextStrategy: { type: 'summarize', maxTokens: 1_500 },
    }).run([user('go')])

    expect(provider.requests).toHaveLength(7)
    expect(provider.summaries).toBe(1)
  })

  it('counts the system prompt and tool definitions, and estimates only what was added', async () => {
    const sizes: number[] = []
    const provider = new MeteredProvider(calls(2))
    await runnerWith(provider, results, {
      systemPrompt: chinese(2_000),
      contextStrategy: recordSizes(sizes),
    }).run([user('go')])

    const [first, second, third] = provider.requests
    expect(sizes).toEqual([
      estimateTokens(first!.messages),
      reportedPlusChange(first!, second!),
      reportedPlusChange(second!, third!),
    ])
    expect(sizes[1]).toBeGreaterThan(2_000)
  })

  it('estimates the whole conversation while the provider reports no usage', async () => {
    const sizes: number[] = []
    const provider = new MeteredProvider(calls(3), () => 0)
    await runnerWith(provider, results, { contextStrategy: recordSizes(sizes) }).run([user('go')])

    expect(sizes).toEqual(provider.requests.map((request) => estimateTokens(request.messages)))
  })

  it('never waits longer than the estimate when a report is too low', async () => {
    // Some servers count only the part of the prompt they did not read from cache.
    const provider = new MeteredProvider(calls(5), () => 3)
    await runnerWith(provider, ['plain text '.repeat(400)], {
      contextStrategy: { type: 'compact', maxTokens: 3_500, preserveRecentTurns: 1 },
    }).run([user('go')])

    expect(holds(provider.requests.at(-1)!, '[Tool result: lookup')).toBe(true)
  })
})

describe('token thresholds with compressToolResults', () => {
  it('takes off the most that results compressed since the last call can have used', async () => {
    const sizes: number[] = []
    const provider = new MeteredProvider(calls(3))
    await runnerWith(provider, [chinese(400), chinese(100)], {
      systemPrompt: chinese(2_000),
      compressToolResults: { minChars: 300 },
      contextStrategy: recordSizes(sizes),
    }).run([user('go')])

    const [, second, third] = provider.requests
    expect(holds(third!, '[Tool output compressed')).toBe(true)
    // 400 characters: the estimate dropped by a quarter of that, the count by the rest.
    expect(sizes[2]).toBe(reportedPlusChange(second!, third!) - 300)
    expect(sizes[2]).toBeGreaterThan(estimateTokens(third!.messages) + 1_500)
    expect(sizes[2]).toBeLessThanOrEqual(third!.tokens)
  })

  it('goes back to the estimate when a compressed result held media', async () => {
    const sizes: number[] = []
    const images: ToolResultContent = Array.from({ length: 10 }, (_, i) => ({
      type: 'image',
      source: { type: 'url', media_type: 'image/png', url: `https://example.com/${i}.png` },
    }))
    // An image costs far more tokens than its URL has characters.
    const provider = new MeteredProvider(calls(3), (tokens, index) => tokens + (index === 1 ? 15_000 : 0))
    await runnerWith(provider, [images, 'ok'], {
      compressToolResults: { minChars: 100 },
      contextStrategy: recordSizes(sizes),
    }).run([user('go')])

    expect(holds(provider.requests[1]!, 'example.com')).toBe(true)
    expect(holds(provider.requests[2]!, 'example.com')).toBe(false)
    expect(sizes[2]).toBe(estimateTokens(provider.requests[2]!.messages))
  })

  it('does not run for a large result that is already compressed', async () => {
    const provider = new MeteredProvider(calls(4))
    await runnerWith(provider, [chinese(100), chinese(30_000), chinese(100)], {
      compressToolResults: true,
      contextStrategy: { type: 'summarize', maxTokens: 12_000 },
    }).run([user('go')])

    expect(provider.requests[2]!.tokens).toBeGreaterThan(30_000)
    expect(provider.requests[3]!.tokens).toBeLessThan(1_000)
    expect(provider.summaries).toBe(0)
  })

  it('still reaches the threshold although every call rewrites an earlier result', async () => {
    // What stays is the agent's own text: 600 characters a turn, on top of the
    // newest result.
    const provider = new MeteredProvider(
      Array.from({ length: 9 }, () => ({ say: chinese(600), call: 'next' })),
    )
    await runnerWith(provider, results, {
      compressToolResults: true,
      contextStrategy: {
        type: 'compact', maxTokens: 3_500, preserveRecentTurns: 1, minTextBlockChars: 500,
      },
    }).run([user('go')])

    expect(provider.requests.every((request) => estimateTokens(request.messages) < 3_500)).toBe(true)
    expect(holds(provider.requests.at(-1)!, '600 chars total')).toBe(true)
  })
})

describe('token thresholds across runs', () => {
  it('starts every prompt() from the estimate, even after one that failed', async () => {
    const sizes: number[] = []
    const provider = new MeteredProvider([
      { say: chinese(1_000) },
      { call: 'large file' }, { call: 'next' }, { fail: '429' },
      { say: 'ok' },
    ])
    const registry = new ToolRegistry()
    registry.register(lookupTool([chinese(5_000)]))
    const agent = new Agent({
      name: 'chat',
      model: 'mock-model',
      adapter: provider,
      tools: ['lookup'],
      contextStrategy: recordSizes(sizes),
    }, registry, new ToolExecutor(registry))

    await agent.prompt('hello')
    expect((await agent.prompt('read the file')).success).toBe(false)
    await agent.prompt('never mind')

    // Requests 0, 1 and 4 open a prompt. What the failed one read is not in the
    // history, so its reported size must not reach the prompt after it.
    for (const opening of [0, 1, 4]) {
      expect(sizes[opening]).toBe(estimateTokens(provider.requests[opening]!.messages))
    }
    expect(sizes[3]).toBeGreaterThan(5_000)
  })
})

describe('token thresholds after a restore', () => {
  /** Three lookups, the third held for approval, then stop as a new process would. */
  async function suspendedRun(strategy: ContextStrategy | undefined) {
    const store = new InMemoryStore()
    const provider = new MeteredProvider(calls(3))
    let lookups = 0
    const oma = new OpenMultiAgent({
      onToolCall: () => ({ action: ++lookups === 3 ? 'suspend' : 'allow' }),
    })
    const suspended = await oma.runTasks(team(oma, provider, strategy), [
      { title: 'Look', description: 'Look things up.', assignee: 'worker' },
    ], { checkpoint: { store } })
    const request = suspended.pendingApprovals![0]!
    await decideApproval(store, {
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'approve',
      reviewer: { id: 'reviewer' },
    })
    return { store, provider }
  }

  function team(oma: OpenMultiAgent, provider: MeteredProvider, strategy: ContextStrategy | undefined) {
    return oma.createTeam('team', {
      name: 'team',
      agents: [{
        name: 'worker',
        model: 'mock-model',
        adapter: provider,
        customTools: [lookupTool(results)],
        ...(strategy ? { contextStrategy: strategy } : {}),
      }],
      sharedMemory: false,
    })
  }

  async function restore(store: InMemoryStore, strategy: ContextStrategy) {
    const provider = new MeteredProvider([])
    const oma = new OpenMultiAgent()
    const result = await oma.restore(team(oma, provider, strategy), { checkpoint: { store } })
    return { provider, result }
  }

  async function inFlight(store: InMemoryStore): Promise<InFlightTaskCheckpoint> {
    const snapshot = await new Checkpoint(store).loadLatest()
    return (snapshot as CheckpointSnapshotV4).inFlightTasks[0]!
  }

  it('compacts the first request of the new process by the size the old one was told', async () => {
    const strategy: ContextStrategy = { type: 'compact', maxTokens: 2_300, preserveRecentTurns: 1 }
    const { store, provider: before } = await suspendedRun(strategy)
    expect(before.requests.some((request) => holds(request, 'compacted'))).toBe(false)

    const { provider, result } = await restore(store, strategy)

    expect(result.success).toBe(true)
    expect(provider.requests).toHaveLength(1)
    expect(holds(provider.requests[0]!, '[Tool result: lookup')).toBe(true)
  })

  it('adds only what came after the last request to the restored count', async () => {
    const { store, provider: before } = await suspendedRun(recordSizes([]))
    const sizes: number[] = []
    const { provider } = await restore(store, recordSizes(sizes))

    expect(sizes).toEqual([reportedPlusChange(before.requests.at(-1)!, provider.requests[0]!)])
  })

  it('estimates the first request when the checkpoint has no count', async () => {
    const { store, provider: before } = await suspendedRun({ type: 'compact', maxTokens: 50_000 })
    const checkpoint = new Checkpoint(store)
    const snapshot = await checkpoint.loadLatest() as CheckpointSnapshotV4
    const { lastRequest, ...older } = snapshot.inFlightTasks[0]!
    expect(lastRequest).toEqual({ inputTokens: before.requests.at(-1)!.tokens, messageCount: 5 })
    await checkpoint.save({ ...snapshot, inFlightTasks: [older] })

    const sizes: number[] = []
    const { provider, result } = await restore(store, recordSizes(sizes))

    expect(result.success).toBe(true)
    expect(sizes).toEqual([estimateTokens(provider.requests[0]!.messages)])
  })

  it.each([
    ['no strategy', undefined],
    ['a strategy without a token threshold', { type: 'sliding-window', maxTurns: 9 } as const],
  ])('adds nothing to the checkpoint with %s', async (_name, strategy) => {
    const { store } = await suspendedRun(strategy)
    expect(await inFlight(store)).not.toHaveProperty('lastRequest')
  })

  it.each([
    { inputTokens: -1, messageCount: 5 },
    { inputTokens: '900', messageCount: 5 },
    { inputTokens: 900 },
    900,
    null,
  ])('refuses a checkpoint whose last request is %j', async (value) => {
    const { store } = await suspendedRun({ type: 'compact', maxTokens: 50_000 })
    const checkpoint = new Checkpoint(store)
    const snapshot = await checkpoint.loadLatest() as CheckpointSnapshotV4
    await checkpoint.save({
      ...snapshot,
      inFlightTasks: [{
        ...snapshot.inFlightTasks[0]!,
        lastRequest: value as unknown as InFlightTaskCheckpoint['lastRequest'],
      }],
    })

    await expect(checkpoint.loadLatest()).rejects.toThrow('is not a checkpoint snapshot')
  })

  it('drops the count when the restored agent no longer has a token threshold', async () => {
    const saved = async (contextStrategy: ContextStrategy, resumeState?: InFlightTaskCheckpoint) => {
      const states: InFlightTaskCheckpoint[] = []
      await runnerWith(new MeteredProvider(calls(3)), results, {
        agentName: 'worker', contextStrategy,
      }).run([user('go')], {
        taskId: 'task-1',
        onCheckpoint: (state) => { states.push(state) },
        ...(resumeState ? { resumeState } : {}),
      })
      return states
    }
    const measured = (await saved({ type: 'compact', maxTokens: 50_000 }))
      .findLast((state) => state.phase === 'awaiting_model')!
    expect(measured.lastRequest).toBeDefined()

    // The window drops messages, so the old message count would not fit either.
    const later = await saved({ type: 'sliding-window', maxTurns: 1 }, measured)
    expect(later.length).toBeGreaterThan(0)
    for (const state of later) expect(state).not.toHaveProperty('lastRequest')
  })

  describe('extended from the run journal', () => {
    const call = (id: string) => ({ type: 'tool_use' as const, id, name: 'lookup', input: {} })
    // Saved after the first turn. Its result is new since the last request.
    const state: InFlightTaskCheckpoint = {
      taskId: 'task-1',
      assignee: 'worker',
      phase: 'awaiting_model',
      conversationMessages: [
        user('go'),
        { role: 'assistant', content: [call('call-1')] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: chinese(1_000) }] },
      ],
      messages: [],
      tokenUsage: { input_tokens: 90, output_tokens: 1 },
      toolCalls: [],
      turns: 1,
      lastRequest: { inputTokens: 90, messageCount: 1 },
    }
    /** The model turn the checkpoint missed, up to its tool call. */
    const missedTurn = (inputTokens: number): RunEvent[] => [
      {
        type: 'assistant/message',
        origin: 'response',
        message: { role: 'assistant', content: [call('call-2')] },
        usage: { input_tokens: inputTokens, output_tokens: 1 },
      },
      { type: 'tool/call', call: call('call-2') },
    ].map((event, index) => ({
      seq: 5 + index,
      timestampUnixMs: 0,
      runId: 'run-1',
      attempt: 1,
      taskId: 'task-1',
      agentName: 'worker',
      ...event,
    }) as unknown as RunEvent)

    it.each([
      ['takes the size reported for a turn the checkpoint missed', 1_100, { inputTokens: 1_100, messageCount: 3 }],
      ['keeps the older size when that turn reported none', 0, { inputTokens: 90, messageCount: 1 }],
      ['keeps the older size when a strategy had shortened that request, which the fold does not replay',
        120, { inputTokens: 90, messageCount: 1 }],
    ])('%s', (_name, inputTokens, lastRequest) => {
      const fold = foldJournalTail([state], missedTurn(inputTokens), 4)

      expect(fold.discardReason).toBeUndefined()
      expect(fold.tasks[0]!.conversationMessages).toHaveLength(4)
      expect(fold.tasks[0]!.lastRequest).toEqual(lastRequest)
    })

    it('adds no size to a checkpoint that did not keep one', () => {
      const { lastRequest: _lastRequest, ...untracked } = state
      expect(foldJournalTail([untracked], missedTurn(1_100), 4).tasks[0]).not.toHaveProperty('lastRequest')
    })
  })
})

describe('tokenEstimateShortfall', () => {
  const messages = [user('x'.repeat(400))]

  it('is what the provider counted beyond the estimate', () => {
    expect(tokenEstimateShortfall(messages, 260)).toBe(160)
  })

  it.each([
    ['nothing was reported', 0],
    ['the report is below the estimate', 40],
    ['the report is not a number', Number.NaN],
  ])('is zero when %s', (_name, inputTokens) => {
    expect(tokenEstimateShortfall(messages, inputTokens)).toBe(0)
  })
})
