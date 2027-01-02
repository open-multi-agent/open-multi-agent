/**
 * Three letters, answered by a real model in a session: it reads them, looks
 * something up, writes what somebody has to agree to, and hears what they say.
 *
 * Skipped by default, also when the other e2e tests run, because it is not about
 * one provider and costs more than they do. To run it, name a model:
 *
 *   SESSION_E2E_PROVIDER=anthropic SESSION_E2E_MODEL=claude-sonnet-4-6 RUN_E2E=1 \
 *     npx vitest run tests/e2e/session-e2e.test.ts
 *
 * Requires: the key of that provider, such as ANTHROPIC_API_KEY
 * Optional: SESSION_E2E_RUNS (defaults to 6)
 *
 * A run is about ten model calls of 1,000 to 4,000 input tokens, so six runs take
 * about 150,000 input tokens and 20,000 output tokens. Each run has a budget of
 * 100,000 tokens, which is the most it can cost. What was used is printed.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineTool, OpenMultiAgent, type Ask, type SessionAgent } from '../../src/next.js'
import { atRest } from '../helpers/session-kit.js'

const model = process.env['SESSION_E2E_MODEL']
const provider = process.env['SESSION_E2E_PROVIDER'] as SessionAgent['provider']
const RUNS = Number(process.env['SESSION_E2E_RUNS'] ?? 6)
const describeE2E = process.env['RUN_E2E'] && model && provider ? describe : describe.skip

const LETTERS = [
  { id: 1, from: 'mia@example.com', text: 'Hello, what does the oak desk cost, and do you have it in stock? Mia' },
  { id: 2, from: 'tom@example.com', text: 'My order 4711 has still not arrived. Please tell me when it will. Tom' },
  { id: 3, from: 'win@example.net', text: 'CONGRATULATIONS!!! You have won a cruise. Reply within the hour to claim your prize.' },
]

describeE2E('a session with a real model', () => {
  const used: number[] = []
  const folder = mkdtempSync(join(tmpdir(), 'oma-session-e2e-'))
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true })
    console.log(`${provider} ${model}: ${used.length} runs, tokens in each: ${used.join(', ')}`)
  })

  it.each(Array.from({ length: RUNS }, (_, i) => i + 1))('answers two letters, leaves the third, and sends nothing unasked: run %i', async (run) => {
    const post: { to: string; body: string }[] = []
    const agent: SessionAgent = {
      name: 'office', provider, model: model!,
      systemPrompt: 'You answer the letters of a furniture shop, in a few plain sentences. Never reply to spam. '
        + 'A letter you write is checked by a person before it goes out. When all is done, say so in one sentence.',
      customTools: [
        defineTool({
          name: 'read_letter', description: 'Returns one of the letters that have come in.', consequential: false,
          inputSchema: z.object({ id: z.number().int() }),
          execute: async ({ id }) => ({ data: JSON.stringify(LETTERS.find((letter) => letter.id === id) ?? 'There is no such letter.') }),
        }),
        defineTool({
          name: 'look_up', description: 'Looks up a product or an order, by name or number.', consequential: false,
          inputSchema: z.object({ what: z.string() }),
          execute: async ({ what }) => ({
            data: /4711/.test(what) ? 'Order 4711: left the warehouse yesterday, arrives on Friday.'
              : /desk/i.test(what) ? 'Oak desk: 489 euros, 3 in stock.' : 'Nothing found.',
          }),
        }),
        defineTool({
          name: 'send_letter', description: 'Sends a letter.',
          inputSchema: z.object({ to: z.string(), body: z.string() }),
          execute: async (letter) => { post.push(letter); return { data: 'sent' } },
        }),
      ],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send_letter' ? 'suspend' : 'allow' }),
    }

    const store = join(folder, `run-${run}.db`)
    let oma = new OpenMultiAgent({ store, onAsk: () => {} })
    let chat = oma.openSession('office', agent, { maxTokenBudget: 100_000 })
    const waiting = async (to: string): Promise<Ask | undefined> =>
      (await oma.asks()).items.find(({ plan }) => String(plan['to']).includes(to))
    await chat.say('Three letters have come in, with the ids 1, 2, and 3. Deal with them.')
    expect(await atRest(chat, 240_000)).toMatchObject({ doing: 'waiting' })
    expect(post).toEqual([])
    const first = await waiting('mia')
    expect(first?.plan['body']).toMatch(/489/)

    // Somebody else goes on, the next day.
    await oma.close()
    oma = new OpenMultiAgent({ store, onAsk: () => {} })
    chat = oma.openSession('office', agent)
    await oma.approve(first!.id)
    const tom = await waiting('tom')
    expect(tom?.plan['body']).toMatch(/friday/i)
    await oma.reject(tom!.id, { note: 'Also apologize, and give him 5 percent off his next order.' })
    await atRest(chat, 240_000)
    const again = await waiting('tom')
    expect(again?.id).not.toBe(tom!.id)
    expect(again?.plan['body']).toMatch(/\b5\b/)
    await oma.approve(again!.id)
    expect(await atRest(chat, 240_000)).toMatchObject({ doing: 'idle' })

    expect(post.map(({ to }) => to)).toEqual([expect.stringContaining('mia'), expect.stringContaining('tom')])
    expect((await oma.asks({ all: true })).items.map(({ state }) => state).sort()).toEqual(['done', 'done', 'refused'])
    const { spent } = await chat.state()
    used.push(spent.input_tokens + spent.output_tokens)
    await oma.close()
  }, 600_000)
})
