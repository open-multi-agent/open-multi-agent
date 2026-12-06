import { spawn, type ChildProcess } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LLMAdapter, LLMChatOptions, LLMMessage, LLMResponse, StreamEvent } from '@open-multi-agent/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BRIEFS_DIR,
  CliLLMAdapter,
  Coordinator,
  type CliInvocation,
  type CliRunner,
  CoordinatorError,
  PLAN_FILE,
  planProblems,
  savePlanAndBriefs,
  shouldReport,
  parseTemplateSpec,
  loadTemplate,
  type CoordinatorAdapterFactory,
  type TemplateSpec,
  type WorklineAgent,
} from '../src/index.js'

const AGENTS: WorklineAgent[] = [
  { name: 'codex', description: 'Codex CLI. Strong at code and data work.' },
  { name: 'claude', description: 'Claude Code CLI. Strong at research and writing.' },
]

interface SeenCall {
  readonly prompt: string
  readonly systemPrompt: string
  readonly readDirs: readonly string[]
  readonly outputSchema?: Readonly<Record<string, unknown>>
}

/**
 * A coordinator model that replies from a script, one reply per call (the last
 * one repeats), and records every prompt and response-format schema it was
 * given. Like the CLI adapter it declares native structured output unless
 * `native` is false.
 */
function scripted(replies: Array<string | Error>, native = true): { factory: CoordinatorAdapterFactory; calls: SeenCall[] } {
  const calls: SeenCall[] = []
  let next = 0
  const factory: CoordinatorAdapterFactory = ({ readDirs }) => {
    const adapter: LLMAdapter = {
      name: 'scripted',
      ...(native ? { supportsNativeStructuredOutput: () => true } : {}),
      async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
        const prompt = messages.flatMap((m) => m.content).map((b) => (b.type === 'text' ? b.text : '')).join('\n')
        const outputSchema = options.responseFormat?.schema
        calls.push({ prompt, systemPrompt: options.systemPrompt ?? '', readDirs, ...(outputSchema ? { outputSchema } : {}) })
        const reply = replies[Math.min(next++, replies.length - 1)]!
        if (reply instanceof Error) throw reply
        return { id: 'r', content: [{ type: 'text', text: reply }], model: 'scripted', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
      },
      async *stream(messages: LLMMessage[], options: LLMChatOptions): AsyncIterable<StreamEvent> {
        yield { type: 'done', data: await this.chat(messages, options) }
      },
    }
    return adapter
  }
  return { factory, calls }
}

async function failureOf(promise: Promise<unknown>): Promise<CoordinatorError> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(CoordinatorError)
  return error as CoordinatorError
}

const GOAL = 'Decide whether to launch a heat-pump subscription in Germany.'

const TEMPLATE: TemplateSpec = parseTemplateSpec(`
formatVersion: 1
id: research
name: Research and consulting
description: Market and competitor research ending in a decision memo.
version: 0.1.0
category: research-consulting
language: en
inputs:
  - id: region
    label: Region to cover
    required: true
worklines:
  - id: market
    name: Market sizing
    brief: Size the market in {{inputs.region}}.
    outputs: [market.md]
  - id: competitors
    name: Competitors
    brief: Map competitors.
    outputs: [competitors.md]
  - id: memo
    name: Decision memo
    brief: Recommend go or no-go.
    dependsOn: [market, competitors]
    agent: code
    outputs: [memo.md]
deliverables:
  - workline: memo
    path: memo.md
    title: Memo
coordinator:
  notes: Write every deliverable in English.
`).spec!

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma-coordinator-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('Coordinator.planProject without a template', () => {
  const DECOMPOSITION = JSON.stringify([
    { title: 'Market', description: 'Size the German heat-pump market for 2027 and write market.md.', assignee: 'claude', dependsOn: [] },
    { title: 'Unit economics', description: 'Model subscription unit economics in a spreadsheet.', assignee: 'codex', dependsOn: [] },
    { title: 'Memo', description: 'Write a go or no-go memo from both results.', assignee: 'claude', dependsOn: ['Market', 'Unit economics'] },
  ])

  it('turns the coordinator task array into a runnable plan with dependencies by id', async () => {
    const { factory, calls } = scripted([DECOMPOSITION])
    const plan = await new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS })
    expect(plan.version).toBe(1)
    expect(plan.goal).toBe(GOAL)
    expect(plan.tasks.map((t) => [t.title, t.assignee])).toEqual([['Market', 'claude'], ['Unit economics', 'codex'], ['Memo', 'claude']])
    const [market, economics, memo] = plan.tasks
    expect(memo!.dependsOn).toEqual([market!.id, economics!.id])
    expect(market!.description).toBe('Size the German heat-pump market for 2027 and write market.md.')
    expect(planProblems(plan, ['codex', 'claude'])).toEqual([])
    // OMA's planner prompt carries the roster and the per-line brief instruction.
    expect(calls[0]!.systemPrompt).toContain('"name": "codex"')
    expect(calls[0]!.systemPrompt).toContain('complete brief that agent receives')
  })

  it('hands OMA\'s task-list schema to an adapter that can enforce it, and plans from the wrapped reply', async () => {
    const { factory, calls } = scripted([JSON.stringify({ value: JSON.parse(DECOMPOSITION) })])
    const plan = await new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS })
    expect(plan.tasks.map((t) => [t.title, t.assignee])).toEqual([['Market', 'claude'], ['Unit economics', 'codex'], ['Memo', 'claude']])
    expect(plan.tasks[2]!.dependsOn).toEqual([plan.tasks[0]!.id, plan.tasks[1]!.id])
    const schema = calls[0]!.outputSchema as { type: string; required: string[]; properties: { value: { type: string } } }
    expect(schema.type).toBe('object')
    expect(schema.required).toEqual(['value'])
    expect(schema.properties.value.type).toBe('array')
  })

  it('sends no schema to an adapter that cannot enforce one', async () => {
    const { factory, calls } = scripted([DECOMPOSITION], false)
    await new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS })
    expect(calls[0]!.outputSchema).toBeUndefined()
  })

  it('rejects the wrapped empty plan {"value": []} as plan_empty', async () => {
    const { factory } = scripted(['{"value":[]}'])
    expect((await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS }))).code).toBe('plan_empty')
  })

  it('rejects the empty plan [] as plan_empty', async () => {
    const { factory } = scripted(['[]'])
    const error = await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS }))
    expect(error.code).toBe('plan_empty')
    expect(error.message).toBe('The coordinator returned a plan with no worklines.')
    expect(error.reply).toBe('[]')
  })

  it('rejects a reply that is not a task array as plan_invalid', async () => {
    const { factory } = scripted(['I would start with market research.'])
    const error = await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS }))
    expect(error.code).toBe('plan_invalid')
    expect(error.message).toMatch(/^The coordinator returned a plan that cannot run: /)
    expect(error.reply).toBe('I would start with market research.')
  })

  it('rejects a dependency cycle as plan_invalid', async () => {
    const { factory } = scripted([JSON.stringify([
      { title: 'A', description: 'a', assignee: 'codex', dependsOn: ['B'] },
      { title: 'B', description: 'b', assignee: 'codex', dependsOn: ['A'] },
    ])])
    expect((await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS }))).code).toBe('plan_invalid')
  })

  it('surfaces the CLI failure itself, not a generic planning error', async () => {
    const signedOut = new CoordinatorError('cli_signed_out', 'The claude CLI is not signed in. Sign in from a terminal, then try again.')
    const { factory } = scripted([signedOut])
    const error = await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS }))
    expect(error).toBe(signedOut)
  })

  it('lists materials by path, lets the coordinator read their folders, and never pastes their content', async () => {
    const materials = join(dir, 'materials')
    await mkdir(materials)
    const pdf = join(materials, 'brief.pdf')
    await writeFile(pdf, 'SECRET-MATERIAL-CONTENT')
    const { factory, calls } = scripted([DECOMPOSITION])
    await new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS, materials: [pdf] })
    const everything = calls[0]!.systemPrompt + calls[0]!.prompt
    expect(everything).toContain(`- ${pdf}`)
    expect(everything).toContain('Never modify, move, or delete them.')
    expect(everything).not.toContain('SECRET-MATERIAL-CONTENT')
    expect(calls[0]!.readDirs).toEqual([materials])
  })

  it('refuses to plan without any agent', async () => {
    const { factory, calls } = scripted([DECOMPOSITION])
    expect((await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: [] }))).code).toBe('plan_invalid')
    expect(calls).toHaveLength(0)
  })
})

// The planner without a template, through the real CLI adapter with recorded CLI output.
describe('Coordinator.planProject without a template on a CLI agent', () => {
  const TASKS = [
    { title: 'Market', description: 'Size the German heat-pump market for 2027 and write market.md.', assignee: 'claude', dependsOn: [] },
    { title: 'Memo', description: 'Write a go or no-go memo from the market result.', assignee: 'codex', dependsOn: ['Market'] },
  ]
  const codexAnswer = (text: string) => [
    JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } }),
    '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}',
  ]
  const claudeAnswer = (fields: Record<string, unknown>) =>
    [JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', usage: { input_tokens: 1, output_tokens: 1 }, ...fields })]

  /** Answers each CLI call in turn and keeps its arguments and, for Codex, the schema file it was given. */
  function cli(outcomes: { stdoutLines?: string[]; stderr?: string; exitCode?: number }[]) {
    const invocations: CliInvocation[] = []
    const schemas: (string | null)[] = []
    const runner: CliRunner = async (invocation) => {
      const at = invocation.args.indexOf('--output-schema')
      schemas.push(at === -1 ? null : await readFile(invocation.args[at + 1]!, 'utf8'))
      const outcome = outcomes[Math.min(invocations.length, outcomes.length - 1)]!
      invocations.push(invocation)
      return { exitCode: 0, stdoutLines: [], stderr: '', timedOut: false, aborted: false, ...outcome }
    }
    return { runner, invocations, schemas }
  }
  const planWith = (agent: 'codex' | 'claude', runner: CliRunner) =>
    new Coordinator({ adapter: ({ readDirs }) => new CliLLMAdapter({ agent, readDirs, runner, cwd: dir }) }).planProject({ goal: GOAL, agents: AGENTS })
  const expectPlan = (plan: Awaited<ReturnType<typeof planWith>>) => {
    expect(plan.tasks.map((t) => [t.title, t.assignee])).toEqual([['Market', 'claude'], ['Memo', 'codex']])
    expect(plan.tasks[1]!.dependsOn).toEqual([plan.tasks[0]!.id])
  }

  it('gives codex the task-list schema in a file and plans from the wrapped answer', async () => {
    const { runner, invocations, schemas } = cli([{ stdoutLines: codexAnswer(JSON.stringify({ value: TASKS })) }])
    expectPlan(await planWith('codex', runner))
    expect(invocations).toHaveLength(1)
    expect(invocations[0]!.args).toContain('--output-schema')
    const schema = JSON.parse(schemas[0]!) as Record<string, any>
    expect(schema).toMatchObject({ type: 'object', required: ['value'], additionalProperties: false })
    expect(schema.properties.value.type).toBe('array')
    expect(schema.properties.value.items).toMatchObject({ type: 'object', additionalProperties: false })
    expect(schema.properties.value.items.required).toEqual(expect.arrayContaining(['title', 'description', 'assignee', 'dependsOn']))
    expect(await readdir(dir)).toEqual([])
  })

  it('gives claude the schema inline and plans from structured_output', async () => {
    const { runner, invocations } = cli([{ stdoutLines: claudeAnswer({ result: 'Here is the plan.', structured_output: { value: TASKS } }) }])
    expectPlan(await planWith('claude', runner))
    expect(invocations).toHaveLength(1)
    const schema = JSON.parse(invocations[0]!.args[invocations[0]!.args.indexOf('--json-schema') + 1]!) as Record<string, any>
    expect(schema.required).toEqual(['value'])
  })

  it('plans from the claude result text, as today, when structured_output is missing', async () => {
    const { runner, invocations } = cli([{ stdoutLines: claudeAnswer({ result: JSON.stringify(TASKS) }) }])
    expectPlan(await planWith('claude', runner))
    expect(invocations).toHaveLength(1)
  })

  it('runs the CLI exactly twice when it rejects the schema: once with it, once without', async () => {
    const { runner, invocations } = cli([
      { exitCode: 1, stdoutLines: ['{"type":"turn.failed","error":{"message":"Invalid schema for response_format \'codex_output_schema\'"}}'] },
      { stdoutLines: codexAnswer(JSON.stringify(TASKS)) },
    ])
    expectPlan(await planWith('codex', runner))
    expect(invocations.map((i) => i.args.includes('--output-schema'))).toEqual([true, false])
  })
})

describe('Coordinator.planProject with a template', () => {
  const briefs = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    worklines: {
      market: { brief: 'Size the German residential heat-pump market for 2027.', agent: 'claude' },
      competitors: { brief: 'Compare the five largest heat-pump subscription offers.', agent: 'codex' },
      memo: { brief: 'Recommend go or no-go with three reasons.', agent: 'claude' },
      ...overrides,
    },
  })

  it('keeps the template structure and uses the coordinator briefs as each line description', async () => {
    const { factory, calls } = scripted([briefs()])
    const plan = await new Coordinator({ adapter: factory }).planProject({
      goal: GOAL, agents: AGENTS, template: TEMPLATE, inputs: { region: 'Germany' },
    })
    expect(plan.tasks.map((t) => [t.id, t.title, t.assignee, t.dependsOn])).toEqual([
      ['market', 'Market sizing', 'claude', undefined],
      ['competitors', 'Competitors', 'codex', undefined],
      ['memo', 'Decision memo', 'claude', ['market', 'competitors']],
    ])
    const memo = plan.tasks[2]!.description
    expect(memo).toContain(`Project goal: ${GOAL}\n\nYour workline: Decision memo.\nRecommend go or no-go with three reasons.`)
    expect(memo).not.toContain('Recommend go or no-go.\n')
    expect(memo).toContain('- outputs/market/market.md')
    expect(memo).toContain('- Region to cover: Germany')
    expect(memo).toContain('Write every output in this language: en.')
    expect(calls[0]!.systemPrompt).toContain('Write every deliverable in English.')
    expect(calls[0]!.prompt).toContain('- memo (Decision memo): Recommend go or no-go. Builds on: market, competitors. Writes: memo.md. Needs an agent that can change a code repository.')
  })

  it('lets the person\'s agent choice win and replaces an unknown agent with the first available one', async () => {
    const { factory } = scripted([briefs({ competitors: { brief: 'Compare offers.', agent: 'gemini' } })])
    const plan = await new Coordinator({ adapter: factory }).planProject({
      goal: GOAL, agents: AGENTS, template: TEMPLATE, inputs: { region: 'Germany' }, assignees: { market: 'codex' },
    })
    expect(plan.tasks.map((t) => t.assignee)).toEqual(['codex', 'codex', 'claude'])
  })

  it('names every workline the coordinator left without a brief', async () => {
    const { factory } = scripted([briefs({ market: { brief: '' }, memo: undefined })])
    const error = await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS, template: TEMPLATE, inputs: { region: 'Germany' } }))
    expect(error.code).toBe('reply_invalid')
    expect(error.details).toEqual(['no brief for workline "market"', 'no brief for workline "memo"'])
  })

  it('rejects a reply that is not JSON as reply_invalid', async () => {
    const { factory } = scripted(['Here are the briefs: market first.'])
    expect((await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS, template: TEMPLATE, inputs: { region: 'Germany' } }))).code).toBe('reply_invalid')
  })

  it('rejects a missing required input before calling the model', async () => {
    const { factory, calls } = scripted([briefs()])
    const error = await failureOf(new Coordinator({ adapter: factory }).planProject({ goal: GOAL, agents: AGENTS, template: TEMPLATE }))
    expect(error.code).toBe('plan_invalid')
    expect(error.details).toEqual(['input "region" (Region to cover) is required'])
    expect(calls).toHaveLength(0)
  })
})

// Planning replies recorded from Codex on the research-consulting template with
// a Chinese goal. Only the first 300 characters of the unusable one were kept
// when it failed, which is why the coordinator now keeps the whole reply.
describe('Coordinator.planProject on recorded Codex replies', () => {
  const REPLIES = fileURLToPath(new URL('./fixtures/coordinator/plan-replies/', import.meta.url))
  const CODEX: WorklineAgent[] = [{ name: 'codex', description: 'Codex CLI agent with web search.' }]
  const ZH_GOAL = '我们是一家深圳的户用储能设备厂商，正在考虑 2027 年以自有品牌、通过当地安装商渠道进入澳大利亚户用储能（家用电池）市场。'
  let template: TemplateSpec
  let valid: string
  let unusablePrefix: string
  beforeEach(async () => {
    template = await loadTemplate(fileURLToPath(new URL('../templates/research-consulting/', import.meta.url)))
    valid = await readFile(join(REPLIES, 'codex-zh-valid.txt'), 'utf8')
    unusablePrefix = await readFile(join(REPLIES, 'codex-zh-unusable-first-300.txt'), 'utf8')
  })
  const plan = (reply: string) => new Coordinator({ adapter: scripted([reply]).factory }).planProject({ goal: ZH_GOAL, agents: CODEX, template })

  it('asks for briefs in a strict schema with one entry per workline and the available agents', async () => {
    const { factory, calls } = scripted([valid])
    await new Coordinator({ adapter: factory }).planProject({ goal: ZH_GOAL, agents: CODEX, template })
    const line = {
      type: 'object',
      properties: { brief: { type: 'string' }, agent: { type: 'string', enum: ['codex'] } },
      required: ['brief', 'agent'],
      additionalProperties: false,
    }
    expect(calls[0]!.outputSchema).toEqual({
      type: 'object',
      properties: {
        worklines: {
          type: 'object',
          properties: { market: line, competitors: line, regulation: line, report: line },
          required: ['market', 'competitors', 'regulation', 'report'],
          additionalProperties: false,
        },
      },
      required: ['worklines'],
      additionalProperties: false,
    })
  })

  it('turns a recorded valid reply into the template plan', async () => {
    const result = await plan(valid)
    expect(result.tasks.map((t) => [t.id, t.assignee, t.dependsOn])).toEqual([
      ['market', 'codex', undefined],
      ['competitors', 'codex', undefined],
      ['regulation', 'codex', undefined],
      ['report', 'codex', ['market', 'competitors', 'regulation']],
    ])
    expect(result.tasks[0]!.description).toContain('仅覆盖澳大利亚户用电池市场及与该决策直接相关的细分')
    expect(result.tasks[3]!.description).toContain('不得做新研究')
  })

  it('keeps the whole recorded unusable reply and says where JSON parsing stopped', async () => {
    expect(unusablePrefix).toHaveLength(300)
    const error = await failureOf(plan(unusablePrefix))
    expect(error.code).toBe('reply_invalid')
    expect(error.message).toBe("The coordinator's workline briefs was not JSON.")
    expect(error.reply).toBe(unusablePrefix)
    expect(error.details[0]).toBe(unusablePrefix)
    expect(error.details[1]).toMatch(/^JSON\.parse: Unterminated string in JSON at position 300/)
  })

  it('keeps a long malformed reply whole, beyond the 300-character preview', async () => {
    // Constructed from the valid reply: an unescaped quote pair inside a brief.
    const marker = '按 competitive-brief 技能'
    expect(valid).toContain(marker)
    const malformed = valid.replace(marker, '按 "competitive-brief" 技能')
    const error = await failureOf(plan(malformed))
    expect(error.code).toBe('reply_invalid')
    expect(error.reply).toBe(malformed)
    expect(error.reply!.length).toBeGreaterThan(1000)
    expect(error.details[0]).toBe(malformed.slice(0, 300))
    const position = malformed.indexOf('"competitive-brief"') + 1
    expect(error.details[1]).toMatch(new RegExp(`^JSON\\.parse: .* at position ${position} `))
  })

  it('keeps the reply when a workline brief is missing', async () => {
    const reply = JSON.stringify({ worklines: { ...JSON.parse(valid).worklines, report: undefined } })
    const error = await failureOf(plan(reply))
    expect(error.code).toBe('reply_invalid')
    expect(error.details).toEqual(['no brief for workline "report"'])
    expect(error.reply).toBe(reply)
  })
})

describe('planProblems', () => {
  const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, description: `do ${id}`, assignee: 'codex', ...extra })

  it('names each problem', () => {
    expect(planProblems({
      version: 1,
      tasks: [task('a', { dependsOn: ['ghost'] }), task('a'), task('con'), task('b', { assignee: 'gemini', description: ' ' })],
    }, ['codex'])).toEqual([
      'task "a" appears twice',
      '"con" cannot name a workline folder',
      'task "b" has no brief',
      'task "b" is assigned to unknown agent "gemini"',
      'task "a" depends on unknown task "ghost"',
    ])
  })

  it('treats ids that differ only in case as the same folder', () => {
    expect(planProblems({ version: 1, tasks: [task('Market'), task('market')] })).toEqual(['task "market" appears twice'])
  })

  it('finds a cycle', () => {
    expect(planProblems({ version: 1, tasks: [task('a', { dependsOn: ['b'] }), task('b', { dependsOn: ['a'] })] })).toEqual([
      'task dependencies form a cycle',
    ])
  })
})

describe('savePlanAndBriefs', () => {
  it('writes plan.json and the full brief of every workline', async () => {
    const plan = {
      version: 1 as const,
      goal: GOAL,
      tasks: [
        { id: 'market', title: 'Market', description: 'Brief for market.\n', assignee: 'codex' },
        { id: 'memo', title: 'Memo', description: 'Brief for memo.', assignee: 'claude', dependsOn: ['market'] },
      ],
    }
    await savePlanAndBriefs(dir, plan)
    expect(JSON.parse(await readFile(join(dir, PLAN_FILE), 'utf8'))).toEqual(plan)
    expect(await readFile(join(dir, BRIEFS_DIR, 'market.md'), 'utf8')).toBe('Brief for market.\n')
    expect(await readFile(join(dir, BRIEFS_DIR, 'memo.md'), 'utf8')).toBe('Brief for memo.\n')
  })

  it('writes nothing for a plan that cannot run', async () => {
    const error = await failureOf(savePlanAndBriefs(dir, { version: 1, tasks: [] }))
    expect(error.code).toBe('plan_empty')
    await expect(readFile(join(dir, PLAN_FILE), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('Coordinator.reply', () => {
  const WORKLINES = [{ id: 'market', title: 'Market sizing', status: 'running' as const, agent: 'claude' }]
  const ask = (reply: string) => {
    const { factory, calls } = scripted([reply])
    return { calls, run: () => new Coordinator({ adapter: factory }).reply({ message: 'Also check Austria.', goal: GOAL, worklines: WORKLINES, agents: AGENTS }) }
  }

  it('answers a quick question in place', async () => {
    const { run, calls } = ask('{"action":"answer","message":"The market line is still running."}')
    expect(await run()).toEqual({ action: 'answer', message: 'The market line is still running.' })
    expect(calls[0]!.prompt).toContain('- market: Market sizing [running, claude]')
    expect(calls[0]!.prompt).toContain('## The person says\nAlso check Austria.')
    // Three reply shapes do not fit a strict schema without changing the reply contract, so this call has none.
    expect(calls[0]!.outputSchema).toBeUndefined()
  })

  it('opens a new workline on a known agent', async () => {
    const { run } = ask(JSON.stringify({
      action: 'new_workline',
      message: 'I opened "Austria market" on codex.',
      workline: { title: 'Austria market', brief: 'Size the Austrian market.', agent: 'codex' },
    }))
    expect(await run()).toEqual({
      action: 'new_workline',
      message: 'I opened "Austria market" on codex.',
      workline: { title: 'Austria market', brief: 'Size the Austrian market.', agent: 'codex' },
    })
  })

  it('hands work to an existing workline', async () => {
    const { run } = ask('{"action":"assign","message":"I handed it to Market sizing on claude.","worklineId":"market","instruction":"Add Austria."}')
    expect(await run()).toEqual({ action: 'assign', message: 'I handed it to Market sizing on claude.', worklineId: 'market', instruction: 'Add Austria.' })
  })

  it.each([
    ['an unknown agent', '{"action":"new_workline","message":"ok","workline":{"title":"t","brief":"b","agent":"gemini"}}'],
    ['an unknown workline', '{"action":"assign","message":"ok","worklineId":"pricing","instruction":"i"}'],
    ['an unknown action', '{"action":"delegate","message":"ok"}'],
    ['no message', '{"action":"answer"}'],
    ['prose', 'Sure, I will do that.'],
  ])('rejects a reply with %s as reply_invalid', async (_, reply) => {
    expect((await failureOf(ask(reply).run())).code).toBe('reply_invalid')
  })
})

describe('shouldReport', () => {
  it('reports only a finished project or a stuck workline', () => {
    expect(shouldReport({ type: 'project_done' })).toBe(true)
    expect(shouldReport({ type: 'workline_failed', worklineId: 'a' })).toBe(true)
    expect(shouldReport({ type: 'workline_blocked', worklineId: 'a', reason: 'needs sign-in' })).toBe(true)
    expect(shouldReport({ type: 'workline_started', worklineId: 'a' })).toBe(false)
    expect(shouldReport({ type: 'workline_progress', worklineId: 'a' })).toBe(false)
    expect(shouldReport({ type: 'workline_done', worklineId: 'a' })).toBe(false)
  })
})

describe('Coordinator.summarize', () => {
  it('passes deliverables by path and returns the Markdown card', async () => {
    const deliverable = join(dir, 'outputs', 'memo', 'memo.md')
    const { factory, calls } = scripted(['**Go**, with a pilot in Bavaria.\n\n- Evidence'])
    const summary = await new Coordinator({ adapter: factory }).summarize({
      goal: GOAL,
      worklines: [{ id: 'memo', title: 'Decision memo', status: 'done', agent: 'claude', deliverables: [deliverable] }],
    })
    expect(summary).toBe('**Go**, with a pilot in Bavaria.\n\n- Evidence')
    expect(calls[0]!.prompt).toContain(`- Decision memo (memo): done on claude\n  - ${deliverable}`)
    expect(calls[0]!.systemPrompt).not.toMatch(/JSON/)
    expect(calls[0]!.readDirs).toEqual([join(dir, 'outputs', 'memo')])
  })
})

describe('Coordinator.review', () => {
  const deliverable = '/p/outputs/market/market.md'
  const checklist = ['Cites at least five sources', 'Ends with a comparison table']

  it('passes only when every item passes and keeps each reason', async () => {
    const { factory, calls } = scripted(['{"results":[{"item":1,"pass":true,"why":"Seven sources."},{"item":2,"pass":false,"why":"No table."}]}'])
    expect(await new Coordinator({ adapter: factory }).review({ deliverable, checklist })).toEqual({
      pass: false,
      results: [
        { criterion: 'Cites at least five sources', pass: true, why: 'Seven sources.' },
        { criterion: 'Ends with a comparison table', pass: false, why: 'No table.' },
      ],
    })
    expect(calls[0]!.prompt).toContain(`## Deliverable\n${deliverable}`)
    expect(calls[0]!.readDirs).toEqual(['/p/outputs/market'])
    expect(calls[0]!.outputSchema).toEqual({
      type: 'object',
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: { item: { type: 'integer' }, pass: { type: 'boolean' }, why: { type: 'string' } },
            required: ['item', 'pass', 'why'],
            additionalProperties: false,
          },
        },
      },
      required: ['results'],
      additionalProperties: false,
    })
  })

  it('never borrows another item\'s verdict for a numbered item that is missing', async () => {
    const { factory } = scripted(['{"results":[{"item":2,"pass":true,"why":"Table at the end."},{"item":3,"pass":true,"why":"x"}]}'])
    const error = await failureOf(new Coordinator({ adapter: factory }).review({ deliverable, checklist }))
    expect(error.message).toBe('The review left out checklist item 1.')
  })

  it('reads unnumbered verdicts in checklist order', async () => {
    const { factory } = scripted(['{"results":[{"pass":true,"why":"a"},{"pass":true,"why":"b"}]}'])
    expect((await new Coordinator({ adapter: factory }).review({ deliverable, checklist })).pass).toBe(true)
  })

  it('rejects a verdict that skips an item', async () => {
    const { factory } = scripted(['{"results":[{"item":1,"pass":true,"why":"ok"}]}'])
    const error = await failureOf(new Coordinator({ adapter: factory }).review({ deliverable, checklist }))
    expect(error.code).toBe('reply_invalid')
    expect(error.message).toBe('The review left out checklist item 2.')
    expect(error.reply).toBe('{"results":[{"item":1,"pass":true,"why":"ok"}]}')
  })
})

describe('Coordinator.suggestProjectName and recommendTemplate', () => {
  it('cleans the suggested name', async () => {
    const { factory } = scripted(['"德国热泵订阅调研"\n'])
    expect(await new Coordinator({ adapter: factory }).suggestProjectName('调研德国热泵订阅')).toBe('德国热泵订阅调研')
  })

  it('rejects an empty name', async () => {
    const { factory } = scripted(['  \n'])
    expect((await failureOf(new Coordinator({ adapter: factory }).suggestProjectName(GOAL))).code).toBe('reply_invalid')
  })

  const templates = [
    { id: 'research', name: 'Research', description: 'Market and competitor research with a memo.' },
    { id: 'landing-page', name: 'Landing page', description: 'A marketing page.' },
  ]

  it('returns a listed template or null', async () => {
    const pick = scripted(['{"templateId":"research","reason":"It is a market decision."}'])
    expect(await new Coordinator({ adapter: pick.factory }).recommendTemplate(GOAL, templates)).toEqual({ templateId: 'research', reason: 'It is a market decision.' })
    const none = scripted(['{"templateId":null,"reason":"No template fits."}'])
    expect(await new Coordinator({ adapter: none.factory }).recommendTemplate(GOAL, templates)).toEqual({ templateId: null, reason: 'No template fits.' })
    expect(pick.calls[0]!.outputSchema).toEqual({
      type: 'object',
      properties: {
        templateId: { anyOf: [{ type: 'string', enum: templates.map((t) => t.id) }, { type: 'null' }] },
        reason: { type: 'string' },
      },
      required: ['templateId', 'reason'],
      additionalProperties: false,
    })
  })

  it('rejects a template that is not listed', async () => {
    const { factory } = scripted(['{"templateId":"ebook","reason":"x"}'])
    expect((await failureOf(new Coordinator({ adapter: factory }).recommendTemplate(GOAL, templates))).code).toBe('reply_invalid')
  })
})

describe('Coordinator.restart', () => {
  it('rejects calls in flight with restarted and serves new calls afterwards', async () => {
    let started!: () => void
    const inFlight = new Promise<void>((resolve) => { started = resolve })
    const hanging: CoordinatorAdapterFactory = () => ({
      name: 'hanging',
      chat: (_m, options) => {
        started()
        return new Promise((_, reject) => options.abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))))
      },
      stream: async function* () {},
    })
    let factory: CoordinatorAdapterFactory = hanging
    const coordinator = new Coordinator({ adapter: (access) => factory(access) })
    const pending = coordinator.suggestProjectName(GOAL)
    await inFlight
    expect(coordinator.inFlight).toBe(1)
    factory = scripted(['Heat pumps']).factory
    coordinator.restart()
    expect((await failureOf(pending)).code).toBe('restarted')
    expect(coordinator.inFlight).toBe(0)
    expect(await coordinator.suggestProjectName(GOAL)).toBe('Heat pumps')
  })

  it('settles a call on restart even when the adapter ignores its abort signal', async () => {
    const coordinator = new Coordinator({
      adapter: () => ({ name: 'deaf', chat: () => new Promise(() => {}), stream: async function* () {} }),
    })
    const pending = coordinator.suggestProjectName(GOAL)
    expect(coordinator.inFlight).toBe(1)
    coordinator.restart()
    expect((await failureOf(pending)).code).toBe('restarted')
    expect(coordinator.inFlight).toBe(0)
  })

  it('maps a caller abort to cancelled, not restarted', async () => {
    const controller = new AbortController()
    const coordinator = new Coordinator({
      adapter: () => ({
        name: 'hanging',
        chat: (_m, options) => new Promise((_, reject) => options.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')))),
        stream: async function* () {},
      }),
    })
    const pending = coordinator.suggestProjectName(GOAL, controller.signal)
    controller.abort()
    expect((await failureOf(pending)).code).toBe('cancelled')
  })

  describe.skipIf(process.platform === 'win32')('with real processes', () => {
    const children: ChildProcess[] = []
    afterEach(() => {
      for (const child of children) child.kill('SIGKILL')
    })

    const alive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    it('stops the coordinator CLI and leaves running worklines and their state untouched', async () => {
      const fakeCli = join(dir, 'fake-cli.mjs')
      await copyFile(join(import.meta.dirname, 'fixtures', 'coordinator', 'fake-cli.mjs'), fakeCli)
      await chmod(fakeCli, 0o755)
      const record = join(dir, 'calls.jsonl')

      // Two stub worklines: separate processes with their own state, as the workline runner keeps them.
      const worklines = ['market', 'competitors'].map((id) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
        children.push(child)
        return { id, status: 'running' as const, pid: child.pid! }
      })
      const before = structuredClone(worklines)

      let hang = '1'
      const coordinator = new Coordinator({
        adapter: ({ readDirs }) => new CliLLMAdapter({
          agent: 'codex',
          executable: fakeCli,
          readDirs,
          env: { ...process.env, FAKE_CLI_HANG: hang, FAKE_CLI_RECORD: record, FAKE_CLI_OUTPUT: join(import.meta.dirname, 'fixtures', 'coordinator', 'codex-reply.jsonl') },
        }),
      })
      const pending = coordinator.reply({ message: 'How is it going?', goal: GOAL, worklines: [], agents: AGENTS })
      let coordinatorPid: number | undefined
      for (let i = 0; i < 100 && coordinatorPid === undefined; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        coordinatorPid = (await readFile(record, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
          .map((line) => (JSON.parse(line) as { pid: number }).pid)[0]
      }
      expect(coordinatorPid).toBeDefined()
      expect(alive(coordinatorPid!)).toBe(true)

      coordinator.restart()
      expect((await failureOf(pending)).code).toBe('restarted')
      // restart() rejects at once and stops the CLI in the background: a process-table read, SIGTERM,
      // then SIGKILL after a 1 s grace period. Wait for the exit, with a bound well past that.
      for (let i = 0; i < 100 && alive(coordinatorPid!); i++) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(alive(coordinatorPid!)).toBe(false)
      expect(worklines).toEqual(before)
      for (const line of worklines) expect(alive(line.pid)).toBe(true)

      // The restarted coordinator answers again (the fixture reply is a task array, so reply() rejects its shape).
      hang = '0'
      expect((await failureOf(coordinator.reply({ message: 'Again?', goal: GOAL, worklines: [], agents: AGENTS }))).code).toBe('reply_invalid')
      expect(coordinator.inFlight).toBe(0)
    })
  })
})
