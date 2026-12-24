import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Checkpoint, decideApproval, defineTool, InMemoryStore, OpenMultiAgent } from '../src/index.js'
import type {
  AgentConfig,
  CheckpointSnapshotV4,
  LLMMessage,
  LLMResponse,
  OrchestratorConfig,
  OrchestratorEvent,
  RunTaskSpec,
  RunTasksOptions,
  TeamRunResult,
} from '../src/index.js'

const CHECKPOINT = '__oma_checkpoint__/latest'
/** Every model call costs 100 tokens, and 1 cent. */
const usage = { input_tokens: 90, output_tokens: 10 }
const priced = { estimateCost: ({ input_tokens, output_tokens }: typeof usage) => (input_tokens + output_tokens) / 100 }
const suspend = async () => ({ action: 'suspend' as const })

function reply(content: LLMResponse['content']): LLMResponse {
  return {
    id: 'reply', content, model: 'mock-model', usage,
    stop_reason: content[0]?.type === 'tool_use' ? 'tool_use' : 'end_turn',
  }
}

/** What outsiders saw of a run: the model calls it paid for, and the letters it sent. */
interface World { calls: string[]; sent: number }

function agent(name: string, world: World, answer: (prompt: string, messages: LLMMessage[]) => string | LLMResponse) {
  const config: AgentConfig = {
    name,
    model: 'mock-model',
    adapter: {
      name: 'restore-budget-test',
      async chat(messages) {
        const [first] = messages[0]!.content
        const prompt = first?.type === 'text' ? first.text : ''
        world.calls.push(/# Task: (\w+)/.exec(prompt)?.[1] ?? name)
        const response = answer(prompt, messages)
        return typeof response === 'string' ? reply([{ type: 'text', text: response }]) : response
      },
      async *stream() {},
    },
    customTools: [defineTool({
      name: 'send', description: 'Send it.', inputSchema: z.object({}),
      execute: async () => { world.sent++; return { data: 'sent' } },
    })],
  }
  return config
}

/** A worker that calls the tool `send` once in the task `Send`. */
const worker = (world: World) => agent('worker', world, (prompt, messages) => (
  prompt.startsWith('# Task: Send') && messages.length === 1
    ? reply([{ type: 'tool_use', id: 'send-1', name: 'send', input: {} }])
    : 'done'
))

/** Start or restore a run and approve every request, with a new process after each one. */
async function live(
  store: InMemoryStore,
  world: World,
  options: RunTasksOptions,
  config: OrchestratorConfig,
  tasks?: RunTaskSpec[],
): Promise<TeamRunResult> {
  for (let life = 0; life < 20; life++) {
    const oma = new OpenMultiAgent(config)
    const team = oma.createTeam('office', { name: 'office', agents: [worker(world)], sharedMemory: false })
    const all = { ...options, checkpoint: { store } }
    const result = await (tasks && life === 0 ? oma.runTasks(team, tasks, all) : oma.restore(team, all))
    if (result.status?.code !== 'suspended') return result
    for (const request of result.pendingApprovals ?? []) {
      await decideApproval(store, {
        requestId: request.id, requestHash: request.requestHash, decision: 'approve', reviewer: { id: 'r' },
      })
    }
  }
  throw new Error('The run did not end.')
}

const chain = (...titles: string[]): RunTaskSpec[] => titles.map((title, index) => ({
  title, description: 'Do it.', assignee: 'worker', ...(index > 0 ? { dependsOn: [titles[index - 1]!] } : {}),
}))
const statuses = (result: TeamRunResult) => result.tasks?.map((task) => `${task.title} ${task.status}`)
const world = (from?: World): World => ({ calls: [...(from?.calls ?? [])], sent: from?.sent ?? 0 })

describe('run budgets after restore()', () => {
  it.each<[string, RunTasksOptions]>([
    ['token', { maxTokenBudget: 250 }],
    ['cost', { maxCostBudget: 2.5 }],
  ])('stops at the %s budget, however often the run was stopped for approval', async (_name, budget) => {
    const tasks = chain('One', 'Two', 'Three', 'Four', 'Five')
    const straight = world()
    const reference = await live(new InMemoryStore(), straight, budget, priced, tasks)
    expect(straight.calls).toEqual(['One', 'Two', 'Three'])
    expect(reference.status?.code).toBe('budget_exhausted')

    const seen = world()
    const events: OrchestratorEvent[] = []
    const result = await live(new InMemoryStore(), seen, budget, {
      ...priced, onTaskDispatch: suspend, onProgress: (event) => { events.push(event) },
    }, tasks)
    expect(seen.calls).toEqual(straight.calls)
    expect(result.status?.code).toBe('budget_exhausted')
    expect(statuses(result)).toEqual(statuses(reference))
    expect(events.filter((event) => event.type === 'budget_exceeded')).toHaveLength(1)
  })

  it('pays for nothing new when the process stops after any store write', async () => {
    const store = new InMemoryStore()
    const seen = world()
    const images: Array<{ store: InMemoryStore; seen: World }> = []
    const { set } = store
    store.set = async (...args) => {
      await set.apply(store, args)
      const image = new InMemoryStore()
      for (const entry of await store.list()) await image.set(entry.key, entry.value, entry.metadata)
      images.push({ store: image, seen: world(seen) })
    }
    const whole = await live(store, seen, { maxTokenBudget: 250 }, {}, chain('Send', 'Two', 'Three'))
    expect(seen).toEqual({ calls: ['Send', 'Send', 'Two'], sent: 1 })
    expect(statuses(whole)).toEqual(['Send completed', 'Two completed', 'Three skipped'])

    expect(images.length).toBeGreaterThan(5)
    for (const image of images) {
      const result = await live(image.store, image.seen, { maxTokenBudget: 250 }, {})
      expect(result.status?.code).toBe('budget_exhausted')
      expect(statuses(result)).toEqual(statuses(whole))
      expect(image.seen).toEqual(seen)
    }
  })

  it('counts a task that waited for approval once', async () => {
    const seen = world()
    // Send takes two calls. A third fits the budget, unless the first one is counted again.
    const result = await live(
      new InMemoryStore(), seen, { maxTokenBudget: 300, maxCostBudget: 3 }, { ...priced, onToolCall: suspend }, chain('Send', 'Two'),
    )
    expect(result.status?.code).toBe('ok')
    expect(seen).toEqual({ calls: ['Send', 'Send', 'Two'], sent: 1 })
  })

  it('lets a task finish that was running when another one used up the budget', async () => {
    const seen = world()
    const [send, other, next] = [...chain('Send'), ...chain('Other', 'Next')]
    const result = await live(new InMemoryStore(), seen, { maxTokenBudget: 50 }, { onToolCall: suspend }, [send!, other!, next!])

    expect(seen.sent).toBe(1)
    expect(result.status?.code).toBe('budget_exhausted')
    expect(statuses(result)).toEqual(['Send completed', 'Other completed', 'Next skipped'])
  })

  it('continues with a higher budget', async () => {
    const store = new InMemoryStore()
    const seen = world()
    await live(store, seen, { maxTokenBudget: 150 }, {}, chain('One', 'Two', 'Three', 'Four'))
    expect(seen.calls).toEqual(['One', 'Two'])

    const again = await live(store, seen, { maxTokenBudget: 150 }, {})
    expect(again.status?.code).toBe('budget_exhausted')
    expect(seen.calls).toEqual(['One', 'Two'])

    const raised = await live(store, seen, { maxTokenBudget: 400 }, {})
    expect(raised.status?.code).toBe('ok')
    expect(seen.calls).toEqual(['One', 'Two', 'Three', 'Four'])
  })

  it('counts the finished tasks of a checkpoint from a version that did not record what was spent', async () => {
    const store = new InMemoryStore()
    const seen = world()
    await live(store, seen, { maxTokenBudget: 250 }, {}, chain('One', 'Two', 'Three', 'Four'))
    const snapshot = JSON.parse((await store.get(CHECKPOINT))!.value) as { spent?: unknown }
    expect(snapshot.spent).toEqual({ usage: { input_tokens: 270, output_tokens: 30 }, cost: 0 })
    delete snapshot.spent
    await store.set(CHECKPOINT, JSON.stringify(snapshot))

    const result = await live(store, seen, { maxTokenBudget: 250 }, {})
    expect(result.status?.code).toBe('budget_exhausted')
    expect(seen.calls).toEqual(['One', 'Two', 'Three'])
  })

  it('counts what the coordinator of a runTeam() run spent', async () => {
    const store = new InMemoryStore()
    const seen = world()
    const start = (gate: OrchestratorConfig) => {
      const oma = new OpenMultiAgent({ defaultModel: 'mock-model', ...gate })
      const coordinator = agent('coordinator', seen, () => JSON.stringify(chain('One', 'Two', 'Three')))
      return {
        oma,
        team: oma.createTeam('office', { name: 'office', agents: [worker(seen)], sharedMemory: false }),
        options: { checkpoint: { store }, maxTokenBudget: 250, coordinator: { model: 'mock-model', adapter: coordinator.adapter } },
      }
    }
    const first = start({ onPlanReady: suspend })
    const waiting = await first.oma.runTeam(first.team, 'Handle the letters.', { ...first.options, mode: 'team' })
    const [request] = waiting.pendingApprovals!
    await decideApproval(store, {
      requestId: request!.id, requestHash: request!.requestHash, decision: 'approve', reviewer: { id: 'r' },
    })

    const second = start({})
    const result = await second.oma.restore(second.team, second.options)
    expect(result.status?.code).toBe('budget_exhausted')
    expect(seen.calls).toEqual(['coordinator', 'One', 'Two'])
  })

  it.each([
    ['a negative cost', { usage, cost: -1 }],
    ['no usage', { cost: 1 }],
    ['a usage that is not a number', { usage: { input_tokens: 'many', output_tokens: 1 }, cost: 1 }],
  ])('refuses a checkpoint with %s', async (_name, spent) => {
    const store = new InMemoryStore()
    await live(store, world(), {}, {}, chain('One'))
    const snapshot = JSON.parse((await store.get(CHECKPOINT))!.value) as CheckpointSnapshotV4
    await store.set(CHECKPOINT, JSON.stringify({ ...snapshot, spent }))
    await expect(new Checkpoint(store).loadLatest()).rejects.toThrow('is not a checkpoint snapshot')
  })
})
