import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  decideApproval,
  defineTool,
  InMemoryStore,
  OpenMultiAgent,
  suspendAfter,
  ToolExecutor,
  ToolRegistry,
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

/** One model turn that hands work to the helper, next to any probes of its own. */
function delegation(id: string, ...places: number[]): LLMResponse {
  return {
    ...probes(...places),
    content: [
      {
        type: 'tool_use', id, name: 'delegate_to_agent',
        input: { target_agent: 'helper', prompt: 'Look around.' },
      },
      ...probes(...places).content,
    ],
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
    /** A searcher that may delegate to a helper. */
    pair: (searcher: Turn[], helper: Turn[]) => [
      agent('searcher', searcher, { tools: ['delegate_to_agent'] }),
      agent('helper', helper),
    ],
    restoreTeam(onToolCall: ToolCallGate, agents: AgentConfig[]) {
      const oma = new OpenMultiAgent({ onToolCall })
      return oma.restore(teamOf(oma, agents), { checkpoint: { store } })
    },
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
    const result = await harness.start(suspendAfter({ toolCalls: 2 }), [probes(1), probes(2, 3, 4, 5, 6)])

    // 3 waits. The calls after it were issued in the same model turn, so none
    // of them is held as well, however many there are.
    expect(heldCall(result).place).toBe(3)
    expect(harness.ran).toEqual([1, 2, 4, 5, 6])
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

  it('keeps counting when the held call could not be saved and the task is retried', async () => {
    const store = new InMemoryStore()
    const write = store.set.bind(store)
    let broken = true
    store.set = async (key, value, metadata) => {
      if (broken && value.includes('"approvalRequest"')) {
        broken = false
        throw new Error('store is briefly down')
      }
      return write(key, value, metadata)
    }
    const harness = searchHarness(store)
    const result = await harness.start(
      suspendAfter({ toolCalls: 2 }),
      [probes(1), probes(2), probes(3), probes(4, 5)],
      { maxRetries: 1, retryDelayMs: 0 },
    )

    // Nobody was asked about 3. The retry is held at its first call, once.
    expect(broken).toBe(false)
    expect(heldCall(result).place).toBe(4)
    expect(harness.ran).toEqual([1, 2, 5])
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

describe('suspendAfter across restore()', () => {
  it('starts at zero when an aborted run is restored in the same process', async () => {
    const harness = searchHarness()
    const gate = suspendAfter({ toolCalls: 3 })
    const abort = new AbortController()
    const oma = new OpenMultiAgent({ onToolCall: gate })
    const team = oma.createTeam('search', {
      name: 'search',
      agents: [harness.agent('searcher', [probes(1), probes(2), async () => {
        abort.abort()
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      }])],
      sharedMemory: false,
    })
    const aborted = await oma.runTasks(team, [harness.task], {
      checkpoint: { store: harness.store }, abortSignal: abort.signal,
    })
    expect(aborted.status?.code).toBe('cancelled')

    const result = await harness.restore(gate, [probes(3), probes(4), probes(5), probes(6)])
    expect(harness.ran).toEqual([1, 2, 3, 4, 5])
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

  it('asks once when the wrapped gate already holds a call of the same turn', async () => {
    const harness = searchHarness()
    const result = await harness.start(
      suspendAfter({
        toolCalls: 2,
        gate: ({ input }) => ({ action: input['place'] === 2 ? 'suspend' : 'allow' }),
      }),
      [probes(1), probes(2, 3, 4)],
    )

    expect(heldCall(result).place).toBe(2)
    expect(harness.ran).toEqual([1, 3, 4])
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

/** What a model reads when its call is past the limit and cannot wait for a person. */
const REFUSED = {
  is_error: true,
  content: 'Tool "probe" denied by onToolCall: The limit of unattended tool use is reached, ' +
    'and this call cannot wait for a person. Make no more tool calls. ' +
    'Answer with what you have and say what is missing.',
}

describe('suspendAfter where a call cannot suspend', () => {
  it('refuses every later call of a task without a checkpoint', async () => {
    const harness = searchHarness()
    const oma = new OpenMultiAgent({ onToolCall: suspendAfter({ toolCalls: 1 }) })
    const team = oma.createTeam('search', {
      name: 'search',
      agents: [harness.agent('searcher', [probes(1), probes(2), probes(3, 4), answer('stopped')])],
      sharedMemory: false,
    })
    const result = await oma.runTasks(team, [harness.task])

    expect(result.success).toBe(true)
    expect(harness.ran).toEqual([1])
    for (const place of [2, 3, 4]) {
      expect(resultOf(harness.conversations.at(-1), place)).toMatchObject(REFUSED)
    }
  })

  it('refuses every later call of a runAgent() run, and none of the next run', async () => {
    const harness = searchHarness()
    const oma = new OpenMultiAgent({ onToolCall: suspendAfter({ toolCalls: 1 }) })
    const run = (turns: Turn[]) => oma.runAgent(harness.agent('searcher', turns), 'Find the record.')

    await run([probes(1), probes(2), probes(3), answer('stopped')])
    expect(harness.ran).toEqual([1])
    for (const place of [2, 3]) {
      expect(resultOf(harness.conversations.at(-1), place)).toMatchObject(REFUSED)
    }

    await run([probes(4), answer('done')])
    expect(harness.ran).toEqual([1, 4])
  })

  it('counts an answer that outputSchema sends back as the same run', async () => {
    const harness = searchHarness()
    const oma = new OpenMultiAgent({ onToolCall: suspendAfter({ toolCalls: 2 }) })
    const result = await oma.runAgent(harness.agent('searcher', [
      probes(1), probes(2), probes(3), answer('Sorry, no more calls.'),
      probes(4), answer('{"found": false}'),
    ], { outputSchema: z.object({ found: z.boolean() }) }), 'Find the record.')

    expect(result.structured).toEqual({ found: false })
    expect(harness.ran).toEqual([1, 2])
  })

  it('refuses calls the provider sent without an ID', async () => {
    const harness = searchHarness()
    const anonymous = (...places: number[]): LLMResponse => ({
      ...probes(...places),
      content: places.map((place) => ({ type: 'tool_use', id: '', name: 'probe', input: { place } })),
    })
    const result = await harness.start(
      suspendAfter({ toolCalls: 2 }),
      [anonymous(1), anonymous(2), anonymous(3, 4), anonymous(5), answer('stopped')],
    )

    expect(result.success).toBe(true)
    expect(harness.ran).toEqual([1, 2])
  })

  it('counts by run when a ToolExecutor is used without an agent', async () => {
    const harness = searchHarness()
    const registry = new ToolRegistry()
    registry.register(harness.agent('searcher', []).customTools![0]!)
    const executor = new ToolExecutor(registry, { onToolCall: suspendAfter({ toolCalls: 1 }) })
    const call = (runId: string, place: number) => executor.execute('probe', { place }, {
      agent: { name: 'searcher', role: '', model: '' }, runId,
    })

    await call('run-1', 1)
    expect(await call('run-1', 2)).toMatchObject({ isError: true })
    await call('run-2', 3)
    expect(harness.ran).toEqual([1, 3])
  })

  it('keeps counting after a suspension the wrapped gate could not get', async () => {
    const harness = searchHarness()
    const oma = new OpenMultiAgent({
      onToolCall: suspendAfter({
        toolCalls: 2,
        gate: ({ input }) => ({ action: input['place'] === 2 ? 'suspend' : 'allow' }),
      }),
    })
    await oma.runAgent(
      harness.agent('searcher', [probes(1), probes(2), probes(3), answer('stopped')]),
      'Find the record.',
    )

    expect(harness.ran).toEqual([1])
    expect(resultOf(harness.conversations.at(-1), 2)).toMatchObject({
      is_error: true,
      content: 'Tool "probe" cannot suspend outside an orchestrated checkpointed task.',
    })
    expect(resultOf(harness.conversations.at(-1), 3)).toMatchObject(REFUSED)
  })

  it('counts each verification of a task by itself', async () => {
    const harness = searchHarness()
    const accept = answer('{"accept": true, "critique": ""}')
    const judge = harness.agent('judge', [
      probes(101), probes(102), accept,
      probes(201), probes(202), accept,
    ])
    const result = await harness.startTeam(
      suspendAfter({ toolCalls: 2 }),
      [harness.agent('searcher', [probes(1), probes(2), answer('one'), probes(3), answer('two')]), judge],
      [
        { ...harness.task, verify: { judges: [judge] } },
        {
          title: 'Again', description: 'Find another.', assignee: 'searcher',
          dependsOn: ['Search'], verify: { judges: [judge] },
        },
      ],
    )

    expect(result.success).toBe(true)
    expect(harness.ran).toEqual([1, 2, 101, 102, 3, 201, 202])
  })
})

describe('suspendAfter with delegated agents', () => {
  it('cuts off the delegated agent at the limit and holds the next call of the task', async () => {
    const harness = searchHarness()
    const result = await harness.startTeam(
      suspendAfter({ toolCalls: 2 }),
      harness.pair(
        [delegation('delegate-1'), probes(1, 2)],
        [probes(11), probes(12), probes(13, 14), answer('nothing so far')],
      ),
      [harness.task],
    )

    // The delegation is the task's first call and 11 its second. The helper
    // cannot pause the run, so it gets no more calls. Then the task is held
    // once, at the first of two parallel calls.
    expect(harness.ran).toEqual([11, 2])
    expect(heldCall(result).place).toBe(1)
    const helperView = harness.conversations.find((messages) => resultOf(messages, 14) !== undefined)
    for (const place of [12, 13, 14]) {
      expect(resultOf(helperView, place)).toMatchObject(REFUSED)
    }
  })

  it.each([
    ['the same process', true],
    ['a new process', false],
  ])('counts from zero after the decision, delegated calls included, in %s', async (_name, sameProcess) => {
    const harness = searchHarness()
    const newGate = () => suspendAfter({ toolCalls: 2 })
    const gate = newGate()
    const first = heldCall(await harness.startTeam(
      gate,
      harness.pair([probes(1), probes(2), delegation('delegate-1')], []),
      [harness.task],
    ))
    expect(first.request.content).toMatchObject({ toolName: 'delegate_to_agent' })
    await decide(harness.store, first.request, 'approve')

    // The approved delegation runs without asking again. The helper then has two
    // calls, and they count when the task makes its next one.
    const second = heldCall(await harness.restoreTeam(
      sameProcess ? gate : newGate(),
      harness.pair([probes(3)], [probes(11), probes(12), probes(13), answer('nothing')]),
    ))
    expect(harness.ran).toEqual([1, 2, 11, 12])
    expect(second.place).toBe(3)
  })

  it('gives a delegated agent no calls while its task waits', async () => {
    const harness = searchHarness()
    const gate = suspendAfter({ toolCalls: 1 })
    // The delegation is the first call, so 1 is held. The helper then starts.
    const first = heldCall(await harness.startTeam(
      gate,
      harness.pair([delegation('delegate-1', 1)], [probes(11), probes(12), answer('nothing')]),
      [harness.task],
    ))
    expect(first.place).toBe(1)
    expect(harness.ran).toEqual([])

    await decide(harness.store, first.request, 'approve')
    const second = heldCall(await harness.restoreTeam(gate, harness.pair([probes(2), probes(3)], [])))
    expect(harness.ran).toEqual([1, 2])
    expect(second.place).toBe(3)
  })

  it('still holds the task when a suspension in the delegated agent failed meanwhile', async () => {
    const harness = searchHarness()
    const gate = suspendAfter({
      toolCalls: 1,
      gate: async ({ agentName, toolName }) => {
        if (agentName === 'helper') return { action: 'suspend' }
        if (toolName === 'probe') await delay(30)
        return { action: 'allow' }
      },
    })
    const result = await harness.startTeam(
      gate,
      harness.pair([delegation('delegate-1', 1)], [probes(11), answer('nothing')]),
      [harness.task],
    )

    expect(heldCall(result).place).toBe(1)
    expect(harness.ran).toEqual([])
  })

  it('counts delegated calls that were waiting for a slow gate when the task was held', async () => {
    const harness = searchHarness()
    const gate = suspendAfter({
      toolCalls: 2,
      gate: async ({ agentName }) => {
        await delay(agentName === 'helper' ? 30 : 10)
        return { action: 'allow' }
      },
    })
    const result = await harness.startTeam(
      gate,
      // 1 and 2 use up the limit, together with the delegation. The helper asks
      // for four calls while 2 is still being decided.
      harness.pair([delegation('delegate-1', 1, 2)], [probes(11, 12, 13, 14), answer('nothing')]),
      [harness.task],
    )

    expect(heldCall(result).place).toBe(2)
    expect(harness.ran).toEqual([1])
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
    const ask = async (executionId: string) => (await gate({
      toolName: 'probe', input: {}, agentName: 'searcher', executionId, canSuspend: true,
    } satisfies ToolCallContext)).action

    for (const executionId of ['active', 'idle', 'idle', 'active']) {
      expect(await ask(executionId)).toBe('allow')
    }
    for (let index = 0; index < 9_999; index++) await ask(`other-${index}`)

    expect(await ask('active')).toBe('suspend')
    expect(await ask('idle')).toBe('allow')
  })
})
