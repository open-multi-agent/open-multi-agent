/**
 * Reasoning effort for coordinator calls. The coordinator plans, routes, and
 * reviews; worklines do the work. So the coordinator runs one level below the
 * worklines, counted on each CLI's own ladder, and sets it per call without
 * touching the user's CLI configuration.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type CoordinatorCliAgent = 'claude' | 'codex'

/** Effort levels each CLI accepts, lowest first. */
export const EFFORT_LEVELS: Readonly<Record<CoordinatorCliAgent, readonly string[]>> = {
  // `claude -p --effort <level>`
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  // `codex exec -c model_reasoning_effort=<level>`
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
}

/**
 * The lowest level the coordinator uses. Codex `minimal` is skipped: `low` is
 * the lowest level verified to plan correctly while reading project materials.
 */
const FLOOR: Readonly<Record<CoordinatorCliAgent, string>> = { claude: 'low', codex: 'low' }

/** Level assumed when neither the caller nor the CLI configuration names one. */
const ASSUMED_DEFAULT: Readonly<Record<CoordinatorCliAgent, string>> = { claude: 'high', codex: 'medium' }

/** `model_reasoning_effort` from the user's Codex configuration, if set. */
export function codexConfiguredEffort(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = join(env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml')
  try {
    // Only a top-level key counts; a profile's value applies to that profile only.
    const topLevel = readFileSync(file, 'utf8').split(/^\s*\[/m)[0] ?? ''
    return /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(topLevel)?.[1]
  } catch {
    return undefined
  }
}

/**
 * The effort for a coordinator call: one level below `workerEffort` on the
 * agent's ladder, never below the floor. Without `workerEffort` it steps down
 * from the CLI's configured default (Codex `config.toml`) or, failing that,
 * from the level the CLI is assumed to default to. A level that is not on
 * this agent's ladder is ignored the same way.
 */
export function coordinatorEffort(
  agent: CoordinatorCliAgent,
  workerEffort?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const ladder = EFFORT_LEVELS[agent]
  const configured = agent === 'codex' ? codexConfiguredEffort(env) : undefined
  const candidates = [workerEffort, configured, ASSUMED_DEFAULT[agent]]
  // A level from another CLI's ladder (worklines on Claude at `max`, coordinator on Codex) is skipped.
  const index = candidates.map((level) => (level === undefined ? -1 : ladder.indexOf(level))).find((i) => i >= 0)!
  const floor = ladder.indexOf(FLOOR[agent])
  return ladder[Math.max(floor, index - 1)]!
}
