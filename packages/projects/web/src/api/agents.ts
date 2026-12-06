import { getJson, sendJson } from './http'

// The agent routes come from the service's agent layer. Their shapes here are
// what the onboarding and settings screens read; keep them in step with the
// service's types.

export const AGENT_IDS = ['claude', 'codex', 'dsh'] as const
export type AgentId = (typeof AGENT_IDS)[number]

/** Product names, the same in every language. */
export const AGENT_NAMES: Readonly<Record<AgentId, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  dsh: 'DeepSeek Harness',
}

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value)
}

/** Where one agent stands on this computer. */
export interface AgentStatus {
  readonly id: AgentId
  /** `ready`: installed and signed in. `signedOut`: installed, needs `loginCommand`. `notInstalled`: see `installUrl`. */
  readonly state: 'ready' | 'signedOut' | 'notInstalled'
  readonly version: string | null
  /** Absolute path of the executable, when installed. */
  readonly path: string | null
  /** The command the user runs in a terminal to sign in, when signed out. */
  readonly loginCommand: string | null
  /** The agent's official install page. */
  readonly installUrl: string
  /** Shown as "experimental" next to the agent. */
  readonly experimental: boolean
}

export interface AppPreferences {
  /** The agent new worklines and the coordinator use unless a project says otherwise. */
  readonly defaultAgent: AgentId | null
}

/** Detect one agent. `fresh` skips the service's cached result. */
export function detectAgent(id: AgentId, options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<AgentStatus> {
  const query = options.fresh ? '?fresh=1' : ''
  return getJson<AgentStatus>(`/api/agents/${id}${query}`, options.signal)
}

export function getPreferences(signal?: AbortSignal): Promise<AppPreferences> {
  return getJson<AppPreferences>('/api/preferences', signal)
}

export function updatePreferences(change: Partial<AppPreferences>): Promise<AppPreferences> {
  return sendJson<AppPreferences>('PATCH', '/api/preferences', change)
}
