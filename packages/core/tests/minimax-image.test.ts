import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MiniMaxImageAdapter } from '../src/image/minimax.js'
import { runImage } from '../src/image/run-image.js'
import { pngHeader } from './helpers/image-bytes.js'

const { http } = vi.hoisted(() => ({ http: { fetch: undefined as typeof globalThis.fetch | undefined } }))
vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>()
  return { ...actual, fetch: (...args: Parameters<typeof actual.fetch>) => (http.fetch ?? actual.fetch)(...args) }
})

const request = { prompt: 'A heron beside a pond' }
const b64 = Buffer.from(pngHeader(640, 480)).toString('base64')

afterEach(() => {
  http.fetch = undefined
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('MiniMax H3 through runImage', () => {
  it.each([
    { baseURL: 'https://api.minimax.io/v1', model: undefined },
    { baseURL: 'https://api.minimax.cn/v1', model: 'MiniMax-H3-Image-Highspeed' as const },
  ])('generates one image using $baseURL', async ({ baseURL, model }) => {
    vi.stubEnv('MINIMAX_BASE_URL', baseURL)
    vi.stubEnv('MINIMAX_API_KEY', 'unit-test')
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(_url).toBe(baseURL + '/images/generations')
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer unit-test')
      expect(init.method).toBe('POST')
      expect(await new Response(init.body).json()).toEqual({
        model: model ?? 'MiniMax-H3-Image', prompt: request.prompt, n: 1,
        response_format: 'b64_json', size: '1024x1024', output_format: 'png',
      })
      return Response.json({ data: [{ b64_json: b64, size: '640x480' }], usage: { generated_images: 1 } })
    })
    http.fetch = fetch
    const result = await runImage({
      chain: [new MiniMaxImageAdapter({ model, providerOptions: { output_format: 'png' } })],
      request: { ...request, size: '1024x1024' },
    })
    expect(result).toMatchObject({ status: 'succeeded', output: { width: 640, height: 480 }, attempts: [{ params: { usage: { generated_images: 1 } } }] })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    [200, { data: [{ error: { code: '1027', message: 'output image failed content safety check' } }] }, 'content_policy'],
    [422, { error: { type: 'unprocessable_entity_error', message: 'input content failed safety check: prompt (1026)', http_code: '422' } }, 'content_policy'],
    [500, { error: { type: 'server_error', message: 'internal error (1000)', http_code: '500' } }, 'api_error'],
    [200, { data: [{ b64_json: 'eA==' }] }, 'invalid_output'],
  ] as const)('handles response %i with %o in one attempt', async (status, body, type) => {
    const fetch = vi.fn(async () => Response.json(body, { status }))
    http.fetch = fetch
    const result = await runImage({ chain: [new MiniMaxImageAdapter({ apiKey: 'unit-test' })], request, maxRetriesPerModel: 3 })
    expect(result).toMatchObject({ status: 'failed', error: { type } })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not repeat generation after application validation rejects an image', async () => {
    const fetch = vi.fn(async () => Response.json({ data: [{ b64_json: b64 }] }))
    http.fetch = fetch
    const result = await runImage({
      chain: [new MiniMaxImageAdapter({ apiKey: 'unit-test' })], request,
      validate: () => ({ ok: false, reason: 'too small' }),
    })
    expect(result.attempts).toMatchObject([{ status: 'rejected' }])
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('allows ten minutes before the default deadline and refuses an explicit shorter one', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn((_url, init: RequestInit) => new Promise<Response>((_resolve, reject) =>
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })))
    http.fetch = fetch
    const chain = [new MiniMaxImageAdapter({ apiKey: 'unit-test' })]
    await expect(runImage({ chain, request, attemptTimeoutMs: 300_000 })).rejects.toThrow('600000')
    const run = runImage({ chain, request })
    await vi.advanceTimersByTimeAsync(599_999)
    expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await run).toMatchObject({ status: 'failed', error: { type: 'timeout' } })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('honors egress denial and rejects edit input before transmitting', async () => {
    const fetch = vi.fn()
    http.fetch = fetch
    const chain = [new MiniMaxImageAdapter({ apiKey: 'unit-test', egressPolicy: { mode: 'offline' } })]
    for (const input of [request, { ...request, images: [{ data: pngHeader(1, 1), mediaType: 'image/png' }] }]) {
      expect(await runImage({ chain, request: input })).toMatchObject({ status: 'failed', error: { type: 'invalid_request' } })
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([307, 421])('does not replay a POST on HTTP %i', async status => {
    const calls: string[] = []
    const server = createServer((req, res) => {
      calls.push(req.url!)
      req.resume()
      res.writeHead(status, { location: '/redirected' }).end('{}')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('expected TCP listener')
      const chain = [new MiniMaxImageAdapter({ apiKey: 'unit-test', baseURL: `http://127.0.0.1:${address.port}/v1` })]
      expect(await runImage({ chain, request })).toMatchObject({ status: 'failed' })
      expect(calls).toEqual(['/v1/images/generations'])
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
