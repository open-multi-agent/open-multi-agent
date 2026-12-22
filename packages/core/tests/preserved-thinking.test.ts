/**
 * Claude 5.5 and later tie each thinking block to the exact conversation that
 * preceded it. `PrefixCheckingApi` stands in for the provider behind the real
 * adapters: it signs every thinking block with the prefix it was produced
 * after and answers 400 when a request replays one after a different prefix,
 * so these tests fail for the reason production requests would.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const send = vi.hoisted(() => ({
  anthropic: (_body: unknown): unknown => { throw new Error('unset') },
  bedrock: (_input: unknown): unknown => { throw new Error('unset') },
}))

vi.mock('@anthropic-ai/sdk', () => {
  const Client = vi.fn(() => ({ messages: { create: async (body: unknown) => send.anthropic(body) } }))
  return { default: Client, Anthropic: Client }
})
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: vi.fn(() => ({
    send: async (command: { input: unknown }) => send.bedrock(command.input),
  })),
  ConverseCommand: vi.fn((input: unknown) => ({ input })),
  ConverseStreamCommand: vi.fn((input: unknown) => ({ input })),
}))

import { Agent } from '../src/agent/agent.js'
import { AgentRunner, type RunnerOptions } from '../src/agent/runner.js'
import { InMemoryRunJournal, JournalRecorder } from '../src/journal/journal.js'
import { bindsThinkingToHistory } from '../src/llm/anthropic-models.js'
import { AnthropicAdapter } from '../src/llm/anthropic.js'
import { BedrockAdapter } from '../src/llm/bedrock.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { defineTool, ToolRegistry } from '../src/tool/framework.js'
import type { ContextStrategy, LLMAdapter, LLMMessage } from '../src/types.js'

type Wire = Record<string, any>
type Step = 'tool' | 'text' | 'thinking-only'

/** Long enough for every strategy to have something to shorten. */
const TOOL_OUTPUT = 'x'.repeat(800)

class PrefixCheckingApi {
  /** Signatures replayed in each main-loop request, in order. */
  readonly replayed: string[][] = []
  readonly requests: Wire[] = []
  private readonly issued = new Map<string, { prefix: string; previous: string | undefined }>()

  constructor(private readonly steps: Step[], private readonly provider: 'anthropic' | 'bedrock') {}

  handle(body: Wire): Wire {
    const isMainLoop = body['tools'] !== undefined || body['toolConfig'] !== undefined
    const prefix: string[] = [JSON.stringify([body['system'], body['tools'] ?? body['toolConfig']])]
    const signatures: string[] = []
    for (const message of body['messages'] as Array<{ role: string; content: Wire[] }>) {
      if (message.content.length === 0) throw badRequest('messages must have non-empty content')
      for (const block of message.content) {
        const signature: string | undefined =
          block['signature'] ?? block['reasoningContent']?.reasoningText?.signature
        if (signature === undefined) {
          prefix.push(JSON.stringify([message.role, block]))
          continue
        }
        const issued = this.issued.get(signature)
        const gap = signatures.length > 0 && issued?.previous !== signatures.at(-1)
        if (issued === undefined || issued.prefix !== prefix.join('\n') || gap) {
          throw badRequest('thinking block is bound to a different conversation')
        }
        signatures.push(signature)
      }
    }
    if (!isMainLoop) return this.reply([this.text('condensed history')], 'end_turn')

    this.requests.push(JSON.parse(JSON.stringify(body)) as Wire)
    this.replayed.push(signatures)
    const step = this.steps[this.requests.length - 1] ?? 'text'
    const signature = `sig-${this.requests.length}`
    this.issued.set(signature, { prefix: prefix.join('\n'), previous: signatures.at(-1) })
    // Current models omit the reasoning text by default and return it signed.
    const thinking = this.provider === 'anthropic'
      ? { type: 'thinking', thinking: '', signature }
      : { reasoningContent: { reasoningText: { text: '', signature } } }
    if (step === 'thinking-only') return this.reply([thinking], 'max_tokens')
    if (step === 'text') return this.reply([thinking, this.text(`answer ${signature}`)], 'end_turn')
    const call = { name: 'lookup', input: { q: signature } }
    return this.reply([
      thinking,
      this.provider === 'anthropic'
        ? { type: 'tool_use', id: `call-${signature}`, ...call }
        : { toolUse: { toolUseId: `call-${signature}`, ...call } },
    ], 'tool_use')
  }

  private text(text: string): Wire {
    return this.provider === 'anthropic' ? { type: 'text', text } : { text }
  }

  private reply(content: Wire[], stop: string): Wire {
    return this.provider === 'anthropic'
      ? {
          id: 'msg', model: 'claude', content, stop_reason: stop,
          usage: { input_tokens: 1, output_tokens: 1 },
        }
      : {
          $metadata: { requestId: 'msg' },
          output: { message: { role: 'assistant', content } },
          stopReason: stop,
          usage: { inputTokens: 1, outputTokens: 1 },
        }
  }
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 })
}

function serve(provider: 'anthropic' | 'bedrock', steps: Step[]): PrefixCheckingApi {
  const api = new PrefixCheckingApi(steps, provider)
  send[provider] = (body) => api.handle(body as Wire)
  return api
}

function lookupRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register(defineTool({
    name: 'lookup',
    description: 'Look something up.',
    inputSchema: z.object({ q: z.string() }),
    execute: async () => ({ data: TOOL_OUTPUT }),
  }))
  return registry
}

function runnerWith(adapter: LLMAdapter, options: Partial<RunnerOptions>): AgentRunner {
  const registry = lookupRegistry()
  return new AgentRunner(adapter, registry, new ToolExecutor(registry), {
    model: 'claude-opus-5-6',
    systemPrompt: 'Be useful.',
    allowedTools: ['lookup'],
    maxTurns: 12,
    ...options,
  })
}

const user = (text: string): LLMMessage => ({ role: 'user', content: [{ type: 'text', text }] })

const STRATEGIES: Array<[string, Partial<RunnerOptions>]> = [
  ['sliding-window', { contextStrategy: { type: 'sliding-window', maxTurns: 1 } }],
  ['summarize', { contextStrategy: { type: 'summarize', maxTokens: 300 } }],
  ['compact', { contextStrategy: { type: 'compact', maxTokens: 300, preserveRecentTurns: 1 } }],
  ['custom', {
    contextStrategy: {
      type: 'custom',
      compress: (messages) => messages.length > 5
        ? [messages[0]!, ...messages.slice(-2)]
        : messages,
    },
  }],
  ['custom, mutating its input', {
    contextStrategy: {
      type: 'custom',
      compress: (messages) => {
        if (messages.length > 5) messages.splice(1, 2)
        return messages
      },
    },
  }],
  ['compressToolResults', { compressToolResults: true }],
]

const TOOL_LOOP: Step[] = ['tool', 'tool', 'tool', 'tool', 'tool', 'text']

beforeEach(() => vi.clearAllMocks())

describe('thinking blocks after the framework rewrites history', () => {
  it.each(STRATEGIES)('anthropic: %s never replays a stale block', async (_name, options) => {
    const api = serve('anthropic', TOOL_LOOP)
    const result = await runnerWith(new AnthropicAdapter('test-key'), options).run([user('go')])

    expect(result.output).toBe('answer sig-6')
    expect(api.requests).toHaveLength(6)
  })

  it.each(STRATEGIES)('bedrock: %s never replays a stale block', async (_name, options) => {
    const api = serve('bedrock', TOOL_LOOP)
    const result = await runnerWith(new BedrockAdapter('us-east-1'), {
      ...options,
      model: 'global.anthropic.claude-opus-5-6',
    }).run([user('go')])

    expect(result.output).toBe('answer sig-6')
    expect(api.requests).toHaveLength(6)
  })

  it('replays every block while history is append-only', async () => {
    const api = serve('anthropic', TOOL_LOOP)
    await runnerWith(new AnthropicAdapter('test-key'), {
      contextStrategy: { type: 'custom', compress: (messages) => JSON.parse(JSON.stringify(messages)) },
    }).run([user('go')])

    expect(api.replayed.at(-1)).toEqual(['sig-1', 'sig-2', 'sig-3', 'sig-4', 'sig-5'])
  })

  it('keeps blocks before the rewrite and blocks produced after it', async () => {
    const api = serve('anthropic', TOOL_LOOP)
    let rewritten = false
    await runnerWith(new AnthropicAdapter('test-key'), {
      contextStrategy: {
        type: 'custom',
        // Once, shorten the second tool result: [user, a1, r1, a2, r2, a3, r3].
        compress: (messages) => {
          if (rewritten || messages.length < 7) return messages
          rewritten = true
          return messages.map((message, i) => i === 4
            ? { ...message, content: message.content.map((b) =>
                b.type === 'tool_result' ? { ...b, content: 'short' } : b) }
            : message)
        },
      },
    }).run([user('go')])

    expect(api.replayed[3]).toEqual(['sig-1', 'sig-2'])
    expect(api.replayed.at(-1)).toEqual(['sig-1', 'sig-2', 'sig-4', 'sig-5'])
  })

  it.each(['claude-sonnet-4-5', 'claude-opus-5'])(
    'leaves %s alone: it does not check history, and manual thinking needs the block',
    async (model) => {
      serve('anthropic', TOOL_LOOP)
      const bodies: Wire[] = []
      const checked = send.anthropic
      // These models never reject a replayed block, so sign nothing.
      send.anthropic = (body) => {
        bodies.push(JSON.parse(JSON.stringify(body)) as Wire)
        const stripped = JSON.parse(JSON.stringify(body)) as Wire
        for (const message of stripped['messages']) {
          message.content = message.content.filter((b: Wire) => b['type'] !== 'thinking')
        }
        return checked(stripped)
      }
      await runnerWith(new AnthropicAdapter('test-key'), {
        model,
        contextStrategy: { type: 'sliding-window', maxTurns: 1 },
      }).run([user('go')])

      const lastAssistant = bodies.at(-1)!['messages'].findLast((m: Wire) => m['role'] === 'assistant')
      expect(lastAssistant.content[0]).toMatchObject({ type: 'thinking', signature: 'sig-5' })
    },
  )

  it('never leaves an assistant message empty', async () => {
    const api = serve('anthropic', ['thinking-only', 'text'])
    const strategy: ContextStrategy = { type: 'sliding-window', maxTurns: 1 }
    const runner = runnerWith(new AnthropicAdapter('test-key'), { contextStrategy: strategy })
    const first = await runner.run([user('go')])
    const result = await runner.run([
      user('go'), user('older'), user('older'), ...first.messages, user('continue'),
    ])

    expect(result.output).toBe('answer sig-2')
    expect(api.requests).toHaveLength(2)
  })

  it('records released blocks in the journal with their lineage intact', async () => {
    serve('anthropic', TOOL_LOOP)
    const journal = new InMemoryRunJournal()
    const recorder = await JournalRecorder.open({
      journal, runId: 'run-1', attempt: 1, enforceLineage: true,
    })
    await runnerWith(new AnthropicAdapter('test-key'), {
      contextStrategy: { type: 'sliding-window', maxTurns: 1 },
    }).run([user('go')], { journal: recorder })
    await recorder.flush()

    const released = (await journal.readFrom(0)).filter((event) =>
      event.type === 'context/replace' && event.detail?.['reason'] === 'stale-thinking')
    expect(released.length).toBeGreaterThan(0)
    for (const event of released) {
      if (event.type !== 'context/replace') continue
      expect(event.strategy).toBe('sliding-window')
      for (const { block, sourceEventSeqs } of event.replacements) {
        expect(block).toEqual({ type: 'reasoning', text: '', provenance: 'anthropic' })
        expect(sourceEventSeqs).toHaveLength(1)
      }
    }
  })
})

describe('Agent.prompt() history', () => {
  function agentWith(config: Partial<ConstructorParameters<typeof Agent>[0]>): Agent {
    const registry = lookupRegistry()
    return new Agent({
      name: 'worker',
      model: 'claude-opus-5-6',
      systemPrompt: 'Be useful.',
      tools: ['lookup'],
      adapter: new AnthropicAdapter('test-key'),
      ...config,
    }, registry, new ToolExecutor(registry))
  }

  it('drops thinking that was bound to a compacted copy of the history', async () => {
    const api = serve('anthropic', [...TOOL_LOOP, 'text'])
    // Shorten only while a tool loop is long, so the next prompt sends the
    // original history without a rewrite of its own.
    let compacting = true
    const agent = agentWith({
      contextStrategy: {
        type: 'custom',
        compress: (messages) => compacting && messages.length > 5
          ? [messages[0]!, ...messages.slice(-2)]
          : messages,
      },
    })
    expect((await agent.prompt('go')).success).toBe(true)
    compacting = false
    const second = await agent.prompt('and then?')

    expect(second.output).toBe('answer sig-7')
    // Turns before the first cut saw the original history, so they stay.
    expect(api.replayed.at(-1)).toEqual(['sig-1', 'sig-2', 'sig-3'])
  })

  it('drops thinking produced after a beforeRun rewrite', async () => {
    const api = serve('anthropic', ['text', 'text'])
    const agent = agentWith({
      beforeRun: (context) => ({ ...context, prompt: `[ctx] ${context.prompt}` }),
    })
    expect((await agent.prompt('go')).success).toBe(true)
    const second = await agent.prompt('and then?')

    expect(second.output).toBe('answer sig-2')
    expect(api.replayed.at(-1)).toEqual([])
  })

  it('drops earlier thinking when beforeRun edits the messages before it', async () => {
    const api = serve('anthropic', ['text', 'text'])
    const agent = agentWith({
      beforeRun: (context) => context.messages.length === 1 ? context : {
        ...context,
        messages: [user('edited'), ...context.messages.slice(1)],
      },
    })
    await agent.prompt('go')
    const second = await agent.prompt('and then?')

    expect(second.output).toBe('answer sig-2')
    expect(api.replayed.at(-1)).toEqual([])
  })

  it('keeps thinking across prompts when nothing was rewritten', async () => {
    const api = serve('anthropic', ['text', 'text'])
    const agent = agentWith({})
    await agent.prompt('go')
    await agent.prompt('and then?')

    expect(api.replayed.at(-1)).toEqual(['sig-1'])
  })
})

describe('bindsThinkingToHistory', () => {
  it.each([
    'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
    'claude-fable-5-1', 'claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-6',
    'global.anthropic.claude-opus-5-6', 'anthropic.claude-sonnet-5-5-v1:0',
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123',
  ])('is true for %s', (model) => expect(bindsThinkingToHistory(model)).toBe(true))

  it.each([
    'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5', 'claude-mythos-5', 'claude-mythos-preview',
    'claude-opus-4-8', 'claude-opus-4-20250514', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5',
    'claude-3-7-sonnet-20250219', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    'amazon.nova-pro-v1:0', 'gpt-5', 'mock-model',
  ])('is false for %s', (model) => expect(bindsThinkingToHistory(model)).toBe(false))
})
