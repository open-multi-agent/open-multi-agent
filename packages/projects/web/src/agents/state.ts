import { AGENT_IDS, type AgentId, type AgentStatus } from '@/api/agents'

/** What the UI knows about one agent. `previous` keeps the last result on screen during a quiet re-check. */
export type AgentRow =
  | { readonly phase: 'checking'; readonly previous: AgentStatus | null }
  | { readonly phase: 'done'; readonly status: AgentStatus }
  | { readonly phase: 'failed' }

export type AgentRows = Readonly<Record<AgentId, AgentRow>>

export const INITIAL_ROWS: AgentRows = { claude: { phase: 'checking', previous: null }, codex: { phase: 'checking', previous: null }, dsh: { phase: 'checking', previous: null } }

/** The status to show: the finished result, or during a quiet re-check the one before it. */
export function shownStatus(row: AgentRow): AgentStatus | null {
  if (row.phase === 'done') return row.status
  if (row.phase === 'checking') return row.previous
  return null
}

/** Agents that can run work now, in display order. */
export function usableAgents(rows: AgentRows): AgentId[] {
  return AGENT_IDS.filter((id) => shownStatus(rows[id])?.state === 'ready')
}

/** True once every agent has an answer (a result or a failure), with nothing still checking for the first time. */
export function allSettled(rows: AgentRows): boolean {
  return AGENT_IDS.every((id) => shownStatus(rows[id]) !== null || rows[id].phase === 'failed')
}

/**
 * Whether the app must show onboarding instead of the screen asked for: always
 * until the user has pressed "Get started" once, and afterwards whenever
 * detection has finished and no agent is usable.
 */
export function needsOnboarding(onboarded: boolean, rows: AgentRows): boolean {
  if (!onboarded) return true
  return allSettled(rows) && usableAgents(rows).length === 0
}

/** The default agent if it is usable, otherwise the first usable one. */
export function effectiveDefault(preferred: AgentId | null, rows: AgentRows): AgentId | null {
  const usable = usableAgents(rows)
  if (preferred !== null && usable.includes(preferred)) return preferred
  return usable[0] ?? null
}
