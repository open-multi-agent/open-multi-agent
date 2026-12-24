import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  Agent,
  APPROVAL_KEY_PREFIX,
  DurableApprovalLedger,
  DurableApprovalError,
  approvalKey,
  buildExecutionReceipt,
  createApprovalRequest,
  decideApproval,
  defineTool,
  getApprovalRecord,
  InMemoryStore,
  OpenMultiAgent,
  ToolExecutor,
  ToolRegistry,
} from '../src/index.js'
import { Checkpoint } from '../src/memory/checkpoint.js'
import type {
  AgentConfig,
  ApprovalRequest,
  CheckpointSnapshotV4,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  MemoryStore,
  OrchestratorConfig,
  RunTaskSpec,
  ToolCallContext,
  ToolCallDecision,
  ToolResultBlock,
  TraceEvent,
} from '../src/index.js'

function textResponse(text: string): LLMResponse {
  return {
    id: `text-${text}`,
    content: [{ type: 'text', text }],
    model: 'mock-model',
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

function toolResponse(
  name: string,
  input: Record<string, unknown>,
  id = 'tool-call-1',
): LLMResponse {
  return {
    id: `tool-${id}`,
    content: [{ type: 'tool_use', id, name, input }],
    model: 'mock-model',
    stop_reason: 'tool_use',
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

function scriptedAdapter(responses: readonly LLMResponse[]) {
  let index = 0
  const inputs: LLMMessage[][] = []
  const adapter: LLMAdapter = {
    name: 'durable-approval-test',
    async chat(messages: LLMMessage[], _options: LLMChatOptions): Promise<LLMResponse> {
      inputs.push(messages)
      const response = responses[index]
      if (!response) throw new Error(`No scripted response for call ${index + 1}.`)
      index++
      return response
    },
    async *stream() {
      yield { type: 'done' as const, data: textResponse('unused') }
    },
  }
  return { adapter, calls: () => index, inputs }
}

function worker(name: string, adapter: LLMAdapter, extra: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name,
    model: 'mock-model',
    adapter,
    systemPrompt: `You are ${name}.`,
    ...extra,
  }
}

function onePending(result: { readonly pendingApprovals?: readonly ApprovalRequest[] }): ApprovalRequest {
  expect(result.pendingApprovals).toHaveLength(1)
  return result.pendingApprovals![0]!
}

async function approve(store: MemoryStore, request: ApprovalRequest, reviewer = 'reviewer-1') {
  return decideApproval(store, {
    requestId: request.id,
    requestHash: request.requestHash,
    decision: 'approve',
    reviewer: { id: reviewer, displayName: 'Release reviewer' },
  })
}

/** The tool results a scripted model call could read. */
function toolResults(messages: readonly LLMMessage[] | undefined): readonly ToolResultBlock[] {
  return (messages ?? []).flatMap((message) => message.content)
    .filter((block): block is ToolResultBlock => block.type === 'tool_result')
}

const suspend = async () => ({ action: 'suspend' as const })

function describeRequest({ scope, content }: ApprovalRequest): string {
  return content.kind === 'task_dispatch' ? `dispatch ${content.task.title}` : scope
}

/**
 * Run `tasks` and approve every request, with a new process after each one. Then
 * do the same from what every single store write leaves behind. The task that is
 * described as "Send the letter" makes one tool call.
 */
async function stopAfterEveryWrite(tasks: RunTaskSpec[], config: OrchestratorConfig) {
  interface Seen { readonly asked: Map<string, string>; readonly done: string[] }
  const copy = ({ asked, done }: Seen): Seen => ({ asked: new Map(asked), done: [...done] })

  const finish = async (store: MemoryStore, seen: Seen, start: boolean) => {
    for (let life = 0; life < 20; life++) {
      const operator = worker('operator', {
        name: 'conversation',
        async chat(messages) {
          const [first] = messages[0]!.content
          const prompt = first?.type === 'text' ? first.text : ''
          if (prompt.includes('Send the letter') && toolResults(messages).length === 0) return toolResponse('send', {})
          return textResponse('done')
        },
        async *stream() {},
      }, {
        customTools: [defineTool({
          name: 'send', description: 'Send it.', inputSchema: z.object({}),
          execute: async () => { seen.done.push('letter sent'); return { data: 'sent' } },
        })],
      })
      const oma = new OpenMultiAgent(config)
      const team = oma.createTeam('office', { name: 'office', agents: [operator], sharedMemory: false })
      const options = { checkpoint: { store } }
      const result = await (start && life === 0 ? oma.runTasks(team, tasks, options) : oma.restore(team, options))
      if (result.status?.code !== 'suspended') {
        const completed = (result.tasks ?? []).filter((task) => task.status === 'completed').map((task) => task.title)
        return {
          status: result.status?.code,
          asked: [...seen.asked.values()].sort(),
          done: [...completed, ...seen.done].sort(),
        }
      }
      for (const request of result.pendingApprovals ?? []) {
        seen.asked.set(request.id, describeRequest(request))
        await approve(store, request)
      }
    }
    throw new Error('The run did not end.')
  }

  const store = new InMemoryStore()
  const seen: Seen = { asked: new Map(), done: [] }
  const images: Array<{ readonly store: InMemoryStore; readonly seen: Seen }> = []
  const keepImage = async () => {
    const image = new InMemoryStore()
    for (const entry of await store.list()) await image.set(entry.key, entry.value, entry.metadata)
    images.push({ store: image, seen: copy(seen) })
  }
  const { set, compareAndSet } = store
  store.set = async (...args) => { await set.apply(store, args); await keepImage() }
  store.compareAndSet = async (...args) => {
    const written = await compareAndSet.apply(store, args)
    await keepImage()
    return written
  }

  const whole = await finish(store, seen, true)
  expect(images.length).toBeGreaterThan(5)
  const stopped = []
  for (const image of images) stopped.push(await finish(image.store, image.seen, false))
  return { whole, stopped }
}

function ledgerRequest(): ApprovalRequest {
  return createApprovalRequest({
    runId: 'run-ledger',
    scope: 'tool_call',
    boundary: 'task-1:call-1',
    content: {
      kind: 'tool_call',
      toolName: 'deploy',
      rawInput: { environment: 'staging' },
      input: { environment: 'staging' },
      agentName: 'operator',
      taskId: 'task-1',
      toolCallId: 'call-1',
      consequential: true,
    },
    requestedAt: new Date('2026-08-08T00:00:00.000Z'),
  })
}

describe('durable approval ledger', () => {
  it('binds decisions to the reviewed hash and resolves concurrent reviewers first-wins', async () => {
    const store = new InMemoryStore()
    const request = ledgerRequest()
    await new DurableApprovalLedger(store).ensureRequest(request)

    await expect(decideApproval(store, {
      requestId: request.id,
      requestHash: '0'.repeat(64),
      decision: 'approve',
      reviewer: { id: 'stale-reviewer' },
    })).rejects.toMatchObject({ code: 'APPROVAL_STALE_DECISION' })

    const decisions = await Promise.allSettled([
      approve(store, request, 'reviewer-a'),
      decideApproval(store, {
        requestId: request.id,
        requestHash: request.requestHash,
        decision: 'reject',
        reviewer: { id: 'reviewer-b' },
      }),
    ])

    expect(decisions.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = decisions.find((result) => result.status === 'rejected')
    expect(rejected).toMatchObject({
      status: 'rejected',
      reason: { code: 'APPROVAL_CONFLICT' },
    })
    const record = await getApprovalRecord(store, request.id)
    expect(record?.decision).toMatchObject({
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'approved',
      reviewer: { id: 'reviewer-a' },
    })
    expect(Date.parse(record!.decision!.decidedAt)).not.toBeNaN()
  })

  it('rejects a tampered primary record instead of trusting it as execution state', async () => {
    const store = new InMemoryStore()
    const request = ledgerRequest()
    await new DurableApprovalLedger(store).ensureRequest(request)
    const entry = await store.get(approvalKey(request.id))
    const record = JSON.parse(entry!.value) as { request: ApprovalRequest }
    await store.set(approvalKey(request.id), JSON.stringify({
      ...record,
      request: {
        ...record.request,
        content: { ...record.request.content, toolName: 'delete_everything' },
      },
    }))

    await expect(getApprovalRecord(store, request.id)).rejects.toBeInstanceOf(DurableApprovalError)
  })

  it('fails closed when the configured store has no atomic compare-and-set', async () => {
    const base = new InMemoryStore()
    const store: MemoryStore = {
      get: (key) => base.get(key),
      set: (key, value, metadata) => base.set(key, value, metadata),
      list: () => base.list(),
      delete: (key) => base.delete(key),
      clear: () => base.clear(),
    }

    await expect(new DurableApprovalLedger(store).ensureRequest(ledgerRequest()))
      .rejects.toMatchObject({ code: 'APPROVAL_ATOMIC_STORE_REQUIRED' })
  })
})

describe('durable orchestration boundaries', () => {
  it('fails closed before exposing a pending request when checkpoint storage has no CAS', async () => {
    const base = new InMemoryStore()
    const store: MemoryStore = {
      get: (key) => base.get(key),
      set: (key, value, metadata) => base.set(key, value, metadata),
      list: () => base.list(),
      delete: (key) => base.delete(key),
      clear: () => base.clear(),
    }
    const adapter = scriptedAdapter([textResponse('must not run')])
    const oma = new OpenMultiAgent({
      onTaskDispatch: async () => ({ action: 'suspend' }),
    })
    const team = oma.createTeam('no-cas', {
      name: 'no-cas',
      agents: [worker('worker', adapter.adapter)],
      sharedMemory: false,
    })

    const result = await oma.runTasks(team, [
      { title: 'Protected', description: 'Must wait.', assignee: 'worker' },
    ], { checkpoint: { store } })

    expect(result.success).toBe(false)
    expect(result.pendingApprovals).toBeUndefined()
    expect(adapter.calls()).toBe(0)
    expect((await store.list()).some((entry) => entry.key.startsWith(APPROVAL_KEY_PREFIX)))
      .toBe(false)
  })

  it('suspends a generated plan, then restores and executes the exact approved plan', async () => {
    const store = new InMemoryStore()
    const coordinator = scriptedAdapter([
      textResponse('[{"title":"Research","description":"Research first","assignee":"worker"}]'),
    ])
    const initialWorker = scriptedAdapter([textResponse('must not run')])
    const onPlanReady = vi.fn(async () => ({ action: 'suspend' as const, reason: 'Human review' }))
    const oma = new OpenMultiAgent({ defaultModel: 'mock-model', onPlanReady })
    const team = oma.createTeam('plan-approval', {
      name: 'plan-approval',
      agents: [worker('worker', initialWorker.adapter)],
      sharedMemory: false,
    })

    const suspended = await oma.runTeam(
      team,
      'Research the topic, then prepare a guide from the findings.',
      {
        mode: 'team',
        checkpoint: { store },
        coordinator: { model: 'mock-model', adapter: coordinator.adapter },
      },
    )
    expect(onPlanReady).toHaveBeenCalledTimes(1)
    expect(suspended.status?.code).toBe('suspended')
    const request = onePending(suspended)
    expect(suspended).toMatchObject({ success: false, status: { code: 'suspended' } })
    expect(request).toMatchObject({ scope: 'plan', content: { kind: 'plan', continuation: 'execute' } })
    expect(initialWorker.calls()).toBe(0)
    await approve(store, request)

    const resumedWorker = scriptedAdapter([textResponse('researched')])
    const synthesis = scriptedAdapter([textResponse('final guide')])
    const restoredGate = vi.fn(async () => false)
    const resumedOma = new OpenMultiAgent({ defaultModel: 'mock-model', onPlanReady: restoredGate })
    const resumedTeam = resumedOma.createTeam('plan-approval', {
      name: 'plan-approval',
      agents: [worker('worker', resumedWorker.adapter)],
      sharedMemory: false,
    })
    const result = await resumedOma.restore(resumedTeam, {
      checkpoint: { store },
      coordinator: { model: 'mock-model', adapter: synthesis.adapter },
    })

    expect(result.success).toBe(true)
    expect(result.tasks?.map((task) => [task.title, task.status])).toEqual([['Research', 'completed']])
    expect(result.approvalDecisions?.[0]).toMatchObject({
      requestId: request.id,
      decision: 'approved',
      reviewer: { id: 'reviewer-1' },
    })
    expect(resumedWorker.calls()).toBe(1)
    expect(synthesis.calls()).toBe(1)
    expect(restoredGate).not.toHaveBeenCalled()
  })

  it('restores an approved planOnly request without dispatching the plan', async () => {
    const store = new InMemoryStore()
    const coordinator = scriptedAdapter([
      textResponse('[{"title":"Review","description":"Review only","assignee":"worker"}]'),
    ])
    const initialWorker = scriptedAdapter([textResponse('must not run')])
    const oma = new OpenMultiAgent({
      defaultModel: 'mock-model',
      onPlanReady: async () => ({ action: 'suspend' }),
    })
    const team = oma.createTeam('plan-only-approval', {
      name: 'plan-only-approval',
      agents: [worker('worker', initialWorker.adapter)],
      sharedMemory: false,
    })

    const suspended = await oma.runTeam(team, 'Prepare a review plan.', {
      mode: 'team',
      planOnly: true,
      checkpoint: { store },
      coordinator: { model: 'mock-model', adapter: coordinator.adapter },
    })
    const request = onePending(suspended)
    expect(request).toMatchObject({
      scope: 'plan',
      content: { kind: 'plan', continuation: 'plan_only' },
    })
    expect(suspended.status?.code).toBe('suspended')
    expect(initialWorker.calls()).toBe(0)
    await approve(store, request)

    const resumedWorker = scriptedAdapter([textResponse('must not run')])
    const resumedGate = vi.fn(async () => false)
    const resumed = new OpenMultiAgent({ onPlanReady: resumedGate })
    const resumedTeam = resumed.createTeam('plan-only-approval', {
      name: 'plan-only-approval',
      agents: [worker('worker', resumedWorker.adapter)],
      sharedMemory: false,
    })
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await resumed.restore(resumedTeam, { checkpoint: { store } })
      expect(result).toMatchObject({ success: true, planOnly: true, status: { code: 'ok' } })
      expect(result.tasks?.[0]?.status).toBe('pending')
    }
    expect(resumedWorker.calls()).toBe(0)
    expect(resumedGate).not.toHaveBeenCalled()
  })

  it('fails closed when a suspended task contains non-resumable verify wiring', async () => {
    const store = new InMemoryStore()
    const workerAdapter = scriptedAdapter([textResponse('must not run')])
    const judgeAdapter = scriptedAdapter([textResponse('must not run')])
    const judge = worker('judge', judgeAdapter.adapter)
    const oma = new OpenMultiAgent({
      onTaskDispatch: async () => ({ action: 'suspend' }),
    })
    const team = oma.createTeam('verify-approval', {
      name: 'verify-approval',
      agents: [worker('worker', workerAdapter.adapter), judge],
      sharedMemory: false,
    })

    const result = await oma.runTasks(team, [{
      title: 'Verified task',
      description: 'This task has live verifier wiring.',
      assignee: 'worker',
      verify: { judges: [judge] },
    }], { checkpoint: { store } })

    expect(result.status?.code).toBe('error')
    expect(result.pendingApprovals).toBeUndefined()
    expect(workerAdapter.calls()).toBe(0)
    expect(judgeAdapter.calls()).toBe(0)
    expect((await store.list()).some((entry) => entry.key.startsWith(APPROVAL_KEY_PREFIX)))
      .toBe(false)
  })

  it('suspends task dispatch before work and consumes that exact approval once after restart', async () => {
    const store = new InMemoryStore()
    const initialWorker = scriptedAdapter([textResponse('must not run')])
    const dispatchGate = vi.fn(async () => ({ action: 'suspend' as const }))
    const oma = new OpenMultiAgent({ onTaskDispatch: dispatchGate })
    const team = oma.createTeam('dispatch-approval', {
      name: 'dispatch-approval',
      agents: [worker('worker', initialWorker.adapter)],
      sharedMemory: false,
    })

    const suspended = await oma.runTasks(team, [
      { title: 'Deploy', description: 'Deploy the reviewed build.', assignee: 'worker' },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    expect(suspended.status?.code).toBe('suspended')
    expect(request.scope).toBe('task_dispatch')
    expect(initialWorker.calls()).toBe(0)
    await approve(store, request)

    const resumedWorker = scriptedAdapter([textResponse('deployed')])
    const restoredGate = vi.fn(async () => false)
    const resumedOma = new OpenMultiAgent({ onTaskDispatch: restoredGate })
    const resumedTeam = resumedOma.createTeam('dispatch-approval', {
      name: 'dispatch-approval',
      agents: [worker('worker', resumedWorker.adapter)],
      sharedMemory: false,
    })
    const result = await resumedOma.restore(resumedTeam, { checkpoint: { store } })

    expect(result.success).toBe(true)
    expect(result.tasks?.[0]?.status).toBe('completed')
    expect(resumedWorker.calls()).toBe(1)
    expect(restoredGate).not.toHaveBeenCalled()
  })

  it('asks once about dispatching a task, however often the task is resumed', async () => {
    const { whole, stopped } = await stopAfterEveryWrite([
      { title: 'Send', description: 'Send the letter', assignee: 'operator' },
      { title: 'File', description: 'File the letter', assignee: 'operator', dependsOn: ['Send'] },
    ], { onTaskDispatch: suspend, onToolCall: suspend })

    expect(whole).toEqual({
      status: 'ok', asked: ['dispatch File', 'dispatch Send', 'tool_call'], done: ['File', 'Send', 'letter sent'],
    })
    for (const run of stopped) expect(run).toEqual(whole)
  })

  it('keeps a rejected dispatch terminal across repeated restores', async () => {
    const store = new InMemoryStore()
    const initialWorker = scriptedAdapter([textResponse('must not run')])
    const oma = new OpenMultiAgent({
      onTaskDispatch: async () => ({ action: 'suspend' }),
    })
    const team = oma.createTeam('dispatch-rejection', {
      name: 'dispatch-rejection',
      agents: [worker('worker', initialWorker.adapter)],
      sharedMemory: false,
    })
    const suspended = await oma.runTasks(team, [
      { title: 'Deploy', description: 'Deploy.', assignee: 'worker' },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    await decideApproval(store, {
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'reject',
      reviewer: { id: 'reviewer-1' },
    })

    for (let attempt = 0; attempt < 2; attempt++) {
      const adapter = scriptedAdapter([textResponse('must not run')])
      const resumed = new OpenMultiAgent({ onTaskDispatch: async () => true })
      const resumedTeam = resumed.createTeam('dispatch-rejection', {
        name: 'dispatch-rejection',
        agents: [worker('worker', adapter.adapter)],
        sharedMemory: false,
      })
      const result = await resumed.restore(resumedTeam, { checkpoint: { store } })
      expect(result.status?.code).toBe('rejected')
      expect(result.tasks?.[0]?.status).toBe('skipped')
      expect(adapter.calls()).toBe(0)
    }
  })

  it('keeps the reason on a rejected dispatch for the application, across repeated restores', async () => {
    const store = new InMemoryStore()
    const reason = 'Wait for the database migration to finish.'
    const initialWorker = scriptedAdapter([textResponse('must not run')])
    const oma = new OpenMultiAgent({ onTaskDispatch: async () => ({ action: 'suspend' }) })
    const team = oma.createTeam('dispatch-reason', {
      name: 'dispatch-reason',
      agents: [worker('worker', initialWorker.adapter)],
      sharedMemory: false,
    })
    const suspended = await oma.runTasks(team, [
      { title: 'Deploy', description: 'Deploy.', assignee: 'worker' },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    await decideApproval(store, {
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'reject',
      reason,
      reviewer: { id: 'reviewer-1' },
    })

    const restore = () => {
      const resumed = new OpenMultiAgent({ onTaskDispatch: async () => true })
      const resumedTeam = resumed.createTeam('dispatch-reason', {
        name: 'dispatch-reason',
        agents: [worker('worker', initialWorker.adapter)],
        sharedMemory: false,
      })
      return resumed.restore(resumedTeam, { checkpoint: { store } })
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await restore()
      expect(result.status).toEqual({ code: 'rejected', message: 'Durable approval rejected.' })
      expect(result.approvalDecisions).toEqual([
        expect.objectContaining({ requestId: request.id, decision: 'rejected', reason }),
      ])
      expect(result.tasks?.[0]?.status).toBe('skipped')
    }
    expect(initialWorker.calls()).toBe(0)

    // The checkpoint keeps a copy of the decision. Its reason must match the ledger's.
    const checkpoint = new Checkpoint(store)
    const tampered = structuredClone(await checkpoint.loadLatest()) as CheckpointSnapshotV4
    ;(tampered.approvalDecisions[0] as { reason?: string }).reason = 'Ship it.'
    await checkpoint.save(tampered)
    await expect(restore()).rejects.toMatchObject({ code: 'APPROVAL_INTEGRITY_ERROR' })
  })

  it('suspends a legacy round after completed work and resumes only the approved next round', async () => {
    const store = new InMemoryStore()
    const firstRun = scriptedAdapter([textResponse('first complete')])
    const roundGate = vi.fn(async () => ({ action: 'suspend' as const }))
    const oma = new OpenMultiAgent({ onApproval: roundGate })
    const team = oma.createTeam('round-approval', {
      name: 'round-approval',
      agents: [worker('worker', firstRun.adapter)],
      sharedMemory: false,
    })

    const suspended = await oma.runTasks(team, [
      { title: 'Prepare', description: 'Prepare.', assignee: 'worker' },
      { title: 'Publish', description: 'Publish.', assignee: 'worker', dependsOn: ['Prepare'] },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    expect(suspended.status?.code).toBe('suspended')
    expect(suspended.tasks?.map((task) => [task.title, task.status])).toEqual([
      ['Prepare', 'completed'],
      ['Publish', 'pending'],
    ])
    expect(request.scope).toBe('task_round')
    expect(firstRun.calls()).toBe(1)
    await approve(store, request)

    const secondRun = scriptedAdapter([textResponse('published')])
    const restoredGate = vi.fn(async () => false)
    const resumedOma = new OpenMultiAgent({ onApproval: restoredGate })
    const resumedTeam = resumedOma.createTeam('round-approval', {
      name: 'round-approval',
      agents: [worker('worker', secondRun.adapter)],
      sharedMemory: false,
    })
    const result = await resumedOma.restore(resumedTeam, { checkpoint: { store } })

    expect(result.success).toBe(true)
    expect(result.tasks?.every((task) => task.status === 'completed')).toBe(true)
    expect(secondRun.calls()).toBe(1)
    expect(restoredGate).not.toHaveBeenCalled()
  })
})

describe('durable tool-call approval', () => {
  function toolHarness(store: InMemoryStore) {
    const executions: number[] = []
    const tool = defineTool({
      name: 'charge_card',
      description: 'Charge a card.',
      consequential: true,
      inputSchema: z.object({ amount: z.coerce.number().int().positive() }),
      execute: async ({ amount }) => {
        executions.push(amount)
        return { data: `charged:${amount}`, isError: false }
      },
    })
    const initialAdapter = scriptedAdapter([
      toolResponse('charge_card', { amount: '7' }),
    ])
    const gate = vi.fn(async () => ({ action: 'suspend' as const, reason: 'Finance review' }))
    const oma = new OpenMultiAgent({ onToolCall: gate })
    const team = oma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', initialAdapter.adapter, { customTools: [tool] })],
      sharedMemory: false,
    })
    return { executions, tool, initialAdapter, gate, oma, team, store }
  }

  it('does not execute before suspension and executes the exact validated invocation once after approval', async () => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      {
        title: 'Charge',
        description: 'Charge the approved amount.',
        assignee: 'operator',
        maxRetries: 2,
        retryDelayMs: 0,
      },
    ], { checkpoint: { store } })
    const request = onePending(suspended)

    expect(suspended.status?.code).toBe('suspended')
    expect(harness.executions).toEqual([])
    expect(request).toMatchObject({
      scope: 'tool_call',
      content: {
        kind: 'tool_call',
        toolName: 'charge_card',
        rawInput: { amount: '7' },
        input: { amount: 7 },
        consequential: true,
      },
    })
    expect(harness.gate).toHaveBeenCalledTimes(1)
    await approve(store, request, 'finance@example.com')

    const resumedAdapter = scriptedAdapter([textResponse('charge complete')])
    const restoredGate = vi.fn(async () => ({ action: 'deny' as const }))
    const resumedOma = new OpenMultiAgent({ onToolCall: restoredGate })
    const resumedTeam = resumedOma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', resumedAdapter.adapter, { customTools: [harness.tool] })],
      sharedMemory: false,
    })
    const result = await resumedOma.restore(resumedTeam, { checkpoint: { store } })

    expect(result.success).toBe(true)
    expect(harness.executions).toEqual([7])
    expect(restoredGate).not.toHaveBeenCalled()
    expect(result.approvalDecisions?.[0]).toMatchObject({
      requestId: request.id,
      decision: 'approved',
      reviewer: { id: 'finance@example.com' },
    })
    expect(buildExecutionReceipt(result).approvalDecisions).toEqual([
      expect.objectContaining({
        requestId: request.id,
        decision: 'approved',
        reviewerId: 'finance@example.com',
      }),
    ])
  })

  it('turns a durable rejection into a denied tool result without executing the side effect', async () => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      { title: 'Charge', description: 'Charge the approved amount.', assignee: 'operator' },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    await decideApproval(store, {
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'reject',
      reviewer: { id: 'finance-reviewer' },
    })

    const resumedAdapter = scriptedAdapter([textResponse('charge cancelled')])
    const resumedOma = new OpenMultiAgent({ onToolCall: async () => ({ action: 'allow' }) })
    const resumedTeam = resumedOma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', resumedAdapter.adapter, { customTools: [harness.tool] })],
      sharedMemory: false,
    })
    const result = await resumedOma.restore(resumedTeam, { checkpoint: { store } })

    expect(result.success).toBe(true)
    expect(harness.executions).toEqual([])
    expect(JSON.stringify(resumedAdapter.inputs[0])).toContain('denied by durable approval')
    expect(result.approvalDecisions?.[0]?.decision).toBe('rejected')
  })

  it('shows the model the reason for a rejection exactly as the reviewer wrote it', async () => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      { title: 'Charge', description: 'Charge the approved amount.', assignee: 'operator' },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    const reason = '  7 is over the limit.\n- charge at most "5"\n- 金额改成 5 以内 ✅\n'
    const decision = await decideApproval(store, {
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'reject',
      reason,
      reviewer: { id: 'finance-reviewer' },
    })
    expect(decision.reason).toBe(reason)
    // The reason explains the decision. It is not part of what was reviewed.
    expect(await getApprovalRecord(store, request.id)).toEqual({ version: 1, request, decision })

    const resumedAdapter = scriptedAdapter([textResponse('charge cancelled')])
    const events: TraceEvent[] = []
    const resumedOma = new OpenMultiAgent({
      onToolCall: async () => ({ action: 'allow' }),
      onTrace: (event) => { events.push(event) },
    })
    const resumedTeam = resumedOma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', resumedAdapter.adapter, { customTools: [harness.tool] })],
      sharedMemory: false,
    })
    const result = await resumedOma.restore(resumedTeam, { checkpoint: { store } })

    expect(result.success).toBe(true)
    expect(harness.executions).toEqual([])
    expect(toolResults(resumedAdapter.inputs[0])).toEqual([{
      type: 'tool_result',
      tool_use_id: 'tool-call-1',
      content: `Tool "charge_card" denied by durable approval: ${reason}`,
      is_error: true,
    }])
    expect(result.approvalDecisions).toEqual([decision])
    expect(events.find((event) => event.type === 'tool_call')).toMatchObject({
      gateAction: 'deny',
      gateReason: `Rejected by durable reviewer "finance-reviewer": ${reason}`,
    })
  })

  it.each([
    ['a decision without a reason', undefined],
    ['a blank reason', ' \n '],
  ])('keeps the denied tool result unchanged for %s', async (_name, reason) => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      { title: 'Charge', description: 'Charge the approved amount.', assignee: 'operator' },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    const decision = await decideApproval(store, {
      requestId: request.id,
      requestHash: request.requestHash,
      decision: 'reject',
      ...(reason !== undefined ? { reason } : {}),
      reviewer: { id: 'finance-reviewer' },
    })
    // Exactly the fields earlier versions stored, so a row they wrote is this row.
    expect(JSON.parse((await store.get(approvalKey(request.id)))!.value)).toEqual({
      version: 1,
      request,
      decision: {
        version: 1,
        requestId: request.id,
        runId: request.runId,
        scope: 'tool_call',
        requestHash: request.requestHash,
        decision: 'rejected',
        reviewer: { id: 'finance-reviewer' },
        decidedAt: decision.decidedAt,
      },
    })

    const resumedAdapter = scriptedAdapter([textResponse('charge cancelled')])
    const resumedOma = new OpenMultiAgent()
    const resumedTeam = resumedOma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', resumedAdapter.adapter, { customTools: [harness.tool] })],
      sharedMemory: false,
    })
    const result = await resumedOma.restore(resumedTeam, { checkpoint: { store } })

    expect(result.success).toBe(true)
    expect(harness.executions).toEqual([])
    expect(toolResults(resumedAdapter.inputs[0]).map((block) => block.content))
      .toEqual(['Tool "charge_card" denied by durable approval.'])
  })

  it.each([
    ['a new call ID', 'tool-call-2'],
    ['a call ID the provider reused', 'tool-call-1'],
  ])('asks again when the model revises a rejected call under %s', async (_name, revisedCallId) => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      { title: 'Charge', description: 'Charge the approved amount.', assignee: 'operator' },
    ], { checkpoint: { store } })
    const rejected = onePending(suspended)
    await decideApproval(store, {
      requestId: rejected.id,
      requestHash: rejected.requestHash,
      decision: 'reject',
      reason: 'Charge at most 5.',
      reviewer: { id: 'finance-reviewer' },
    })

    const restore = (adapter: LLMAdapter) => {
      const resumed = new OpenMultiAgent({ onToolCall: harness.gate })
      const resumedTeam = resumed.createTeam('tool-approval', {
        name: 'tool-approval',
        agents: [worker('operator', adapter, { customTools: [harness.tool] })],
        sharedMemory: false,
      })
      return resumed.restore(resumedTeam, { checkpoint: { store } })
    }
    const revising = scriptedAdapter([
      toolResponse('charge_card', { amount: '5' }, revisedCallId),
    ])
    const suspendedAgain = await restore(revising.adapter)
    const revised = onePending(suspendedAgain)

    expect(suspendedAgain.status?.code).toBe('suspended')
    expect(harness.executions).toEqual([])
    expect(revised.content).toMatchObject({ input: { amount: 5 }, toolCallId: revisedCallId })
    expect(revised.id).not.toBe(rejected.id)
    expect(revised.requestHash).not.toBe(rejected.requestHash)
    // Neither the old decision nor the old hash settles the new request.
    expect((await getApprovalRecord(store, revised.id))?.decision).toBeUndefined()
    await expect(decideApproval(store, {
      requestId: revised.id,
      requestHash: rejected.requestHash,
      decision: 'approve',
      reviewer: { id: 'finance-reviewer' },
    })).rejects.toMatchObject({ code: 'APPROVAL_STALE_DECISION' })
    const stillWaiting = await restore(scriptedAdapter([]).adapter)
    expect(stillWaiting.status?.code).toBe('suspended')
    expect(harness.executions).toEqual([])

    await approve(store, revised, 'finance-reviewer')
    const result = await restore(scriptedAdapter([textResponse('charged 5')]).adapter)
    expect(result.success).toBe(true)
    expect(harness.executions).toEqual([5])
    expect(result.approvalDecisions?.map(({ requestId, decision, reason }) => (
      { requestId, decision, reason }
    ))).toEqual([
      { requestId: rejected.id, decision: 'rejected', reason: 'Charge at most 5.' },
      { requestId: revised.id, decision: 'approved', reason: undefined },
    ])
  })

  it('rejects approval when the current tool schema no longer accepts the reviewed input', async () => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      {
        title: 'Charge',
        description: 'Charge the approved amount.',
        assignee: 'operator',
        maxRetries: 2,
        retryDelayMs: 0,
      },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    await approve(store, request)

    const replacementExecutions: number[] = []
    const replacementTool = defineTool({
      name: 'charge_card',
      description: 'Charge a card under the new limit.',
      consequential: true,
      inputSchema: z.object({ amount: z.coerce.number().int().positive().max(5) }),
      execute: async ({ amount }) => {
        replacementExecutions.push(amount)
        return { data: `charged:${amount}`, isError: false }
      },
    })
    const resumedAdapter = scriptedAdapter([textResponse('must not run')])
    const resumedOma = new OpenMultiAgent({ onToolCall: async () => ({ action: 'allow' }) })
    const resumedTeam = resumedOma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', resumedAdapter.adapter, { customTools: [replacementTool] })],
      sharedMemory: false,
    })

    await expect(resumedOma.restore(resumedTeam, { checkpoint: { store } }))
      .rejects.toMatchObject({ code: 'APPROVAL_STALE_DECISION' })
    expect(harness.executions).toEqual([])
    expect(replacementExecutions).toEqual([])
    expect(resumedAdapter.calls()).toBe(0)
  })

  it('rejects a checkpoint whose pending tool input changed after review', async () => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      { title: 'Charge', description: 'Charge the approved amount.', assignee: 'operator' },
    ], { checkpoint: { store } })
    const request = onePending(suspended)
    await approve(store, request)

    const checkpoint = new Checkpoint(store)
    const snapshot = await checkpoint.loadLatest()
    expect(snapshot?.version).toBe(4)
    const tampered = structuredClone(snapshot) as CheckpointSnapshotV4
    const state = tampered.inFlightTasks[0]!
    const pending = state.pendingToolCalls![0]!
    ;(pending.call.input as Record<string, unknown>)['amount'] = '7000'
    await checkpoint.save(tampered)

    const resumedAdapter = scriptedAdapter([textResponse('must not run')])
    const resumedOma = new OpenMultiAgent({ onToolCall: async () => ({ action: 'allow' }) })
    const resumedTeam = resumedOma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', resumedAdapter.adapter, { customTools: [harness.tool] })],
      sharedMemory: false,
    })

    await expect(resumedOma.restore(resumedTeam, { checkpoint: { store } }))
      .rejects.toMatchObject({ code: 'APPROVAL_STALE_DECISION' })
    expect(harness.executions).toEqual([])
    expect(resumedAdapter.calls()).toBe(0)
  })

  it('rejects a checkpoint that hides an in-flight approval from the top-level pending set', async () => {
    const store = new InMemoryStore()
    const harness = toolHarness(store)
    const suspended = await harness.oma.runTasks(harness.team, [
      { title: 'Charge', description: 'Charge the approved amount.', assignee: 'operator' },
    ], { checkpoint: { store } })
    onePending(suspended)

    const checkpoint = new Checkpoint(store)
    const snapshot = await checkpoint.loadLatest()
    expect(snapshot?.version).toBe(4)
    const tampered = structuredClone(snapshot) as CheckpointSnapshotV4
    ;(tampered as { pendingApprovals: ApprovalRequest[] }).pendingApprovals = []
    await checkpoint.save(tampered)

    const resumedAdapter = scriptedAdapter([textResponse('must not run')])
    const resumedOma = new OpenMultiAgent({ onToolCall: async () => ({ action: 'allow' }) })
    const resumedTeam = resumedOma.createTeam('tool-approval', {
      name: 'tool-approval',
      agents: [worker('operator', resumedAdapter.adapter, { customTools: [harness.tool] })],
      sharedMemory: false,
    })

    await expect(resumedOma.restore(resumedTeam, { checkpoint: { store } }))
      .rejects.toThrow('not a checkpoint snapshot')
    expect(harness.executions).toEqual([])
    expect(resumedAdapter.calls()).toBe(0)
  })
})

describe('tool gate context', () => {
  it('tells the gate which calls can suspend and which belong to the same work', async () => {
    const seen: Array<Pick<ToolCallContext, 'agentName' | 'taskId' | 'executionId' | 'canSuspend'>> = []
    const gate = vi.fn(async (context: ToolCallContext): Promise<ToolCallDecision> => {
      const { agentName, taskId, executionId, canSuspend } = context
      seen.push({ agentName, taskId, executionId, canSuspend })
      return context.toolCallId === 'held' ? { action: 'suspend' } : { action: 'allow' }
    })
    const look = defineTool({
      name: 'look',
      description: 'Look.',
      inputSchema: z.object({}),
      execute: async () => ({ data: 'nothing' }),
    })
    const delegation = toolResponse(
      'delegate_to_agent', { target_agent: 'helper', prompt: 'Look around.' }, 'delegate',
    )
    const lead = (responses: readonly LLMResponse[]) =>
      worker('lead', scriptedAdapter(responses).adapter, { customTools: [look], tools: ['delegate_to_agent'] })
    const helper = (responses: readonly LLMResponse[]) =>
      worker('helper', scriptedAdapter(responses).adapter, { customTools: [look] })
    const oma = new OpenMultiAgent({ onToolCall: gate })
    const team = (...agents: AgentConfig[]) => new OpenMultiAgent()
      .createTeam('search', { name: 'search', agents, sharedMemory: false })
    const tasks = [{ title: 'Search', description: 'Search.', assignee: 'lead' }]
    const store = new InMemoryStore()

    // A checkpointed task: its own agent can suspend, the agent it delegates to
    // cannot, and both belong to the same work.
    const suspended = await oma.runTasks(team(
      lead([delegation, toolResponse('look', {}, 'held')]),
      helper([toolResponse('look', {}, 'helper-look'), textResponse('nothing')]),
    ), tasks, { checkpoint: { store } })
    const work = seen[0]!.executionId
    const taskId = seen[0]!.taskId
    expect(work).toEqual(expect.any(String))
    expect(seen.splice(0)).toEqual([
      { agentName: 'lead', taskId, executionId: work, canSuspend: true },
      { agentName: 'helper', taskId, executionId: work, canSuspend: undefined },
      { agentName: 'lead', taskId, executionId: work, canSuspend: true },
    ])

    // restore() continues the same task as new work.
    await approve(store, onePending(suspended))
    await oma.restore(team(
      lead([toolResponse('look', {}, 'after-restore'), textResponse('done')]), helper([]),
    ), { checkpoint: { store } })
    const [restored] = seen.splice(0)
    expect(restored).toMatchObject({ agentName: 'lead', taskId, canSuspend: true })
    expect(restored!.executionId).not.toBe(work)

    // Nothing to resume from: no checkpoint, and no task.
    await oma.runTasks(team(
      lead([toolResponse('look', {}, 'no-checkpoint'), textResponse('done')]), helper([]),
    ), tasks)
    await oma.runAgent(lead([toolResponse('look', {}, 'no-task'), textResponse('done')]), 'Search.')
    const registry = new ToolRegistry()
    const standalone = new Agent({
      ...lead([toolResponse('look', {}, 'streamed'), textResponse('done')]), onToolCall: gate,
    }, registry, new ToolExecutor(registry))
    standalone.addTool(look)
    for await (const _event of standalone.stream('Search.')) { /* drain */ }
    expect(seen).toHaveLength(3)
    for (const context of seen) expect(context.canSuspend).toBeUndefined()
    const ids = [work, restored!.executionId, ...seen.map((context) => context.executionId)]
    expect(ids).not.toContain(undefined)
    expect(new Set(ids).size).toBe(5)
  })
})

describe('approval key namespace', () => {
  it('keeps approval facts separate from checkpoint and telemetry keys', () => {
    expect(approvalKey('apr_test')).toBe(`${APPROVAL_KEY_PREFIX}apr_test`)
  })
})
