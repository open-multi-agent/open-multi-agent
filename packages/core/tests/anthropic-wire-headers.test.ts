import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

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

  it('sends anthropic-version 2023-06-01, X-Api-Key, no bearer token, and sampling params', async () => {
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
})
