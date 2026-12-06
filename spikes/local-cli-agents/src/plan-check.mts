/** Shared by the coordinator checks: the worker roster and PlanArtifact validation. */
import path from 'node:path'
import type { AgentConfig, PlanArtifact } from '../../../packages/core/src/types.js'
import { SPIKE_ROOT, workDir } from './report.mts'

const STUB = path.join(SPIKE_ROOT, 'src', 'stub-worker.mjs')

/** Roster: one worker per local CLI agent. The coordinator picks among these. */
export function roster(tag: string, stub: boolean): AgentConfig[] {
  const backend = (name: string) =>
    stub ? { backend: { kind: 'process' as const, command: process.execPath, args: [STUB], cwd: workDir(tag, 'stub', name) } } : {}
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
