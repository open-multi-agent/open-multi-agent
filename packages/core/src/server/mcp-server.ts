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

import { createServer } from 'node:http'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Agent } from '../agent/agent.js'
import type { OpenMultiAgent } from '../orchestrator/orchestrator.js'
import type { Team } from '../team/team.js'
import type {
  AgentConfig,
  AgentRunResult,
  TeamRunResult,
  TokenUsage,
} from '../types.js'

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
   * - an {@link Agent} instance: each call is `agent.run(prompt)`, a fresh
   *   conversation that never touches the agent's persistent history;
   * - an {@link AgentConfig}: each call is `orchestrator.runAgent(config, prompt)`;
   * - a {@link Team}: each call is `orchestrator.runTeam(team, goal)`.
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

/** Streamable HTTP transport settings for {@link serveMCP}. */
export interface MCPHttpTransportOptions {
  readonly type: 'http'
  /** TCP port. Default `3000`; `0` picks a free port (read it from {@link MCPServerHandle.url}). */
  readonly port?: number
  /** Interface to bind. Default `'127.0.0.1'`. */
  readonly host?: string
  /** URL path the MCP endpoint answers on. Default `'/mcp'`. */
  readonly path?: string
  /**
   * Hostnames accepted in the `Host` header (port ignored), a guard against DNS
   * rebinding. Defaults to `localhost`, `127.0.0.1` and `[::1]` when `host` is
   * a loopback address; with any other `host` and no list, every `Host` is
   * accepted, so put the endpoint behind your own proxy and authentication.
   */
  readonly allowedHosts?: readonly string[]
}

/** Options for {@link serveMCP}. */
export interface ServeMCPOptions extends CreateMCPServerOptions {
  /** `'stdio'` (default) or a Streamable HTTP endpoint. */
  readonly transport?: 'stdio' | MCPHttpTransportOptions
}

/** A running server returned by {@link serveMCP}. */
export interface MCPServerHandle {
  /** The `'stdio'` or `'http'` transport in use. */
  readonly transport: 'stdio' | 'http'
  /** Endpoint URL for the HTTP transport, e.g. `http://127.0.0.1:3000/mcp`. */
  readonly url?: string
  /** Names of the MCP tools the server publishes, in registration order. */
  readonly tools: readonly string[]
  /** Stop accepting requests and close open connections. Safe to call twice. */
  close(): Promise<void>
}

// ---------------------------------------------------------------------------
// SDK loading
// ---------------------------------------------------------------------------

interface MCPServerModules {
  McpServer: typeof McpServer
  StdioServerTransport: typeof StdioServerTransport
  StreamableHTTPServerTransport: typeof StreamableHTTPServerTransport
}

async function loadMCPServerModules(): Promise<MCPServerModules> {
  try {
    const [{ McpServer }, { StdioServerTransport }, { StreamableHTTPServerTransport }] =
      await Promise.all([
        import('@modelcontextprotocol/sdk/server/mcp.js'),
        import('@modelcontextprotocol/sdk/server/stdio.js'),
        import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
      ])
    return { McpServer, StdioServerTransport, StreamableHTTPServerTransport }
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

function failureText(output: string, errorInfoMessage: string | undefined, fallback: string): string {
  if (output.trim() !== '') return output
  return errorInfoMessage ?? fallback
}

function agentResultToMCP(result: AgentRunResult, agentName: string): ToolCallResult {
  if (!result.success) {
    return textResult(
      failureText(result.output, result.errorInfo?.message ?? errorMessageOf(result.error), `Agent "${agentName}" failed.`),
      true,
    )
  }
  const mcp = textResult(result.output, false)
  if (isPlainRecord(result.structured)) mcp.structuredContent = result.structured
  return mcp
}

function errorMessageOf(error: unknown): string | undefined {
  return error === undefined ? undefined : errorMessage(error)
}

const COORDINATOR_KEY = 'coordinator'
const COORDINATOR_DECOMPOSE_KEY = 'coordinator:decompose'

/**
 * The answer a caller would read from a team run: the coordinator's synthesis
 * when it ran, the single agent's output on the short-circuit path, and the
 * per-agent outputs otherwise.
 */
function teamOutput(result: TeamRunResult): string {
  const synthesis = result.agentResults.get(COORDINATOR_KEY)
  if (synthesis !== undefined && result.agentResults.has(COORDINATOR_DECOMPOSE_KEY)) {
    return synthesis.output
  }
  const workers = [...result.agentResults.entries()].filter(
    ([name]) => name !== COORDINATOR_KEY && name !== COORDINATOR_DECOMPOSE_KEY,
  )
  if (workers.length === 1) return workers[0]![1].output
  if (workers.length === 0) return synthesis?.output ?? ''
  return workers.map(([name, agentResult]) => `## ${name}\n\n${agentResult.output}`).join('\n\n')
}

function teamResultToMCP(result: TeamRunResult, teamName: string): ToolCallResult {
  const output = teamOutput(result)
  if (!result.success) {
    return textResult(failureText(output, result.errorInfo?.message, `Team "${teamName}" failed.`), true)
  }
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
  const progress = new ProgressReporter(extra, label, progressIntervalMs)
  const abortSignal = extra.signal
  try {
    switch (tool.kind) {
      case 'agent': {
        const result = await tool.agent.run(input, {
          abortSignal,
          onToolCall: (name) => progress.report(`Calling tool ${name}`),
          onToolResult: (name, toolResult) =>
            progress.report(`Tool ${name} ${toolResult.isError ? 'failed' : 'finished'}`),
        })
        return withUsage(agentResultToMCP(result, tool.agent.name), result.tokenUsage)
      }
      case 'agent-config': {
        const result = await orchestrator!.runAgent(tool.config, input, { abortSignal })
        return withUsage(agentResultToMCP(result, tool.config.name), result.tokenUsage)
      }
      case 'team': {
        const result = await orchestrator!.runTeam(tool.team, input, { abortSignal })
        return withUsage(teamResultToMCP(result, tool.team.name), result.totalTokenUsage)
      }
    }
  } catch (error) {
    // Surface run failures as tool errors so the calling model can react,
    // mirroring how connectMCPTools() treats a rejected callTool.
    return textResult(`${label} failed: ${errorMessage(error)}`, true)
  } finally {
    progress.stop()
  }
}

function withUsage(result: ToolCallResult, usage: TokenUsage | undefined): ToolCallResult {
  const meta = usageMeta(usage)
  return meta === undefined ? result : { ...result, _meta: meta }
}

// ---------------------------------------------------------------------------
// Server construction
// ---------------------------------------------------------------------------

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
): McpServer {
  const server = new modules.McpServer(
    { name: options.name ?? 'open-multi-agent', version: options.version ?? '0.0.0' },
    {
      capabilities: { tools: {} },
      ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    },
  )
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS

  for (const tool of tools) {
    const config = {
      ...(tool.meta.title !== undefined ? { title: tool.meta.title } : {}),
      description: tool.meta.description,
    }
    if (tool.kind === 'team') {
      server.registerTool(
        tool.meta.name,
        { ...config, inputSchema: teamInputShape },
        (args, extra) =>
          runTool(tool, args.goal, extra as unknown as CallExtra, options.orchestrator, progressIntervalMs),
      )
    } else {
      server.registerTool(
        tool.meta.name,
        { ...config, inputSchema: agentInputShape },
        (args, extra) =>
          runTool(tool, args.prompt, extra as unknown as CallExtra, options.orchestrator, progressIntervalMs),
      )
    }
  }
  return server
}

/**
 * Build an MCP server that exposes each target as one tool, without connecting
 * a transport. Use it to attach OMA to a transport you own (an Express route
 * with your own auth, an in-memory pair in tests, a custom stream); otherwise
 * prefer {@link serveMCP}.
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
): Promise<McpServer> {
  const tools = resolveTargets(targets, options.orchestrator !== undefined)
  const modules = await loadMCPServerModules()
  return buildServer(modules, tools, options)
}

/**
 * Serve agents and teams over MCP, so MCP clients can call them as tools.
 *
 * ```ts
 * import { serveMCP } from '@open-multi-agent/core/mcp'
 *
 * // stdio, for Claude Desktop, Cursor, and other clients that spawn the server:
 * await serveMCP(team, { orchestrator })
 *
 * // Streamable HTTP:
 * const server = await serveMCP([researcher, team], {
 *   orchestrator,
 *   transport: { type: 'http', port: 3000 },
 * })
 * console.error(`MCP endpoint: ${server.url}`)
 * ```
 *
 * With the stdio transport, stdout carries the protocol: log to stderr only.
 */
export async function serveMCP(
  targets: MCPServeTarget | readonly MCPServeTarget[],
  options: ServeMCPOptions = {},
): Promise<MCPServerHandle> {
  const tools = resolveTargets(targets, options.orchestrator !== undefined)
  const modules = await loadMCPServerModules()
  const toolNames = tools.map((tool) => tool.meta.name)
  const transport = options.transport ?? 'stdio'

  if (transport === 'stdio') {
    const server = buildServer(modules, tools, options)
    await server.connect(new modules.StdioServerTransport())
    let closed = false
    return {
      transport: 'stdio',
      tools: toolNames,
      async close() {
        if (closed) return
        closed = true
        await server.close()
      },
    }
  }

  if (transport.type !== 'http') {
    throw new TypeError(`Unsupported MCP transport: ${JSON.stringify(transport)}`)
  }
  return serveHttp(modules, tools, toolNames, options, transport)
}

// ---------------------------------------------------------------------------
// Streamable HTTP
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]']

function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.toLowerCase())
}

/** Hostname part of a `Host` header, without the port. */
function hostnameOf(hostHeader: string): string {
  const header = hostHeader.trim().toLowerCase()
  if (header.startsWith('[')) {
    const end = header.indexOf(']')
    return end === -1 ? header : header.slice(0, end + 1)
  }
  const colon = header.indexOf(':')
  return colon === -1 ? header : header.slice(0, colon)
}

function sendJsonRpcError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

async function serveHttp(
  modules: MCPServerModules,
  tools: readonly ResolvedTool[],
  toolNames: readonly string[],
  options: ServeMCPOptions,
  http: MCPHttpTransportOptions,
): Promise<MCPServerHandle> {
  const host = http.host ?? '127.0.0.1'
  const path = http.path ?? '/mcp'
  const allowedHosts = http.allowedHosts?.map((entry) => entry.toLowerCase())
    ?? (isLoopback(host) ? LOOPBACK_HOSTS : undefined)

  // Stateless mode: every POST gets its own server and transport, so no
  // session state lives in this process and concurrent clients never share a
  // transport. Progress notifications still stream back on the POST response.
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== path) {
      sendJsonRpcError(res, 404, 'Not found')
      return
    }
    if (allowedHosts !== undefined && !allowedHosts.includes(hostnameOf(req.headers.host ?? ''))) {
      sendJsonRpcError(res, 403, 'Host not allowed')
      return
    }
    if (req.method !== 'POST') {
      sendJsonRpcError(res, 405, 'Method not allowed', { allow: 'POST' })
      return
    }

    const server = buildServer(modules, tools, options)
    const transport = new modules.StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => {
      void transport.close().catch(() => {})
      void server.close().catch(() => {})
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  }

  const httpServer: HttpServer = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      sendJsonRpcError(res, 500, `Internal server error: ${errorMessage(error)}`)
    })
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(http.port ?? 3000, host, () => {
      httpServer.off('error', reject)
      resolve()
    })
  })

  const address = httpServer.address() as AddressInfo
  const urlHost = address.family === 'IPv6' ? `[${address.address}]` : address.address
  let closing: Promise<void> | undefined

  return {
    transport: 'http',
    url: `http://${urlHost}:${address.port}${path}`,
    tools: toolNames,
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()))
        httpServer.closeAllConnections()
      })
      return closing
    },
  }
}
