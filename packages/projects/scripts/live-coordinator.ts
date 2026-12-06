/**
 * Live check of the coordinator on a signed-in CLI agent, with no model API key.
 * It calls the real CLI, so it is not part of `npm test`.
 *
 *   npx tsx scripts/live-coordinator.ts --agent codex
 *   npx tsx scripts/live-coordinator.ts --agent claude --steps plan,synthesis
 *
 * Steps (default: all): name, template, plan, briefs, reply, review, summary, synthesis.
 * Everything runs in a fresh folder under the system temp directory; the
 * coordinator only reads. Prints one line per step and writes results.json.
 */
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { OpenMultiAgent, type AgentConfig } from '@open-multi-agent/core'
import {
  BRIEFS_DIR,
  CliLLMAdapter,
  coordinatorAdapterFactory,
  Coordinator,
  coordinatorEffort,
  planProblems,
  savePlanAndBriefs,
  parseTemplateSpec,
  type CliCoordinatorSettings,
  type CoordinatorAdapterFactory,
  type TemplateSpec,
  type WorklineAgent,
} from '../src/index.js'

const { values } = parseArgs({
  options: {
    agent: { type: 'string', default: 'codex' },
    executable: { type: 'string' },
    'worker-effort': { type: 'string' },
    steps: { type: 'string', default: 'name,template,plan,briefs,reply,review,summary,synthesis' },
  },
})
if (values.agent !== 'codex' && values.agent !== 'claude') throw new Error('--agent must be codex or claude')

const GOAL = 'A residential HVAC startup is deciding whether to enter the European heat pump market in 2027. '
  + 'Research the market size and growth, the main competitors, and the subsidies and regulations in the top markets, '
  + 'then write a go/no-go recommendation memo that cites the findings.'

const AGENTS: WorklineAgent[] = [
  { name: 'claude-code', description: 'Claude Code CLI agent. Strong at research with web search, long-form writing, and code.' },
  { name: 'codex', description: 'Codex CLI agent. Strong at code, data analysis, spreadsheets, and shell work; has web search.' },
  { name: 'deepseek-harness', description: 'DeepSeek Harness agent. Cheaper; good at research and writing in Chinese and English.' },
]

const TEMPLATE: TemplateSpec = parseTemplateSpec(`
formatVersion: 1
id: research-consulting
name: Research and consulting
description: Market, competitor and regulation research ending in a decision memo.
version: 0.1.0
category: research-consulting
language: en
limits:
  maxWords: 900
worklines:
  - id: market
    name: Market sizing
    brief: Size the market and its growth.
    outputs: [market.md]
  - id: competitors
    name: Competitor scan
    brief: Map the main competitors and their offers.
    outputs: [competitors.md]
  - id: regulation
    name: Subsidies and regulation
    brief: Summarise subsidies and rules in the top markets.
    outputs: [regulation.md]
  - id: memo
    name: Decision memo
    brief: Recommend go or no-go, citing the other lines.
    dependsOn: [market, competitors, regulation]
    outputs: [memo.md]
deliverables:
  - workline: memo
    path: memo.md
    title: Decision memo
coordinator:
  notes: Give each brief a length budget.
`).spec!

const STUB_WORKER = `let input = ''
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', () => {
  const t = input.toLowerCase()
  const finding = /compet|player|vendor|landscape/.test(t)
    ? 'Top competitors: Daikin (share 18.4%), Viessmann (11.2%), NIBE (9.7%).'
    : /regulat|subsid|incentive|policy|grant/.test(t)
      ? 'Incentives: Germany BEG covers up to 70% of cost; France caps at EUR 5,000.'
      : /market|size|growth|demand/.test(t)
        ? 'Market size: 2.64 million units sold in the EU in 2025, CAGR 7.9% to 2030.'
        : 'Recommendation input received.'
  process.stdout.write('STUB RESULT\\n' + finding + '\\n')
})
`
const STUB_FIGURES = ['18.4%', '11.2%', '9.7%', '70%', '5,000', '2.64 million', '7.9%', 'Daikin', 'Viessmann', 'NIBE']

const work = await mkdtemp(join(tmpdir(), 'oma-live-coordinator-'))
const settings: CliCoordinatorSettings = {
  kind: 'cli',
  agent: values.agent,
  ...(values.executable ? { executable: values.executable } : {}),
  ...(values['worker-effort'] ? { workerEffort: values['worker-effort'] } : {}),
}
const cliFactory = coordinatorAdapterFactory(settings, { cwd: join(work, 'coordinator') })
// Keep every adapter, so results.json shows each CLI call, including whether
// it carried an output schema and whether the CLI rejected it.
const adapters: CliLLMAdapter[] = []
const factory: CoordinatorAdapterFactory = (access) => {
  const adapter = cliFactory(access)
  if (adapter instanceof CliLLMAdapter) adapters.push(adapter)
  return adapter
}
const coordinator = new Coordinator({ adapter: factory })
const steps = new Set(values.steps!.split(',').map((s) => s.trim()))
const results: Record<string, unknown> = { agent: values.agent, effort: coordinatorEffort(values.agent, values['worker-effort']), work }
let failed = 0

async function step(name: string, fn: () => Promise<{ pass: boolean } & Record<string, unknown>>): Promise<void> {
  if (!steps.has(name)) return
  const started = Date.now()
  try {
    const outcome = await fn()
    results[name] = { ...outcome, ms: Date.now() - started }
    if (!outcome.pass) failed++
    console.log(`${outcome.pass ? 'PASS' : 'FAIL'} ${name} ${((Date.now() - started) / 1000).toFixed(1)}s`)
  } catch (error) {
    failed++
    const e = error as { code?: string; message?: string; details?: unknown; reply?: string }
    results[name] = { pass: false, error: { code: e.code, message: e.message, details: e.details, reply: e.reply }, ms: Date.now() - started }
    console.log(`FAIL ${name}: ${e.code ?? ''} ${e.message ?? String(error)}`)
  }
}

await step('name', async () => {
  const name = await coordinator.suggestProjectName(GOAL)
  return { pass: name.length > 0 && name.length <= 80, name }
})

await step('template', async () => {
  const pick = await coordinator.recommendTemplate(GOAL, [
    { id: 'research-consulting', name: 'Research and consulting', description: 'Market, competitor and regulation research ending in a decision memo.' },
    { id: 'landing-page', name: 'Landing page', description: 'Design and build a marketing landing page.' },
  ])
  return { pass: pick.templateId === 'research-consulting', ...pick }
})

await step('plan', async () => {
  const plan = await coordinator.planProject({ goal: GOAL, agents: AGENTS })
  const project = join(work, 'project-plan')
  await mkdir(project, { recursive: true })
  await savePlanAndBriefs(project, plan)
  const briefOnDisk = await readFile(join(project, BRIEFS_DIR, `${plan.tasks[0]!.id}.md`), 'utf8')
  const problems = planProblems(plan, AGENTS.map((a) => a.name))
  return {
    pass: problems.length === 0 && plan.tasks.length >= 2 && briefOnDisk.trim() === plan.tasks[0]!.description.trim(),
    problems,
    tasks: plan.tasks.map((t) => ({ title: t.title, assignee: t.assignee, dependsOn: t.dependsOn?.length ?? 0, briefChars: t.description.length })),
    project,
  }
})

await step('briefs', async () => {
  const plan = await coordinator.planProject({ goal: GOAL, agents: AGENTS, template: TEMPLATE, assignees: { regulation: 'deepseek-harness' } })
  const project = join(work, 'project-template')
  await mkdir(project, { recursive: true })
  await savePlanAndBriefs(project, plan)
  const sameStructure = JSON.stringify(plan.tasks.map((t) => [t.id, t.dependsOn ?? []]))
    === JSON.stringify(TEMPLATE.worklines.map((w) => [w.id, w.dependsOn ?? []]))
  return {
    pass: sameStructure && plan.tasks.every((t) => t.description.length > 120) && plan.tasks[2]!.assignee === 'deepseek-harness',
    tasks: plan.tasks.map((t) => ({ id: t.id, assignee: t.assignee, brief: t.description })),
    project,
  }
})

await step('reply', async () => {
  const worklines = [
    { id: 'market', title: 'Market sizing', status: 'running' as const, agent: 'claude-code' },
    { id: 'competitors', title: 'Competitor scan', status: 'done' as const, agent: 'codex' },
  ]
  const quick = await coordinator.reply({ message: 'Which worklines are still running?', goal: GOAL, worklines, agents: AGENTS })
  const work2 = await coordinator.reply({ message: 'Please also add a separate analysis of installer capacity and labour shortages in Germany.', goal: GOAL, worklines, agents: AGENTS })
  return { pass: quick.action === 'answer' && work2.action !== 'answer', quick, work: work2 }
})

await step('review', async () => {
  const deliverable = join(work, 'outputs', 'competitors', 'competitors.md')
  await mkdir(join(work, 'outputs', 'competitors'), { recursive: true })
  await writeFile(deliverable, '# Competitors\n\nDaikin leads with 18.4% share, then Viessmann (11.2%) and NIBE (9.7%).\n\nSources: https://example.com/a\n')
  const verdict = await coordinator.review({
    deliverable,
    checklist: ['Names at least three competitors with market shares', 'Ends with a comparison table', 'Cites at least five distinct sources'],
  })
  return { pass: verdict.results.length === 3 && verdict.results[0]!.pass && !verdict.results[1]!.pass && !verdict.pass, verdict }
})

await step('summary', async () => {
  const outputs = join(work, 'outputs', 'memo')
  await mkdir(outputs, { recursive: true })
  const memo = join(outputs, 'memo.md')
  await writeFile(memo, '# Memo\n\nRecommendation: conditional go. Enter Germany first in 2027 with a premium installer partnership; BEG subsidies cover up to 70% of cost. Market: 2.64 million EU units in 2025, CAGR 7.9%.\n')
  const summary = await coordinator.summarize({
    goal: GOAL,
    worklines: [{ id: 'memo', title: 'Decision memo', status: 'done', agent: 'codex', deliverables: [memo] }],
  })
  return { pass: summary.length > 80 && !/^\s*[[{]/.test(summary) && /70%|2\.64|7\.9%/.test(summary), summary }
})

await step('synthesis', async () => {
  // OMA's own runTeam end to end, coordinator on the CLI, stub workers: plan, run, synthesise.
  const stub = join(work, 'stub-worker.mjs')
  await writeFile(stub, STUB_WORKER)
  const roster: AgentConfig[] = AGENTS.map((a) => ({
    name: a.name,
    description: a.description,
    model: a.name,
    backend: { kind: 'process', command: process.execPath, args: [stub], cwd: work },
  }))
  const oma = new OpenMultiAgent({ defaultModel: 'coordinator' })
  const team = oma.createTeam('live', { name: 'live', agents: roster, sharedMemory: true })
  const result = await oma.runTeam(team, GOAL, { mode: 'team', coordinator: { adapter: factory({ readDirs: [] }) } })
  const final = result.agentResults.get('coordinator')?.output ?? ''
  const cited = STUB_FIGURES.filter((f) => final.includes(f))
  const startsWithJson = /^\s*[[{]/.test(final)
  return { pass: result.success && !startsWithJson && cited.length >= 3, success: result.success, startsWithJson, cited, opening: final.slice(0, 400) }
})

results.failed = failed
results.cliCalls = adapters.flatMap((a) => a.calls)
await writeFile(join(work, 'results.json'), `${JSON.stringify(results, null, 2)}\n`)
console.log(`${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}; results: ${join(work, 'results.json')}`)
process.exitCode = failed === 0 ? 0 : 1
