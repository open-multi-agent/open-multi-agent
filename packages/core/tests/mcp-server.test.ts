import { request } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Agent } from '../src/agent/agent.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { ToolRegistry, defineTool } from '../src/tool/framework.js'
import { createMCPServer, serveMCP } from '../src/mcp.js'
import type { MCPServeTarget, MCPServerHandle, CreateMCPServerOptions } from '../src/mcp.js'
import type {
  AgentConfig,
  AgentRunResult,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  TeamRunResult,
} from '../src/types.js'

// ---------------------------------------------------------------------------
// Mock LLM: each chat() call takes the next scripted response, falling back to
// echoing the last user text so tests can see what reached the model.
// ---------------------------------------------------------------------------

type Scripted = (messages: LLMMessage[], options: LLMChatOptions) => LLMResponse | Error

let script: Scripted[] = []

function lastUserText(messages: LLMMessage[]): string {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')
  return (lastUser?.content ?? [])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

function textResponse(text: string, options: LLMChatOptions): LLMResponse {
  return {
    id: 'resp',
    content: [{ type: 'text', text }],
    model: options.model ?? 'mock-model',
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 20 },
  }
}

vi.mock('../src/llm/adapter.js', () => ({
  createAdapter: async () => ({
    name: 'mock',
    async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
      const next = script.shift()
      const response = next ? next(messages, options) : textResponse(`echo: ${lastUserText(messages)}`, options)
      if (response instanceof Error) throw response
      return response
    },
    async *stream() {
      yield { type: 'done' as const, data: {} }
    },
  }),
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function agentConfig(name: string, extra: Partial<AgentConfig> = {}): AgentConfig {
  return { name, model: 'mock-model', provider: 'openai', ...extra }
}

function makeAgent(name: string, extra: Partial<AgentConfig> = {}): Agent {
  const registry = new ToolRegistry()
  return new Agent(agentConfig(name, extra), registry, new ToolExecutor(registry))
}

const clients: Client[] = []
const handles: MCPServerHandle[] = []

async function connect(
  targets: MCPServeTarget | readonly MCPServeTarget[],
  options?: CreateMCPServerOptions,
): Promise<Client> {
  const server = await createMCPServer(targets, options)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(clientTransport)
  clients.push(client)
  return client
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>
  return content.map((block) => block.text ?? '').join('\n')
}

function agentResult(output: string, success = true): AgentRunResult {
  return {
    success,
    output,
    messages: [],
    tokenUsage: { input_tokens: 1, output_tokens: 2 },
    toolCalls: [],
  }
}

/** Minimal orchestrator stand-in for asserting how team results are mapped. */
function fakeOrchestrator(result: Partial<TeamRunResult>): OpenMultiAgent {
  return {
    runTeam: vi.fn(async () => ({
      success: true,
      agentResults: new Map(),
      totalTokenUsage: { input_tokens: 0, output_tokens: 0 },
      ...result,
    })),
  } as unknown as OpenMultiAgent
}

beforeEach(() => {
  script = []
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
})

// ---------------------------------------------------------------------------
// Tool listing
// ---------------------------------------------------------------------------

describe('createMCPServer tool listing', () => {
  it('publishes agents with a prompt schema and teams with a goal schema', async () => {
    const oma = new OpenMultiAgent({ defaultModel: 'mock-model', defaultProvider: 'openai' })
    const team = oma.createTeam('research team', {
      name: 'research team',
      agents: [
        agentConfig('researcher', { description: 'Finds sources' }),
        agentConfig('writer'),
      ],
    })
    const client = await connect(
      [
        makeAgent('summarizer', { description: 'Summarizes text.' }),
        agentConfig('translator'),
        team,
      ],
      { orchestrator: oma },
    )

    const { tools } = await client.listTools()

    expect(tools.map((tool) => tool.name)).toEqual(['summarizer', 'translator', 'research_team'])
    const [summarizer, translator, researchTeam] = tools
    expect(summarizer!.description).toBe('Summarizes text.')
    expect(summarizer!.inputSchema).toMatchObject({
      type: 'object',
      properties: { prompt: { type: 'string' } },
      required: ['prompt'],
    })
    expect(translator!.description).toContain('"translator" agent')
    expect(researchTeam!.inputSchema).toMatchObject({
      type: 'object',
      properties: { goal: { type: 'string' } },
      required: ['goal'],
    })
    expect(researchTeam!.description).toContain('researcher (Finds sources), writer')
  })

  it('applies name, title, and description overrides from an explicit spec', async () => {
    const client = await connect({
      target: makeAgent('internal-name'),
      name: 'ask/support bot',
      title: 'Support bot',
      description: 'Answers support questions.',
    })

    const { tools } = await client.listTools()

    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({
      name: 'ask_support_bot',
      title: 'Support bot',
      description: 'Answers support questions.',
    })
  })

  it('reports the configured server name and version on initialize', async () => {
    const client = await connect(makeAgent('a'), { name: 'my-oma', version: '2.1.0' })
    expect(client.getServerVersion()).toMatchObject({ name: 'my-oma', version: '2.1.0' })
  })
})

describe('createMCPServer configuration errors', () => {
  it('requires an orchestrator for teams and agent configs', async () => {
    const oma = new OpenMultiAgent({ defaultModel: 'mock-model' })
    const team = oma.createTeam('t', { name: 't', agents: [agentConfig('a')] })

    await expect(createMCPServer(team)).rejects.toThrow(/Team "t" needs an orchestrator/)
    await expect(createMCPServer(agentConfig('cfg'))).rejects.toThrow(/Agent config "cfg" needs an orchestrator/)
  })

  it('rejects duplicate tool names and an empty target list', async () => {
    await expect(createMCPServer([makeAgent('same'), makeAgent('same')])).rejects.toThrow(
      /Duplicate MCP tool name "same"/,
    )
    await expect(createMCPServer([])).rejects.toThrow(/at least one agent or team/)
  })

  it('rejects values that are not an agent, config, or team', async () => {
    await expect(createMCPServer(42 as unknown as MCPServeTarget)).rejects.toThrow(TypeError)
  })
})

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

describe('createMCPServer tool calls', () => {
  it('runs an Agent instance in a fresh conversation and returns its output', async () => {
    const agent = makeAgent('helper')
    const client = await connect(agent)

    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'hello there' } })

    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toBe('echo: hello there')
    expect(result._meta).toEqual({
      'open-multi-agent/tokenUsage': { input_tokens: 10, output_tokens: 20 },
    })
    // agent.run() never writes the agent's persistent history.
    expect(agent.getHistory()).toEqual([])
  })

  it('runs an AgentConfig through orchestrator.runAgent()', async () => {
    const oma = new OpenMultiAgent({ defaultModel: 'mock-model', defaultProvider: 'openai' })
    const runAgent = vi.spyOn(oma, 'runAgent')
    const client = await connect(agentConfig('cfg-agent'), { orchestrator: oma })

    const result = await client.callTool({ name: 'cfg-agent', arguments: { prompt: 'via config' } })

    expect(textOf(result)).toBe('echo: via config')
    expect(runAgent).toHaveBeenCalledTimes(1)
    expect(runAgent.mock.calls[0]![1]).toBe('via config')
    expect(runAgent.mock.calls[0]![2]?.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('runs a Team through orchestrator.runTeam() and returns the answer', async () => {
    const oma = new OpenMultiAgent({ defaultModel: 'mock-model', defaultProvider: 'openai' })
    const runTeam = vi.spyOn(oma, 'runTeam')
    const team = oma.createTeam('solo', { name: 'solo', agents: [agentConfig('only-member')] })
    const client = await connect(team, { orchestrator: oma })

    const result = await client.callTool({ name: 'solo', arguments: { goal: 'Say hi' } })

    expect(result.isError).toBeUndefined()
    expect(runTeam).toHaveBeenCalledWith(team, 'Say hi', expect.objectContaining({ abortSignal: expect.any(AbortSignal) }))
    // A one-member team on a simple goal takes the single-agent path.
    expect(textOf(result)).toContain('Say hi')
  })

  it("returns the coordinator's synthesis for a decomposed team run", async () => {
    const oma = fakeOrchestrator({
      agentResults: new Map([
        ['coordinator:decompose', agentResult('[{"title":"t"}]')],
        ['researcher', agentResult('notes')],
        ['coordinator', agentResult('final synthesized answer')],
      ]),
      totalTokenUsage: { input_tokens: 5, output_tokens: 6 },
    })
    const team = new OpenMultiAgent().createTeam('t', { name: 't', agents: [agentConfig('researcher')] })
    const client = await connect(team, { orchestrator: oma })

    const result = await client.callTool({ name: 't', arguments: { goal: 'research' } })

    expect(textOf(result)).toBe('final synthesized answer')
    expect(result._meta).toEqual({ 'open-multi-agent/tokenUsage': { input_tokens: 5, output_tokens: 6 } })
  })

  it('joins per-agent outputs when a team run has no synthesis', async () => {
    const oma = fakeOrchestrator({
      agentResults: new Map([
        ['a', agentResult('alpha')],
        ['b', agentResult('beta')],
      ]),
    })
    const team = new OpenMultiAgent().createTeam('t', { name: 't', agents: [agentConfig('a'), agentConfig('b')] })
    const client = await connect(team, { orchestrator: oma })

    const result = await client.callTool({ name: 't', arguments: { goal: 'g' } })

    expect(textOf(result)).toBe('## a\n\nalpha\n\n## b\n\nbeta')
  })

  it('marks a failed team run as a tool error', async () => {
    const oma = fakeOrchestrator({
      success: false,
      agentResults: new Map(),
      errorInfo: { kind: 'provider', message: 'rate limited' },
    })
    const team = new OpenMultiAgent().createTeam('t', { name: 't', agents: [agentConfig('a')] })
    const client = await connect(team, { orchestrator: oma })

    const result = await client.callTool({ name: 't', arguments: { goal: 'g' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('rate limited')
  })

  it('turns a failing agent run into an isError result instead of a protocol error', async () => {
    script = [() => new Error('provider exploded')]
    const client = await connect(makeAgent('fragile'))

    const result = await client.callTool({ name: 'fragile', arguments: { prompt: 'go' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('provider exploded')
  })

  it('turns a thrown run into an isError result naming the tool', async () => {
    const throwing = {
      name: 'thrower',
      config: agentConfig('thrower'),
      prompt: async () => agentResult(''),
      run: async () => {
        throw new Error('backend unavailable')
      },
    } as unknown as Agent
    const client = await connect(throwing)

    const result = await client.callTool({ name: 'thrower', arguments: { prompt: 'go' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('agent "thrower" failed: backend unavailable')
  })

  it('returns structured output as structuredContent', async () => {
    script = [(_messages, options) => textResponse('{"answer": 42, "unit": "items"}', options)]
    const client = await connect(
      makeAgent('structured', { outputSchema: z.object({ answer: z.number(), unit: z.string() }) }),
    )

    const result = await client.callTool({ name: 'structured', arguments: { prompt: 'count' } })

    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual({ answer: 42, unit: 'items' })
  })

  it('rejects arguments that do not match the input schema', async () => {
    const run = vi.fn()
    const agent = { name: 'strict', config: agentConfig('strict'), prompt: vi.fn(), run } as unknown as Agent
    const client = await connect(agent)

    const missing = await client.callTool({ name: 'strict', arguments: {} })
    const empty = await client.callTool({ name: 'strict', arguments: { prompt: '' } })

    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toMatch(/Invalid arguments/)
    expect(empty.isError).toBe(true)
    expect(run).not.toHaveBeenCalled()
  })

  it('reports an unknown tool as an error', async () => {
    const client = await connect(makeAgent('known'))

    const result = await client.callTool({ name: 'unknown', arguments: { prompt: 'x' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/Tool unknown not found/)
  })
})

// ---------------------------------------------------------------------------
// Progress and cancellation
// ---------------------------------------------------------------------------

describe('createMCPServer progress and cancellation', () => {
  it('sends progress notifications for tool calls when the client asks for progress', async () => {
    const registry = new ToolRegistry()
    registry.register(defineTool({
      name: 'lookup',
      description: 'Look something up',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => ({ data: `found ${q}` }),
    }))
    const agent = new Agent(agentConfig('researcher', { tools: ['lookup'] }), registry, new ToolExecutor(registry))
    script = [
      (_messages, options) => ({
        id: 'r1',
        content: [{ type: 'tool_use', id: 'call-1', name: 'lookup', input: { q: 'mcp' } }],
        model: options.model ?? 'mock-model',
        stop_reason: 'tool_use',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      (_messages, options) => textResponse('done researching', options),
    ]
    const client = await connect(agent, { progressIntervalMs: 0 })
    const messages: string[] = []
    const progressValues: number[] = []

    const result = await client.callTool(
      { name: 'researcher', arguments: { prompt: 'look up mcp' } },
      undefined,
      {
        onprogress: (progress) => {
          progressValues.push(progress.progress)
          if (progress.message) messages.push(progress.message)
        },
      },
    )

    expect(textOf(result)).toBe('done researching')
    expect(messages).toEqual([
      'Started agent "researcher"',
      'Calling tool lookup',
      'Tool lookup finished',
    ])
    expect(progressValues).toEqual([1, 2, 3])
  })

  it('sends heartbeat progress while a long run is in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow = {
      name: 'slow',
      config: agentConfig('slow'),
      prompt: vi.fn(),
      run: async () => {
        await gate
        return agentResult('finally')
      },
    } as unknown as Agent
    const client = await connect(slow, { progressIntervalMs: 5 })
    const messages: string[] = []

    const pending = client.callTool({ name: 'slow', arguments: { prompt: 'wait' } }, undefined, {
      onprogress: (progress) => {
        if (progress.message) messages.push(progress.message)
      },
    })
    await vi.waitFor(() => expect(messages.some((m) => m.startsWith('Still running agent "slow"'))).toBe(true))
    release()

    expect(textOf(await pending)).toBe('finally')
  })

  it('sends no progress when the client did not ask for it', async () => {
    const client = await connect(makeAgent('quiet'), { progressIntervalMs: 1 })
    const notifications: unknown[] = []
    client.fallbackNotificationHandler = async (notification) => {
      notifications.push(notification)
    }

    await client.callTool({ name: 'quiet', arguments: { prompt: 'x' } })

    expect(notifications).toEqual([])
  })

  it('aborts the run when the client cancels the request', async () => {
    let runSignal: AbortSignal | undefined
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const blocking = {
      name: 'blocking',
      config: agentConfig('blocking'),
      prompt: vi.fn(),
      run: (_input: string, options: { abortSignal: AbortSignal }) => {
        runSignal = options.abortSignal
        markStarted()
        return new Promise((_, reject) => {
          options.abortSignal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      },
    } as unknown as Agent
    const client = await connect(blocking)
    const controller = new AbortController()

    const pending = client.callTool({ name: 'blocking', arguments: { prompt: 'x' } }, undefined, {
      signal: controller.signal,
    })
    await started
    controller.abort('user cancelled')

    await expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(runSignal?.aborted).toBe(true))
  })
})

// ---------------------------------------------------------------------------
// serveMCP over Streamable HTTP
// ---------------------------------------------------------------------------

describe('serveMCP over Streamable HTTP', () => {
  async function serveHttp(targets: MCPServeTarget | readonly MCPServeTarget[]): Promise<MCPServerHandle> {
    const handle = await serveMCP(targets, { transport: { type: 'http', port: 0 } })
    handles.push(handle)
    return handle
  }

  it('serves tools to a Streamable HTTP client', async () => {
    const handle = await serveHttp([makeAgent('alpha'), makeAgent('beta')])
    expect(handle.transport).toBe('http')
    expect(handle.tools).toEqual(['alpha', 'beta'])
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    const client = new Client({ name: 'http-client', version: '1.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url!)))
    clients.push(client)

    const { tools } = await client.listTools()
    const [first, second] = await Promise.all([
      client.callTool({ name: 'alpha', arguments: { prompt: 'one' } }),
      client.callTool({ name: 'beta', arguments: { prompt: 'two' } }),
    ])

    expect(tools.map((tool) => tool.name)).toEqual(['alpha', 'beta'])
    expect(textOf(first)).toBe('echo: one')
    expect(textOf(second)).toBe('echo: two')
  })

  it('rejects a foreign Host header, other methods, and other paths', async () => {
    const handle = await serveHttp(makeAgent('guarded'))
    const url = new URL(handle.url!)
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }

    // fetch() cannot override Host, so send the rebinding probe with node:http.
    const foreignHost = await new Promise<{ status: number }>((resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { host: 'evil.example:80', 'content-type': 'application/json' } },
        (res) => {
          res.resume()
          resolve({ status: res.statusCode ?? 0 })
        },
      )
      req.on('error', reject)
      req.end('{}')
    })
    const get = await fetch(url, { method: 'GET' })
    const otherPath = await fetch(new URL('/other', url), init)

    expect(foreignHost.status).toBe(403)
    expect(get.status).toBe(405)
    expect(get.headers.get('allow')).toBe('POST')
    expect(otherPath.status).toBe(404)
  })

  it('stops listening after close()', async () => {
    const handle = await serveHttp(makeAgent('closable'))
    await handle.close()
    await handle.close()

    await expect(fetch(handle.url!, { method: 'POST' })).rejects.toThrow()
  })
})
