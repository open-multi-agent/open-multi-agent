import { describe, it, expect, vi, beforeEach } from 'vitest'

// ---------------------------------------------------------------------------
// Mock OpenAI constructor (must be hoisted for Vitest)
// ---------------------------------------------------------------------------
const OpenAIMock = vi.hoisted(() => vi.fn())

vi.mock('openai', () => ({
  default: OpenAIMock,
}))

import { MorseAdapter } from '../src/llm/morse.js'
import { createAdapter } from '../src/llm/adapter.js'

// ---------------------------------------------------------------------------
// MorseAdapter tests
// ---------------------------------------------------------------------------

describe('MorseAdapter', () => {
  beforeEach(() => {
    OpenAIMock.mockClear()
  })

  it('has name "morse"', () => {
    const adapter = new MorseAdapter()
    expect(adapter.name).toBe('morse')
  })

  it('uses MORSE_API_KEY by default', () => {
    const original = process.env['MORSE_API_KEY']
    process.env['MORSE_API_KEY'] = 'morse-test-key-123'

    try {
      new MorseAdapter()
      expect(OpenAIMock).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'morse-test-key-123',
          baseURL: 'https://inference.trymorse.ai/v1',
        })
      )
    } finally {
      if (original === undefined) {
        delete process.env['MORSE_API_KEY']
      } else {
        process.env['MORSE_API_KEY'] = original
      }
    }
  })

  it('uses official Morse baseURL by default', () => {
    new MorseAdapter('some-key')
    expect(OpenAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'some-key',
        baseURL: 'https://inference.trymorse.ai/v1',
      })
    )
  })

  it('allows overriding apiKey and baseURL', () => {
    new MorseAdapter('custom-key', 'https://custom.endpoint/v1')
    expect(OpenAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'custom-key',
        baseURL: 'https://custom.endpoint/v1',
      })
    )
  })

  it('createAdapter("morse") returns MorseAdapter instance', async () => {
    const adapter = await createAdapter('morse')
    expect(adapter).toBeInstanceOf(MorseAdapter)
  })
})
