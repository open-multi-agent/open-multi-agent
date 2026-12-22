import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Agent } from '../src/agent/agent.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { ToolRegistry, defineTool } from '../src/tool/framework.js'
import { createMCPServer } from '../src/mcp.js'
import type { MCPServeTarget, CreateMCPServerOptions } from '../src/mcp.js'
import { tsxCli } from './helpers/tsx-cli.js'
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

type Scripted = (
  messages: LLMMessage[],
  options: LLMChatOptions,
) => LLMResponse | Error | Promise<LLMResponse | Error>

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
      const response = next ? await next(messages, options) : textResponse(`echo: ${lastUserText(messages)}`, options)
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

/**
 * Text of a call the SDK refuses before any run starts. Older SDK releases
 * (1.18 among them) answer with a JSON-RPC error (-32602); current ones return
 * an isError result. Both are accepted so the suite runs across the peer range.
 */
async function refusedCallText(client: Client, params: Parameters<Client['callTool']>[0]): Promise<string> {
  try {
    const result = await client.callTool(params)
    expect(result.isError).toBe(true)
    return textOf(result)
  } catch (error) {
    expect(error).toMatchObject({ code: -32602 })
    return (error as Error).message
  }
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

/** Minimal orchestrator stand-in for asserting how run results are mapped. */
function fakeOrchestrator(result: Partial<TeamRunResult>, agentRun?: Partial<AgentRunResult>): OpenMultiAgent {
  return {
    runTeam: vi.fn(async () => ({
      success: true,
      agentResults: new Map(),
      totalTokenUsage: { input_tokens: 0, output_tokens: 0 },
      ...result,
    })),
    runAgent: vi.fn(async () => ({ ...agentResult(''), ...agentRun })),
  } as unknown as OpenMultiAgent
}

beforeEach(() => {
  script = []
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  vi.restoreAllMocks()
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

  it('refuses a team with shared memory', async () => {
    const oma = new OpenMultiAgent({ defaultModel: 'mock-model' })
    const team = oma.createTeam('mem', { name: 'mem', agents: [agentConfig('a')], sharedMemory: true })

    await expect(createMCPServer(team, { orchestrator: oma })).rejects.toThrow(
      /Team "mem" uses shared memory/,
    )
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
    expect(agent.getHistory()).toEqual([])
  })

  it('builds a fresh agent per call so no state carries over between callers', async () => {
    const agent = makeAgent('stateless')
    const seen: number[] = []
    const record: Scripted = (messages, options) => {
      seen.push(messages.length)
      return textResponse(`echo: ${lastUserText(messages)}`, options)
    }
    script = [record, record]
    const client = await connect(agent)

    await client.callTool({ name: 'stateless', arguments: { prompt: 'first caller' } })
    const second = await client.callTool({ name: 'stateless', arguments: { prompt: 'second caller' } })

    expect(textOf(second)).toBe('echo: second caller')
    expect(seen).toEqual([1, 1])
    // The served instance never runs: its messages and token totals stay empty.
    expect(agent.getState().messages).toEqual([])
    expect(agent.getState().tokenUsage).toEqual({ input_tokens: 0, output_tokens: 0 })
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

  it('marks a failed team run as a tool error with the status and reason', async () => {
    const oma = fakeOrchestrator({
      success: false,
      agentResults: new Map([['a', agentResult('half done', false)]]),
      status: { code: 'error' },
      errorInfo: { kind: 'provider', message: 'rate limited' },
    })
    const team = new OpenMultiAgent().createTeam('t', { name: 't', agents: [agentConfig('a')] })
    const client = await connect(team, { orchestrator: oma })

    const result = await client.callTool({ name: 't', arguments: { goal: 'g' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'Team "t" failed (status: error).\nReason: rate limited\n\nPartial output:\n\nhalf done',
    )
  })

  it('says a team run is paused for approval', async () => {
    const oma = fakeOrchestrator({
      success: false,
      agentResults: new Map(),
      status: { code: 'suspended', message: 'Waiting for plan approval' },
      pendingApprovals: [{} as never, {} as never],
    })
    const team = new OpenMultiAgent().createTeam('t', { name: 't', agents: [agentConfig('a')] })
    const client = await connect(team, { orchestrator: oma })

    const result = await client.callTool({ name: 't', arguments: { goal: 'g' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'Team "t" is paused and waiting for approval (status: suspended).\n' +
        'Reason: Waiting for plan approval\n' +
        '2 approval requests are pending. Record the decisions, then resume the run with OpenMultiAgent.restore().',
    )
  })

  it('says an agent run was cancelled and respects a non-ok status', async () => {
    const oma = fakeOrchestrator({}, { success: false, output: 'partial', status: { code: 'cancelled' } })
    const client = await connect(agentConfig('cfg'), { orchestrator: oma })

    const cancelled = await client.callTool({ name: 'cfg', arguments: { prompt: 'x' } })

    expect(cancelled.isError).toBe(true)
    expect(textOf(cancelled)).toBe('Agent "cfg" was cancelled (status: cancelled).\n\nPartial output:\n\npartial')

    const timedOut = fakeOrchestrator({}, { success: true, output: 'late', status: { code: 'timeout', message: 'LLM call timed out' } })
    const second = await connect(agentConfig('cfg'), { orchestrator: timedOut })
    const result = await second.callTool({ name: 'cfg', arguments: { prompt: 'x' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^Agent "cfg" timed out \(status: timeout\)\.\nReason: LLM call timed out/)
  })

  it('says why a consequential tool call stopped the run', async () => {
    const oma = fakeOrchestrator({}, { success: false, confirmationRequired: true, status: { code: 'rejected' } })
    const client = await connect(agentConfig('cfg'), { orchestrator: oma })

    const result = await client.callTool({ name: 'cfg', arguments: { prompt: 'x' } })

    expect(textOf(result)).toBe(
      'Agent "cfg" stopped because a consequential tool call needs approval and no approval gate is set (status: rejected).',
    )
  })

  it('turns a failing agent run into an isError result instead of a protocol error', async () => {
    script = [() => new Error('provider exploded')]
    const client = await connect(makeAgent('fragile'))

    const result = await client.callTool({ name: 'fragile', arguments: { prompt: 'go' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('Agent "fragile" failed (status: error).\nReason: provider exploded')
  })

  it.each([
    ['agent', () => makeAgent('t'), 'Agent'],
    ['agent config', () => agentConfig('t'), 'Agent'],
    ['team', () => new OpenMultiAgent().createTeam('t', { name: 't', agents: [agentConfig('solo')] }), 'Team'],
  ] as const)('redacts the provider error of a failed %s run', async (_kind, target, label) => {
    const secret = 'sk-ant-SECRET1234567890abcdef'
    script = Array.from({ length: 10 }, () => () => new Error(`401 bad key ${secret}`))
    const client = await connect(target(), { orchestrator: new OpenMultiAgent({ defaultModel: 'mock-model' }) })

    const result = await client.callTool({ name: 't', arguments: { prompt: 'Say hi', goal: 'Say hi' } })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(textOf(result)).toBe(`${label} "t" failed (status: error).\nReason: 401 bad key [redacted]`)
  })

  it('redacts secrets in partial output and in a thrown error', async () => {
    const secret = 'sk-ant-SECRET1234567890abcdef'
    const oma = fakeOrchestrator({}, { success: false, output: `got ${secret}`, status: { code: 'timeout' } })
    const partial = await connect(agentConfig('cfg'), { orchestrator: oma })
    expect(textOf(await partial.callTool({ name: 'cfg', arguments: { prompt: 'x' } }))).toBe(
      'Agent "cfg" timed out (status: timeout).\n\nPartial output:\n\ngot [redacted]',
    )

    vi.spyOn(Agent.prototype, 'run').mockRejectedValueOnce(new Error(`bad key ${secret}`))
    const thrower = await connect(makeAgent('thrower'))
    expect(textOf(await thrower.callTool({ name: 'thrower', arguments: { prompt: 'go' } }))).toBe(
      'Agent "thrower" failed (status: error).\nReason: bad key [redacted]',
    )
  })

  it('turns a thrown run into an isError result naming the tool', async () => {
    vi.spyOn(Agent.prototype, 'run').mockRejectedValueOnce(new Error('backend unavailable'))
    const client = await connect(makeAgent('thrower'))

    const result = await client.callTool({ name: 'thrower', arguments: { prompt: 'go' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('Agent "thrower" failed (status: error).\nReason: backend unavailable')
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
    const run = vi.spyOn(Agent.prototype, 'run')
    const client = await connect(makeAgent('strict'))

    const missing = await refusedCallText(client, { name: 'strict', arguments: {} })
    const empty = await refusedCallText(client, { name: 'strict', arguments: { prompt: '' } })

    expect(missing).toMatch(/Invalid arguments/)
    expect(empty).toMatch(/Invalid arguments/)
    expect(run).not.toHaveBeenCalled()
  })

  it('reports an unknown tool as an error', async () => {
    const client = await connect(makeAgent('known'))

    const text = await refusedCallText(client, { name: 'unknown', arguments: { prompt: 'x' } })

    expect(text).toMatch(/Tool unknown not found/)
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
    script = [async (_messages, options) => {
      await gate
      return textResponse('finally', options)
    }]
    const client = await connect(makeAgent('slow'), { progressIntervalMs: 5 })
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

  it.each(['cancels the request', 'disconnects'])('aborts the run when the client %s', async (how) => {
    let runSignal: AbortSignal | undefined
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    script = [(_messages, options) => {
      runSignal = options.abortSignal
      markStarted()
      return new Promise((_, reject) => {
        options.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }]
    const client = await connect(makeAgent('blocking'))
    const controller = new AbortController()

    const pending = client.callTool({ name: 'blocking', arguments: { prompt: 'x' } }, undefined, {
      signal: controller.signal,
    })
    const rejected = expect(pending).rejects.toThrow()
    await started
    if (how === 'disconnects') await client.close()
    else controller.abort('user cancelled')

    await rejected
    await vi.waitFor(() => expect(runSignal?.aborted).toBe(true))
  })
})

// ---------------------------------------------------------------------------
// serveMCP over stdio
// ---------------------------------------------------------------------------

describe('serveMCP over stdio', () => {
  const fixture = fileURLToPath(new URL('./fixtures/mcp-serve-stdio.ts', import.meta.url))

  it('serves the tools to a client that spawns the process', async () => {
    const client = new Client({ name: 'stdio-client', version: '1.0.0' })
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, fixture],
      stderr: 'pipe',
    }))
    clients.push(client)

    const { tools } = await client.listTools()

    expect(client.getServerVersion()?.name).toBe('stdio-fixture')
    expect(tools.map((tool) => tool.name)).toEqual(['helper', 'hang', 'crew'])
    expect(textOf(await client.callTool({ name: 'helper', arguments: { prompt: 'hi' } }))).toBe('helped')
  }, 20_000)

  it('aborts the run and exits when the client closes stdin', async () => {
    const child = spawn(process.execPath, [tsxCli, fixture], { stdio: 'pipe' })
    try {
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
      let stderr = ''
      const started = new Promise<void>((resolve) => {
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk)
          if (stderr.includes('run started')) resolve()
        })
      })
      const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      send({
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } },
      })
      send({ method: 'notifications/initialized' })
      send({ id: 2, method: 'tools/call', params: { name: 'hang', arguments: { prompt: 'go' } } })
      await started
      child.stdin.end()

      expect(await exited).toBe(0)
      expect(stderr).toContain('run aborted')
    } finally {
      child.kill('SIGKILL')
    }
  }, 20_000)
})
