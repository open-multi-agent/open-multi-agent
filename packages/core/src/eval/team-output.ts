import type { TeamRunResult } from '../types.js'

const COORDINATOR_KEY = 'coordinator'
const COORDINATOR_DECOMPOSE_KEY = 'coordinator:decompose'

/**
 * Whether `agentResults.get('coordinator')` holds a synthesized answer rather
 * than the coordinator's task plan.
 *
 * A fresh run that synthesizes keeps the plan under `coordinator:decompose`.
 * When synthesis is skipped (plan-only, rejected, or budget-stopped runs) the
 * plan is reported under `coordinator` and the run does not succeed. A restored
 * run re-runs synthesis but has no plan to report, so a successful run with
 * `coordinator` alone carries the answer there.
 */
function coordinatorIsAnswer(result: TeamRunResult): boolean {
  if (result.agentResults.has(COORDINATOR_DECOMPOSE_KEY)) return true
  return result.planOnly !== true
    && result.success
    && result.status?.code !== 'rejected'
    && result.status?.code !== 'budget_exhausted'
}

/**
 * The final answer of a team run, as evaluation scores it.
 *
 * - Coordinator synthesis ran: the synthesized answer.
 * - One worker agent: that agent's output.
 * - Several worker agents: each non-empty output under a `## <agent>` heading.
 * - No worker agents (plan-only or a run that stopped at decomposition): the
 *   coordinator output.
 */
export function teamFinalOutput(result: TeamRunResult): string {
  const coordinator = result.agentResults.get(COORDINATOR_KEY)
  if (coordinator !== undefined && coordinatorIsAnswer(result)) return coordinator.output
  const workers = [...result.agentResults.entries()].filter(
    ([name]) => name !== COORDINATOR_KEY && name !== COORDINATOR_DECOMPOSE_KEY,
  )
  if (workers.length === 0) return coordinator?.output ?? ''
  if (workers.length === 1) return workers[0]![1].output
  return workers
    .filter(([, agentResult]) => agentResult.output.length > 0)
    .map(([name, agentResult]) => `## ${name}\n\n${agentResult.output}`)
    .join('\n\n')
}
