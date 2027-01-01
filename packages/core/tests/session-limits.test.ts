/**
 * What a session does without having been told: how long it waits for a provider,
 * and how much of a conversation that never ends it still sends.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { Session, SessionAgent } from '../src/session/types.js'
import { anthropicEvents, type Reply } from './helpers/provider-server.js'
import { agentFor, answer, atRest, follow, resultsIn, shape, tool, use } from './helpers/session-kit.js'
import { useLab } from './helpers/session-lab.js'
import { whole } from './helpers/session-screen.js'

const lab = useLab()

describe('a conversation of 500 rounds', () => {
  it('is all there, and no request is larger than the early ones', async () => {
    const ROUNDS = 500
    /** In tokens. A round has about 350. */
    const LIMIT = 4_000
    const filler = 'and so on '.repeat(60)
    const llm = await lab.model((messages) => {
      const last = shape(messages).at(-1)!
      const round = Number(/.*round (\d+)/s.exec(last)?.[1])
      if (last.includes('Summarize the following')) return answer(`until ${round}`)
      return round % 5 === 0 && resultsIn(messages.slice(-1)) === 0 ? use(['look']) : answer(`done, ${filler}`)
    })
    // In memory, because the disk is not what this is about.
    const chat = new OpenMultiAgent().openSession(agentFor(llm, {
      customTools: [tool('look', () => filler)], contextStrategy: { type: 'summarize', maxTokens: LIMIT },
    }))
    for (let round = 1; round <= ROUNDS; round++) {
      await chat.say(`round ${round}, ${filler}`)
      expect((await atRest(chat)).doing).toBe('idle')
    }

    const sizes = llm.requests.map(({ body }) => JSON.stringify(body.messages).length / 4)
    expect(Math.max(...sizes)).toBeLessThan(1.3 * LIMIT)
    const [early, late] = [sizes.slice(0, 100), sizes.slice(-100)]
    expect(Math.max(...late)).toBeLessThan(1.1 * Math.max(...early))

    const history = await whole(chat)
    const said = history.flatMap((entry) => entry.kind === 'said' ? Number(/^round (\d+),/.exec(entry.words as string)![1]) : [])
    expect(said).toEqual(Array.from({ length: ROUNDS }, (_, i) => i + 1))
    expect(history.filter(({ kind }) => kind === 'answer')).toHaveLength(ROUNDS)
    expect(history.filter(({ kind }) => kind === 'tool')).toHaveLength(ROUNDS / 5)
  }, 60_000)
})

// ---------------------------------------------------------------------------

describe('a provider in trouble', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
  const whole = (reply: Reply): string =>
    anthropicEvents(reply).map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

  /** A session of a program that says nothing of how long to wait, and when its requests came, in seconds. */
  function open(respond: (n: number, body: ReadableStreamDefaultController<Uint8Array>) => number | void): { chat: Session; asked: number[] } {
    const start = Date.now()
    const asked: number[] = []
    const fetch: SessionAgent['fetch'] = async (_url, init) => {
      let body!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({ start: (controller) => { body = controller } })
      init?.signal?.addEventListener('abort', () => body.error(init.signal!.reason))
      const status = respond(asked.push((Date.now() - start) / 1_000) - 1, body) ?? 200
      return status === 200
        ? new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
        : new Response('{}', { status, headers: { 'content-type': 'application/json' } })
    }
    return { chat: new OpenMultiAgent().openSession(agentFor({ origin: 'http://provider.test' }, { fetch })), asked }
  }
  const pass = (seconds: number): Promise<unknown> => vi.advanceTimersByTimeAsync(seconds * 1_000)

  it('is asked again after about 1, 2, 4, and 8 seconds, and then it has failed', async () => {
    const { chat, asked } = open(() => 503)
    await chat.say('hello')
    await pass(30)
    expect((await chat.state()).doing).toBe('failed')
    expect(asked[0]).toBeLessThan(0.1)
    const waited = asked.slice(1).map((at, i) => at - asked[i]!)
    expect(waited).toHaveLength(4)
    waited.forEach((seconds, i) => {
      expect(seconds).toBeGreaterThanOrEqual(2 ** i)
      expect(seconds).toBeLessThan(2 ** i * 1.3)
    })
  })

  it('is asked again when it has been silent for two minutes, and not before', async () => {
    const { chat, asked } = open((n, body) => {
      if (n === 0) return
      body.enqueue(encode(whole({ text: ['here I am'], stop: 'end_turn' })))
      body.close()
    })
    const seen = follow(chat)
    await chat.say('hello')
    await pass(119)
    expect([asked.length, (await chat.state()).doing]).toEqual([1, 'working'])
    await pass(5)
    expect(seen.told()).toEqual(['cut retry', 'answer here I am'])
    expect(asked).toHaveLength(2)
  })

  it.each([
    ['pings', 'event: ping\ndata: {"type": "ping"}\n\n'],
    ['comments', ': keep-alive\n\n'],
  ])('is waited for as long as it sends %s, which are no words, but a sign of life', async (_name, sign) => {
    const { chat, asked } = open((_n, body) => {
      let minutes = 0
      const timer = setInterval(() => {
        body.enqueue(encode(sign))
        if (++minutes < 30) return
        clearInterval(timer)
        body.enqueue(encode(whole({ text: ['that took a while'], stop: 'end_turn' })))
        body.close()
      }, 60_000)
    })
    const seen = follow(chat)
    await chat.say('think hard')
    await pass(29 * 60)
    expect(await chat.state()).toMatchObject({ doing: 'working' })
    await pass(2 * 60)
    expect(seen.told()).toEqual(['answer that took a while'])
    expect(asked).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------

it('a picture that a tool returns is shown to the model and kept, also for the next program', async () => {
  const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } } as const
  const words = [{ type: 'text', text: 'page 1' }, picture] as const
  const llm = await lab.model((messages) => resultsIn(messages) === 0 ? use(['scan']) : answer('I see'))
  const agent = agentFor(llm, { customTools: [tool('scan', () => ({ data: { file: 'page-1.png' }, modelOutput: words }))] })
  const shown = (): unknown => llm.requests.at(-1)!.body.messages[2].content[0]

  const first = lab.program()
  const chat = first.openSession('a', agent)
  await chat.say('what is on it')
  await atRest(chat)
  expect(shown()).toMatchObject({ type: 'tool_result', content: words })
  await first.close()

  const again = lab.program().openSession('a', agent)
  await again.say('and below that')
  await atRest(again)
  expect(llm.requests).toHaveLength(3)
  expect(shown()).toMatchObject({ type: 'tool_result', content: words })
  expect((await whole(again)).find(({ kind }) => kind === 'tool')).toMatchObject({ words, data: { file: 'page-1.png' }, ok: true })
})
