import { AGENT_IDS, type AgentId, type AgentsOverview, type AgentStatus } from '@/api/agents'

/** Each agent's last status, or null before the first scan answers. */
export type AgentStatuses = Readonly<Record<AgentId, AgentStatus | null>>

export const NO_STATUSES: AgentStatuses = { claude: null, codex: null, dsh: null }

export function statusesOf(overview: AgentsOverview): AgentStatuses {
  const byId = { ...NO_STATUSES } as Record<AgentId, AgentStatus | null>
  for (const status of overview.agents) byId[status.id] = status
  return byId
}

/** Agents that can run work now, in display order. */
export function usableAgents(statuses: AgentStatuses): AgentId[] {
  return AGENT_IDS.filter((id) => statuses[id]?.state === 'ready')
}

/**
 * Whether the app must show onboarding instead of the screen asked for: always
 * until the user has pressed "Get started" once, and afterwards whenever a scan
 * has answered and no agent is usable.
 */
export function needsOnboarding(onboarded: boolean, statuses: AgentStatuses): boolean {
  if (!onboarded) return true
  const scanned = AGENT_IDS.some((id) => statuses[id] !== null)
  return scanned && usableAgents(statuses).length === 0
}

/** The words for an agent's state, as a string-table key. */
export function stateKey(status: AgentStatus) {
  switch (status.state) {
    case 'ready':
      return 'agent.ready' as const
    case 'signed_out':
      return 'agent.signedOut' as const
    case 'not_installed':
      return 'agent.notInstalled' as const
    case 'not_runnable':
      return 'agent.notRunnable' as const
    case 'connection_failed':
      return 'agent.connectionFailed' as const
  }
}
