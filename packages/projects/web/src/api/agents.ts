import { getJson, sendJson } from './http'

// Client for the agent routes in src/server.ts. The types mirror
// src/agents/status.ts and src/agents/registry.ts; the web build cannot import
// service modules, so keep them in step by hand.

export const AGENT_IDS = ['claude', 'codex', 'dsh'] as const
export type AgentId = (typeof AGENT_IDS)[number]

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value)
}

export type AgentState = 'ready' | 'not_installed' | 'not_runnable' | 'signed_out' | 'connection_failed'
export type LoginState = 'signed_in' | 'signed_out' | 'unknown'

/** What the person should do next. The UI words it; the service only names the action. */
export type NextStep =
  | { readonly action: 'install'; readonly url: string }
  | { readonly action: 'sign_in'; readonly command: string }
  | { readonly action: 'test_connection' }
  | { readonly action: 'retry' }

export interface ConnectionTestResult {
  readonly agent: AgentId
  readonly ok: boolean
  readonly outcome: 'ok' | 'not_installed' | 'signed_out' | 'timeout' | 'unexpected_reply' | 'failed'
  readonly latencyMs: number
  readonly reply: string | null
  readonly detail: string | null
  readonly testedAt: string
}

export interface AgentStatus {
  readonly id: AgentId
  /** Product name, the same in every language. */
  readonly name: string
  readonly state: AgentState
  readonly installed: boolean
  readonly executable: { readonly path: string } | null
  readonly version: string | null
  readonly login: { readonly state: LoginState; readonly method: 'cli' | 'api_key' | null }
  readonly connection: ConnectionTestResult | null
  readonly next: NextStep | null
  /** Redacted raw output, for a details view. */
  readonly detail: string | null
  readonly installUrl: string
  readonly loginCommand: string
  readonly experimental: boolean
  readonly checkedAt: string
}

export interface AgentsOverview {
  /** Every agent, in the order Claude Code, Codex, DeepSeek Harness. */
  readonly agents: readonly AgentStatus[]
  /** The agent new work uses: the preferred one when ready, else the first ready one, else null. */
  readonly defaultAgent: AgentId | null
  /** The agent the person picked, or null when the default is automatic. */
  readonly preferredAgent: AgentId | null
  readonly scannedAt: string
}

/** Product names for places that render before the first scan answers. */
export const AGENT_NAMES: Readonly<Record<AgentId, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  dsh: 'DeepSeek Harness',
}

/** The last scan, scanning first if none has run. */
export function listAgents(signal?: AbortSignal): Promise<AgentsOverview> {
  return getJson<AgentsOverview>('/api/agents', signal)
}

/** Detect every agent again. */
export function rescanAgents(signal?: AbortSignal): Promise<AgentsOverview> {
  return sendJson<AgentsOverview>('POST', '/api/agents/rescan', {}, signal)
}

/** Pick the default agent; null makes it automatic. */
export function setPreferredAgent(agent: AgentId | null): Promise<AgentsOverview> {
  return sendJson<AgentsOverview>('PUT', '/api/agents/default', { agent })
}

/** Ask one agent to reply "ok". Can take minutes. */
export function testAgentConnection(id: AgentId): Promise<{ readonly result: ConnectionTestResult; readonly agent: AgentStatus }> {
  return sendJson('POST', `/api/agents/${id}/test`, {})
}
