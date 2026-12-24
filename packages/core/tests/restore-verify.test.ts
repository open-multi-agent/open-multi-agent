import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  decideApproval,
  defineTool,
  InMemoryStore,
  MemoryStoreRunStore,
  OpenMultiAgent,
  TaskQueue,
} from '../src/index.js'
import { createTask } from '../src/task/task.js'
import type {
  AgentConfig,
  CheckpointSnapshotV4,
  ConsensusVerifyOptions,
  LLMMessage,
  LLMResponse,
  OrchestratorConfig,
  RecoveryOptions,
  RunTaskSpec,
} from '../src/index.js'

const CHECKPOINT = '__oma_checkpoint__/latest'
const ACCEPT = '{"accept": true, "critique": ""}'
const DISSENT = '{"accept": false, "critique": "Off by one."}'

function reply(content: LLMResponse['content']): LLMResponse {
  return {
    id: 'reply',
    content,
    model: 'mock-model',
    stop_reason: content[0]?.type === 'tool_use' ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}
const say = (text: string): LLMResponse => reply([{ type: 'text', text }])

/** An agent that answers every call the same way and keeps what it was asked. */
function agent(name: string, answer: string | ((messages: LLMMessage[]) => LLMResponse | Promise<LLMResponse>)) {
  const prompts: string[] = []
  const config: AgentConfig = {
    name,
    model: 'mock-model',
    // Must never reach a checkpoint.
    credentials: { TOKEN: `secret-of-${name}` },
    adapter: {
      name: 'restore-verify-test',
      async chat(messages) {
        const block = messages.at(-1)!.content[0]!
        prompts.push(block.type === 'text' ? block.text : block.type)
        return typeof answer === 'string' ? say(answer) : answer(messages)
      },
      async *stream() {},
    },
  }
  return { config, prompts }
}

async function copyInto(target: InMemoryStore, source: InMemoryStore): Promise<void> {
  for (const entry of await source.list()) await target.set(entry.key, entry.value, entry.metadata)
}

/** `image` keeps the checkpoint a process leaves behind when it dies while its worker drafts the task `diesIn`. */
function crashing(diesIn: string) {
  const store = new InMemoryStore()
  const image = new InMemoryStore()
  const worker = agent('worker', async (messages) => {
    const [first] = messages[0]!.content
    if (first?.type === 'text' && first.text.startsWith(`# Task: ${diesIn}\n`)) await copyInto(image, store)
    return say('draft')
  })
  return { store, image, worker }
}

/** The same for a process that dies while `judge` runs. */
function crashingJudge() {
  const store = new InMemoryStore()
  const image = new InMemoryStore()
  const judge = agent('judge', async () => {
    await copyInto(image, store)
    return say(ACCEPT)
  })
  return { store, image, judge }
}

/** Without a checkpoint, restore() would run the tasks from the start and prove nothing. */
async function checkpointIn(image: InMemoryStore): Promise<InMemoryStore> {
  expect(await image.get(CHECKPOINT)).not.toBeNull()
  return image
}

async function crash(tasks: RunTaskSpec[], diesIn: string, recovery?: RecoveryOptions): Promise<InMemoryStore> {
  const { store, image, worker } = crashing(diesIn)
  const { oma, team } = start(worker)
  await oma.runTasks(team, tasks, { checkpoint: { store }, ...(recovery ? { recovery } : {}) })
  return checkpointIn(image)
}

function start(worker = agent('worker', 'draft'), config: Partial<OrchestratorConfig> = {}) {
  const oma = new OpenMultiAgent(config)
  return {
    worker,
    oma,
    team: oma.createTeam('docs', { name: 'docs', agents: [worker.config], sharedMemory: false }),
  }
}

const outline: RunTaskSpec = { title: 'Outline', description: 'Outline it.', assignee: 'worker' }
const write = (verify?: ConsensusVerifyOptions): RunTaskSpec => ({
  title: 'Write', description: 'Write it.', assignee: 'worker', dependsOn: ['Outline'],
  ...(verify ? { verify } : {}),
})
/** A plan patch that adds the task `Check`, with its own judges, when `Outline` ends. */
const addCheck = (judge: AgentConfig) => {
  const check: RunTaskSpec = {
    title: 'Check', description: 'Check it.', assignee: 'worker', verify: { judges: [judge] },
  }
  const recovery: RecoveryOptions = {
    mode: 'repairable',
    onTaskOutcome: ({ task }) => (
      task.title === 'Outline' ? { reason: 'Check it too.', addTasks: [{ key: 'check', ...check }] } : undefined
    ),
  }
  return { check, recovery }
}

describe('verify after restore()', () => {
  it('verifies the remaining tasks with the config passed to restore()', async () => {
    const image = await crash([outline, write({ judges: [agent('judge', ACCEPT).config] })], 'Write')

    const judge = agent('judge', DISSENT)
    const { oma, team } = start()
    const result = await oma.restore(team, [outline, write({
      judges: [judge.config], maxRounds: 1, onDissent: 'reject', judgePrompt: 'Count the pages.',
    })], { checkpoint: { store: image } })

    expect(result.tasks?.map((task) => task.status)).toEqual(['completed', 'completed'])
    expect(judge.prompts).toHaveLength(1)
    expect(judge.prompts[0]).toContain('Count the pages.')
  })

  it.each<[string, RunTaskSpec[] | undefined]>([
    ['no tasks are passed', undefined],
    ['the task is passed without verify', [outline, write()]],
    ['the task is passed under another title', [
      outline, { ...write({ judges: [agent('judge', ACCEPT).config] }), title: 'Draft' },
    ]],
  ])('refuses to go on when %s', async (_name, tasks) => {
    const judge = agent('judge', ACCEPT)
    const specs = [outline, write({ judges: [judge.config] })]
    const image = await crash(specs, 'Write')
    const untouched = JSON.stringify(await image.list())
    judge.prompts.length = 0

    const leases = new InMemoryStore()
    const { oma, team, worker } = start(undefined, { runStore: new MemoryStoreRunStore(leases) })
    const options = { checkpoint: { store: image } }
    await expect(tasks ? oma.restore(team, tasks, options) : oma.restore(team, options)).rejects.toMatchObject({
      code: 'VERIFY_CONFIG_MISSING',
      message: 'Cannot restore: unfinished tasks have to be verified, and a checkpoint does not store judges. '
        + 'Pass "Write" with the original verify config: restore(team, tasks, options).',
    })
    expect(worker.prompts).toEqual([])
    expect(JSON.stringify(await image.list())).toBe(untouched)
    expect(await leases.list()).toEqual([])

    // Nothing was lost: the same checkpoint restores once the config is there.
    expect((await oma.restore(team, specs, options)).success).toBe(true)
    expect(judge.prompts).toHaveLength(1)
  })

  it('asks for every unfinished task, whether it runs, is ready, or is blocked', async () => {
    const { store, image, judge } = crashingJudge()
    const verify = { judges: [agent('judge', ACCEPT).config] }
    const first = start(undefined, { maxConcurrency: 1 })
    await first.oma.runTasks(first.team, [
      { ...outline, verify },
      { ...outline, title: 'Running', dependsOn: ['Outline'], verify: { judges: [judge.config] } },
      { ...outline, title: 'Ready', dependsOn: ['Outline'], verify },
      { ...outline, title: 'Blocked', dependsOn: ['Running'], verify },
    ], { checkpoint: { store } })
    expect((await storedTasks(image)).map((task) => task.status))
      .toEqual(['completed', 'in_progress', 'pending', 'blocked'])

    const { oma, team } = start()
    await expect(oma.restore(team, { checkpoint: { store: image } }))
      .rejects.toThrow('Pass "Running", "Ready", "Blocked" with the original verify config')
  })

  it('does not need the config of tasks that are already finished', async () => {
    const judge = agent('judge', ACCEPT)
    const image = await crash([{ ...outline, verify: { judges: [judge.config] } }, write()], 'Write')

    const { oma, team } = start()
    expect((await oma.restore(team, { checkpoint: { store: image } })).success).toBe(true)
    expect(judge.prompts).toHaveLength(1)
  })

  it('verifies a task that was interrupted while its judges ran, without running it again', async () => {
    const crashed = crashingJudge()
    const first = start()
    await first.oma.runTasks(
      first.team, [{ ...outline, verify: { judges: [crashed.judge.config] } }], { checkpoint: { store: crashed.store } },
    )
    const image = await checkpointIn(crashed.image)

    const judge = agent('judge', ACCEPT)
    const { oma, team, worker } = start(agent('worker', 'another draft'))
    const result = await oma.restore(
      team, [{ ...outline, verify: { judges: [judge.config] } }], { checkpoint: { store: image } },
    )
    expect(worker.prompts).toEqual([])
    expect(judge.prompts).toHaveLength(1)
    expect(result.agentResults.get('worker')?.output).toBe('draft')
  })

  it('matches tasks with the same title in order', async () => {
    const [first, second] = [agent('first', ACCEPT), agent('second', ACCEPT)]
    const check = (judge: AgentConfig): RunTaskSpec => ({
      title: 'Check', description: 'Check a part.', assignee: 'worker', dependsOn: ['Outline'],
      verify: { judges: [judge] },
    })
    const specs = [outline, check(first.config), check(second.config)]
    const image = await crash(specs, 'Check')
    first.prompts.length = 0
    second.prompts.length = 0

    const { oma, team } = start()
    const result = await oma.restore(team, specs, { checkpoint: { store: image } })
    expect(result.tasks?.slice(1).map((task) => task.verify?.judges.map(({ name }) => name)))
      .toEqual([['first'], ['second']])
    expect([first.prompts.length, second.prompts.length]).toEqual([1, 1])
  })

  it('takes the config of a task that a plan patch added from a task with its title', async () => {
    const judge = agent('judge', ACCEPT)
    const { check, recovery } = addCheck(judge.config)
    const image = await crash([outline], 'Check', recovery)
    judge.prompts.length = 0

    const { oma, team } = start()
    await expect(oma.restore(team, [outline], { checkpoint: { store: image } }))
      .rejects.toThrow('Pass "Check" with the original verify config')
    const result = await oma.restore(team, [outline, check], { checkpoint: { store: image } })
    expect(result.tasks?.map((task) => [task.title, task.status]))
      .toEqual([['Outline', 'completed'], ['Check', 'completed']])
    expect(judge.prompts).toHaveLength(1)
  })

  it('stores the plain settings and nothing about the judges', async () => {
    const image = await crash([outline, write({
      judges: [agent('judge', ACCEPT).config], mode: 'lens', quorum: 1, judgePrompt: 'Private instruction.',
    })], 'Write')

    const tasks = await storedTasks(image)
    expect(tasks[0]).not.toHaveProperty('verify')
    expect(tasks[1]!.verify).toEqual({ mode: 'lens', quorum: 1 })
    const stored = JSON.stringify(await image.list())
    expect(stored).not.toContain('secret-of-judge')
    expect(stored).not.toContain('Private instruction.')
  })

  it('verifies a task that was held for approval, and only with its config', async () => {
    const judge = agent('judge', ACCEPT)
    const send = defineTool({
      name: 'send', description: 'Send it.', inputSchema: z.object({}), execute: async () => ({ data: 'sent' }),
    })
    const worker = () => {
      const created = agent('worker', (messages) => (
        messages.some((message) => message.content.some((block) => block.type === 'tool_result'))
          ? say('sent it')
          : reply([{ type: 'tool_use', id: 'send-1', name: 'send', input: {} }])
      ))
      return { ...created, config: { ...created.config, customTools: [send] } }
    }
    const store = new InMemoryStore()
    const tasks = [{ ...outline, verify: { judges: [judge.config] } }]
    const gate: Partial<OrchestratorConfig> = { onToolCall: () => ({ action: 'suspend' }) }
    const first = start(worker(), gate)
    const suspended = await first.oma.runTasks(first.team, tasks, { checkpoint: { store } })
    await approve(store, suspended.pendingApprovals)

    const second = start(worker(), gate)
    await expect(second.oma.restore(second.team, { checkpoint: { store } }))
      .rejects.toMatchObject({ code: 'VERIFY_CONFIG_MISSING' })
    expect((await second.oma.restore(second.team, tasks, { checkpoint: { store } })).success).toBe(true)
    expect(judge.prompts).toHaveLength(1)
  })

  it('restores an approved round whose finished task was verified until accepted', async () => {
    const verify = { judges: [agent('judge', ACCEPT).config], mode: 'lens' as const, maxRounds: Infinity }
    const store = new InMemoryStore()
    const gate: Partial<OrchestratorConfig> = { onApproval: () => ({ action: 'suspend' }) }
    const first = start(undefined, gate)
    const suspended = await first.oma.runTasks(first.team, [{ ...outline, verify }, write()], { checkpoint: { store } })
    expect(suspended.pendingApprovals).toMatchObject([
      { content: { kind: 'task_round', completedTasks: [{ title: 'Outline' }] } },
    ])
    // Infinity is not JSON, and the reviewed content must be.
    expect((await storedTasks(store))[0]!.verify).toEqual({ mode: 'lens' })
    await approve(store, suspended.pendingApprovals)

    const second = start(undefined, gate)
    expect((await second.oma.restore(second.team, { checkpoint: { store } })).success).toBe(true)
  })

  it('still restores a checkpoint from a version that did not record verify', async () => {
    const judge = agent('judge', ACCEPT)
    const specs = [outline, write({ judges: [judge.config] })]
    const older = async () => {
      const image = await crash(specs, 'Write')
      const snapshot = JSON.parse((await image.get(CHECKPOINT))!.value) as { queue: { tasks: Array<{ verify?: unknown }> } }
      for (const task of snapshot.queue.tasks) delete task.verify
      await image.set(CHECKPOINT, JSON.stringify(snapshot))
      judge.prompts.length = 0
      return { checkpoint: { store: image } }
    }

    const without = start()
    expect((await without.oma.restore(without.team, await older())).success).toBe(true)
    expect(judge.prompts).toHaveLength(0)

    const withTasks = start()
    expect((await withTasks.oma.restore(withTasks.team, specs, await older())).success).toBe(true)
    expect(judge.prompts).toHaveLength(1)
  })
})

describe('verify after restore() of a runTeam() run', () => {
  const coordinator = (answer: string) => ({ model: 'mock-model', adapter: agent('coordinator', answer).config.adapter })
  const config: Partial<OrchestratorConfig> = { defaultModel: 'mock-model' }

  async function crashedTeamRun(diesIn: string, verify: unknown, recovery?: RecoveryOptions): Promise<InMemoryStore> {
    const { store, image, worker } = crashing(diesIn)
    const { oma, team } = start(worker, config)
    await oma.runTeam(team, 'Research the topic, then prepare a guide from the findings.', {
      mode: 'team',
      checkpoint: { store },
      verifyJudges: [agent('judge', ACCEPT).config],
      coordinator: coordinator(JSON.stringify([
        { title: 'Outline', description: 'Outline it.', assignee: 'worker' },
        { title: 'Write', description: 'Write it.', assignee: 'worker', dependsOn: ['Outline'], verify },
      ])),
      ...(recovery ? { recovery } : {}),
    })
    return checkpointIn(image)
  }

  it.each<[string, unknown, Partial<ConsensusVerifyOptions>]>([
    ['the defaults', true, {}],
    ['the settings the coordinator chose', { mode: 'lens', quorum: 1, maxRounds: 1, onDissent: 'reject' }, {
      mode: 'lens', quorum: 1, maxRounds: 1, onDissent: 'reject',
    }],
  ])('verifies with the judges passed to restore() and %s', async (_name, emitted, settings) => {
    const image = await crashedTeamRun('Write', emitted)
    const judge = agent('new-judge', ACCEPT)
    const { oma, team } = start(undefined, config)

    const result = await oma.restore(team, {
      checkpoint: { store: image }, coordinator: coordinator('guide'), verifyJudges: [judge.config],
    })

    expect(result.success).toBe(true)
    expect(result.tasks?.map((task) => [task.title, task.verify])).toEqual([
      ['Outline', undefined], ['Write', { judges: [judge.config], ...settings }],
    ])
    expect(judge.prompts).toHaveLength(1)
  })

  it.each<[string, AgentConfig[] | undefined]>([['no judges', undefined], ['an empty roster', []]])(
    'refuses to go on with %s', async (_name, verifyJudges) => {
      const image = await crashedTeamRun('Write', true)
      const { oma, team, worker } = start(undefined, config)
      await expect(oma.restore(team, {
        checkpoint: { store: image }, coordinator: coordinator('guide'), ...(verifyJudges ? { verifyJudges } : {}),
      })).rejects.toMatchObject({
        code: 'VERIFY_CONFIG_MISSING',
        message: 'Cannot restore: unfinished tasks have to be verified, and a checkpoint does not store judges. '
          + 'Pass the original verifyJudges in the options, for "Write".',
      })
      expect(worker.prompts).toEqual([])
    },
  )

  it('does not use verifyJudges for a task whose judges came from a plan patch', async () => {
    const own = agent('own-judge', ACCEPT)
    const { check, recovery } = addCheck(own.config)
    const image = await crashedTeamRun('Check', undefined, recovery)
    own.prompts.length = 0
    const judge = agent('judge', ACCEPT)
    const { oma, team } = start(undefined, config)
    const options = {
      checkpoint: { store: image }, coordinator: coordinator('guide'), verifyJudges: [judge.config],
    }

    await expect(oma.restore(team, options)).rejects.toThrow('Pass "Check" with the original verify config')
    expect((await oma.restore(team, [check], options)).success).toBe(true)
    expect([own.prompts.length, judge.prompts.length]).toEqual([1, 0])
  })

  it('does not use verifyJudges for a runTasks() run, whose tasks may hold more', async () => {
    const judge = agent('judge', ACCEPT)
    const image = await crash([outline, write({ judges: [judge.config], judgePrompt: 'Mine.' })], 'Write')
    const { oma, team } = start()
    await expect(oma.restore(team, { checkpoint: { store: image }, verifyJudges: [judge.config] }))
      .rejects.toMatchObject({ code: 'VERIFY_CONFIG_MISSING' })
  })
})

describe('verify in a rolled back plan patch', () => {
  it('stays on the tasks of the queue', () => {
    const verify: ConsensusVerifyOptions = { judges: [agent('judge', ACCEPT).config], judgePrompt: 'Mine.' }
    const queue = new TaskQueue()
    const running = createTask({ title: 'Outline', description: 'Outline it.', assignee: 'worker' })
    const pending = createTask({ title: 'Write', description: 'Write it.', assignee: 'worker', verify })
    queue.addBatch([running, pending])
    queue.update(running.id, { status: 'in_progress' })

    const { before } = queue.applyPlanPatch({
      reason: 'Add a check.',
      addTasks: [{ key: 'check', title: 'Check', description: 'Check it.', assignee: 'worker' }],
    }, running.id, 'success')
    queue.restorePlanSnapshot(before)

    expect(queue.list().map((task) => task.title)).toEqual(['Outline', 'Write'])
    expect(queue.get(pending.id)?.verify).toBe(verify)
  })
})

async function storedTasks(store: InMemoryStore) {
  return (JSON.parse((await store.get(CHECKPOINT))!.value) as CheckpointSnapshotV4).queue.tasks
}

async function approve(
  store: InMemoryStore,
  requests: ReadonlyArray<{ readonly id: string; readonly requestHash: string }> | undefined,
): Promise<void> {
  expect(requests).toHaveLength(1)
  const [request] = requests!
  await decideApproval(store, {
    requestId: request!.id, requestHash: request!.requestHash, decision: 'approve', reviewer: { id: 'r' },
  })
}
