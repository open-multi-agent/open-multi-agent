/**
 * Loop hooks against real HTTP: what the loop streams, when it decides that a
 * provider went silent, what it counts, and whose `fetch` sends the requests.
 */

import type { ServerResponse } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Agent } from '../src/agent/agent.js'
import type { LoopHooks, ModelCallUsage, ModelDelta } from '../src/agent/loop-hooks.js'
import { EgressPolicyError, LLMIdleTimeoutError } from '../src/errors.js'
import { callFetch } from '../src/llm/call-transport.js'
import { CopilotAdapter } from '../src/llm/copilot.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { defineTool, ToolRegistry } from '../src/tool/framework.js'
import type { AgentConfig, AgentRunResult, TokenUsage } from '../src/types.js'
import { addUsage } from '../src/utils/usage.js'
import {
  anthropicEvents,
  openAIChunks,
  sendAnthropic,
  sendJson,
  sendOpenAI,
  startEvents,
  startProviderServer,
  writeAnthropicEvent,
  type Handler,
  type ProviderServer,
  type Reply,
  type WireRequest,
} from './helpers/provider-server.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const servers: ProviderServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function serve(handler: Handler): Promise<ProviderServer> {
  const server = await startProviderServer(handler)
  servers.push(server)
  return server
}

const look = defineTool({
  name: 'look',
  description: 'Look something up.',
  inputSchema: z.object({ at: z.string().optional() }),
  execute: async ({ at }) => ({ data: `seen ${at ?? 'nothing'}` }),
})

interface Format {
  readonly name: string
  config(origin: string): Pick<AgentConfig, 'provider' | 'apiKey' | 'baseURL' | 'model'>
  send(request: WireRequest, response: ServerResponse, reply: Reply): void
  /** The first `words` pieces of a reply, and no more. */
  sendStart(response: ServerResponse, words: readonly string[]): void
  keepAlive(response: ServerResponse): void
  readonly stops: { readonly end: string; readonly tools: string; readonly limit: string; readonly refused: string }
  hasToolResult(request: WireRequest): boolean
  isSummary(request: WireRequest): boolean
}

const isSummary = (request: WireRequest): boolean =>
  JSON.stringify(request.body.messages).includes('Summarize the following conversation history')

const openai: Format = {
  name: 'openai format',
  config: (origin) => ({ provider: 'deepseek', apiKey: 'k', baseURL: `${origin}/v1`, model: 'wire-model' }),
  send: sendOpenAI,
  sendStart(response, words) {
    startEvents(response)
    for (const chunk of openAIChunks({ text: words, stop: 'stop' }).slice(0, 1 + words.length)) {
      response.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
  },
  keepAlive: (response) => { response.write(': keep-alive\n\n') },
  stops: { end: 'stop', tools: 'tool_calls', limit: 'length', refused: 'content_filter' },
  hasToolResult: (request) => request.body.messages.some((m: { role: string }) => m.role === 'tool'),
  isSummary,
}

const anthropic: Format = {
  name: 'anthropic format',
  config: (origin) => ({ provider: 'anthropic', apiKey: 'k', baseURL: origin, model: 'wire-model' }),
  send: sendAnthropic,
  sendStart(response, words) {
    startEvents(response)
    for (const event of anthropicEvents({ text: words, stop: 'end_turn' }).slice(0, 2 + words.length)) {
      writeAnthropicEvent(response, event)
    }
  },
  keepAlive: (response) => { writeAnthropicEvent(response, { type: 'ping' }) },
  stops: { end: 'end_turn', tools: 'tool_use', limit: 'max_tokens', refused: 'refusal' },
  hasToolResult: (request) => JSON.stringify(request.body.messages).includes('"tool_result"'),
  isSummary,
}

function agentFor(format: Format, server: ProviderServer, config: Partial<AgentConfig> = {}): Agent {
  const registry = new ToolRegistry()
  registry.register(look, { runtimeAdded: true })
  return new Agent(
    { name: 'worker', ...format.config(server.origin), ...config },
    registry,
    new ToolExecutor(registry),
  )
}

const withoutTimes = (result: AgentRunResult) => ({
  success: result.success,
  output: result.output,
  messages: result.messages,
  tokenUsage: result.tokenUsage,
  truncated: result.truncated,
  toolCalls: result.toolCalls.map(({ duration: _duration, ...call }) => call),
  error: result.errorInfo,
})

const sum = (reports: readonly ModelCallUsage[]): TokenUsage =>
  reports.reduce((total, report) => addUsage(total, report.usage), { input_tokens: 0, output_tokens: 0 } as TokenUsage)

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

describe.each([openai, anthropic])('streamed by the loop, $name', (format) => {
  const replies: Array<[string, Reply]> = [
    ['text', { text: ['Hel', 'lo, ', 'wörld 你好'], stop: format.stops.end }],
    ['text with a cache hit', { text: ['ok'], stop: format.stops.end, usage: { input: 900, output: 3, cached: 800 } }],
    ['reasoning, then text', { reasoning: ['let me ', 'think'], text: ['42'], stop: format.stops.end }],
    ['text cut off at the output limit', { text: ['and then', ' the'], stop: format.stops.limit }],
    ['tool calls', {
      text: ['Looking.'],
      calls: [
        { id: 'c1', name: 'look', args: ['{"at":', '"here"}'] },
        { id: 'c2', name: 'look', args: ['{"at":"the', 're"}'] },
      ],
      stop: format.stops.tools,
    }],
    ['a refusal', format === openai
      ? { refusal: ['I cannot ', 'do that.'], stop: format.stops.end }
      : { text: ['I cannot ', 'do that.'], stop: format.stops.refused }],
    ...(format === openai ? [['a tool call cut off at the output limit', {
      calls: [{ id: 'c1', name: 'look', args: ['{"at":"he'] }], stop: format.stops.limit,
    }]] as Array<[string, Reply]> : []),
  ]

  it.each(replies)('gives what chat() gives: %s', async (_name, reply) => {
    const server = await serve((request, response) => format.send(
      request, response,
      format.hasToolResult(request) ? { text: ['done'], stop: format.stops.end } : reply,
    ))
    const deltas: ModelDelta[] = []

    const whole = await agentFor(format, server).run('go')
    const streamed = await agentFor(format, server).run('go', {
      loopHooks: { onDelta: (delta) => deltas.push(delta) },
    })

    const perRun = server.requests.length / 2
    expect(server.requests.map((request) => request.body.stream === true))
      .toEqual([...Array<boolean>(perRun).fill(false), ...Array<boolean>(perRun).fill(true)])
    expect(withoutTimes(streamed)).toEqual(withoutTimes(whole))
    expect(whole.messages.length).toBeGreaterThan(0)

    const firstTurn = deltas.filter((delta) => delta.turn === 1)
    expect(firstTurn.filter((delta) => delta.type === 'text').map((delta) => delta.text))
      .toEqual([...(reply.text ?? []), ...(reply.refusal ?? [])])
    expect(firstTurn.filter((delta) => delta.type === 'reasoning').map((delta) => delta.text))
      .toEqual(reply.reasoning ?? [])
    expect(new Set(deltas.map((delta) => delta.purpose))).toEqual(
      deltas.length > 0 ? new Set(['answer']) : new Set(),
    )
    if (deltas.length > 0) {
      const lastTurn = deltas.at(-1)!.turn
      expect(deltas.filter((delta) => delta.type === 'text' && delta.turn === lastTurn)
        .map((delta) => delta.text).join('')).toBe(streamed.output)
    }
  })

  it('hands out the pieces while the response is still coming', async () => {
    let release = (): void => {}
    const server = await serve(async (_request, response) => {
      format.sendStart(response, ['first'])
      await new Promise<void>((resolve) => { release = resolve })
      const rest = format === openai
        ? openAIChunks({ text: ['second'], stop: 'stop' }).slice(1).map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')
        : undefined
      if (rest !== undefined) return void response.end(`${rest}data: [DONE]\n\n`)
      for (const event of anthropicEvents({ text: ['second'], stop: 'end_turn' }).slice(2)) writeAnthropicEvent(response, event)
      response.end()
    })
    const pieces: string[] = []

    const result = await agentFor(format, server).run('go', {
      loopHooks: {
        // The server sends the rest only after the first piece got here.
        onDelta: ({ text }) => { pieces.push(text); release() },
      },
    })

    expect(pieces).toEqual(['first', 'second'])
    expect(result.output).toBe('firstsecond')
  })

  it('marks a summary, and never shows it as an answer', async () => {
    const server = await serve((request, response) => format.send(request, response, format.isSummary(request)
      ? { text: ['INTERNAL ', 'SUMMARY'], stop: format.stops.end, usage: { input: 70, output: 7 } }
      : { text: ['the ', 'answer'], stop: format.stops.end }))
    const deltas: ModelDelta[] = []
    const reports: ModelCallUsage[] = []
    const old = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      content: [{ type: 'text' as const, text: `${i} ${'word '.repeat(200)}` }],
    }))

    const result = await agentFor(format, server, {
      contextStrategy: { type: 'summarize', maxTokens: 500 },
    }).run([...old, { role: 'user', content: [{ type: 'text', text: 'and now?' }] }], {
      loopHooks: {
        onDelta: (delta) => deltas.push(delta),
        onModelUsage: (usage) => { reports.push(usage) },
      },
    })

    expect(deltas.map((delta) => [delta.purpose, delta.text])).toEqual([
      ['summary', 'INTERNAL '], ['summary', 'SUMMARY'], ['answer', 'the '], ['answer', 'answer'],
    ])
    expect(result.output).toBe('the answer')
    expect(reports.map((report) => [report.purpose, report.outcome, report.usage])).toEqual([
      ['summary', 'completed', { input_tokens: 70, output_tokens: 7 }],
      ['answer', 'completed', { input_tokens: 500, output_tokens: 100 }],
    ])
    expect(result.tokenUsage).toEqual(sum(reports))
  })

  it('works under an egress allowlist', async () => {
    const server = await serve((request, response) => format.send(request, response, { text: ['ok'], stop: format.stops.end }))
    const pieces: string[] = []

    const result = await agentFor(format, server, {
      egressPolicy: { mode: 'allowlist', allowedOrigins: [server.origin] },
    }).run('go', { loopHooks: { onDelta: ({ text }) => pieces.push(text), idleTimeoutMs: 5_000 } })

    expect(result.success).toBe(true)
    expect(pieces).toEqual(['ok'])
  })

  it.each([
    ['ends early', (response: ServerResponse) => { response.end() }],
    ['loses its connection', (response: ServerResponse) => { setTimeout(() => response.destroy(), 20) }],
  ])('fails when a stream %s, and counts what arrived', async (_name, cutOff) => {
    const server = await serve((_request, response) => {
      format.sendStart(response, ['half of ', 'an answer'])
      cutOff(response)
    })
    const reports: ModelCallUsage[] = []

    const result = await agentFor(format, server).run('go', {
      loopHooks: { onDelta: () => {}, onModelUsage: (usage) => { reports.push(usage) }, maxRetries: 0 },
    })

    expect(result.success).toBe(false)
    expect(result.error).toBeInstanceOf(Error)
    expect(result.output).not.toContain('half of')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ purpose: 'answer', outcome: 'failed', estimated: true })
    // 17 characters, at four to a token. Anthropic reports its input when a
    // response starts, with a first output token, and that is taken as it is.
    expect(reports[0]!.usage.output_tokens).toBe(format === anthropic ? 6 : 5)
    if (format === anthropic) expect(reports[0]!.usage.input_tokens).toBe(500)
    else expect(reports[0]!.usage.input_tokens).toBeGreaterThan(0)
    expect(result.tokenUsage).toEqual(sum(reports))
  })

  // -------------------------------------------------------------------------
  // Silence
  // -------------------------------------------------------------------------

  it('does not cut a provider that only sends keep-alives for longer than the limit', async () => {
    const server = await serve(async (request, response) => {
      if (request.body.stream !== true) return
      startEvents(response)
      for (let i = 0; i < 12; i++) {
        format.keepAlive(response)
        await wait(200)
      }
      if (format === openai) {
        for (const chunk of openAIChunks({ text: ['hello'], stop: 'stop' })) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        response.end('data: [DONE]\n\n')
      } else {
        for (const event of anthropicEvents({ text: ['hello'], stop: 'end_turn' })) writeAnthropicEvent(response, event)
        response.end()
      }
    })
    const started = Date.now()
    let firstPieceAt = 0

    const result = await agentFor(format, server).run('go', {
      loopHooks: { idleTimeoutMs: 1_000, onDelta: () => { firstPieceAt ||= Date.now() } },
    })

    expect(result.output).toBe('hello')
    expect(firstPieceAt - started).toBeGreaterThan(2_000)
    expect(server.requests).toHaveLength(1)
  })

  it.each([
    ['before it answers the request', () => {}],
    ['after the response started', (response: ServerResponse) => { startEvents(response) }],
    ['in the middle of an answer', (response: ServerResponse) => { format.sendStart(response, ['one ']) }],
  ])('fails a provider that goes silent %s', async (_name, begin) => {
    const server = await serve((_request, response) => { begin(response) })
    const started = Date.now()

    const result = await agentFor(format, server).run('go', { loopHooks: { idleTimeoutMs: 300 } })

    expect(result.error).toBeInstanceOf(LLMIdleTimeoutError)
    expect(result.error).toMatchObject({ code: 'LLM_IDLE_TIMEOUT', idleMs: 300 })
    expect(result.status?.code).toBe('timeout')
    expect(result.errorInfo).toMatchObject({ kind: 'timeout', retryable: true })
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(290)
    expect(elapsed).toBeLessThan(10_000)
    expect(server.requests).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // Cost
  // -------------------------------------------------------------------------

  it('keeps what was spent when a later call is refused', async () => {
    const server = await serve((request, response, index) => index === 0
      ? format.send(request, response, { calls: [{ id: 'c1', name: 'look', args: ['{}'] }], stop: format.stops.tools })
      : sendJson(response, 503, { error: { message: 'overloaded' } }))
    const reports: ModelCallUsage[] = []

    const result = await agentFor(format, server).run('go', {
      loopHooks: { onDelta: () => {}, onModelUsage: (usage) => { reports.push(usage) }, maxRetries: 0 },
    })

    expect(result.success).toBe(false)
    expect(result.errorInfo).toMatchObject({ kind: 'provider', httpStatus: 503, retryable: true })
    expect(result.tokenUsage).toEqual({ input_tokens: 500, output_tokens: 100 })
    expect(reports.map(({ outcome, estimated, usage }) => ({ outcome, estimated, usage }))).toEqual([
      { outcome: 'completed', estimated: false, usage: { input_tokens: 500, output_tokens: 100 } },
    ])
    expect(result.messages.map((message) => message.content.map((block) => block.type))).toEqual([['tool_use'], ['tool_result']])
    expect(result.toolCalls.map((call) => call.toolName)).toEqual(['look'])
    // maxRetries: 0 — the SDK did not send the refused request again.
    expect(server.requests).toHaveLength(2)
  })

  it('counts a call that is cancelled half way', async () => {
    const server = await serve((_request, response) => { format.sendStart(response, ['this much ', 'was said']) })
    const reports: ModelCallUsage[] = []
    const cancel = new AbortController()
    let pieces = 0

    const result = await agentFor(format, server).run('go', {
      abortSignal: cancel.signal,
      loopHooks: {
        onDelta: () => { if (++pieces === 2) cancel.abort() },
        onModelUsage: (usage) => { reports.push(usage) },
      },
    })

    expect(result.status?.code).toBe('cancelled')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ outcome: 'cancelled', estimated: true })
    expect(reports[0]!.usage.output_tokens).toBe(format === anthropic ? 6 : 5)
    expect(result.tokenUsage).toEqual(sum(reports))
  })

  it('counts a tool call that is cut off while it is written', async () => {
    const args = ['{"at":"', 'x'.repeat(393)]
    const call: Reply = { calls: [{ id: 'c1', name: 'look', args }], stop: format.stops.tools }
    const server = await serve((_request, response) => {
      startEvents(response)
      if (format === openai) {
        for (const chunk of openAIChunks(call).slice(0, 4)) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
      } else {
        for (const event of anthropicEvents(call).slice(0, 4)) writeAnthropicEvent(response, event)
      }
      setTimeout(() => response.destroy(), 20)
    })
    const reports: ModelCallUsage[] = []

    const result = await agentFor(format, server).run('go', {
      loopHooks: { onDelta: () => {}, onModelUsage: (usage) => { reports.push(usage) }, maxRetries: 0 },
    })

    expect(result.success).toBe(false)
    expect(reports).toMatchObject([{ outcome: 'failed', estimated: true }])
    expect(reports[0]!.usage.output_tokens).toBe(format === anthropic ? 101 : 100)
    expect(result.tokenUsage).toEqual(sum(reports))
  })

  it('does not count a provider that fails before its first word', async () => {
    const server = await serve((_request, response) => {
      startEvents(response)
      const error = { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }
      response.end(format === openai ? `data: ${JSON.stringify(error)}\n\n` : `event: error\ndata: ${JSON.stringify(error)}\n\n`)
    })
    const onModelUsage = vi.fn()

    const result = await agentFor(format, server).run('go', {
      loopHooks: { onDelta: () => {}, onModelUsage, maxRetries: 0 },
    })

    expect(result.success).toBe(false)
    expect(onModelUsage).not.toHaveBeenCalled()
    expect(result.tokenUsage).toEqual({ input_tokens: 0, output_tokens: 0 })
  })

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  it.each([true, false])('sends every request through the given fetch (streaming: %s)', async (streaming) => {
    const server = await serve((request, response) => format.send(request, response, format.hasToolResult(request)
      ? { text: ['done'], stop: format.stops.end }
      : { calls: [{ id: 'c1', name: 'look', args: ['{}'] }], stop: format.stops.tools }))
    const sent: string[] = []
    const replaced: typeof fetch = (input, init) => {
      sent.push(new URL(String(input)).origin)
      const headers = new Headers(init?.headers)
      for (const name of [...headers.keys()]) if (name.startsWith('x-stainless-')) headers.delete(name)
      return fetch(input, { ...init, headers })
    }
    const hooks: LoopHooks = { fetch: replaced, ...(streaming ? { onDelta: () => {} } : {}) }

    await agentFor(format, server).run('go')
    const bare = server.requests.length
    const result = await agentFor(format, server).run('go', { loopHooks: hooks })

    expect(result.output).toBe('done')
    expect(server.requests.length - bare).toBe(2)
    expect(sent).toEqual([server.origin, server.origin])
    const telling = (request: WireRequest) => Object.keys(request.headers).filter((name) => name.startsWith('x-stainless-'))
    expect(telling(server.requests[0]!)).toContain('x-stainless-os')
    expect(server.requests.slice(bare).flatMap(telling)).toEqual([])
    // Nothing else about the request changed.
    const { headers: before } = server.requests[0]!
    const { headers: after } = server.requests[bare]!
    for (const name of ['authorization', 'x-api-key', 'anthropic-version', 'user-agent']) {
      expect(after[name]).toBe(before[name])
    }
  })

  it('leaves the SDK retries alone unless told otherwise', async () => {
    const server = await serve((_request, response) => sendJson(response, 503, { error: { message: 'no' } }))
    const run = async (loopHooks: LoopHooks) => {
      const before = server.requests.length
      await agentFor(format, server).run('go', { loopHooks })
      return server.requests.length - before
    }

    expect(await run({ maxRetries: 0 })).toBe(1)
    expect(await run({ maxRetries: 1 })).toBe(2)
  })
})

describe('the fetch of one call', () => {
  const policy = { mode: 'allowlist', allowedOrigins: ['https://allowed.example'] } as const

  it('is never called for an address the egress policy denies', async () => {
    const replaced = vi.fn(async () => new Response('ok'))
    const onActivity = vi.fn()
    const send = callFetch({ fetch: replaced, onActivity }, policy, 'deepseek')

    await expect(send('https://elsewhere.example/v1')).rejects.toBeInstanceOf(EgressPolicyError)
    expect(replaced).not.toHaveBeenCalled()

    await expect(send('https://allowed.example/v1')).resolves.toBeInstanceOf(Response)
    expect(replaced).toHaveBeenCalledTimes(1)
  })

  it('keeps the response as it was, apart from watching its body', async () => {
    const onActivity = vi.fn()
    const onAccepted = vi.fn()
    const answer = Object.defineProperty(
      new Response('a body', { status: 418, headers: { 'x-request-id': 'r1' } }), 'url', { value: 'https://allowed.example/v1' },
    )
    const response = await callFetch({ fetch: async () => answer, onActivity, onAccepted }, undefined, 'x')('https://allowed.example/v1')

    expect(response.status).toBe(418)
    expect(response.url).toBe('https://allowed.example/v1')
    expect(response.headers.get('x-request-id')).toBe('r1')
    expect(await response.text()).toBe('a body')
    // Sent, answered, one piece of body.
    expect(onActivity).toHaveBeenCalledTimes(3)
    expect(onAccepted).not.toHaveBeenCalled()
  })
})

describe('the other adapters on the OpenAI SDK', () => {
  it('azure-openai streams, watches, and uses the given fetch', async () => {
    const server = await serve(async (request, response) => {
      if (request.url.includes('silent')) return startEvents(response)
      sendOpenAI(request, response, { text: ['az', 'ure'], stop: 'stop' })
    })
    const azure = (model: string) => agentFor({ ...openai, config: (origin) => ({ provider: 'azure-openai', apiKey: 'k', baseURL: origin, model }) }, server)
    const pieces: string[] = []
    const replaced = vi.fn(fetch)

    const result = await azure('deployment').run('go', {
      loopHooks: { fetch: replaced, onDelta: ({ text }) => pieces.push(text), idleTimeoutMs: 1_000 },
    })
    const silent = await azure('silent').run('go', { loopHooks: { idleTimeoutMs: 200 } })

    expect(result.output).toBe('azure')
    expect(pieces).toEqual(['az', 'ure'])
    expect(replaced).toHaveBeenCalledTimes(1)
    expect(server.requests[0]!.url).toContain('/openai/deployments/deployment/chat/completions')
    expect(silent.error).toBeInstanceOf(LLMIdleTimeoutError)
  })

  it('copilot signs in through the given fetch too, and a sign-in is not an accepted call', async () => {
    const asked: string[] = []
    const replaced: typeof fetch = async (input) => {
      asked.push(new URL(String(input)).host)
      if (asked.length === 1) return Response.json({ token: 't', expires_at: Math.floor(Date.now() / 1000) + 3600 })
      return Response.json({ error: { message: 'no' } }, { status: 503 })
    }
    const registry = new ToolRegistry()
    const agent = new Agent(
      { name: 'worker', model: 'gpt-4.1', adapter: new CopilotAdapter('gh-token') }, registry, new ToolExecutor(registry),
    )
    const onModelUsage = vi.fn()

    const result = await agent.run('go', { loopHooks: { fetch: replaced, maxRetries: 0, onDelta: () => {}, onModelUsage } })

    expect(result.errorInfo?.httpStatus).toBe(503)
    expect(asked).toEqual(['api.github.com', 'api.githubcopilot.com'])
    expect(onModelUsage).not.toHaveBeenCalled()
  })
})
