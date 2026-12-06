/**
 * Check 1: the coordinator runs on a local CLI agent (Claude Code, Codex).
 *
 * For each variant: decompose a goal into an OMA PlanArtifact (runTeam planOnly
 * -> createPlanArtifact), validate it, then run the whole team with stub workers
 * and confirm the coordinator's synthesis uses the workers' output.
 *
 * Variants:
 *   claude-cli    hand-written CliLLMAdapter over `claude -p`
 *   codex-cli     hand-written CliLLMAdapter over `codex exec`
 *   claude-aisdk  community ai-sdk-provider-claude-code via OMA's AISdkAdapter
 *   codex-aisdk   community ai-sdk-provider-codex-cli via OMA's AISdkAdapter
 *
 * npx tsx src/v1-coordinator.mts [--variants claude-cli,codex-cli] [--effort low] [--skip-synthesis]
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { OpenMultiAgent } from '../../../packages/core/src/index.js'
import { AISdkAdapter } from '../../../packages/core/src/llm/ai-sdk.js'
import type { AgentConfig, LLMAdapter, PlanArtifact } from '../../../packages/core/src/types.js'
import { CliLLMAdapter } from './cli-llm-adapter.mts'
import { cleanAgentEnv } from './env.mts'
import { resolveBin } from './proc.mts'
import { GOAL } from './goal.mts'
import { SPIKE_ROOT, stamp, verdict, workDir, writeResult } from './report.mts'

const { values } = parseArgs({
  options: {
    variants: { type: 'string', default: 'claude-cli,codex-cli,claude-aisdk,codex-aisdk' },
    effort: { type: 'string', default: 'low' },
    'skip-synthesis': { type: 'boolean', default: false },
  },
})


// The spike installs its own @ai-sdk/provider copy; the model objects are structurally identical.
type AiSdkModel = ConstructorParameters<typeof AISdkAdapter>[0]

const STUB = path.join(SPIKE_ROOT, 'src', 'stub-worker.mjs')

/** Roster: one worker per local CLI agent. The coordinator picks among these. */
function roster(stub: boolean): AgentConfig[] {
  const backend = (name: string) =>
    stub ? { backend: { kind: 'process' as const, command: process.execPath, args: [STUB], cwd: workDir('v1', 'stub', name) } } : {}
  return [
    { name: 'claude-code', description: 'Claude Code CLI agent. Strong at research with web search, long-form writing, and code.', ...backend('claude-code') },
    { name: 'codex', description: 'Codex CLI agent. Strong at code, data analysis, spreadsheets, and shell work; has web search.', ...backend('codex') },
    { name: 'deepseek-harness', description: 'DeepSeek Harness agent. Cheaper; good at research and writing in Chinese and English.', ...backend('deepseek-harness') },
  ] as AgentConfig[]
}

export function validatePlan(plan: PlanArtifact, names: string[]): { errors: string[]; stats: Record<string, number> } {
  const errors: string[] = []
  if (plan.version !== 1) errors.push(`version ${plan.version}`)
  const ids = new Set<string>()
  for (const t of plan.tasks) {
    if (ids.has(t.id)) errors.push(`duplicate id ${t.id}`)
    ids.add(t.id)
    if (!t.title?.trim()) errors.push(`task ${t.id} has no title`)
    if (!t.description?.trim()) errors.push(`task ${t.id} has no description`)
    if (!t.assignee) errors.push(`task ${t.id} has no assignee`)
    else if (!names.includes(t.assignee)) errors.push(`task ${t.id} assignee ${t.assignee} not in roster`)
  }
  for (const t of plan.tasks) {
    for (const d of t.dependsOn ?? []) {
      if (!ids.has(d)) errors.push(`task ${t.id} depends on unknown ${d}`)
      if (d === t.id) errors.push(`task ${t.id} depends on itself`)
    }
  }
  // Cycle check (Kahn).
  const indeg = new Map(plan.tasks.map((t) => [t.id, (t.dependsOn ?? []).filter((d) => ids.has(d)).length]))
  const queue = [...indeg].filter(([, n]) => n === 0).map(([id]) => id)
  let seen = 0
  while (queue.length) {
    const id = queue.shift()!
    seen++
    for (const t of plan.tasks) {
      if ((t.dependsOn ?? []).includes(id)) {
        indeg.set(t.id, indeg.get(t.id)! - 1)
        if (indeg.get(t.id) === 0) queue.push(t.id)
      }
    }
  }
  if (seen !== plan.tasks.length) errors.push('dependency cycle')
  if (plan.tasks.length < 2) errors.push('fewer than 2 tasks: not a decomposition')
  const roots = plan.tasks.filter((t) => (t.dependsOn ?? []).length === 0).length
  return {
    errors,
    stats: {
      tasks: plan.tasks.length,
      parallelRoots: roots,
      withDependencies: plan.tasks.length - roots,
      distinctAssignees: new Set(plan.tasks.map((t) => t.assignee)).size,
    },
  }
}

function codexDefaultModel(): string {
  try {
    const toml = readFileSync(path.join(process.env.CODEX_HOME ?? path.join(homedir(), '.codex'), 'config.toml'), 'utf8')
    return /^model\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? 'gpt-5.5'
  } catch {
    return 'gpt-5.5'
  }
}

async function makeAdapter(variant: string, effort: string): Promise<{ adapter: LLMAdapter; calls?: () => unknown }> {
  const env = cleanAgentEnv().env as Record<string, string>
  switch (variant) {
    case 'claude-cli': {
      const a = new CliLLMAdapter({ agent: 'claude', effort, cwd: workDir('v1', 'coordinator-claude') })
      return { adapter: a, calls: () => a.calls }
    }
    case 'codex-cli': {
      const a = new CliLLMAdapter({ agent: 'codex', effort, cwd: workDir('v1', 'coordinator-codex') })
      return { adapter: a, calls: () => a.calls }
    }
    case 'claude-aisdk': {
      const { createClaudeCode } = await import('ai-sdk-provider-claude-code')
      const provider = createClaudeCode({
        defaultSettings: {
          pathToClaudeCodeExecutable: resolveBin('claude')?.path,
          effort: effort as 'low',
          tools: [],
          cwd: workDir('v1', 'coordinator-claude-aisdk'),
          env,
        },
      })
      return { adapter: new AISdkAdapter(provider('opus') as unknown as AiSdkModel) }
    }
    case 'codex-aisdk': {
      const { createCodexExec } = await import('ai-sdk-provider-codex-cli')
      const provider = createCodexExec({
        defaultSettings: {
          codexPath: resolveBin('codex')?.path,
          reasoningEffort: effort as 'low',
          sandboxMode: 'read-only',
          approvalMode: 'never',
          skipGitRepoCheck: true,
          cwd: workDir('v1', 'coordinator-codex-aisdk'),
          env,
        },
      })
      return { adapter: new AISdkAdapter(provider(codexDefaultModel()) as unknown as AiSdkModel) }
    }
  }
  throw new Error(`unknown variant ${variant}`)
}

interface VariantResult {
  variant: string
  plan?: { ok: boolean; durationMs: number; errors: string[]; stats?: Record<string, number>; artifact?: PlanArtifact; error?: string }
  synthesis?: { ok: boolean; durationMs: number; success?: boolean; length?: number; citedFigures?: string[]; startsWithJson?: boolean; output?: string; error?: string }
  cliCalls?: unknown
}

const FIGURES = ['18.4%', '11.2%', '9.7%', '70%', '5,000', '8,700', '2.64 million', '7.9%', '58%', 'Daikin', 'Viessmann', 'NIBE']

async function runVariant(variant: string, effort: string, skipSynthesis: boolean): Promise<VariantResult> {
  const out: VariantResult = { variant }
  const { adapter, calls } = await makeAdapter(variant, effort)
  const oma = new OpenMultiAgent({ defaultModel: `coordinator-on-${variant}` })
  const names = roster(true).map((a) => a.name)

  // 1) decompose only
  let t0 = Date.now()
  try {
    const team = oma.createTeam(`v1-plan-${variant}`, { name: `v1-plan-${variant}`, agents: roster(true) })
    const preview = await oma.runTeam(team, GOAL, { planOnly: true, coordinator: { adapter } })
    if (!preview.success) throw new Error(`planOnly run failed: ${JSON.stringify(preview.agentResults.get('coordinator:decompose')?.output ?? '').slice(0, 400)}`)
    const artifact = oma.createPlanArtifact(preview)
    const { errors, stats } = validatePlan(artifact, names)
    out.plan = { ok: errors.length === 0, durationMs: Date.now() - t0, errors, stats, artifact }
  } catch (err) {
    out.plan = { ok: false, durationMs: Date.now() - t0, errors: [], error: (err as Error).message }
  }

  // 2) full run with stub workers: decompose -> stub tasks -> synthesis
  if (!skipSynthesis && out.plan.ok) {
    t0 = Date.now()
    try {
      const team = oma.createTeam(`v1-run-${variant}`, { name: `v1-run-${variant}`, agents: roster(true), sharedMemory: true })
      const result = await oma.runTeam(team, GOAL, { mode: 'team', coordinator: { adapter } })
      const final = result.agentResults.get('coordinator')?.output ?? ''
      const cited = FIGURES.filter((f) => final.includes(f))
      out.synthesis = {
        ok: result.success && final.length > 200 && cited.length >= 3,
        durationMs: Date.now() - t0,
        success: result.success,
        length: final.length,
        citedFigures: cited,
        // Does the synthesis open with prose, or with a restated task array (the shared system prompt carries the JSON format)?
        startsWithJson: /^\s*[\[{]/.test(final),
        output: final,
      }
    } catch (err) {
      out.synthesis = { ok: false, durationMs: Date.now() - t0, error: (err as Error).message }
    }
  }
  out.cliCalls = calls?.()
  return out
}

const results: VariantResult[] = []
for (const v of values.variants!.split(',').map((s) => s.trim()).filter(Boolean)) {
  console.log(`\n=== ${v} (effort ${values.effort})`)
  const r = await runVariant(v, values.effort!, values['skip-synthesis']!)
  results.push(r)
  console.log(`plan: ${verdict(r.plan?.ok ?? false)} ${r.plan?.durationMs}ms ${JSON.stringify(r.plan?.stats ?? {})} ${r.plan?.error ?? r.plan?.errors.join('; ') ?? ''}`)
  if (r.plan?.artifact) {
    for (const t of r.plan.artifact.tasks) console.log(`  - [${t.assignee}] ${t.title}${t.dependsOn?.length ? `  <- ${t.dependsOn.join(', ')}` : ''}`)
  }
  if (r.synthesis) console.log(`synthesis: ${verdict(r.synthesis.ok)} ${r.synthesis.durationMs}ms cited=${JSON.stringify(r.synthesis.citedFigures ?? [])} ${r.synthesis.error ?? ''}`)
}
const file = writeResult(`v1-coordinator-${stamp()}`, { goal: GOAL, effort: values.effort, results })
console.log(`\nevidence: ${file}`)
