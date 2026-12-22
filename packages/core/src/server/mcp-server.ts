/**
 * @fileoverview Expose OMA agents and teams as tools on an MCP server.
 *
 * The inverse of `connectMCPTools()`: instead of consuming another server's
 * tools, this module publishes an {@link Agent}, an {@link AgentConfig} or a
 * {@link Team} as an MCP tool so any MCP client (Claude Desktop, Cursor, an IDE,
 * another agent framework) can call it.
 *
 * `@modelcontextprotocol/sdk` is an optional peer dependency and is loaded with
 * a dynamic `import()` on first use.
 */

import { z } from 'zod/v3'
import { Agent } from '../agent/agent.js'
import { teamFinalOutput } from '../eval/team-output.js'
import type { OpenMultiAgent } from '../orchestrator/orchestrator.js'
import type { Team } from '../team/team.js'
import type { ToolExecutor } from '../tool/executor.js'
import type { ToolRegistry } from '../tool/framework.js'
import type {
  AgentConfig,
  AgentRunResult,
  RunOutcomeFields,
  RunStatusCode,
  TeamRunResult,
  TokenUsage,
} from '../types.js'
import { mergeAbortSignals } from '../utils/abort.js'
import { redactSensitiveText } from '../utils/redaction.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * One OMA runnable published as one MCP tool, with optional overrides for the
 * tool's name, title and description.
 */
export interface MCPServedTool {
  /**
   * What the tool runs:
   *
   * - an {@link Agent} instance: each call builds a fresh agent from its
   *   `config`, tool registry and tool executor, and runs the prompt on it, so
   *   no conversation or state carries over between calls;
   * - an {@link AgentConfig}: each call is `orchestrator.runAgent(config, prompt)`;
   * - a {@link Team}: each call is `orchestrator.runTeam(team, goal)`. A team
   *   with shared memory is refused, because one caller's results would reach
   *   the next caller.
   *
   * `AgentConfig` and `Team` targets need {@link CreateMCPServerOptions.orchestrator}.
   */
  readonly target: Agent | AgentConfig | Team
  /**
   * MCP tool name. Defaults to the agent or team name. Characters outside
   * `[A-Za-z0-9_.-]` are replaced with `_`.
   */
  readonly name?: string
  /** Human-readable tool title shown by MCP clients. */
  readonly title?: string
  /**
   * Tool description sent to the client's model. Defaults to the agent's
   * `description`, or to a generated summary of the team roster.
   */
  readonly description?: string
}

/**
 * Anything {@link createMCPServer} and {@link serveMCP} accept as one tool: an
 * {@link Agent}, an {@link AgentConfig}, a {@link Team}, or an explicit
 * {@link MCPServedTool} spec.
 */
export type MCPServeTarget = Agent | AgentConfig | Team | MCPServedTool

/** Options shared by {@link createMCPServer} and {@link serveMCP}. */
export interface CreateMCPServerOptions {
  /**
   * Orchestrator used to run {@link AgentConfig} and {@link Team} targets.
   * Required when any target is one of those; ignored for {@link Agent}
   * instances, which run on their own.
   */
  readonly orchestrator?: OpenMultiAgent
  /** Server name reported in the MCP `initialize` result. Default `'open-multi-agent'`. */
  readonly name?: string
  /** Server version reported in the MCP `initialize` result. Default `'0.0.0'`. */
  readonly version?: string
  /** Optional server-level instructions sent to the client on `initialize`. */
  readonly instructions?: string
  /**
   * Interval (ms) between heartbeat `notifications/progress` messages while a
   * call runs, sent only when the client asked for progress by passing a
   * `progressToken`. Clients that reset their request timeout on progress
   * (`resetTimeoutOnProgress`) can then wait on long team runs. Default
   * `10000`; `0` disables the heartbeat. Tool-call progress for {@link Agent}
   * targets is sent regardless of this setting.
   */
  readonly progressIntervalMs?: number
}

/** Options for {@link serveMCP}. */
export type ServeMCPOptions = CreateMCPServerOptions

/**
 * The transport side of an MCP connection, such as the SDK's
 * `StdioServerTransport`, `StreamableHTTPServerTransport` or one half of an
 * `InMemoryTransport` pair. Declared structurally so `@modelcontextprotocol/sdk`
 * types never appear in this package's declarations.
 */
export interface MCPServerTransport {
  start(): Promise<void>
  send(message: unknown, options?: unknown): Promise<void>
  close(): Promise<void>
}

/**
 * The MCP server returned by {@link createMCPServer}, with no transport
 * attached. At runtime it is the SDK's `McpServer`.
 */
export interface MCPServer {
  /** Attach a transport and start serving. One server takes one transport. */
  connect(transport: MCPServerTransport): Promise<void>
  /** Close the server and its transport. */
  close(): Promise<void>
}

/** A running stdio server returned by {@link serveMCP}. */
export interface MCPServerHandle {
  /** Names of the MCP tools the server publishes, in registration order. */
  readonly tools: readonly string[]
  /** Stop serving and close the transport. Safe to call twice. */
  close(): Promise<void>
}

// ---------------------------------------------------------------------------
// SDK loading
// ---------------------------------------------------------------------------

// Structural views of the SDK classes this module uses, so the SDK's types stay
// out of the emitted declarations (as in tool/mcp.ts).
type ToolHandler = (args: Record<string, string>, extra: unknown) => Promise<ToolCallResult>

interface McpServerLike extends MCPServer {
  /** The SDK's low-level server; it calls `onclose` when the connection ends. */
  readonly server: { onclose?: () => void }
  registerTool(
    name: string,
    config: { title?: string; description?: string; inputSchema: Record<string, z.ZodTypeAny> },
    handler: ToolHandler,
  ): unknown
}

type McpServerConstructor = new (
  info: { name: string; version: string },
  options: { capabilities: { tools: Record<string, never> }; instructions?: string },
) => McpServerLike

type StdioServerTransportConstructor = new () => MCPServerTransport

interface MCPServerModules {
  McpServer: McpServerConstructor
  StdioServerTransport: StdioServerTransportConstructor
}

async function loadMCPServerModules(): Promise<MCPServerModules> {
  try {
    const [{ McpServer }, { StdioServerTransport }] = await Promise.all([
      import('@modelcontextprotocol/sdk/server/mcp.js') as Promise<{ McpServer: unknown }>,
      import('@modelcontextprotocol/sdk/server/stdio.js') as Promise<{ StdioServerTransport: unknown }>,
    ])
    return {
      McpServer: McpServer as McpServerConstructor,
      StdioServerTransport: StdioServerTransport as StdioServerTransportConstructor,
    }
  } catch (error) {
    throw new Error(
      'Serving OMA over MCP requires the optional peer dependency ' +
        '"@modelcontextprotocol/sdk". Install it with `npm install @modelcontextprotocol/sdk`.',
      { cause: error },
    )
  }
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

const DEFAULT_PROGRESS_INTERVAL_MS = 10_000
const MCP_TOOL_NAME_MAX_LENGTH = 128

type ResolvedTool =
  | { readonly kind: 'agent'; readonly agent: Agent; readonly meta: ToolMeta }
  | { readonly kind: 'agent-config'; readonly config: AgentConfig; readonly meta: ToolMeta }
  | { readonly kind: 'team'; readonly team: Team; readonly meta: ToolMeta }

interface ToolMeta {
  readonly name: string
  readonly title?: string
  readonly description: string
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// Duck-typed rather than `instanceof`, so targets built against a second copy of
// the package (a nested install or a bundler duplicate) are still recognised.
function isTeam(value: unknown): value is Team {
  return isObject(value)
    && typeof value.getAgents === 'function'
    && typeof value.getTasks === 'function'
    && typeof value.name === 'string'
}

function isAgent(value: unknown): value is Agent {
  return isObject(value)
    && typeof value.run === 'function'
    && typeof value.prompt === 'function'
    && isObject(value.config)
}

function isServedTool(value: unknown): value is MCPServedTool {
  return isObject(value) && 'target' in value
}

function isAgentConfig(value: unknown): value is AgentConfig {
  return isObject(value) && typeof value.name === 'string'
}

/** MCP tool names are limited to `[A-Za-z0-9_.-]`, 1–128 characters. */
function toMCPToolName(raw: string): string {
  const name = raw.trim().replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, MCP_TOOL_NAME_MAX_LENGTH)
  if (name === '') {
    throw new Error(`Cannot derive an MCP tool name from ${JSON.stringify(raw)}; set an explicit name.`)
  }
  return name
}

function defaultAgentDescription(config: AgentConfig): string {
  const description = config.description?.trim()
  if (description) return description
  return `Run the "${config.name}" agent on a prompt and return its final answer.`
}

function defaultTeamDescription(team: Team): string {
  const roster = team.getAgents()
    .map((agent) => (agent.description ? `${agent.name} (${agent.description})` : agent.name))
    .join(', ')
  return (
    `Run the "${team.name}" team on a goal. A coordinator splits the goal into tasks, ` +
    `the team works through them, and the tool returns the synthesized final answer.` +
    (roster ? ` Team members: ${roster}.` : '')
  )
}

function resolveTarget(input: MCPServeTarget, hasOrchestrator: boolean): ResolvedTool {
  const spec: MCPServedTool = isServedTool(input) ? input : { target: input as Agent | AgentConfig | Team }
  const { target } = spec

  const meta = (fallbackName: string, fallbackDescription: string): ToolMeta => ({
    name: toMCPToolName(spec.name ?? fallbackName),
    ...(spec.title !== undefined ? { title: spec.title } : {}),
    description: spec.description ?? fallbackDescription,
  })

  if (isTeam(target)) {
    if (!hasOrchestrator) {
      throw new Error(
        `Team "${target.name}" needs an orchestrator to run: pass { orchestrator } to serveMCP()/createMCPServer().`,
      )
    }
    if (typeof target.getSharedMemory === 'function' && target.getSharedMemory() !== undefined) {
      throw new Error(
        `Team "${target.name}" uses shared memory, so one MCP caller's results would reach the next ` +
          `caller's run. Serve a team without sharedMemory or sharedMemoryStore.`,
      )
    }
    return { kind: 'team', team: target, meta: meta(target.name, defaultTeamDescription(target)) }
  }
  if (isAgent(target)) {
    return { kind: 'agent', agent: target, meta: meta(target.name, defaultAgentDescription(target.config)) }
  }
  if (isAgentConfig(target)) {
    if (!hasOrchestrator) {
      throw new Error(
        `Agent config "${target.name}" needs an orchestrator to run: pass { orchestrator } ` +
          `to serveMCP()/createMCPServer(), or serve an Agent instance instead.`,
      )
    }
    return { kind: 'agent-config', config: target, meta: meta(target.name, defaultAgentDescription(target)) }
  }
  throw new TypeError('serveMCP() target must be an Agent, an AgentConfig, a Team, or { target }.')
}

function resolveTargets(
  targets: MCPServeTarget | readonly MCPServeTarget[],
  hasOrchestrator: boolean,
): ResolvedTool[] {
  const list = Array.isArray(targets) ? targets : [targets as MCPServeTarget]
  if (list.length === 0) {
    throw new Error('serveMCP() needs at least one agent or team to expose.')
  }
  const resolved = list.map((target) => resolveTarget(target, hasOrchestrator))
  const seen = new Set<string>()
  for (const tool of resolved) {
    if (seen.has(tool.meta.name)) {
      throw new Error(
        `Duplicate MCP tool name "${tool.meta.name}". Give one of the targets an explicit name.`,
      )
    }
    seen.add(tool.meta.name)
  }
  return resolved
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

interface ToolCallResult {
  [key: string]: unknown
  content: Array<{ type: 'text'; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

/** The subset of the SDK's request-handler `extra` argument this module uses. */
interface CallExtra {
  readonly signal: AbortSignal
  readonly _meta?: { progressToken?: string | number }
  sendNotification(notification: {
    method: 'notifications/progress'
    params: { progressToken: string | number; progress: number; message?: string }
  }): Promise<void>
}

function textResult(text: string, isError: boolean): ToolCallResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !Array.isArray(value)
}

const STATUS_REASONS: Record<RunStatusCode, string> = {
  ok: 'failed',
  error: 'failed',
  cancelled: 'was cancelled',
  timeout: 'timed out',
  budget_exhausted: 'stopped because its token or cost budget ran out',
  rejected: 'was rejected',
  suspended: 'is paused and waiting for approval',
  skipped: 'was skipped',
}

/** Run outcome fields shared by agent and team results. */
type RunOutcome = Pick<RunOutcomeFields, 'status' | 'errorInfo' | 'confirmationRequired' | 'pendingApprovals'> & {
  readonly success: boolean
}

function isFailure(result: RunOutcome): boolean {
  return !result.success || (result.status !== undefined && result.status.code !== 'ok')
}

/**
 * Error text for a run that did not succeed. It leads with why the run stopped
 * (from `result.status`), so a caller can tell a cancelled or paused run from
 * a failure, then the detail message and any partial output.
 *
 * The caller may be another party, so secrets are redacted from all of it. A
 * failed run reports its raw error message as `output`; that repeats the reason
 * and is left out.
 */
function failureText(label: string, result: RunOutcome, output: string, thrown?: unknown): string {
  const code: RunStatusCode = result.status !== undefined && result.status.code !== 'ok'
    ? result.status.code
    : 'error'
  const reason = result.confirmationRequired
    ? 'stopped because a consequential tool call needs approval and no approval gate is set'
    : STATUS_REASONS[code]
  const lines = [`${label} ${reason} (status: ${code}).`]
  const detail = result.status?.message ?? result.errorInfo?.message ?? errorMessageOf(thrown)
  if (detail !== undefined && detail.trim() !== '') lines.push(`Reason: ${detail}`)
  const pending = result.pendingApprovals?.length ?? 0
  if (pending > 0) {
    lines.push(
      `${pending} approval request${pending === 1 ? ' is' : 's are'} pending. ` +
        'Record the decisions, then resume the run with OpenMultiAgent.restore().',
    )
  }
  const partial = redactSensitiveText(output).trim()
  const errors = [detail, result.errorInfo?.message, errorMessageOf(thrown)]
    .map((message) => redactSensitiveText(message ?? '').trim())
  if (partial !== '' && !errors.includes(partial)) lines.push('', 'Partial output:', '', output)
  return redactSensitiveText(lines.join('\n'))
}

function agentResultToMCP(result: AgentRunResult, label: string): ToolCallResult {
  if (isFailure(result)) {
    return textResult(failureText(label, result, result.output, result.error), true)
  }
  const mcp = textResult(result.output, false)
  if (isPlainRecord(result.structured)) mcp.structuredContent = result.structured
  return mcp
}

function errorMessageOf(error: unknown): string | undefined {
  return error === undefined ? undefined : errorMessage(error)
}

function teamResultToMCP(result: TeamRunResult, label: string): ToolCallResult {
  const output = teamFinalOutput(result)
  if (isFailure(result)) return textResult(failureText(label, result, output), true)
  return textResult(output, false)
}

function usageMeta(usage: TokenUsage | undefined): Record<string, unknown> | undefined {
  if (usage === undefined) return undefined
  return { 'open-multi-agent/tokenUsage': { ...usage } }
}

/**
 * Sends `notifications/progress` for one call when the client supplied a
 * progress token. Progress values increase monotonically as the spec requires;
 * no total is reported because an agent run has no known length.
 */
class ProgressReporter {
  private progress = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly startedAt = Date.now()

  constructor(
    private readonly extra: CallExtra,
    private readonly label: string,
    intervalMs: number,
  ) {
    if (this.token === undefined) return
    this.report(`Started ${label}`)
    if (intervalMs > 0) {
      this.timer = setInterval(() => {
        const seconds = Math.round((Date.now() - this.startedAt) / 1000)
        this.report(`Still running ${this.label} (${seconds}s elapsed)`)
      }, intervalMs)
      this.timer.unref?.()
    }
  }

  private get token(): string | number | undefined {
    return this.extra._meta?.progressToken
  }

  report(message: string): void {
    const progressToken = this.token
    if (progressToken === undefined || this.extra.signal.aborted) return
    this.progress += 1
    // Progress is advisory: a closed connection must never fail the run.
    this.extra
      .sendNotification({
        method: 'notifications/progress',
        params: { progressToken, progress: this.progress, message },
      })
      .catch(() => {})
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }
}

async function runTool(
  tool: ResolvedTool,
  input: string,
  extra: CallExtra,
  orchestrator: OpenMultiAgent | undefined,
  progressIntervalMs: number,
): Promise<ToolCallResult> {
  const label = tool.kind === 'team' ? `team "${tool.meta.name}"` : `agent "${tool.meta.name}"`
  const Label = tool.kind === 'team' ? `Team "${tool.meta.name}"` : `Agent "${tool.meta.name}"`
  const progress = new ProgressReporter(extra, label, progressIntervalMs)
  const abortSignal = extra.signal
  try {
    switch (tool.kind) {
      case 'agent': {
        const result = await freshAgent(tool.agent).run(input, {
          abortSignal,
          onToolCall: (name) => progress.report(`Calling tool ${name}`),
          onToolResult: (name, toolResult) =>
            progress.report(`Tool ${name} ${toolResult.isError ? 'failed' : 'finished'}`),
        })
        return withUsage(agentResultToMCP(result, Label), result.tokenUsage)
      }
      case 'agent-config': {
        const result = await orchestrator!.runAgent(tool.config, input, { abortSignal })
        return withUsage(agentResultToMCP(result, Label), result.tokenUsage)
      }
      case 'team': {
        const result = await orchestrator!.runTeam(tool.team, input, { abortSignal })
        return withUsage(teamResultToMCP(result, Label), result.totalTokenUsage)
      }
    }
  } catch (error) {
    // Surface run failures as tool errors so the calling model can react,
    // mirroring how connectMCPTools() treats a rejected callTool.
    const status = abortSignal.aborted ? { code: 'cancelled' as const } : undefined
    return textResult(failureText(Label, { success: false, ...(status ? { status } : {}) }, '', error), true)
  } finally {
    progress.stop()
  }
}

/**
 * A new {@link Agent} for one call, built from the served agent's config and
 * sharing its tool registry and executor, the same way `runAgent()` builds a
 * fresh agent from a config. The served instance itself never runs, so no
 * conversation, `state.messages` or token totals carry over between callers.
 */
function freshAgent(agent: Agent): Agent {
  const registry: ToolRegistry | undefined = agent['_toolRegistry']
  const executor: ToolExecutor | undefined = agent['_toolExecutor']
  if (registry === undefined || executor === undefined) {
    throw new TypeError(`Agent "${agent.name}" has no tool registry; serve an Agent instance or an AgentConfig.`)
  }
  return new Agent(agent.config, registry, executor)
}

function withUsage(result: ToolCallResult, usage: TokenUsage | undefined): ToolCallResult {
  const meta = usageMeta(usage)
  return meta === undefined ? result : { ...result, _meta: meta }
}

// ---------------------------------------------------------------------------
// Server construction
// ---------------------------------------------------------------------------

// Input shapes use the Zod 3 API from `zod/v3`, which both supported zod lines
// (3.25+ and 4.x) ship. Older SDK releases (1.18 among them) read only Zod 3
// schemas and current ones read both, so one shape works across the peer range.
const agentInputShape = {
  prompt: z.string().min(1).describe('The task or question for the agent.'),
}

const teamInputShape = {
  goal: z.string().min(1).describe('The high-level goal for the team to accomplish.'),
}

function buildServer(
  modules: MCPServerModules,
  tools: readonly ResolvedTool[],
  options: CreateMCPServerOptions,
): McpServerLike {
  const server = new modules.McpServer(
    { name: options.name ?? 'open-multi-agent', version: options.version ?? '0.0.0' },
    {
      capabilities: { tools: {} },
      ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    },
  )
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS

  // Current SDK releases abort in-flight requests when the connection closes;
  // older ones in the peer range (1.18 among them) do not, so do it here.
  const inFlight = new Set<AbortController>()
  server.server.onclose = () => {
    for (const controller of inFlight) controller.abort()
  }
  const call = async (tool: ResolvedTool, input: string, extra: CallExtra): Promise<ToolCallResult> => {
    const closed = new AbortController()
    const merged = mergeAbortSignals(extra.signal, closed.signal)
    inFlight.add(closed)
    try {
      return await runTool(tool, input, { ...extra, signal: merged.signal }, options.orchestrator, progressIntervalMs)
    } finally {
      inFlight.delete(closed)
      merged.dispose()
    }
  }

  for (const tool of tools) {
    const config = {
      ...(tool.meta.title !== undefined ? { title: tool.meta.title } : {}),
      description: tool.meta.description,
    }
    if (tool.kind === 'team') {
      server.registerTool(
        tool.meta.name,
        { ...config, inputSchema: teamInputShape },
        (args, extra) => call(tool, args.goal!, extra as CallExtra),
      )
    } else {
      server.registerTool(
        tool.meta.name,
        { ...config, inputSchema: agentInputShape },
        (args, extra) => call(tool, args.prompt!, extra as CallExtra),
      )
    }
  }
  return server
}

/**
 * Build an MCP server that exposes each target as one tool, without connecting
 * a transport. Use it to serve over a transport you own: Streamable HTTP
 * mounted behind your own authentication, a custom stream, or an in-memory
 * pair in tests. For stdio, prefer {@link serveMCP}.
 *
 * Agent tools take `{ prompt: string }` and team tools take `{ goal: string }`.
 * The result's text content is the agent's output or the team's final answer;
 * an agent's validated `structured` output, when it is a JSON object, is also
 * returned as `structuredContent`. A failed or thrown run becomes a result
 * with `isError: true`, and an MCP cancellation aborts the run.
 */
export async function createMCPServer(
  targets: MCPServeTarget | readonly MCPServeTarget[],
  options: CreateMCPServerOptions = {},
): Promise<MCPServer> {
  const tools = resolveTargets(targets, options.orchestrator !== undefined)
  const modules = await loadMCPServerModules()
  return buildServer(modules, tools, options)
}

/**
 * Serve agents and teams over MCP on stdio, so MCP clients that spawn the
 * process (Claude Desktop, Cursor, IDEs) can call them as tools.
 *
 * ```ts
 * import { serveMCP } from '@open-multi-agent/core/mcp'
 *
 * await serveMCP([team, editorConfig], { orchestrator })
 * ```
 *
 * stdout carries the protocol: log to stderr only. The server closes when the
 * client closes stdin, which also aborts the runs in flight. To serve over HTTP,
 * mount {@link createMCPServer} behind your own authentication.
 */
export async function serveMCP(
  targets: MCPServeTarget | readonly MCPServeTarget[],
  options: ServeMCPOptions = {},
): Promise<MCPServerHandle> {
  const tools = resolveTargets(targets, options.orchestrator !== undefined)
  const modules = await loadMCPServerModules()
  const server = buildServer(modules, tools, options)
  await server.connect(new modules.StdioServerTransport())
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    process.stdin.off('end', onStdinClosed)
    process.stdin.off('close', onStdinClosed)
    await server.close()
  }
  // The SDK transport does not watch for this, so without it a run would keep
  // calling the model after its client is gone.
  const onStdinClosed = (): void => {
    close().catch(() => {})
  }
  process.stdin.once('end', onStdinClosed)
  process.stdin.once('close', onStdinClosed)
  return { tools: tools.map((tool) => tool.meta.name), close }
}
