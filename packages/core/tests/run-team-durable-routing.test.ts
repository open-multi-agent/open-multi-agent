import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  decideApproval,
  defineTool,
  InMemoryStore,
  MemoryStoreRunStore,
  OpenMultiAgent,
  RunLedger,
} from '../src/index.js'
import type {
  ExecutionRouter,
  LLMAdapter,
  LLMMessage,
  LLMResponse,
  OrchestratorConfig,
  RunTeamOptions,
  TaskProfiler,
  ToolCallContext,
} from '../src/index.js'

// One short action, so the built-in goal heuristic picks the single-agent path.
const SHORT_GOAL = '给客户发报价邮件'

const ONE_TASK = [{ title: 'Send the quote', description: 'Email the quote.', assignee: 'sales' }]
const TWO_TASKS = [
  ...ONE_TASK,
  { title: 'Log it', description: 'Log that it was sent.', assignee: 'sales', dependsOn: ['Send the quote'] },
]

// Two steps, so the built-in goal heuristic picks the coordinator by itself.
const LONG_GOAL = '先查一下报价，然后给客户发邮件'

const SIMPLE_REASON = 'The goal has one concise action and no multi-stage structure.'
const CHECKPOINT_REASON = expect.stringContaining('Checkpointing is enabled')

function response(content: LLMResponse['content']): LLMResponse {
  return {
    id: 'durable-routing',
    content,
    model: 'mock-model',
    stop_reason: content[0]!.type === 'tool_use' ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

function adapterOf(chat: (messages: LLMMessage[]) => LLMResponse): LLMAdapter {
  return {
    name: 'durable-routing-test',
    chat: async (messages) => chat(messages),
    async *stream() { /* unused */ },
  }
}

/** One process: its own orchestrator and team. Pass the same `sent` to a second one. */
function setup(config: OrchestratorConfig = {}, { plan = ONE_TASK, sent = [] as string[] } = {}) {
  const coordinatorChat = vi.fn((messages: LLMMessage[]) => response([{
    type: 'text',
    // The first call plans, the second one writes the final answer.
    text: JSON.stringify(messages).includes('Decompose') ? JSON.stringify(plan) : 'final answer',
  }]))
  // Sends one mail per conversation, then reports.
  const workerChat = vi.fn((messages: LLMMessage[]) => {
    const calledTool = messages.some((message) => message.content.some((block) => block.type === 'tool_result'))
    return response(calledTool || JSON.stringify(messages).includes('Log that it was sent.')
      ? [{ type: 'text', text: 'done' }]
      : [{ type: 'tool_use', id: 'mail-1', name: 'send_mail', input: { to: 'customer' } }])
  })
  const oma = new OpenMultiAgent({ defaultModel: 'mock-model', ...config })
  const team = oma.createTeam('sales-team', {
    name: 'sales-team',
    sharedMemory: false,
    agents: [{
      name: 'sales',
      model: 'mock-model',
      adapter: adapterOf(workerChat),
      customTools: [defineTool({
        name: 'send_mail',
        description: 'Send a mail.',
        inputSchema: z.object({ to: z.string() }),
        execute: async ({ to }) => {
          sent.push(to)
          return { data: 'sent' }
        },
      })],
    }],
  })
  const coordinator = { model: 'mock-model', adapter: adapterOf(coordinatorChat) }
  return {
    oma,
    team,
    coordinator,
    coordinatorChat,
    workerChat,
    sent,
    run: (options: RunTeamOptions = {}, goal = SHORT_GOAL) =>
      oma.runTeam(team, goal, { coordinator, ...options }),
  }
}

type Run = ReturnType<typeof setup>
type Result = Awaited<ReturnType<Run['run']>>

function expectTeamPath(result: Result, { coordinatorChat }: Run, reasons: unknown[]) {
  expect(result.routingDecision).toMatchObject({
    source: 'policy',
    mode: 'team',
    reasons: [SIMPLE_REASON, ...reasons],
  })
  expect(result.routingDecision?.routerVersion).toBeUndefined()
  expect(result.tasks?.map((task) => task.id)).not.toContain('short-circuit')
  expect(coordinatorChat).toHaveBeenCalled()
}

function expectSinglePath(result: Result, { coordinatorChat, sent }: Run, source: string) {
  expect(result.success).toBe(true)
  expect(result.routingDecision).toMatchObject({ source, mode: 'single' })
  expect(result.tasks?.map((task) => task.id)).toEqual(['short-circuit'])
  expect(coordinatorChat).not.toHaveBeenCalled()
  expect(sent).toEqual(['customer'])
}

describe('runTeam with a short goal and a feature that needs the task queue', () => {
  it('suspends a tool call, and restore() sends the mail exactly once after approval', async () => {
    const store = new InMemoryStore()
    const gate = vi.fn(async (_: ToolCallContext) => ({ action: 'suspend' as const, reason: 'Check the quote.' }))
    const first = setup({ onToolCall: gate })

    const suspended = await first.run({ checkpoint: { store } })

    expect(first.sent).toEqual([])
    expect(suspended.success).toBe(false)
    expect(suspended.status?.code).toBe('suspended')
    expect(suspended.pendingApprovals).toHaveLength(1)
    const request = suspended.pendingApprovals![0]!
    expect(request).toMatchObject({
      scope: 'tool_call',
      content: { kind: 'tool_call', toolName: 'send_mail', input: { to: 'customer' } },
    })
    expectTeamPath(suspended, first, [CHECKPOINT_REASON])

    await decideApproval(store, {
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'approve',
      reviewer: { id: 'reviewer' },
    })
    const second = setup({ onToolCall: gate }, { sent: first.sent })
    const restored = await second.oma.restore(second.team, {
      checkpoint: { store },
      coordinator: second.coordinator,
    })

    expect(restored.success).toBe(true)
    expect(restored.pendingApprovals).toBeUndefined()
    expect(second.sent).toEqual(['customer'])
    expect(gate).toHaveBeenCalledTimes(1)
  })

  it('uses the task queue for a checkpoint configured on the orchestrator', async () => {
    const run = setup({ checkpoint: { store: new InMemoryStore() } })

    const result = await run.run()

    expect(result.success).toBe(true)
    expectTeamPath(result, run, [CHECKPOINT_REASON])
    // Planning and the final answer.
    expect(run.coordinatorChat).toHaveBeenCalledTimes(2)
    expect(run.sent).toEqual(['customer'])
  })

  it('calls onPlanReady, and a denial sends nothing', async () => {
    const onPlanReady = vi.fn(async () => false)
    const run = setup({ onPlanReady })

    const result = await run.run()

    expect(onPlanReady).toHaveBeenCalledTimes(1)
    expect(onPlanReady).toHaveBeenCalledWith([expect.objectContaining({ title: 'Send the quote' })])
    expect(result.success).toBe(false)
    expect(run.sent).toEqual([])
    expectTeamPath(result, run, [expect.stringContaining('onPlanReady')])
  })

  it('calls onTaskDispatch, and a denial sends nothing', async () => {
    const onTaskDispatch = vi.fn(async () => false)
    const run = setup({ onTaskDispatch })

    const result = await run.run()

    expect(onTaskDispatch).toHaveBeenCalledTimes(1)
    expect(onTaskDispatch).toHaveBeenCalledWith(expect.objectContaining({ title: 'Send the quote' }))
    expect(run.sent).toEqual([])
    expectTeamPath(result, run, [expect.stringContaining('onTaskDispatch')])
  })

  it('calls onApproval between rounds, and a denial skips the next one', async () => {
    const onApproval = vi.fn(async () => false)
    const run = setup({ onApproval }, { plan: TWO_TASKS })

    const result = await run.run()

    expect(onApproval).toHaveBeenCalledTimes(1)
    expect(onApproval).toHaveBeenCalledWith(
      [expect.objectContaining({ title: 'Send the quote' })],
      [expect.objectContaining({ title: 'Log it' })],
    )
    expect(result.tasks?.map((task) => task.status)).toEqual(['completed', 'skipped'])
    expectTeamPath(result, run, [expect.stringContaining('onApproval')])
  })

  it('records the run in a run store that is configured without a checkpoint', async () => {
    const runStore = new MemoryStoreRunStore(new InMemoryStore())
    const run = setup({ runStore })

    const result = await run.run({ runId: 'quote-1' })

    expect(result.success).toBe(true)
    expect(await runStore.get('quote-1')).toMatchObject({ status: 'completed', fencingToken: 1 })
    expectTeamPath(result, run, [expect.stringContaining('run store')])
  })

  it('sends nothing when another worker holds the run', async () => {
    const runStore = new MemoryStoreRunStore(new InMemoryStore())
    await new RunLedger(runStore, { owner: 'other-worker' }).acquire('quote-1', { heartbeat: false })
    const run = setup({ runStore })

    await expect(run.run({ runId: 'quote-1' })).rejects.toMatchObject({ code: 'RUN_LEASE_HELD' })

    expect(run.sent).toEqual([])
  })

  it('gives every reason when several features need the task queue', async () => {
    const run = setup({ onPlanReady: async () => true })

    const result = await run.run({ checkpoint: { store: new InMemoryStore() } })

    expectTeamPath(result, run, [CHECKPOINT_REASON, expect.stringContaining('onPlanReady')])
  })

  it('does not pay for the hybrid profiler', async () => {
    const profile = vi.fn<TaskProfiler['profile']>(async () => { throw new Error('must not be called') })
    const executionRouting = { strategy: 'hybrid' as const, profiler: { version: 'test-v1', profile } }
    const run = setup({ executionRouting })

    const result = await run.run({ checkpoint: { store: new InMemoryStore() } })

    expect(profile).not.toHaveBeenCalled()
    expect(result.semanticRoutingAssessment).toBeUndefined()
    expectTeamPath(result, run, [CHECKPOINT_REASON])

    // The same configuration does profile without a checkpoint.
    await setup({ executionRouting }).run()
    expect(profile).toHaveBeenCalledTimes(1)
  })

  it('overrules a built-in Single fallback of a custom router that fails', async () => {
    const profile = vi.fn<TaskProfiler['profile']>(async () => { throw new Error('must not be called') })
    const run = setup({ executionRouting: { strategy: 'hybrid', profiler: { version: 'test-v1', profile } } })

    const result = await run.run({
      checkpoint: { store: new InMemoryStore() },
      executionRouter: { version: 'broken-v1', decide: () => { throw new Error('unavailable') } },
    })

    expectTeamPath(result, run, [expect.stringContaining('Execution router fallback'), CHECKPOINT_REASON])
    expect(result.routingDecision).toMatchObject({
      status: 'fallback',
      requestedRouterVersion: 'broken-v1',
      fallbackCode: 'router-error',
    })
    expect(profile).not.toHaveBeenCalled()
  })
})

describe('runTeam with a goal that the heuristic already gives to the coordinator', () => {
  const brokenRouter: ExecutionRouter = {
    version: 'broken-v1',
    decide: () => { throw new Error('unavailable') },
  }

  it.each([
    ['the built-in router', {}, { status: 'selected' }],
    ['the fallback of a custom router', { executionRouter: brokenRouter }, { status: 'fallback', fallbackCode: 'router-error' }],
  ])('records the same decision of %s with and without these features', async (_, options, expected) => {
    const record = async (config: OrchestratorConfig) => {
      const { routingDecision } = await setup(config).run(options, LONG_GOAL)
      // The IDs are new in every run.
      const { decisionId, receiptId, ...decision } = routingDecision!
      return decision
    }

    const withFeatures = await record({
      checkpoint: { store: new InMemoryStore() },
      runStore: new MemoryStoreRunStore(new InMemoryStore()),
      onPlanReady: async () => true,
      onTaskDispatch: async () => true,
    })

    expect(withFeatures).toEqual(await record({}))
    expect(withFeatures).toMatchObject({
      source: 'router',
      mode: 'team',
      routerVersion: 'deterministic-v1',
      ...expected,
    })
  })
})

describe('runTeam keeps the single-agent path', () => {
  const everything = (): OrchestratorConfig => ({
    checkpoint: { store: new InMemoryStore() },
    runStore: new MemoryStoreRunStore(new InMemoryStore()),
    onPlanReady: async () => false,
    onTaskDispatch: async () => false,
  })

  it.each([
    ['checkpoint: false', { checkpoint: false }],
    ['checkpoint.enabled: false', { checkpoint: { enabled: false } }],
  ])('when one call turns the default checkpoint off with %s', async (_, options) => {
    const store = new InMemoryStore()
    const run = setup({ checkpoint: { store } })

    expectSinglePath(await run.run(options), run, 'router')
    expect(await store.list()).toEqual([])
  })

  it('when one call opts out of the run store', async () => {
    const runStore = new MemoryStoreRunStore(new InMemoryStore())
    const run = setup({ runStore })

    expectSinglePath(await run.run({ runId: 'quote-1', runStore: false }), run, 'router')
    expect(await runStore.get('quote-1')).toBeNull()
  })

  it("when the caller passes mode: 'single'", async () => {
    const run = setup(everything())
    expectSinglePath(await run.run({ mode: 'single' }), run, 'override')
  })

  it('when a preferred governance declaration degrades under a budget', async () => {
    const run = setup(everything())
    const result = await run.run({
      governanceIntent: 'preferred',
      requiredRoles: ['sales'],
      preferredUnderBudget: 'degrade',
      maxTokenBudget: 100,
    })
    expectSinglePath(result, run, 'policy')
  })

  it('when a custom router makes a valid decision', async () => {
    const executionRouter: ExecutionRouter = {
      version: 'custom-v1',
      decide: () => ({ mode: 'single', reasons: ['One agent is enough.'], routerVersion: 'custom-v1' }),
    }
    const run = setup(everything())

    const result = await run.run({ executionRouter })

    expectSinglePath(result, run, 'router')
    expect(result.routingDecision).toMatchObject({ routerVersion: 'custom-v1', reasons: ['One agent is enough.'] })
  })

  it('when only onToolCall is configured', async () => {
    const onToolCall = vi.fn(async () => ({ action: 'allow' as const }))
    const run = setup({ onToolCall })

    expectSinglePath(await run.run(), run, 'router')
    expect(onToolCall).toHaveBeenCalledTimes(1)
  })

  it('and a governance declaration still sets the topology', async () => {
    const run = setup({ checkpoint: { store: new InMemoryStore() } })

    const result = await run.run({ governanceIntent: 'required', requiredRoles: ['sales'] })

    expect(result.routingDecision).toMatchObject({ source: 'declared', mode: 'team' })
    expect(run.coordinatorChat).not.toHaveBeenCalled()
    expect(run.sent).toEqual(['customer'])
  })
})
