import { describe, it, expect, vi } from 'vitest'
import { textMsg, chatOpts, collectEvents } from './helpers/llm-fixtures.js'
import type { LLMAdapter } from '../src/types.js'

const openaiCreate = vi.hoisted(() => vi.fn())
const bedrockSend = vi.hoisted(() => vi.fn())
const geminiStream = vi.hoisted(() => vi.fn())

vi.mock('openai', () => {
  const Client = vi.fn(() => ({ chat: { completions: { create: openaiCreate } } }))
  return { default: Client, OpenAI: Client, AzureOpenAI: Client }
})
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: vi.fn(() => ({ send: bedrockSend })),
  ConverseCommand: vi.fn(),
  ConverseStreamCommand: vi.fn(),
}))
vi.mock('@google/genai', () => ({
  GoogleGenAI: vi.fn(() => ({ models: { generateContentStream: geminiStream } })),
  FunctionCallingConfigMode: { AUTO: 'AUTO' },
}))

import { OpenAIAdapter } from '../src/llm/openai.js'
import { AzureOpenAIAdapter } from '../src/llm/azure-openai.js'
import { CopilotAdapter } from '../src/llm/copilot.js'
import { BedrockAdapter } from '../src/llm/bedrock.js'
import { GeminiAdapter } from '../src/llm/gemini.js'

async function* chunks(...items: unknown[]) {
  for (const item of items) yield item
}

const openaiPartial = {
  id: 'chatcmpl-1',
  model: 'm',
  choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
}

function copilot(): LLMAdapter {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ token: 't', expires_at: Math.floor(Date.now() / 1000) + 3600 }),
  }))
  return new CopilotAdapter('gh-token')
}

const cases: Array<[string, () => LLMAdapter, () => void]> = [
  ['openai', () => new OpenAIAdapter('k'), () => openaiCreate.mockResolvedValue(chunks(openaiPartial))],
  [
    'azure-openai',
    () => new AzureOpenAIAdapter('k', 'https://example.openai.azure.com'),
    () => openaiCreate.mockResolvedValue(chunks(openaiPartial)),
  ],
  ['copilot', copilot, () => openaiCreate.mockResolvedValue(chunks(openaiPartial))],
  [
    'bedrock',
    () => new BedrockAdapter('us-east-1'),
    () => bedrockSend.mockResolvedValue({
      stream: chunks({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'partial' } } }),
    }),
  ],
  [
    'gemini',
    () => new GeminiAdapter('k'),
    () => geminiStream.mockResolvedValue(chunks({
      candidates: [{ content: { parts: [{ text: 'partial' }] } }],
    })),
  ],
]

describe.each(cases)('%s stream cut off before its terminal signal', (_name, makeAdapter, arrange) => {
  it('emits an error instead of a done event', async () => {
    arrange()
    const events = await collectEvents(makeAdapter().stream([textMsg('user', 'Hi')], chatOpts()))

    expect(events.map(e => e.type)).toEqual(['text', 'error'])
    expect((events[1]!.data as Error).message).toContain('response is incomplete')
  })

  it('emits the abort reason instead of a done event when the caller aborted', async () => {
    arrange()
    const controller = new AbortController()
    controller.abort()
    const events = await collectEvents(
      makeAdapter().stream([textMsg('user', 'Hi')], chatOpts({ abortSignal: controller.signal })),
    )

    expect(events.map(e => e.type)).toEqual(['text', 'error'])
    expect(events[1]!.data).toBe(controller.signal.reason)
    expect((events[1]!.data as Error).name).toBe('AbortError')
  })

  it('keeps a timeout distinguishable from a cancellation', async () => {
    arrange()
    const controller = new AbortController()
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
    const events = await collectEvents(
      makeAdapter().stream([textMsg('user', 'Hi')], chatOpts({ abortSignal: controller.signal })),
    )

    expect(events.map(e => e.type)).toEqual(['text', 'error'])
    expect((events[1]!.data as Error).name).toBe('TimeoutError')
  })

  it('reports an AbortError when the abort reason is not an Error', async () => {
    arrange()
    const controller = new AbortController()
    controller.abort('stop')
    const events = await collectEvents(
      makeAdapter().stream([textMsg('user', 'Hi')], chatOpts({ abortSignal: controller.signal })),
    )

    expect(events.map(e => e.type)).toEqual(['text', 'error'])
    expect(events[1]!.data).toBeInstanceOf(Error)
    expect((events[1]!.data as Error).name).toBe('AbortError')
  })
})

describe.each(cases.filter(([name]) => ['openai', 'azure-openai', 'copilot'].includes(name)))(
  '%s stream cut off mid tool call',
  (_name, makeAdapter) => {
    const partialToolCall = {
      id: 'chatcmpl-1',
      model: 'm',
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search', arguments: '{"q":' } }] },
        finish_reason: null,
      }],
    }

    it('errors without emitting a tool_use event for the buffered call', async () => {
      openaiCreate.mockResolvedValue(chunks(partialToolCall))
      const events = await collectEvents(makeAdapter().stream([textMsg('user', 'Hi')], chatOpts()))

      expect(events.map(e => e.type)).not.toContain('tool_use')
      expect(events.map(e => e.type)).toEqual(['error'])
      expect((events[0]!.data as Error).message).toContain('response is incomplete')
    })

    it('does not repair and emit the buffered call when the caller aborted', async () => {
      openaiCreate.mockResolvedValue(chunks(partialToolCall))
      const controller = new AbortController()
      controller.abort()
      const events = await collectEvents(
        makeAdapter().stream([textMsg('user', 'Hi')], chatOpts({ abortSignal: controller.signal })),
      )

      expect(events.map(e => e.type)).toEqual(['error'])
      expect(events[0]!.data).toBe(controller.signal.reason)
    })
  },
)

describe.each(cases.filter(([name]) => ['openai', 'azure-openai', 'copilot'].includes(name)))(
  '%s stream aborted after its terminal signal',
  (_name, makeAdapter) => {
    it('still finishes with done', async () => {
      openaiCreate.mockResolvedValue(chunks(
        openaiPartial,
        { id: 'chatcmpl-1', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ))
      const controller = new AbortController()
      controller.abort()
      const events = await collectEvents(
        makeAdapter().stream([textMsg('user', 'Hi')], chatOpts({ abortSignal: controller.signal })),
      )

      expect(events.map(e => e.type)).toEqual(['text', 'done'])
    })
  },
)
