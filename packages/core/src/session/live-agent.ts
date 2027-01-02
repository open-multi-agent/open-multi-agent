/**
 * @fileoverview The agent of a session, looked up again before every model call.
 *
 * The program may hand out a new object each time. As long as the model would
 * not notice, the loop has to go on with the same `Agent`: thinking is signed for
 * the prompt and tools it was written under, and is given up when they change.
 * Everything else, such as the code behind a tool, a callback, or a key, is then
 * taken from the newest object.
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { Agent } from '../agent/agent.js'
import { createAdapter } from '../llm/adapter.js'
import { CALL_TRANSPORT, callTransport, honorsCallTransport, withCallTransport } from '../llm/call-transport.js'
import { normalizeEgressPolicy, rejectUnsupportedEgress } from '../llm/egress.js'
import { BUILT_IN_TOOLS } from '../tool/built-in/index.js'
import { ToolExecutor } from '../tool/executor.js'
import { ToolRegistry, zodToJsonSchema } from '../tool/framework.js'
import { resolveGrantedToolDefinitions } from '../tool/grants.js'
import { RunScopedShellExecutor } from '../tool/shell/lifecycle.js'
import type {
  AgentConfig,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMToolDef,
  StreamEvent,
  ToolDefinition,
  ToolResult,
} from '../types.js'
import { canBeRepeated } from './acts.js'
import type { AnyTool } from './asks.js'
import { SessionToolExecutor, type About, type ToolCalls } from './tool-calls.js'
import {
  REFUSED_AGENT_FIELDS, SessionError, type Decision, type LookedBack, type Plan, type SessionAgent, type ToolContext,
} from './types.js'

/** An agent, or how to get the current one. */
export type AgentSource = SessionAgent | (() => SessionAgent)

/** As the engine takes tools, which knows nothing of sessions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type EngineTool = ToolDefinition<any, any>

/** One agent as far as the model can tell. */
export interface CurrentAgent {
  readonly agent: Agent
  /** The newest object that describes it. */
  readonly config: SessionAgent
  /** Digest of what thinking is signed for: the model, the prompt, and the tools. */
  readonly setup: string
}

interface Built extends CurrentAgent {
  config: SessionAgent
  /** Digest of all there is to compare. */
  readonly all: string
}

/** The tools of an agent, for calls that do not come from its loop. They are whatever the program gives it by now. */
export abstract class Toolbox {
  /** The agent as the program describes it by now. */
  abstract newest(): SessionAgent

  /** The newest tool of this name, unless the agent may not use it. */
  tool(name: string): AnyTool | undefined {
    const config = this.newest()
    return granted(config, register(config, (tool) => tool)).find((tool) => tool.name === name)
  }

  /** Do what somebody agreed to. The tool is called by `via`. */
  carryOut(
    tool: AnyTool, plan: Plan, about: About, abortSignal: AbortSignal,
    via: (act: () => Promise<ToolResult<unknown>>) => Promise<ToolResult<unknown>> = (act) => act(),
  ): Promise<ToolResult<unknown>> {
    const doing = tool.carryOut ? inPlaceOf(tool, (given, context) => via(() => tool.carryOut!(given, context)))
      : inPlaceOf(tool, (given, context) => via(() => tool.execute(given, context)), tool.inputSchema)
    return this.#call(doing, plan, about, abortSignal)
  }

  /** What came of a call that a crash cut off, or that it is to be made again. Undefined when that cannot be told. */
  async becameOf(
    name: string, input: unknown, about: About, abortSignal: AbortSignal,
  ): Promise<ToolResult<unknown> | 'again' | undefined> {
    const tool = this.tool(name)
    if (tool === undefined) return undefined
    if (canBeRepeated(tool)) return 'again'
    const checked = tool.inputSchema.safeParse(input)
    const found = await this.lookBack(tool, checked.success ? checked.data : input, about, abortSignal)
    return found && (found.done ? found.result : 'again')
  }

  /** Ask a tool what became of a call. When it fails, it cannot tell. */
  async lookBack(tool: AnyTool, given: Plan, about: About, abortSignal: AbortSignal): Promise<LookedBack> {
    if (!tool.lookBack) return undefined
    let found: LookedBack
    const result = await this.#call(inPlaceOf(tool, async (_given, context) => {
      found = await tool.lookBack!(given, context)
      // To be checked and cut to size like any other.
      return found?.done ? found.result : { data: '' }
    }), given, about, abortSignal)
    if (found?.done === false) return { done: false }
    // A result that makes no sense says nothing either.
    return found?.done && !(result.isError && !found.result?.isError) ? { done: true, result } : undefined
  }

  /** Call a tool outside of the loop, but like the loop does. It never rejects, because an error is a result. */
  async #call(tool: AnyTool, input: Plan, about: About, abortSignal: AbortSignal): Promise<ToolResult<unknown>> {
    let shell: RunScopedShellExecutor | undefined
    try {
      const { name, model = '', systemPrompt, cwd, credentials, shellExecutor, maxToolOutputChars } = this.newest()
      if (shellExecutor) shell = new RunScopedShellExecutor(shellExecutor)
      const registry = new ToolRegistry()
      registry.register(tool as EngineTool)
      const context: ToolContext = {
        agent: { name, role: systemPrompt?.slice(0, 50) ?? 'assistant', model },
        cwd,
        ...(credentials !== undefined ? { credentials } : {}),
        ...(shell !== undefined ? { shellExecutor: shell } : {}),
        ...about,
        abortSignal,
      }
      return await new ToolExecutor(registry, maxToolOutputChars !== undefined ? { maxToolOutputChars } : {})
        .execute(tool.name, input, context)
    } catch (error) {
      return { data: error instanceof Error ? error.message : String(error), isError: true }
    } finally {
      // Whether or not it can be cleared away, what was done is done.
      await shell?.release().catch(() => {})
    }
  }
}

export class LiveAgent extends Toolbox {
  readonly connection = new Connection()
  #source: AgentSource
  #current: Built | undefined

  constructor(source: AgentSource, private readonly calls: ToolCalls) {
    super()
    this.#source = checkSource(source)
  }

  /** The one the last model call was made with, or nothing before the first. */
  get current(): CurrentAgent | undefined {
    return this.#current
  }

  replace(source: AgentSource): void {
    this.#source = checkSource(source)
  }

  /** The one to make the next model call with. */
  async next(): Promise<CurrentAgent> {
    const config = this.newest()
    const { outputSchema } = config
    const setup = digest([
      config.model, config.systemPrompt, shownTools(config), ...(outputSchema ? [zodToJsonSchema(outputSchema)] : []),
    ])
    const all = digest([setup, otherData(config)])

    let current = this.#current
    // A shell may hold a remote machine, so another one is never taken for the same.
    if (current?.all === all && current.config.shellExecutor === config.shellExecutor) {
      current.config = config
    } else {
      this.#current = current = this.#build(config, setup, all)
    }
    await this.connection.use(config)
    return current
  }

  /** As the program describes it by now. */
  newest(): SessionAgent {
    return typeof this.#source === 'function' ? checkAgent(this.#source()) : this.#source
  }

  #build(config: SessionAgent, setup: string, all: string): Built {
    const latest = (): SessionAgent => built.config
    const registry = register(config, (tool) => follow(tool, latest, this.calls))
    const { maxToolOutputChars, contextStrategy } = config
    const executor = new SessionToolExecutor(
      registry,
      maxToolOutputChars !== undefined ? { maxToolOutputChars } : {},
      this.calls,
      {
        credentials: () => latest().credentials,
        tool: (name) => newestOf(registry.get(name) as AnyTool, latest()),
        decide: (call) => {
          const { onToolCall } = latest()
          return onToolCall ? onToolCall(call) : byDefault(newestOf(registry.get(call.toolName) as AnyTool, latest()))
        },
      },
    )
    const agent = new Agent({
      ...config,
      adapter: this.connection,
      // Enforced by the connection, which makes the adapter.
      egressPolicy: undefined,
      // In the registry.
      customTools: undefined,
      // Counted by the session, since a round can take many runs of the loop.
      maxTurns: Infinity,
      // The executor asks it, because it knows which call it is.
      onToolCall: undefined,
      ...(contextStrategy?.type === 'custom' ? {
        contextStrategy: {
          type: 'custom',
          compress: (messages, tokens) =>
            (latest().contextStrategy as typeof contextStrategy).compress(messages, tokens),
        },
      } : {}),
    }, registry, executor)
    const built: Built = { agent, config, setup, all }
    return built
  }
}

/** When nobody decides about the calls of an agent: what may change something needs a person to agree. */
export function byDefault({ consequential }: Pick<AnyTool, 'consequential'>): Decision {
  // Not saying is not enough, because then it could be anything.
  return { action: consequential === false ? 'allow' : 'suspend' }
}

/** The tools the model is shown, as it is shown them. */
function shownTools(config: SessionAgent): readonly LLMToolDef[] {
  const registry = register(config, (tool) => tool)
  const names = new Set(granted(config, registry).map(({ name }) => name))
  return registry.toToolDefs().filter(({ name }) => names.has(name))
}

/** Those of the tools that the agent may use. */
function granted(config: SessionAgent, registry: ToolRegistry): readonly AnyTool[] {
  return resolveGrantedToolDefinitions(registry, {
    toolPreset: config.toolPreset,
    allowedTools: config.tools,
    disallowedTools: config.disallowedTools,
  }, { warnOnConflict: false }) as readonly EngineTool[] as readonly AnyTool[]
}

/** The plain data of an agent that its setup does not cover. Functions in it leave no trace in a digest. */
function otherData(config: SessionAgent): unknown {
  const {
    // In the setup.
    model, systemPrompt, outputSchema,
    // Taken from the newest object when they are needed.
    adapter, apiKey, egressPolicy, credentials, customTools, fetch, onToolCall, maxTurns, shellExecutor,
    ...data
  } = config
  return [data, adapter?.name]
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function register(config: SessionAgent, as: (tool: AnyTool) => AnyTool): ToolRegistry {
  const registry = new ToolRegistry()
  for (const tool of BUILT_IN_TOOLS) registry.register(as(tool as AnyTool) as EngineTool)
  for (const tool of config.customTools ?? []) registry.register(as(tool) as EngineTool, { runtimeAdded: true })
  return registry
}

function newestOf(tool: AnyTool, { customTools }: SessionAgent): AnyTool {
  return customTools?.find(({ name }) => name === tool.name) ?? tool
}

/** For the engine, the same tool, but it does something else, and with what it is given as it is. */
function inPlaceOf(
  { name, description, outputSchema, maxOutputChars }: AnyTool, execute: AnyTool['execute'], inputSchema: AnyTool['inputSchema'] = z.any(),
): AnyTool {
  return { name, description, inputSchema, outputSchema, maxOutputChars, execute }
}

/** A tool that is always the newest one of its name. */
function follow(tool: AnyTool, latest: () => SessionAgent, calls: ToolCalls): AnyTool {
  const { name } = tool
  const newest = (): AnyTool => newestOf(tool, latest())
  return {
    name,
    description: tool.description,
    llmInputSchema: tool.llmInputSchema,
    get inputSchema() { return newest().inputSchema },
    get outputSchema() { return newest().outputSchema },
    get maxOutputChars() { return newest().maxOutputChars },
    get consequential() { return newest().consequential },
    execute(input, context) {
      const use = newest()
      return calls.begin(context as ToolContext, !canBeRepeated(use), () => use.execute(input, context))
    },
  }
}

// ---------------------------------------------------------------------------
// The way to the provider
// ---------------------------------------------------------------------------

/**
 * The adapter of the newest object. It is made again when the address or the key
 * changes, which is nothing the model would notice.
 *
 * It passes as the adapter behind it, so the loop can still watch the network and
 * an egress policy is still enforced where the request leaves.
 */
export class Connection implements LLMAdapter {
  #adapter!: LLMAdapter
  #madeFor: string | undefined
  #fetch: typeof globalThis.fetch | undefined
  /** Whether the last call got as far as sending a request. True when that cannot be known. */
  sent = true

  async use(config: SessionAgent): Promise<void> {
    const egressPolicy = normalizeEgressPolicy(config.egressPolicy)
    if (config.adapter !== undefined) {
      rejectUnsupportedEgress(
        egressPolicy, config.adapter.name,
        'custom and AI SDK adapters do not expose an enforceable request transport or target contract to OMA.',
      )
      this.#adapter = config.adapter
      this.#madeFor = undefined
    } else {
      const { provider = 'anthropic', apiKey, baseURL, region } = config
      const madeFor = JSON.stringify([provider, apiKey, baseURL, region, egressPolicy])
      if (this.#madeFor !== madeFor) {
        this.#adapter = await createAdapter(provider, apiKey, baseURL, region, egressPolicy)
        this.#madeFor = madeFor
      }
    }
    if (config.fetch !== undefined && !honorsCallTransport(this.#adapter)) {
      throw new SessionError(
        'SESSION_AGENT_UNSUPPORTED',
        `Agent "${config.name}" replaces fetch, which the "${this.#adapter.name}" adapter does not allow. `
          + 'Only the Anthropic and OpenAI-compatible adapters do.',
      )
    }
    this.#fetch = config.fetch
  }

  get name(): string { return this.#adapter.name }
  get capabilities(): LLMAdapter['capabilities'] { return this.#adapter.capabilities }
  get [CALL_TRANSPORT](): boolean { return honorsCallTransport(this.#adapter) }

  chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    return this.#adapter.chat(messages, this.#watched(options))
  }

  stream(messages: LLMMessage[], options: LLMChatOptions): AsyncIterable<StreamEvent> {
    return this.#adapter.stream(messages, this.#watched(options))
  }

  #watched(options: LLMChatOptions): LLMChatOptions {
    this.sent = !honorsCallTransport(this.#adapter)
    const transport = callTransport(options)
    return withCallTransport(options, {
      ...transport,
      ...(this.#fetch !== undefined ? { fetch: this.#fetch } : {}),
      onActivity: () => {
        this.sent = true
        transport?.onActivity?.()
      },
    })
  }
}

// ---------------------------------------------------------------------------
// What a session can use
// ---------------------------------------------------------------------------

/** What a function returns can only be checked when it is asked. */
function checkSource(source: AgentSource): AgentSource {
  // Registering finds two tools of the same name.
  if (typeof source !== 'function') register(checkAgent(source), (tool) => tool)
  return source
}

function checkAgent(config: SessionAgent): SessionAgent {
  const given = config as AgentConfig
  for (const [field, why] of Object.entries(REFUSED_AGENT_FIELDS)) {
    if (given[field as keyof AgentConfig] !== undefined) {
      throw new SessionError('SESSION_AGENT_UNSUPPORTED', `Agent "${config.name}" sets ${field}, but ${why}.`)
    }
  }
  if (config.model === undefined) {
    throw new SessionError('SESSION_AGENT_UNSUPPORTED', `Agent "${config.name}" has no model.`)
  }
  return config
}
