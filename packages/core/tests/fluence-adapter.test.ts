import { describe, it, expect, vi, beforeEach } from 'vitest'

// ---------------------------------------------------------------------------
// Mock OpenAI constructor (must be hoisted for Vitest)
// ---------------------------------------------------------------------------
const OpenAIMock = vi.hoisted(() => vi.fn())

vi.mock('openai', () => ({
  default: OpenAIMock,
}))

import { FluenceAdapter } from '../src/llm/fluence.js'
import { createAdapter } from '../src/llm/adapter.js'

// ---------------------------------------------------------------------------
// FluenceAdapter tests
// ---------------------------------------------------------------------------

describe('FluenceAdapter', () => {
  beforeEach(() => {
    OpenAIMock.mockClear()
  })

  it('has name "fluence"', () => {
    const adapter = new FluenceAdapter()
    expect(adapter.name).toBe('fluence')
  })

  it('uses FLUENCE_API_KEY by default', () => {
    const original = process.env['FLUENCE_API_KEY']
    process.env['FLUENCE_API_KEY'] = 'fluence-test-key-123'

    try {
      new FluenceAdapter()
      expect(OpenAIMock).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'fluence-test-key-123',
          baseURL: 'https://api.fluence.cloud/v1',
        })
      )
    } finally {
      if (original === undefined) {
        delete process.env['FLUENCE_API_KEY']
      } else {
        process.env['FLUENCE_API_KEY'] = original
      }
    }
  })

  it('uses official Fluence baseURL by default', () => {
    new FluenceAdapter('some-key')
    expect(OpenAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'some-key',
        baseURL: 'https://api.fluence.cloud/v1',
      })
    )
  })

  it('allows overriding apiKey and baseURL', () => {
    new FluenceAdapter('custom-key', 'https://custom.endpoint/v1')
    expect(OpenAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'custom-key',
        baseURL: 'https://custom.endpoint/v1',
      })
    )
  })

  it('createAdapter("fluence") returns FluenceAdapter instance', async () => {
    const adapter = await createAdapter('fluence')
    expect(adapter).toBeInstanceOf(FluenceAdapter)
  })
})
