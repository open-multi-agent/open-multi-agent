import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { decideApproval, defineTool, InMemoryStore, OpenMultiAgent } from '../src/index.js'
import type {
  AgentConfig,
  AgentRunResult,
  ApprovalRequest,
  LLMAdapter,
  LLMMessage,
  LLMResponse,
  OrchestratorConfig,
  RunTaskSpec,
  TeamRunResult,
  ToolCallGate,
} from '../src/index.js'

type Turn = LLMResponse | (() => Promise<LLMResponse>)

function pay(invoice: number): LLMResponse {
  return {
    id: `pay-${invoice}`,
    content: [{ type: 'tool_use', id: `call-${invoice}`, name: 'pay', input: { invoice } }],
    model: 'mock-model',
    stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 1 },
  }
}

function answer(text: string): LLMResponse {
  return {
    id: 'answer',
    content: [{ type: 'text', text }],
    model: 'mock-model',
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 1 },
  }
}

const NOT_JSON = answer('All paid.')
const VALID = answer('{"paid": true}')
/** Invoice 2 waits for a person. */
const gate: ToolCallGate = ({ input }) => ({ action: input['invoice'] === 2 ? 'suspend' : 'allow' })

/** An agent that has to answer with JSON, and a tool that must not run twice. */
function harness(store = new InMemoryStore()) {
  const paid: number[] = []
  const seen: LLMMessage[][] = []
  let onPay: (() => Promise<void>) | undefined
  const payTool = defineTool({
    name: 'pay',
    description: 'Pay an invoice.',
    inputSchema: z.object({ invoice: z.number() }),
    execute: async ({ invoice }) => {
      paid.push(invoice)
      await onPay?.()
      return { data: `paid ${invoice}` }
    },
  })
  const agent = (turns: Turn[], extra: Partial<AgentConfig> = {}): AgentConfig => {
    const adapter: LLMAdapter = {
      name: 'structured-output-restore-test',
      async chat(messages) {
        seen.push(structuredClone(messages))
        const turn = turns.shift()
        if (turn === undefined) throw Object.assign(new Error('No scripted turn left.'), { status: 400 })
        return typeof turn === 'function' ? turn() : turn
      },
      async *stream() {},
    }
    return {
      name: 'clerk', model: 'mock-model', adapter, customTools: [payTool],
      outputSchema: z.object({ paid: z.boolean() }), ...extra,
    }
  }
  const task: RunTaskSpec = { title: 'Pay', description: 'Pay the invoices.', assignee: 'clerk' }
  const start = (config: Partial<OrchestratorConfig>, agents: AgentConfig[]) => {
    const oma = new OpenMultiAgent({ onToolCall: gate, ...config })
    return { oma, team: oma.createTeam('books', { name: 'books', agents, sharedMemory: false }) }
  }
  return {
    store,
    paid,
    seen,
    agent,
    task,
    onEachPay: (callback: () => Promise<void>) => { onPay = callback },
    run(config: Partial<OrchestratorConfig>, agents: AgentConfig[], tasks: RunTaskSpec[] = [task]) {
      const { oma, team } = start(config, agents)
      return oma.runTasks(team, tasks, { checkpoint: { store } })
    },
    restore(config: Partial<OrchestratorConfig>, agents: AgentConfig[]) {
      const { oma, team } = start(config, agents)
      return oma.restore(team, { checkpoint: { store } })
    },
  }
}

function pending(result: TeamRunResult): ApprovalRequest {
  expect(result.status?.code).toBe('suspended')
  expect(result.pendingApprovals).toHaveLength(1)
  return result.pendingApprovals![0]!
}

function decide(store: InMemoryStore, request: ApprovalRequest, decision: 'approve' | 'reject' = 'approve') {
  return decideApproval(store, {
    requestId: request.id, requestHash: request.requestHash, decision, reviewer: { id: 'reviewer-1' },
  })
}

/** The conversation a model call received, one entry per block. */
function outline(messages: readonly LLMMessage[] | undefined): string[] {
  return (messages ?? []).flatMap((message) => message.content.map((block) => {
    if (block.type === 'text') return `${message.role}: ${block.text.split('\n')[0]}`
    if (block.type === 'tool_use') return `call: ${block.id}`
    if (block.type === 'tool_result') return `result: ${String(block.content)}`
    return block.type
  }))
}

const FEEDBACK = 'user: Your previous response did not produce valid JSON matching the required schema.'

describe.each<[string, Partial<OrchestratorConfig>]>([
  ['run()', {}],
  ['stream()', { onAgentStream: () => {} }],
])('correcting an answer around restore(), through %s', (_name, config) => {
  it('runs an approved call once when the answer after restore() fails the schema', async () => {
    const h = harness()
    const request = pending(await h.run(config, [h.agent([pay(1), pay(2)])]))
    await decide(h.store, request)
    const calls = h.seen.length

    const result = await h.restore(config, [h.agent([NOT_JSON, VALID])])

    expect(result.success).toBe(true)
    expect(result.agentResults.get('clerk')?.structured).toEqual({ paid: true })
    expect(h.paid).toEqual([1, 2])
    // The corrective call continues the conversation and reads what was wrong.
    expect(outline(h.seen[calls + 1])).toEqual([
      'user: # Task: Pay',
      'call: call-1', 'result: paid 1',
      'call: call-2', 'result: paid 2',
      'assistant: All paid.',
      FEEDBACK,
    ])
  })

  it('does not replay a rejected call either', async () => {
    const h = harness()
    const request = pending(await h.run(config, [h.agent([pay(2)])]))
    await decide(h.store, request, 'reject')
    const calls = h.seen.length

    const result = await h.restore(config, [h.agent([NOT_JSON, VALID])])

    expect(result.success).toBe(true)
    expect(h.paid).toEqual([])
    expect(outline(h.seen[calls + 1])).toEqual([
      'user: # Task: Pay',
      'call: call-2', 'result: Tool "pay" denied by durable approval.',
      'assistant: All paid.',
      FEEDBACK,
    ])
  })

  it('runs a call that a crash interrupted once more, not twice', async () => {
    const before = harness()
    const image = new InMemoryStore()
    // What is on disk when the process dies inside the tool.
    before.onEachPay(async () => {
      for (const entry of await before.store.list()) await image.set(entry.key, entry.value, entry.metadata)
    })
    await before.run(config, [before.agent([pay(1), VALID])])

    const after = harness(image)
    const result = await after.restore(config, [after.agent([NOT_JSON, VALID])])

    expect(result.success).toBe(true)
    expect(after.paid).toEqual([1])
  })

  it('asks for the correction again when the process died while waiting for it', async () => {
    const before = harness()
    const image = new InMemoryStore()
    await before.run(config, [before.agent([pay(1), NOT_JSON, async () => {
      for (const entry of await before.store.list()) await image.set(entry.key, entry.value, entry.metadata)
      return VALID
    }])])

    const after = harness(image)
    const result = await after.restore(config, [after.agent([VALID])])

    expect(result.success).toBe(true)
    expect(after.paid).toEqual([])
    expect(outline(after.seen[0])).toEqual([
      'user: # Task: Pay',
      'call: call-1', 'result: paid 1',
      'assistant: All paid.',
      FEEDBACK,
    ])
  })

  it('keeps what beforeRun gave the agent', async () => {
    const h = harness()
    const beforeRun: AgentConfig['beforeRun'] = (context) => ({ ...context, prompt: 'Pay invoice 2 only.' })
    const request = pending(await h.run(config, [h.agent([pay(2)], { beforeRun })]))
    await decide(h.store, request)
    const calls = h.seen.length

    await h.restore(config, [h.agent([NOT_JSON, VALID], { beforeRun })])

    for (const messages of h.seen.slice(calls)) {
      expect(outline(messages)[0]).toBe('user: Pay invoice 2 only.')
    }
    expect(h.seen).toHaveLength(calls + 2)
  })

  it('suspends when a call has to wait during the correction, and resumes from it', async () => {
    const h = harness()
    const slow = h.agent([
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return answer('done')
      },
      answer('done'),
    ], { name: 'other', outputSchema: undefined })
    const suspended = await h.run(config, [h.agent([pay(1), NOT_JSON, pay(2)]), slow], [
      h.task,
      { title: 'Other', description: 'Unrelated.', assignee: 'other' },
      { title: 'Archive', description: 'Runs last.', assignee: 'other', dependsOn: ['Pay'] },
    ])
    const request = pending(suspended)
    expect(h.paid).toEqual([1])
    await decide(h.store, request)

    const result = await h.restore(config, [
      h.agent([VALID]), h.agent([answer('done')], { name: 'other', outputSchema: undefined }),
    ])

    expect(result.success).toBe(true)
    expect(result.tasks?.map((task) => task.status)).toEqual(['completed', 'completed', 'completed'])
    expect(h.paid).toEqual([1, 2])
    // The result covers the whole task, the first answer included.
    const clerk = result.agentResults.get('clerk')!
    expect(clerk.structured).toEqual({ paid: true })
    expect(clerk.toolCalls.map((call) => call.input)).toEqual([{ invoice: 1 }, { invoice: 2 }])
    expect(clerk.tokenUsage).toEqual({ input_tokens: 40, output_tokens: 4 })
    expect(outline(clerk.messages)).toEqual([
      'call: call-1', 'result: paid 1',
      'assistant: All paid.', FEEDBACK,
      'call: call-2', 'result: paid 2',
      'assistant: {"paid": true}',
    ])
  })

  it('stays suspended when the deadline passes while the request is being saved', async () => {
    const store = new InMemoryStore()
    const write = store.compareAndSet.bind(store)
    store.compareAndSet = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 80))
      return write(...args)
    }
    const h = harness(store)
    const afterRun = vi.fn((result: AgentRunResult) => result)
    const result = await h.run(config, [h.agent([NOT_JSON, pay(2)], { timeoutMs: 40, afterRun })])

    const request = pending(result)
    expect(afterRun).not.toHaveBeenCalled()
    await decide(store, request)
    expect((await h.restore(config, [h.agent([VALID])])).success).toBe(true)
    expect(h.paid).toEqual([2])
  })

  it('stays suspended when the same turn crosses the agent\'s token budget', async () => {
    const h = harness()
    const result = await h.run(config, [h.agent([pay(2)], { maxTokenBudget: 5 })])

    pending(result)
    expect(h.paid).toEqual([])
  })
})
