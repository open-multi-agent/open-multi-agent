/**
 * Connection test: ask the agent to reply "ok" through the same entry point a
 * workline uses, from a throwaway folder, and report what happened.
 *
 * - Claude Code: `claude -p --output-format json`, prompt on stdin.
 * - Codex: `codex exec --json` in a read-only sandbox, prompt on stdin.
 * - DeepSeek Harness: `dsh --profile acp`, one ACP session with one prompt.
 *   Permission requests are rejected; replying "ok" needs no tools.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isClaudeAuthFailureText } from '../third_party/open-design/auth.js'
import {
  isSmokeOkReply,
  parseClaudeResultFrame,
  redactSecrets,
  SMOKE_PROMPT,
  truncateSample,
} from '../third_party/open-design/connection-test.js'
import type { AgentId } from './catalog.js'
import { clip, secretValues } from './detect.js'
import type { AgentExecutable } from './discovery.js'
import { agentEnv, runProbe, stopProbeTree, type ProbeResult } from './probe.js'
import type { ConnectionOutcome, ConnectionTestResult } from './status.js'

export interface ConnectionTestOptions {
  /** Environment before cleaning. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /**
   * Defaults to 180 s. Codex starts every configured MCP server before it
   * answers (about 50 s with eight servers on the test machine) and retries a
   * rejected token for about 30 s before it gives up.
   */
  readonly timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 180_000
const ACP_EXIT_GRACE_MS = 3000

/** Matches what agents print when they are not signed in or have no key. */
const AUTH_FAILURE =
  /not logged in|please run \/login|run `?(?:claude|codex) (?:auth )?login|unauthori[sz]ed|\b401\b|invalid api key|invalid x-api-key|authentication[_ ](?:failed|error|required)|oauth token (?:has )?expired|token (?:is )?expired|missing (?:an? )?api key|no api key|api key (?:is )?not (?:set|configured)|credentials? (?:not found|missing)/i

interface Attempt {
  readonly probe: ProbeResult
  /** The agent's final text, when it produced one. */
  readonly reply: string | null
  /** Error text the protocol reported, separate from stderr. */
  readonly error: string | null
}

/** Run a connection test. Never rejects. */
export async function testAgentConnection(
  id: AgentId,
  executable: AgentExecutable | null,
  options: ConnectionTestOptions = {},
): Promise<ConnectionTestResult> {
  const testedAt = new Date().toISOString()
  if (executable === null) {
    return { agent: id, ok: false, outcome: 'not_installed', latencyMs: 0, reply: null, detail: null, executablePath: null, testedAt }
  }
  const env = agentEnv(executable, options.env ?? process.env)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const cwd = await mkdtemp(join(tmpdir(), 'oma-projects-connection-'))
  try {
    const attempt =
      id === 'claude'
        ? await runClaude(executable, env, cwd, timeoutMs)
        : id === 'codex'
          ? await runCodex(executable, env, cwd, timeoutMs)
          : await runAcp(executable, ['--profile', 'acp'], env, cwd, timeoutMs)
    return toResult(id, executable, attempt, env, testedAt)
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

/** Turn one attempt into a result. Exported for tests. */
export function toResult(
  id: AgentId,
  executable: Pick<AgentExecutable, 'path'>,
  attempt: Attempt,
  env: NodeJS.ProcessEnv,
  testedAt: string,
): ConnectionTestResult {
  const { probe, reply, error } = attempt
  const base = { agent: id, latencyMs: probe.durationMs, executablePath: executable.path, testedAt }
  const sample = reply === null ? null : truncateSample(reply)
  if (isSmokeOkReply(reply) && error === null) {
    return { ...base, ok: true, outcome: 'ok', reply: sample, detail: null }
  }
  // Raw stdout only helps when the protocol gave nothing better.
  const raw = [error, probe.stderr.trim(), reply === null && error === null ? probe.stdout.trim().slice(-2000) : ''].filter(Boolean).join('\n')
  const detail = raw ? clip(redactSecrets(raw, secretValues(env))) : null
  let outcome: ConnectionOutcome
  if (probe.spawnErrorCode === 'ENOENT' || probe.exitCode === 127 || probe.exitCode === 9009) outcome = 'not_installed'
  else if (AUTH_FAILURE.test(raw) || (id === 'claude' && isClaudeAuthFailureText(raw))) outcome = 'signed_out'
  else if (probe.timedOut) outcome = 'timeout'
  else if (reply !== null && error === null) outcome = 'unexpected_reply'
  else outcome = 'failed'
  return { ...base, ok: false, outcome, reply: sample, detail: detail ?? (probe.timedOut ? 'No answer before the time limit.' : null) }
}

async function runClaude(executable: AgentExecutable, env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number): Promise<Attempt> {
  const probe = await runProbe(executable, ['-p', '--output-format', 'json', '--no-session-persistence'], {
    env,
    cwd,
    timeoutMs,
    stdin: SMOKE_PROMPT,
  })
  const frame = parseClaudeResultFrame(probe.stdout)
  if (frame === null) return { probe, reply: null, error: null }
  return frame.isError ? { probe, reply: null, error: frame.resultText || `Claude Code reported ${frame.subtype ?? 'an error'}.` } : { probe, reply: frame.resultText, error: null }
}

async function runCodex(executable: AgentExecutable, env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number): Promise<Attempt> {
  const args = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-c', 'model_reasoning_effort="low"', '-']
  const probe = await runProbe(executable, args, { env, cwd, timeoutMs, stdin: SMOKE_PROMPT })
  let reply: string | null = null
  let completed = false
  const errors: string[] = []
  for (const line of probe.stdout.split(/\r?\n/)) {
    let event: { type?: string; item?: { type?: string; text?: string }; message?: string; error?: { message?: string } }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') reply = event.item.text ?? reply
    if (event.type === 'turn.completed') completed = true
    if (event.type === 'error' || event.type === 'turn.failed') errors.push(String(event.message ?? event.error?.message ?? line))
  }
  // Codex reports retries such as "Reconnecting... 1/5" as error events; a completed turn with a reply outranks them.
  const failed = errors.length > 0 && !(completed && reply !== null)
  return { probe, reply, error: failed ? errors.join('\n') : null }
}

type JsonRpcMessage = {
  id?: number | string
  method?: string
  params?: {
    update?: { sessionUpdate?: string; content?: { type?: string; text?: unknown } }
    options?: Array<{ optionId?: string; kind?: string }>
  }
  result?: { sessionId?: unknown; stopReason?: unknown }
  error?: { code?: number; message?: string; data?: unknown }
}

/**
 * Minimal ACP client for one prompt: initialize, session/new, session/prompt.
 * Kept here instead of reusing the workline driver so a status check never
 * depends on the run machinery.
 */
async function runAcp(
  executable: AgentExecutable,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
): Promise<Attempt> {
  let child: ChildProcessWithoutNullStreams | undefined
  let text = ''
  let error: string | null = null
  let finished = false
  let nextId = 1
  const pending = new Map<number, (message: JsonRpcMessage) => void>()
  const send = (message: object) => {
    if (child?.stdin?.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }
  const request = (method: string, params: object, then: (message: JsonRpcMessage) => void) => {
    const id = nextId++
    pending.set(id, then)
    send({ id, method, params })
  }
  const finish = (problem: string | null) => {
    if (finished) return
    finished = true
    error = problem
    // Closing stdin disconnects the client and the agent should exit; stop it if it does not.
    child?.stdin?.end()
    const started = child
    if (started) {
      setTimeout(() => {
        if (started.exitCode === null && started.signalCode === null) stopProbeTree(started)
      }, ACP_EXIT_GRACE_MS)
    }
  }
  const start = () =>
    request('initialize', { protocolVersion: 1, clientCapabilities: {} }, (init) => {
      if (init.error) return finish(rpcError(init.error))
      request('session/new', { cwd, mcpServers: [] }, (session) => {
        if (session.error) return finish(rpcError(session.error))
        const sessionId: unknown = session.result?.sessionId
        request('session/prompt', { sessionId, prompt: [{ type: 'text', text: SMOKE_PROMPT }] }, (done) => {
          if (done.error) return finish(rpcError(done.error))
          const stopReason: unknown = done.result?.stopReason
          finish(stopReason === 'end_turn' || stopReason === undefined ? null : `The agent stopped with "${String(stopReason)}".`)
        })
      })
    })
  const handle = (line: string) => {
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line) as JsonRpcMessage
    } catch {
      return
    }
    if (message.method === undefined && typeof message.id === 'number') {
      const handler = pending.get(message.id)
      pending.delete(message.id)
      handler?.(message)
      return
    }
    if (message.method === 'session/update') {
      const update = message.params?.update
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') text += String(update.content.text ?? '')
      return
    }
    if (message.method !== undefined && message.id !== undefined) {
      // Requests from the agent: reject permissions (the reply needs no tools), refuse anything else.
      if (message.method === 'session/request_permission') {
        const reject = message.params?.options?.find((o) => o.kind === 'reject_once') ?? message.params?.options?.find((o) => o.kind === 'reject_always')
        send({ id: message.id, result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } } })
      }
      else send({ id: message.id, error: { code: -32601, message: `${message.method} is not supported by the connection test.` } })
    }
  }
  const probe = await runProbe(executable, args, {
    env,
    cwd,
    timeoutMs,
    keepStdinOpen: true,
    onSpawn(started) {
      child = started
      start()
    },
    onStdoutLine: handle,
  })
  if (!finished && !probe.timedOut) error = 'The agent exited before it answered.'
  return { probe, reply: text || null, error }
}

function rpcError(error: NonNullable<JsonRpcMessage['error']>): string {
  return error.message ?? `ACP error ${error.code ?? ''}`.trim()
}
