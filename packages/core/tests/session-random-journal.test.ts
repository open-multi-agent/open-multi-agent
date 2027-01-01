/**
 * The journal of sessions to which anything may happen at any moment, when writing
 * it fails at times, and when it has lost its end before the session is opened again.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { verifyRun, type RunEvent, type RunJournal } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError } from '../src/session/store.js'
import type { AfterTurn, Ask, Session } from '../src/session/types.js'
import type { ContextStrategy } from '../src/types.js'
import { tool } from './helpers/session-kit.js'
import { scripted } from './helpers/session-screen.js'

// OMA_SESSION_RUNS=2000 npx vitest run tests/session-random-journal.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 60)

const chance = (of: number): boolean => Math.random() < of
const pick = <T>(of: readonly T[]): T => of[Math.floor(Math.random() * of.length)]!
const aMoment = (ms = 4): Promise<void> => sleep(Math.random() * ms)

class Store extends MemorySessionStore {
  failing = 0
  override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
    if (chance(0.3)) await aMoment()
    if (chance(this.failing)) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    return super.commit(...args)
  }
  override async close(): Promise<void> {}
}

class Journal implements RunJournal {
  events: RunEvent[] = []
  failing = 0
  settled: Promise<unknown> = Promise.resolve()
  append(events: readonly RunEvent[]): Promise<void> {
    const written = this.#write(events)
    this.settled = written.catch(() => {})
    return written
  }
  async readFrom(seq: number): Promise<RunEvent[]> {
    return this.events.filter((event) => event.seq >= seq)
  }
  async close(): Promise<void> {}
  async #write(events: readonly RunEvent[]): Promise<void> {
    if (chance(0.3)) await aMoment()
    if (chance(this.failing)) throw new Error('no room left')
    // As a file would return them.
    this.events.push(...JSON.parse(JSON.stringify(events)) as RunEvent[])
  }
}

const STRATEGIES: readonly (ContextStrategy | undefined)[] = [
  undefined, { type: 'summarize', maxTokens: 60 }, { type: 'sliding-window', maxTurns: 2 }, { type: 'compact', maxTokens: 40 },
]

async function oneRun(): Promise<void> {
  const [store, journal] = [new Store(), new Journal()]
  const [lossy, shortened] = [chance(0.3), chance(0.3)]
  const contextStrategy = pick(STRATEGIES)
  let words = 0
  const agent = {
    name: 'helper',
    adapter: scripted(async function* (n) {
      for (let i = Math.floor(Math.random() * 5); i > 0; i--) {
        yield `a${n}.${i} `
        if (chance(0.3)) await aMoment()
      }
      if (chance(0.15)) throw Object.assign(new Error('failed'), { status: pick([503, 503, 401]) })
      // Providers may give an id more than once.
      return chance(0.4) ? {} : { calls: [['work', { n }], ['work', { n }]] }
    }),
    ...(contextStrategy ? { contextStrategy } : {}),
    customTools: [tool('work', async (_input, { abortSignal }) => {
      // At times longer than the program waits for it when it closes.
      await aMoment(chance(0.2) ? 40 : 4)
      return abortSignal!.aborted && chance(0.5) ? { data: 'interrupted', isError: true } : 'done'
    }, pick([{}, { repeatable: true }]))],
    onToolCall: () => ({ action: pick(['allow', 'allow', 'suspend', 'deny'] as const) }),
  }
  const onTurn = (): AfterTurn => pick([undefined, undefined, undefined, { say: `say ${words++}` }, { say: `last ${words++}`, last: true }, { stop: 'enough' }])

  for (let life = 0; life < 3; life++) {
    const asks = new Map<string, Ask>()
    const oma = new OpenMultiAgent({ store, onAsk: (ask) => void asks.set(ask.id, ask) }, { retryDelaysMs: [1, 2], stopWaitMs: pick([1, 50]) })
    store.failing = pick([0, 0, 0.02])
    journal.failing = lossy ? 0.1 : 0
    const chat: Session = oma.openSession(
      'a', () => ({ ...agent, model: pick(['scripted-1', 'scripted-1', 'scripted-2']) }), { journal, onTurn },
    )
    const pending: Promise<unknown>[] = []
    for (let i = 0; i < 12; i++) {
      pending.push(pick<() => Promise<unknown>>([
        () => chat.say(`w${words++}`), () => chat.say(`w${words++}`), () => chat.say(`w${words++}`, { after: true }),
        () => chat.note(`n${words++}`), () => chat.stop(), () => chat.goOn(), () => chat.goOn(), () => chat.startOver(),
        async () => {
          if (asks.size > 0) await pick([oma.approve, oma.approve, oma.reject, oma.cancel]).call(oma, pick([...asks.keys()]), { note: `k${words++}` })
        },
      ])().catch((error: { readonly code?: string }) => {
        if (error.code !== 'SESSION_STORE_FULL' && error.code !== 'SESSION_CLOSED') throw error
      }))
      if (chance(0.7)) await aMoment(8)
    }
    await Promise.all(pending)
    await oma.close().catch(() => {})
    await journal.settled

    const { failures, inconclusive, stats } = await verifyRun(journal)
    expect(failures).toEqual([])
    // What was lost is not held against the session, but nothing else may be missing.
    if (!lossy && !shortened) expect(inconclusive).toEqual([])
    requests += stats.requests
    if (shortened) journal.events.length = Math.floor(Math.random() * journal.events.length)
  }
}

let requests = 0

it(`explains all that the model was told, in ${RUNS} runs`, async () => {
  let next = 0
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (next++ < RUNS) await oneRun()
  }))
  expect(requests).toBeGreaterThan(RUNS * 5)
}, 30_000 + RUNS * 200)
