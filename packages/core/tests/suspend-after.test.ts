import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  decideApproval,
  defineTool,
  InMemoryStore,
  OpenMultiAgent,
  suspendAfter,
} from '../src/index.js'
import type {
  AgentConfig,
  ApprovalRequest,
  LLMAdapter,
  LLMMessage,
  LLMResponse,
  RunTaskSpec,
  SuspendAfterOptions,
  TeamRunResult,
  ToolCallContext,
  ToolCallDecision,
  ToolCallGate,
} from '../src/index.js'

const MINUTE = 60_000

type Turn = LLMResponse | Error | (() => Promise<LLMResponse>)

/** One model turn that probes the given places, in parallel when there are several. */
function probes(...places: number[]): LLMResponse {
  return {
    id: `turn-${places.join('-')}`,
    content: places.map((place) => ({
      type: 'tool_use', id: `probe-${place}`, name: 'probe', input: { place },
    })),
    model: 'mock-model',
    stop_reason: 'tool_use',
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

function answer(text: string): LLMResponse {
  return {
    id: 'answer',
    content: [{ type: 'text', text }],
    model: 'mock-model',
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

/** An agent whose every call is different, and none of which fails or gets anywhere. */
function searchHarness(store = new InMemoryStore()) {
  const ran: number[] = []
  const conversations: LLMMessage[][] = []
  let onProbe: (() => void) | undefined
  const probe = defineTool({
    name: 'probe',
    description: 'Look for the record in one place.',
    inputSchema: z.object({ place: z.number() }),
    execute: async ({ place }) => {
      ran.push(place)
      onProbe?.()
      return { data: `nothing in ${place}` }
    },
  })
  const agent = (name: string, turns: Turn[], extra: Partial<AgentConfig> = {}): AgentConfig => {
    const adapter: LLMAdapter = {
      name: 'suspend-after-test',
      async chat(messages) {
        conversations.push(structuredClone(messages))
        const turn = turns.shift()
        if (turn === undefined) throw new Error('No scripted turn left.')
        if (turn instanceof Error) throw turn
        return typeof turn === 'function' ? turn() : turn
      },
      async *stream() {},
    }
    return { name, model: 'mock-model', adapter, customTools: [probe], maxTurns: 50, ...extra }
  }
  const teamOf = (oma: OpenMultiAgent, agents: AgentConfig[]) =>
    oma.createTeam('search', { name: 'search', agents, sharedMemory: false })
  const task: RunTaskSpec = { title: 'Search', description: 'Find the record.', assignee: 'searcher' }

  return {
    store,
    ran,
    conversations,
    agent,
    task,
    onEachProbe: (callback: () => void) => { onProbe = callback },
    start(onToolCall: ToolCallGate, turns: Turn[], spec: Partial<RunTaskSpec> = {}) {
      const oma = new OpenMultiAgent({ onToolCall })
      return oma.runTasks(teamOf(oma, [agent('searcher', turns)]), [{ ...task, ...spec }], {
        checkpoint: { store },
      })
    },
    startTeam(onToolCall: ToolCallGate, agents: AgentConfig[], tasks: RunTaskSpec[]) {
      const oma = new OpenMultiAgent({ onToolCall })
      return oma.runTasks(teamOf(oma, agents), tasks, { checkpoint: { store } })
    },
    restore(onToolCall: ToolCallGate, turns: Turn[]) {
      const oma = new OpenMultiAgent({ onToolCall })
      return oma.restore(teamOf(oma, [agent('searcher', turns)]), { checkpoint: { store } })
    },
  }
}

/** The one call a suspended run is waiting on. */
function heldCall(result: TeamRunResult): { request: ApprovalRequest; place: unknown } {
  expect(result.status?.code).toBe('suspended')
  expect(result.pendingApprovals).toHaveLength(1)
  const request = result.pendingApprovals![0]!
  if (request.content.kind !== 'tool_call') throw new Error('Expected a tool-call approval.')
  return { request, place: request.content.input['place'] }
}

function decide(
  store: InMemoryStore,
  request: ApprovalRequest,
  decision: 'approve' | 'reject',
  reason?: string,
) {
  return decideApproval(store, {
    requestId: request.id,
    requestHash: request.requestHash,
    decision,
    ...(reason !== undefined ? { reason } : {}),
    reviewer: { id: 'reviewer-1' },
  })
}

/** What the model was told about one call. */
function resultOf(messages: readonly LLMMessage[] | undefined, place: number): unknown {
  return (messages ?? []).flatMap((message) => message.content)
    .find((block) => block.type === 'tool_result' && block.tool_use_id === `probe-${place}`)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('suspendAfter tool-call limit', () => {
  it('runs calls up to the limit and holds the next one before its tool runs', async () => {
    const harness = searchHarness()
    const underLimit = await harness.start(
      suspendAfter({ toolCalls: 3 }),
      [probes(1), probes(2), probes(3), answer('not found')],
    )
    expect(underLimit.success).toBe(true)
    expect(harness.ran).toEqual([1, 2, 3])

    const held = searchHarness()
    const result = await held.start(
      suspendAfter({ toolCalls: 3 }),
      [probes(1), probes(2), probes(3), probes(4)],
    )
    const { request, place } = heldCall(result)
    expect(place).toBe(4)
    expect(request.reason).toBe(
      'Tool calls without a human decision: 3 in 0 s. ' +
        'Approve to run this call and continue, or reject with a reason to change course.',
    )
    expect(held.ran).toEqual([1, 2, 3])
  })

  it.each([
    ['the same process', true],
    ['a new process', false],
  ])('runs the held call after approval and counts from zero in %s', async (_name, sameProcess) => {
    const harness = searchHarness()
    const asked: unknown[] = []
    const newGate = () => suspendAfter({
      toolCalls: 2,
      gate: (context) => {
        asked.push(context.input['place'])
        return { action: 'allow' }
      },
    })
    const gate = newGate()
    const first = heldCall(await harness.start(gate, [probes(1), probes(2), probes(3)]))
    expect(first.place).toBe(3)

    await decide(harness.store, first.request, 'approve')
    const second = heldCall(await harness.restore(
      sameProcess ? gate : newGate(),
      [probes(4), probes(5), probes(6)],
    ))

    // Call 3 ran from the decision, without asking the gate a second time.
    expect(harness.ran).toEqual([1, 2, 3, 4, 5])
    expect(asked).toEqual([1, 2, 3, 4, 5, 6])
    expect(second.place).toBe(6)
  })

  it('gives the model the reason for a rejection and counts from zero', async () => {
    const harness = searchHarness()
    const gate = suspendAfter({ toolCalls: 2 })
    const { request } = heldCall(await harness.start(gate, [probes(1), probes(2), probes(3)]))
    await decide(harness.store, request, 'reject', 'The archive starts in 2021. Skip this record.')

    const seen = harness.conversations.length
    const result = await harness.restore(gate, [probes(4), probes(5), answer('skipped')])

    expect(result.success).toBe(true)
    expect(harness.ran).toEqual([1, 2, 4, 5])
    expect(resultOf(harness.conversations[seen], 3)).toMatchObject({
      is_error: true,
      content: 'Tool "probe" denied by durable approval: The archive starts in 2021. Skip this record.',
    })
  })

  it('asks once when parallel calls cross the limit', async () => {
    const harness = searchHarness()
    const result = await harness.start(suspendAfter({ toolCalls: 2 }), [probes(1), probes(2, 3, 4)])

    // 3 waits. 4 was issued in the same model turn, so it is not held as well.
    expect(heldCall(result).place).toBe(3)
    expect(harness.ran).toEqual([1, 2, 4])
  })

  it('counts each task separately, also for the same agent', async () => {
    const harness = searchHarness()
    const result = await harness.startTeam(
      suspendAfter({ toolCalls: 2 }),
      [
        harness.agent('searcher', [
          probes(1), probes(2), answer('not here'),
          probes(11), probes(12), probes(13),
        ]),
        harness.agent('other', [probes(21), probes(22), answer('not there')]),
      ],
      [
        harness.task,
        { title: 'Widen', description: 'Search elsewhere.', assignee: 'searcher', dependsOn: ['Search'] },
        { title: 'Parallel', description: 'Search there.', assignee: 'other' },
      ],
    )

    expect(heldCall(result).place).toBe(13)
    expect([...harness.ran].sort((a, b) => a - b)).toEqual([1, 2, 11, 12, 21, 22])
  })

  it('keeps counting when a task is retried', async () => {
    const harness = searchHarness()
    const overloaded = Object.assign(new Error('overloaded'), { status: 529 })
    const result = await harness.start(
      suspendAfter({ toolCalls: 2 }),
      [probes(1), overloaded, probes(2), probes(3)],
      { maxRetries: 1, retryDelayMs: 0 },
    )

    expect(heldCall(result).place).toBe(3)
    expect(harness.ran).toEqual([1, 2])
  })

  it('starts at zero in the process that takes over after a crash', async () => {
    const before = searchHarness()
    const image = new InMemoryStore()
    // What the next process finds on disk when this one dies during its third model call.
    await before.start(suspendAfter({ toolCalls: 3 }), [probes(1), probes(2), async () => {
      for (const entry of await before.store.list()) {
        await image.set(entry.key, entry.value, entry.metadata)
      }
      return answer('the crash hides this')
    }])
    expect(before.ran).toEqual([1, 2])

    const after = searchHarness(image)
    const result = await after.restore(
      suspendAfter({ toolCalls: 3 }),
      [probes(3), probes(4), probes(5), probes(6)],
    )

    // Calls 1 and 2 are replayed from the checkpoint. They neither run nor count.
    expect(after.ran).toEqual([3, 4, 5])
    expect(heldCall(result).place).toBe(6)
  })
})

describe('suspendAfter time limit', () => {
  it('holds the first call after the time is up and tells the reviewer what was used', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 })
    const harness = searchHarness()
    harness.onEachProbe(() => vi.setSystemTime(Date.now() + 2 * MINUTE))
    const reason = vi.fn(() => 'Still looking?')

    // The calls start at 0, 2, 4 and 6 minutes.
    const { request, place } = heldCall(await harness.start(
      suspendAfter({ elapsedMs: 5 * MINUTE, reason }),
      [probes(1), probes(2), probes(3), probes(4)],
    ))

    expect(place).toBe(4)
    expect(harness.ran).toEqual([1, 2, 3])
    expect(reason.mock.calls).toEqual([[{ toolCalls: 3, elapsedMs: 6 * MINUTE }]])
    expect(request.reason).toBe('Still looking?')
  })

  it('does not count the time the reviewer takes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 })
    const harness = searchHarness()
    harness.onEachProbe(() => vi.setSystemTime(Date.now() + 3 * MINUTE))
    const gate = suspendAfter({ elapsedMs: 5 * MINUTE })

    // 4 runs although 3 is held, because the model issued both in one turn. It
    // must not start the next five minutes before the reviewer has decided.
    const first = heldCall(await harness.start(gate, [probes(1), probes(2), probes(3, 4)]))
    expect(first.place).toBe(3)
    vi.setSystemTime(Date.now() + 120 * MINUTE)
    await decide(harness.store, first.request, 'approve')

    const second = heldCall(await harness.restore(gate, [probes(5), probes(6), probes(7)]))
    expect(second.place).toBe(7)
    expect(harness.ran).toEqual([1, 2, 4, 3, 5, 6])
  })

  it('stops at whichever limit comes first', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 })
    const slow = searchHarness()
    slow.onEachProbe(() => vi.setSystemTime(Date.now() + 3 * MINUTE))
    const limits: SuspendAfterOptions = { toolCalls: 3, elapsedMs: 5 * MINUTE }
    expect(heldCall(await slow.start(
      suspendAfter(limits), [probes(1), probes(2), probes(3)],
    )).place).toBe(3)

    const quick = searchHarness()
    expect(heldCall(await quick.start(
      suspendAfter(limits), [probes(1), probes(2), probes(3), probes(4)],
    )).place).toBe(4)
  })
})

describe('suspendAfter with a wrapped gate', () => {
  it('never turns a denied call into one a reviewer could approve', async () => {
    const harness = searchHarness()
    const result = await harness.start(
      suspendAfter({
        toolCalls: 2,
        gate: ({ input }) => (input['place'] === 4
          ? { action: 'allow' }
          : { action: 'deny', reason: 'Off limits.' }),
      }),
      [probes(1), probes(2), probes(3), probes(4)],
    )

    // Denied calls count. 3 is past the limit and still denied, 4 is held.
    expect(heldCall(result).place).toBe(4)
    expect(harness.ran).toEqual([])
    expect(resultOf(harness.conversations.at(-1), 3)).toMatchObject({
      is_error: true,
      content: 'Tool "probe" denied by onToolCall: Off limits.',
    })
  })

  it('counts from zero after a decision the wrapped gate asked for', async () => {
    const harness = searchHarness()
    const gate = suspendAfter({
      toolCalls: 2,
      gate: ({ input }) => (input['place'] === 2
        ? { action: 'suspend', reason: 'Restricted place.' }
        : { action: 'allow' }),
    })
    const { request, place } = heldCall(await harness.start(gate, [probes(1), probes(2)]))
    expect(place).toBe(2)
    expect(request.reason).toBe('Restricted place.')

    await decide(harness.store, request, 'approve')
    const next = await harness.restore(gate, [probes(3), probes(4), probes(5)])
    expect(heldCall(next).place).toBe(5)
    expect(harness.ran).toEqual([1, 2, 3, 4])
  })

  it.each([
    ['throws', () => { throw new Error('policy store is down') }],
    ['returns nothing', () => undefined as unknown as ToolCallDecision],
  ])('does not run the call when the wrapped gate %s', async (_name, gate) => {
    const harness = searchHarness()
    const result = await harness.start(
      suspendAfter({ toolCalls: 5, gate }), [probes(1), answer('gave up')],
    )
    expect(result.success).toBe(true)
    expect(harness.ran).toEqual([])
    expect(resultOf(harness.conversations.at(-1), 1)).toMatchObject({ is_error: true })
  })
})

describe('suspendAfter where a call cannot suspend', () => {
  it('refuses every later call of a runAgent() run, and none of the next run', async () => {
    const harness = searchHarness()
    const oma = new OpenMultiAgent({ onToolCall: suspendAfter({ toolCalls: 1 }) })
    const run = (turns: Turn[]) => oma.runAgent(harness.agent('searcher', turns), 'Find the record.')

    await run([probes(1), probes(2), probes(3), answer('stopped')])
    expect(harness.ran).toEqual([1])
    for (const place of [2, 3]) {
      expect(resultOf(harness.conversations.at(-1), place)).toMatchObject({
        is_error: true,
        content: 'Tool "probe" cannot suspend outside an orchestrated checkpointed task.',
      })
    }

    await run([probes(4), answer('done')])
    expect(harness.ran).toEqual([1, 4])
  })

  it('fails only the call at the limit in a task without a checkpoint', async () => {
    const harness = searchHarness()
    const oma = new OpenMultiAgent({ onToolCall: suspendAfter({ toolCalls: 1 }) })
    const team = oma.createTeam('search', {
      name: 'search',
      agents: [harness.agent('searcher', [probes(1), probes(2), probes(3), answer('done')])],
      sharedMemory: false,
    })
    const result = await oma.runTasks(team, [harness.task])

    expect(result.success).toBe(true)
    expect(harness.ran).toEqual([1, 3])
    expect(resultOf(harness.conversations.at(-1), 2)).toMatchObject({
      is_error: true,
      content: expect.stringContaining('requires an orchestrated task with checkpoint persistence'),
    })
  })

  it('counts a delegated agent apart from the task that called it', async () => {
    const harness = searchHarness()
    const delegate: LLMResponse = {
      ...probes(),
      content: [{
        type: 'tool_use', id: 'delegate-1', name: 'delegate_to_agent',
        input: { target_agent: 'helper', prompt: 'Look around.' },
      }],
    }
    const result = await harness.startTeam(
      suspendAfter({ toolCalls: 2 }),
      [
        harness.agent('searcher', [delegate, probes(1), probes(2)], { tools: ['delegate_to_agent'] }),
        harness.agent('helper', [probes(11), probes(12), probes(13), answer('nothing')]),
      ],
      [harness.task],
    )

    // The helper cannot pause the run: its third call fails instead. The task's
    // own agent is held at its own third call.
    expect(harness.ran).toEqual([11, 12, 1])
    expect(heldCall(result).place).toBe(2)
  })
})

describe('suspendAfter options and bookkeeping', () => {
  it.each<[string, SuspendAfterOptions]>([
    ['no limit', {}],
    ['zero calls', { toolCalls: 0 }],
    ['a fraction of a call', { toolCalls: 1.5 }],
    ['a count that is not a number', { toolCalls: Number(undefined) }],
    ['no time', { elapsedMs: 0 }],
    ['negative time', { elapsedMs: -1 }],
    ['time that is not a number', { toolCalls: 5, elapsedMs: Number(undefined) }],
    ['endless time', { elapsedMs: Infinity }],
  ])('refuses %s', (_name, options) => {
    expect(() => suspendAfter(options)).toThrow(TypeError)
  })

  it('forgets the least recently used task instead of growing forever', async () => {
    const gate = suspendAfter({ toolCalls: 2 })
    const ask = async (taskId: string) => (await gate({
      toolName: 'probe', input: {}, agentName: 'searcher', runId: 'run-1', taskId,
    } satisfies ToolCallContext)).action

    for (const taskId of ['active', 'idle', 'idle', 'active']) {
      expect(await ask(taskId)).toBe('allow')
    }
    for (let index = 0; index < 9_999; index++) await ask(`task-${index}`)

    expect(await ask('active')).toBe('suspend')
    expect(await ask('idle')).toBe('allow')
  })
})
