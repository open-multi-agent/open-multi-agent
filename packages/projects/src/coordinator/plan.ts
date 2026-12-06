/**
 * Workline plans: validation, and saving the plan and each workline's brief
 * into the project folder.
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlanArtifact, PlanTaskArtifact } from '@open-multi-agent/core'
import { PLAN_FILE } from '../projects.js'
import { CoordinatorError } from './errors.js'

/** Folder in a project that holds the brief the coordinator wrote for each workline. */
export const BRIEFS_DIR = 'briefs'

/** A CLI agent a workline can run on, as the coordinator sees it. */
export interface WorklineAgent {
  /** Name used as the plan task `assignee`, for example `codex`. */
  readonly name: string
  /** One or two sentences on what this agent is good at. */
  readonly description: string
}

/** Same rule as `ProjectStore.ensureOutputDir`: the id names folders on every platform. */
const WORKLINE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i

function worklineIdProblem(id: string): string | undefined {
  if (!WORKLINE_ID.test(id) || id.endsWith('.') || WINDOWS_RESERVED_NAME.test(id)) {
    return `"${id}" cannot name a workline folder`
  }
  return undefined
}

/** Every reason the plan cannot run, empty when it can. */
export function planProblems(plan: PlanArtifact, assignees?: readonly string[]): string[] {
  const problems: string[] = []
  if (plan.version !== 1) problems.push(`plan version ${String(plan.version)} is not 1`)
  if (!Array.isArray(plan.tasks)) return [...problems, 'plan has no task list']
  const ids = new Set<string>()
  for (const task of plan.tasks) {
    const label = `task "${task.id}"`
    if (typeof task.id !== 'string' || task.id === '') {
      problems.push('a task has no id')
      continue
    }
    // Folder names compare case-insensitively on macOS and Windows.
    if ([...ids].some((id) => id.toLowerCase() === task.id.toLowerCase())) problems.push(`${label} appears twice`)
    ids.add(task.id)
    const idProblem = worklineIdProblem(task.id)
    if (idProblem) problems.push(idProblem)
    if (typeof task.title !== 'string' || !task.title.trim()) problems.push(`${label} has no title`)
    if (typeof task.description !== 'string' || !task.description.trim()) problems.push(`${label} has no brief`)
    if (assignees !== undefined) {
      if (!task.assignee) problems.push(`${label} has no agent`)
      else if (!assignees.includes(task.assignee)) problems.push(`${label} is assigned to unknown agent "${task.assignee}"`)
    }
  }
  for (const task of plan.tasks) {
    for (const dep of task.dependsOn ?? []) {
      if (dep === task.id) problems.push(`task "${task.id}" depends on itself`)
      else if (!ids.has(dep)) problems.push(`task "${task.id}" depends on unknown task "${dep}"`)
    }
  }
  if (problems.length === 0 && hasCycle(plan.tasks)) problems.push('task dependencies form a cycle')
  return problems
}

function hasCycle(tasks: readonly PlanTaskArtifact[]): boolean {
  const remaining = new Map(tasks.map((t) => [t.id, new Set(t.dependsOn ?? [])]))
  let progressed = true
  while (progressed && remaining.size > 0) {
    progressed = false
    for (const [id, deps] of remaining) {
      if ([...deps].every((dep) => !remaining.has(dep))) {
        remaining.delete(id)
        progressed = true
      }
    }
  }
  return remaining.size > 0
}

/**
 * Throw `CoordinatorError` (`plan_empty` or `plan_invalid`, with one detail per
 * problem) unless the plan can run on the given agents.
 */
export function assertRunnablePlan(plan: PlanArtifact, assignees?: readonly string[]): PlanArtifact {
  if (Array.isArray(plan.tasks) && plan.tasks.length === 0) {
    throw new CoordinatorError('plan_empty', 'The coordinator returned a plan with no worklines.')
  }
  const problems = planProblems(plan, assignees)
  if (problems.length > 0) {
    throw new CoordinatorError('plan_invalid', `The coordinator returned a plan that cannot run: ${problems[0]}.`, problems)
  }
  return plan
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, text)
  await rename(temp, path)
}

/**
 * Save the plan as `plan.json` and each task's full brief as
 * `briefs/<workline id>.md` in the project folder. The brief file is exactly
 * the text the workline agent receives, so the workline page can show it.
 */
export async function savePlanAndBriefs(projectDir: string, plan: PlanArtifact): Promise<void> {
  assertRunnablePlan(plan)
  await mkdir(join(projectDir, BRIEFS_DIR), { recursive: true })
  for (const task of plan.tasks) {
    await writeAtomic(join(projectDir, BRIEFS_DIR, `${task.id}.md`), `${task.description.trim()}\n`)
  }
  await writeAtomic(join(projectDir, PLAN_FILE), `${JSON.stringify(plan, null, 2)}\n`)
}
