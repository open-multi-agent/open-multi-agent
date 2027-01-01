/**
 * @fileoverview Features of a `runTeam()` call that only the task queue honors.
 *
 * The single-agent path has no queue, so it saves no checkpoint, takes no run
 * lease, and calls none of the approval callbacks. A caller who configured one
 * of them must not lose it because of how the goal is worded.
 */

import type {
  CheckpointOptions,
  OrchestratorConfig,
  RunTeamOptions,
} from '../types.js'
import { resolveRunStoreConfig } from '../run/ledger.js'

/** The checkpoint options in effect, or `undefined` when checkpointing is off. */
export function enabledCheckpointOptions(
  config: boolean | CheckpointOptions | undefined,
): CheckpointOptions | undefined {
  if (config === undefined || config === false) return undefined
  const options = config === true ? {} : config
  return options.enabled === false ? undefined : options
}

/**
 * Why this run must use the task queue even when the built-in goal heuristic
 * says Single: one reason per feature, and none when the heuristic stands.
 *
 * `onToolCall` is not one of them: both paths call it, and without a checkpoint
 * neither can suspend.
 */
export function taskQueueReasons(
  config: Pick<
    OrchestratorConfig,
    'checkpoint' | 'runStore' | 'onPlanReady' | 'onTaskDispatch' | 'onApproval'
  >,
  options: Pick<RunTeamOptions, 'checkpoint' | 'runStore'> | undefined,
): readonly string[] {
  const reasons: string[] = []
  if (enabledCheckpointOptions(options?.checkpoint ?? config.checkpoint)) {
    reasons.push('Checkpointing is enabled, and only a run with a task queue can be saved and restored.')
  }
  if (resolveRunStoreConfig(options?.runStore, config.runStore)) {
    reasons.push('A run store is configured, and only a run with a task queue takes its lease.')
  }
  for (const gate of ['onPlanReady', 'onTaskDispatch', 'onApproval'] as const) {
    if (config[gate]) {
      reasons.push(`The ${gate} approval callback is configured, and only a run with a task queue calls it.`)
    }
  }
  return reasons
}
