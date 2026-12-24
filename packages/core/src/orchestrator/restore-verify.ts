/**
 * @fileoverview Finds the `verify` config of a restored run's tasks.
 *
 * A checkpoint records that a task has to be verified and the plain settings.
 * It cannot store judges, `verdictSchema`, or `judgePrompt`, so the caller of
 * `restore()` supplies those again.
 */

import type {
  AgentConfig,
  CheckpointSnapshot,
  ConsensusVerifyOptions,
  RunTaskSpec,
} from '../types.js'
import { parseCoordinatorVerify, resolveVerify } from './coordinator.js'

/**
 * Map task IDs to the `verify` config that applies after a restore.
 *
 * A passed task with the same title supplies its own. Tasks the coordinator
 * planned never had one: they combine `verifyJudges` with the stored settings.
 *
 * @throws when an unfinished task has to be verified and its config is missing.
 *   Going on would pass off its result as verified.
 */
export function restoredVerifyOptions(
  snapshot: CheckpointSnapshot,
  specs: ReadonlyArray<RunTaskSpec> | undefined,
  verifyJudges: readonly AgentConfig[] | undefined,
): ReadonlyMap<string, ConsensusVerifyOptions> {
  // Titles do not have to be unique, so equal ones are matched in order.
  const specsByTitle = new Map<string, RunTaskSpec[]>()
  for (const spec of specs ?? []) {
    specsByTitle.set(spec.title, [...(specsByTitle.get(spec.title) ?? []), spec])
  }
  // A plan patch brings its own judges, also in a run the coordinator planned.
  const patched = new Set(
    snapshot.queue.version === 2
      ? snapshot.queue.planRevisions.flatMap((revision) => Object.values(revision.addedTasks))
      : [],
  )

  const found = new Map<string, ConsensusVerifyOptions>()
  const needsTask: string[] = []
  const needsJudges: string[] = []
  for (const task of snapshot.queue.tasks) {
    const usesJudges = snapshot.mode === 'runTeam' && !patched.has(task.id)
    const verify = specsByTitle.get(task.title)?.shift()?.verify
      ?? resolveVerify(parseCoordinatorVerify(task.verify), usesJudges ? verifyJudges : undefined)
    if (verify) {
      found.set(task.id, verify)
    } else if (
      task.verify !== undefined
      && (task.status === 'pending' || task.status === 'blocked' || task.status === 'in_progress')
    ) {
      (usesJudges ? needsJudges : needsTask).push(`"${task.title}"`)
    }
  }

  if (needsTask.length + needsJudges.length > 0) {
    throw Object.assign(
      new Error([
        'Cannot restore: unfinished tasks have to be verified, and a checkpoint does not store judges.',
        ...(needsTask.length > 0
          ? [`Pass ${needsTask.join(', ')} with the original verify config: restore(team, tasks, options).`]
          : []),
        ...(needsJudges.length > 0
          ? [`Pass the original verifyJudges in the options, for ${needsJudges.join(', ')}.`]
          : []),
      ].join(' ')),
      { code: 'VERIFY_CONFIG_MISSING' },
    )
  }
  return found
}
