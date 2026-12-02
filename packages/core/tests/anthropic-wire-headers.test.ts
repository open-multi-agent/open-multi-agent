import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { AnthropicAdapter } from '../src/llm/anthropic.js'
import { chatOpts, textMsg } from './helpers/llm-fixtures.js'

// Uses the real @anthropic-ai/sdk (no mock) against a local server, so an SDK
// upgrade that changes the default API version or auth header fails here.
describe('AnthropicAdapter wire headers (real SDK)', () => {
  let server: Server
  let baseURL: string
  const seen: Array<{ headers: IncomingHttpHeaders; body: Record<string, unknown> }> = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
      req.on('end', () => {
        seen.push({ headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_local',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 1 },
        }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('sends 2023-06-01, X-Api-Key, no bearer token, and sampling params to a compatible baseURL', async () => {
    const adapter = new AnthropicAdapter('sk-ant-local', baseURL)
    const response = await adapter.chat(
      [textMsg('user', 'hi')],
      chatOpts({ model: 'claude-sonnet-4-6', temperature: 0.2 }),
    )

    expect(response.content).toEqual([{ type: 'text', text: 'ok' }])
    const request = seen.at(-1)!
    expect(request.headers['anthropic-version']).toBe('2023-06-01')
    expect(request.headers['x-api-key']).toBe('sk-ant-local')
    expect(request.headers['authorization']).toBeUndefined()
    expect(request.body['temperature']).toBe(0.2)
  })

  describe('on the Anthropic API', () => {
    const captured: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []

    beforeEach(() => {
      captured.length = 0
      vi.stubEnv('ANTHROPIC_BASE_URL', '')
      // The SDK resolves globalThis.fetch when the client is built, so the
      // stub must be in place before the adapter is constructed.
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        captured.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({
          id: 'msg_api',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 1 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      })
      return () => {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
    })

    it('sends 2026-10-21 when the request carries no sampling field', async () => {
      const adapter = new AnthropicAdapter('sk-ant-local')
      await adapter.chat([textMsg('user', 'hi')], chatOpts({ model: 'claude-sonnet-4-6' }))

      const request = captured.at(-1)!
      expect(request.url).toBe('https://api.anthropic.com/v1/messages')
      expect(request.headers.get('anthropic-version')).toBe('2026-10-21')
      expect(request.headers.get('x-api-key')).toBe('sk-ant-local')
      expect(request.body).not.toHaveProperty('temperature')
    })

    it('keeps 2023-06-01 for a request that sends temperature', async () => {
      const adapter = new AnthropicAdapter('sk-ant-local')
      await adapter.chat(
        [textMsg('user', 'hi')],
        chatOpts({ model: 'claude-sonnet-4-6', temperature: 0.2 }),
      )

      const request = captured.at(-1)!
      expect(request.headers.get('anthropic-version')).toBe('2023-06-01')
      expect(request.body['temperature']).toBe(0.2)
    })
  })
})
