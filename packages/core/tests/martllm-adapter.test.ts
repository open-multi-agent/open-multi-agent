import { describe, it, expect, vi, beforeEach } from 'vitest'

// ---------------------------------------------------------------------------
// Mock OpenAI constructor (must be hoisted for Vitest)
// ---------------------------------------------------------------------------
const OpenAIMock = vi.hoisted(() => vi.fn())

vi.mock('openai', () => ({
  default: OpenAIMock,
}))

import { MartLLMAdapter } from '../src/llm/martllm.js'
import { createAdapter } from '../src/llm/adapter.js'

// ---------------------------------------------------------------------------
// MartLLMAdapter tests
// ---------------------------------------------------------------------------

describe('MartLLMAdapter', () => {
  beforeEach(() => {
    OpenAIMock.mockClear()
  })

  it('has name "martllm"', () => {
    const adapter = new MartLLMAdapter()
    expect(adapter.name).toBe('martllm')
  })

  it('uses MARTLLM_API_KEY by default', () => {
    const original = process.env['MARTLLM_API_KEY']
    process.env['MARTLLM_API_KEY'] = 'martllm-test-key-123'

    try {
      new MartLLMAdapter()
      expect(OpenAIMock).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'martllm-test-key-123',
          baseURL: 'https://api.martllm.com/v1',
        })
      )
    } finally {
      if (original === undefined) {
        delete process.env['MARTLLM_API_KEY']
      } else {
        process.env['MARTLLM_API_KEY'] = original
      }
    }
  })

  it('uses official MartLLM baseURL by default', () => {
    new MartLLMAdapter('some-key')
    expect(OpenAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'some-key',
        baseURL: 'https://api.martllm.com/v1',
      })
    )
  })

  it('allows overriding apiKey and baseURL', () => {
    new MartLLMAdapter('custom-key', 'https://custom.endpoint/v1')
    expect(OpenAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'custom-key',
        baseURL: 'https://custom.endpoint/v1',
      })
    )
  })

  it('createAdapter("martllm") returns MartLLMAdapter instance', async () => {
    const adapter = await createAdapter('martllm')
    expect(adapter).toBeInstanceOf(MartLLMAdapter)
  })
})
