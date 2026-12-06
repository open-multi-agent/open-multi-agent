/**
 * The status of one agent as the API and other modules see it, and how it is
 * put together from a detection pass and the last connection test.
 */
import { AGENTS, type AgentId } from './catalog.js'
import type { AgentExecutable } from './discovery.js'

export type LoginState = 'signed_in' | 'signed_out' | 'unknown'
/** `cli`: the agent's own login. `api_key`: a key in the environment. */
export type LoginMethod = 'cli' | 'api_key'

/**
 * One word for what the person sees:
 * - `ready`: installed, runs, and not known to be signed out.
 * - `not_installed`: no executable found.
 * - `not_runnable`: a file was found but cannot run (broken shim, missing executable bit).
 * - `signed_out`: the login check or a connection test says the agent is not signed in.
 * - `connection_failed`: the last connection test failed for another reason.
 */
export type AgentState = 'ready' | 'not_installed' | 'not_runnable' | 'signed_out' | 'connection_failed'

/** What the person should do next. The UI words it; the service only names the action and its target. */
export type NextStep =
  | { readonly action: 'install'; readonly url: string }
  | { readonly action: 'sign_in'; readonly command: string }
  /** Login state is unknown until a connection test runs (DeepSeek Harness). */
  | { readonly action: 'test_connection' }
  /** Retry the connection test; `detail` on the status says what went wrong. */
  | { readonly action: 'retry' }

export type ConnectionOutcome = 'ok' | 'not_installed' | 'signed_out' | 'timeout' | 'unexpected_reply' | 'failed'

export interface ConnectionTestResult {
  readonly agent: AgentId
  readonly ok: boolean
  readonly outcome: ConnectionOutcome
  readonly latencyMs: number
  /** The agent's reply, collapsed and cut to 120 characters. */
  readonly reply: string | null
  /** Redacted error text when the test failed. */
  readonly detail: string | null
  /** Executable the test ran, so a later rescan can tell whether the result still applies. */
  readonly executablePath: string | null
  readonly testedAt: string
}

/** What one detection pass learned, before any connection test. */
export interface AgentDetection {
  readonly id: AgentId
  readonly executable: AgentExecutable | null
  /** The override variable was set but did not name an executable file. */
  readonly ignoredOverride?: { readonly variable: string; readonly value: string }
  /** False when the file was found but could not be started. */
  readonly runnable: boolean
  readonly version: string | null
  readonly login: { readonly state: LoginState; readonly method: LoginMethod | null }
  /** Redacted probe output worth showing when something is wrong. */
  readonly detail: string | null
}

export interface AgentStatus {
  readonly id: AgentId
  readonly name: string
  readonly state: AgentState
  readonly installed: boolean
  readonly executable: AgentExecutable | null
  readonly ignoredOverride?: { readonly variable: string; readonly value: string }
  readonly version: string | null
  readonly login: { readonly state: LoginState; readonly method: LoginMethod | null }
  /** Last connection test against this executable, or null when none has run. */
  readonly connection: ConnectionTestResult | null
  readonly next: NextStep | null
  readonly detail: string | null
  /** Static facts from the catalog, so the UI needs no copy of the table. */
  readonly installUrl: string
  readonly loginCommand: string
  /** DeepSeek Harness support is experimental. */
  readonly experimental: boolean
  readonly checkedAt: string
}

/** Combine a detection with the last connection test into the status people see. */
export function composeStatus(detection: AgentDetection, connection: ConnectionTestResult | null, checkedAt: string): AgentStatus {
  const definition = AGENTS[detection.id]
  const base = {
    id: detection.id,
    name: definition.name,
    installed: detection.executable !== null && detection.runnable,
    executable: detection.executable,
    ...(detection.ignoredOverride ? { ignoredOverride: detection.ignoredOverride } : {}),
    version: detection.version,
    connection,
    installUrl: definition.installUrl,
    loginCommand: definition.loginCommand,
    experimental: definition.experimental,
    checkedAt,
  }
  const install: NextStep = { action: 'install', url: definition.installUrl }
  const signIn: NextStep = { action: 'sign_in', command: definition.loginCommand }

  if (detection.executable === null || connection?.outcome === 'not_installed') {
    return { ...base, state: 'not_installed', installed: false, login: detection.login, next: install, detail: detection.detail ?? connection?.detail ?? null }
  }
  if (!detection.runnable) {
    return { ...base, state: 'not_runnable', login: detection.login, next: install, detail: detection.detail }
  }
  // A passing connection test outranks a login check that only knows one kind of credential.
  if (detection.login.state === 'signed_out' && !connection?.ok) {
    return { ...base, state: 'signed_out', login: detection.login, next: signIn, detail: detection.detail }
  }
  if (connection && !connection.ok) {
    if (connection.outcome === 'signed_out') {
      return { ...base, state: 'signed_out', login: { state: 'signed_out', method: detection.login.method }, next: signIn, detail: connection.detail }
    }
    return { ...base, state: 'connection_failed', login: detection.login, next: { action: 'retry' }, detail: connection.detail }
  }
  // A connection test that got an answer proves the agent is signed in.
  const login = connection?.ok && detection.login.state !== 'signed_in' ? { state: 'signed_in' as const, method: detection.login.method } : detection.login
  const next: NextStep | null = login.state === 'unknown' ? { action: 'test_connection' } : null
  return { ...base, state: 'ready', login, next, detail: null }
}
