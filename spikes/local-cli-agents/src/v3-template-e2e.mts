/**
 * Check 3: the "research & consulting" template end to end through OMA.
 *
 *   template.yaml --(coordinator on a CLI agent writes per-line briefs)--> PlanArtifact
 *   --> OMA runFromPlan: market, competitors, regulation in parallel, memo after all three
 *       each workline = process backend running workline-run.mts (agent run + acceptance + one redo)
 *   --> project acceptance (every deliverable present and accepted)
 *   --> coordinator summary card
 *
 * npx tsx src/v3-template-e2e.mts [--assign market=claude,competitors=codex,regulation=dsh,memo=claude]
 *     [--coordinator claude] [--judge codex] [--worker-effort high]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { OpenMultiAgent } from '../../../packages/core/src/index.js'
import type { AgentConfig } from '../../../packages/core/src/types.js'
import { CliLLMAdapter } from './cli-llm-adapter.mts'
import { SPIKE_ROOT, stamp, verdict, workDir, writeResult } from './report.mts'
import { loadTemplate, toPlan } from './template.mts'
import { GOAL } from './goal.mts'

const { values } = parseArgs({
  options: {
    assign: { type: 'string', default: 'market=claude,competitors=codex,regulation=dsh,memo=claude' },
    coordinator: { type: 'string', default: 'claude' },
    judge: { type: 'string', default: 'codex' },
    'worker-effort': { type: 'string' },
    goal: { type: 'string', default: GOAL },
    label: { type: 'string', default: '' },
  },
})

const TEMPLATE_DIR = path.join(SPIKE_ROOT, 'templates', 'research-consulting')
const RUNNER = path.join(SPIKE_ROOT, 'src', 'workline-run.mts')
const TSX = import.meta.resolve('tsx')
const template = loadTemplate(TEMPLATE_DIR)
const assign = Object.fromEntries(values.assign!.split(',').map((kv) => kv.split('=')))
const projectDir = workDir('v3', `${stamp()}${values.label ? `-${values.label}` : ''}`)
const goal = values.goal!
const t0 = Date.now()
const timeline: string[] = []
const log = (s: string) => {
  const line = `${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s  ${s}`
  timeline.push(line)
  console.log(line)
}

// 1) Coordinator writes the goal-specific brief for each workline (structure stays the template's).
const coordinator = new CliLLMAdapter({ agent: values.coordinator as 'claude' | 'codex', effort: 'low', cwd: workDir('v3', 'coordinator') })
log(`coordinator (${values.coordinator}, effort low) writing briefs`)
let briefs: Record<string, string> = {}
let briefsFallback = false
try {
  const res = await coordinator.chat(
    [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: [
              `Goal: ${goal}`,
              '',
              'The project template fixes these worklines. For each, write a specific brief (3-6 sentences) for this goal.',
              ...template.worklines.map((w) => `- ${w.id} (${w.name}): ${w.brief}`),
              '',
              'Reply with JSON only: {"briefs": {"<workline id>": "<brief>"}}',
            ].join('\n'),
          },
        ],
      },
    ],
    { model: 'coordinator', systemPrompt: 'You are the project coordinator. You plan; you never do the work yourself. Output JSON only.' },
  )
  const raw = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
  briefs = (JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as { briefs: Record<string, string> }).briefs
  for (const w of template.worklines) if (!briefs[w.id]) throw new Error(`no brief for ${w.id}`)
} catch (err) {
  briefsFallback = true
  log(`coordinator briefs failed, using template briefs: ${(err as Error).message.slice(0, 200)}`)
}

// 2) Plan: one roster entry per workline, each a process backend running the workline runner.
for (const w of template.worklines) mkdirSync(path.join(projectDir, 'outputs', w.id), { recursive: true })
const roster: AgentConfig[] = template.worklines.map((w) => ({
  name: `${w.id}@${assign[w.id]}`,
  description: `${w.name} on ${assign[w.id]}`,
  backend: {
    kind: 'process',
    command: process.execPath,
    args: [
      '--import', TSX, RUNNER,
      '--agent', assign[w.id],
      '--line', w.id,
      '--template', TEMPLATE_DIR,
      '--deliverable', w.deliverable,
      '--judge', values.judge!,
      ...(values['worker-effort'] ? ['--effort', values['worker-effort']] : []),
    ],
    cwd: path.join(projectDir, 'outputs', w.id),
  },
}))
const plan = toPlan(template, goal, briefs, Object.fromEntries(template.worklines.map((w) => [w.id, `${w.id}@${assign[w.id]}`])), projectDir)
writeFileSync(path.join(projectDir, 'plan.json'), JSON.stringify(plan, null, 2))
log(`plan: ${plan.tasks.map((t) => `${t.id}${t.dependsOn ? `<-${t.dependsOn.join('+')}` : ''}@${assign[t.id]}`).join(', ')}`)

// 3) Run the frozen plan through OMA.
const oma = new OpenMultiAgent({
  defaultModel: 'external',
  maxConcurrency: 4,
  onProgress: (e) => {
    if (e.type === 'task_start' || e.type === 'task_complete' || e.type === 'task_skipped' || e.type === 'error') {
      log(`${e.type} ${e.task ?? ''} ${e.agent ?? ''}`)
    }
  },
})
const team = oma.createTeam('v3', { name: 'v3', agents: roster, sharedMemory: true })
const result = await oma.runFromPlan(team, plan)

// 4) Project acceptance from each workline's own record.
const lines = template.worklines.map((w) => {
  const dir = path.join(projectDir, 'outputs', w.id)
  const acc = existsSync(path.join(dir, '.oma', 'acceptance.json'))
    ? (JSON.parse(readFileSync(path.join(dir, '.oma', 'acceptance.json'), 'utf8')) as Record<string, unknown>)
    : null
  const stepsFile = path.join(dir, '.oma', 'steps.jsonl')
  const steps = existsSync(stepsFile) ? readFileSync(stepsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { t: number; kind: string; name?: string }) : []
  return {
    id: w.id,
    agent: assign[w.id],
    deliverable: path.join(dir, w.deliverable),
    exists: existsSync(path.join(dir, w.deliverable)),
    accepted: acc?.accepted === true,
    attempts: (acc?.attempts as unknown[] | undefined)?.length ?? 0,
    acceptance: acc,
    startedAt: steps[0]?.t,
    endedAt: steps.at(-1)?.t,
    stepCounts: steps.reduce<Record<string, number>>((m, s) => ((m[s.kind] = (m[s.kind] ?? 0) + 1), m), {}),
    tools: [...new Set(steps.filter((s) => s.kind === 'tool_start').map((s) => s.name))],
  }
})
const roots = lines.filter((l) => l.id !== 'memo')
const memo = lines.find((l) => l.id === 'memo')!
const parallel = roots.every((l) => l.startedAt) && Math.max(...roots.map((l) => l.startedAt!)) < Math.min(...roots.map((l) => l.endedAt!))
const dependencyRespected = memo.startedAt !== undefined && memo.startedAt > Math.max(...roots.map((l) => l.endedAt ?? Infinity))
const projectAccepted = lines.every((l) => l.exists && l.accepted)

// 5) Coordinator summary card.
let summary = ''
if (memo.exists) {
  try {
    const res = await coordinator.chat(
      [{ role: 'user', content: [{ type: 'text', text: `Goal: ${goal}\n\nWorkline results:\n${lines.map((l) => `- ${l.id}: ${l.accepted ? 'accepted' : 'not accepted'} (${l.attempts} attempt(s))`).join('\n')}\n\nMemo:\n${readFileSync(memo.deliverable, 'utf8').slice(0, 20_000)}\n\nWrite the result card for the person: the recommendation in one sentence, then three bullets of key evidence, then the deliverable list.` }] }],
      { model: 'coordinator', systemPrompt: `You are the project coordinator reporting back. ${template.coordinator?.notes ?? ''}` },
    )
    summary = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
    writeFileSync(path.join(projectDir, 'summary.md'), summary)
  } catch (err) {
    summary = `summary failed: ${(err as Error).message}`
  }
}

const pass = result.success && projectAccepted && parallel && dependencyRespected && !briefsFallback && summary.length > 100
log(`${verdict(pass)} success=${result.success} accepted=${projectAccepted} parallel=${parallel} dependency=${dependencyRespected} briefsFromCoordinator=${!briefsFallback}`)
for (const l of lines) log(`  ${l.id}@${l.agent}: exists=${l.exists} accepted=${l.accepted} attempts=${l.attempts} ${l.startedAt && l.endedAt ? `${((l.endedAt - l.startedAt) / 1000).toFixed(0)}s` : ''} tools=${l.tools.join(',')}`)
console.log(`\nproject: ${projectDir}`)
console.log(
  `evidence: ${writeResult(`v3-template-e2e${values.label ? `-${values.label}` : ''}-${stamp()}`, {
    pass,
    goal,
    assign,
    coordinator: values.coordinator,
    judge: values.judge,
    workerEffort: values['worker-effort'] ?? 'cli default',
    projectDir,
    totalMs: Date.now() - t0,
    briefsFallback,
    omaSuccess: result.success,
    parallel,
    dependencyRespected,
    projectAccepted,
    lines: lines.map(({ acceptance, ...l }) => ({ ...l, attemptsDetail: (acceptance?.attempts as unknown[]) ?? [] })),
    summary,
    coordinatorCalls: coordinator.calls,
    timeline,
  })}`,
)
