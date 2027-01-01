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
import { Agent } from '../agent/agent.js'
import { createAdapter } from '../llm/adapter.js'
import { CALL_TRANSPORT, callTransport, honorsCallTransport, withCallTransport } from '../llm/call-transport.js'
import { normalizeEgressPolicy, rejectUnsupportedEgress } from '../llm/egress.js'
import { BUILT_IN_TOOLS } from '../tool/built-in/index.js'
import { ToolRegistry } from '../tool/framework.js'
import { resolveGrantedToolDefinitions } from '../tool/grants.js'
import type {
  AgentConfig,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMToolDef,
  StreamEvent,
  ToolDefinition,
} from '../types.js'
import { SessionToolExecutor, type ToolCalls } from './tool-calls.js'
import { REFUSED_AGENT_FIELDS, SessionError, type SessionAgent, type ToolContext } from './types.js'

/** An agent, or how to get the current one. */
export type AgentSource = SessionAgent | (() => SessionAgent)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTool = ToolDefinition<any, any>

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

export class LiveAgent {
  readonly connection = new Connection()
  #source: AgentSource
  #current: Built | undefined

  constructor(source: AgentSource, private readonly calls: ToolCalls) {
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
    const config = typeof this.#source === 'function' ? checkAgent(this.#source()) : this.#source
    const setup = digest([config.model, config.systemPrompt, shownTools(config)])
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

  #build(config: SessionAgent, setup: string, all: string): Built {
    const latest = (): SessionAgent => built.config
    const registry = register(config, (tool) => follow(tool, latest, this.calls))
    const { maxToolOutputChars, contextStrategy } = config
    const executor = new SessionToolExecutor(
      registry,
      maxToolOutputChars !== undefined ? { maxToolOutputChars } : {},
      this.calls,
      () => latest().credentials,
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
      onToolCall: (call) => latest().onToolCall?.(call) ?? { action: 'allow' },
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

/** The tools the model is shown, as it is shown them. */
function shownTools(config: SessionAgent): readonly LLMToolDef[] {
  const registry = register(config, (tool) => tool)
  const granted = new Set(resolveGrantedToolDefinitions(registry, {
    toolPreset: config.toolPreset,
    allowedTools: config.tools,
    disallowedTools: config.disallowedTools,
  }, { warnOnConflict: false }).map(({ name }) => name))
  return registry.toToolDefs().filter(({ name }) => granted.has(name))
}

/** The plain data of an agent that its setup does not cover. Functions in it leave no trace in a digest. */
function otherData(config: SessionAgent): unknown {
  const {
    // In the setup.
    model, systemPrompt,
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
  for (const tool of BUILT_IN_TOOLS) registry.register(as(tool))
  for (const tool of config.customTools ?? []) registry.register(as(tool as AnyTool), { runtimeAdded: true })
  return registry
}

/** A tool that is always the newest one of its name. */
function follow(tool: AnyTool, latest: () => SessionAgent, calls: ToolCalls): AnyTool {
  const { name } = tool
  const newest = (): AnyTool =>
    (latest().customTools?.find((candidate) => candidate.name === name) as AnyTool | undefined) ?? tool
  return {
    name,
    description: tool.description,
    llmInputSchema: tool.llmInputSchema,
    get inputSchema() { return newest().inputSchema },
    get outputSchema() { return newest().outputSchema },
    get maxOutputChars() { return newest().maxOutputChars },
    get consequential() { return newest().consequential },
    execute(input, context) {
      calls.started((context as ToolContext).callId)
      return newest().execute(input, context)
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
