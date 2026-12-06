/**
 * One detection pass for one agent: find the executable, run its version
 * command, and check its login state. No model call is made here; that is the
 * connection test's job.
 */
import { hasProbeSatisfyingAuth, isClaudeAuthFailureText } from '../third_party/open-design/auth.js'
import { redactSecrets } from '../third_party/open-design/connection-test.js'
import { classifyVersionProbeFailure } from '../third_party/open-design/detection.js'
import { AGENTS, type AgentId } from './catalog.js'
import { findExecutable, type DiscoveryOptions } from './discovery.js'
import { agentEnv, parseVersion, runProbe, type ProbeResult } from './probe.js'
import type { AgentDetection, LoginMethod, LoginState } from './status.js'

export interface DetectOptions extends DiscoveryOptions {
  /** Timeout for each probe command. Defaults to 15 s: a cold `npx`-style shim can be slow. */
  readonly probeTimeoutMs?: number
}

const DEFAULT_PROBE_TIMEOUT_MS = 15_000
const DETAIL_MAX_CHARS = 400

/** Detect one agent. Never rejects. */
export async function detectAgent(id: AgentId, options: DetectOptions = {}): Promise<AgentDetection> {
  const baseEnv = options.env ?? process.env
  const { executable, ignoredOverride } = findExecutable(id, { ...options, env: baseEnv })
  const extra = ignoredOverride ? { ignoredOverride } : {}
  const notChecked = { state: 'unknown' as const, method: null }
  if (executable === null) {
    return { id, executable: null, ...extra, runnable: false, version: null, login: notChecked, detail: null }
  }
  // Probes run the way a workline will: see agentEnv.
  const env = agentEnv(executable, baseEnv, options)
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const definition = AGENTS[id]

  const versionProbe = await runProbe(executable, definition.versionArgs, { env, timeoutMs })
  if (versionProbe.spawnErrorCode !== undefined || (versionProbe.exitCode !== 0 && !versionProbe.timedOut)) {
    const outcome = classifyVersionProbeFailure({
      spawnErrorCode: versionProbe.spawnErrorCode,
      exitCode: versionProbe.exitCode,
      stderr: versionProbe.stderr,
    })
    // Any refusal to start counts, not just the codes the classifier names (EPERM, EINVAL, UNKNOWN on Windows).
    if (outcome.kind === 'not-invocable' || versionProbe.spawnErrorCode !== undefined) {
      return { id, executable, ...extra, runnable: false, version: null, login: notChecked, detail: probeDetail(versionProbe, env) }
    }
  }
  const version = versionProbe.exitCode === 0 ? parseVersion(versionProbe.stdout || versionProbe.stderr) : null

  const login = await checkLogin(id, executable, env, timeoutMs)
  return { id, executable, ...extra, runnable: true, version, login: { state: login.state, method: login.method }, detail: login.detail }
}

async function checkLogin(
  id: AgentId,
  executable: { path: string },
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ state: LoginState; method: LoginMethod | null; detail: string | null }> {
  if (hasProbeSatisfyingAuth(id, env)) return { state: 'signed_in', method: 'api_key', detail: null }
  const args = AGENTS[id].loginStatusArgs
  if (args === null) return { state: 'unknown', method: null, detail: null }
  const probe = await runProbe(executable, args, { env, timeoutMs })
  const state = readLoginState(id, probe)
  return { state, method: state === 'signed_in' ? 'cli' : null, detail: state === 'signed_in' ? null : probeDetail(probe, env) }
}

/** Read a login-status command's answer. Exported for tests. */
export function readLoginState(id: AgentId, probe: Pick<ProbeResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut' | 'spawnErrorCode'>): LoginState {
  if (probe.timedOut || probe.spawnErrorCode !== undefined) return 'unknown'
  const output = `${probe.stdout}\n${probe.stderr}`
  if (id === 'claude') {
    // `claude auth status` prints JSON and, depending on the version, may exit 0 even when signed out.
    if (isClaudeAuthFailureText(probe.stdout) || isClaudeAuthFailureText(output)) return 'signed_out'
    return probe.exitCode === 0 ? 'signed_in' : 'unknown'
  }
  // `codex login status`: "Logged in using ChatGPT" (exit 0) or "Not logged in" (exit 1).
  if (/not logged in|not signed in/i.test(output)) return 'signed_out'
  if (probe.exitCode === 0 && /logged in/i.test(output)) return 'signed_in'
  return 'unknown'
}

function probeDetail(probe: ProbeResult, env: NodeJS.ProcessEnv): string | null {
  const parts = [
    probe.spawnErrorCode ? `spawn failed: ${probe.spawnErrorCode}` : '',
    probe.timedOut ? 'timed out' : '',
    probe.stderr.trim(),
    probe.stdout.trim(),
  ].filter(Boolean)
  if (parts.length === 0) return probe.exitCode === null ? null : `exit code ${probe.exitCode}`
  return clip(redactSecrets(parts.join('\n'), secretValues(env)))
}

/** Values of variables that look like secrets, so redaction removes them verbatim. */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([key, value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key) && typeof value === 'string' && value.length >= 8)
    .map(([, value]) => value as string)
}

export function clip(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= DETAIL_MAX_CHARS ? trimmed : `${trimmed.slice(0, DETAIL_MAX_CHARS - 1)}…`
}
