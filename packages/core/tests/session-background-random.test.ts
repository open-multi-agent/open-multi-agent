/**
 * Sessions that start one another while anything may happen to any of them: people
 * talk to them, stop them, put them down, and agree to things or not, model calls
 * fail, the budget runs out, the store is slow or full, and the program is started
 * again. Whatever comes of it, each of them has heard of every end that those it
 * started have come to, and once, and has a journal that explains all that its
 * model was told.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { InMemoryRunJournal, verifyRun } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError, type StoredEntry } from '../src/session/store.js'
import type { Ask, Session, SessionAgent, SessionOptions } from '../src/session/types.js'
import { tool, until } from './helpers/session-kit.js'
import { flaws, Screen, scripted } from './helpers/session-screen.js'
import { history } from './helpers/session-store-kit.js'

// OMA_SESSION_RUNS=2000 npx vitest run tests/session-background-random.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 60)

const chance = (of: number): boolean => Math.random() < of
const pick = <T>(of: readonly T[]): T => of[Math.floor(Math.random() * of.length)]!
const aMoment = (ms = 4): Promise<void> => sleep(Math.random() * ms)

/** What a session above has to hear of: how one it has started has ended, in its words, or what that has asked, by its id. */
interface News { readonly ends: string[]; readonly asks: string[] }

/** Outlives the program, is slow at times, also to say that something is stored, and has no room left at times. */
class Store extends MemorySessionStore {
  failing = 0
  /** By session, as it was stored, which is when the one above has to hear of it. */
  readonly news = new Map<string, News>()
  override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
    if (chance(0.3)) await aMoment()
    if (chance(this.failing)) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    const result = await super.commit(...args)
    for (const { session, entries = [], state, newAsks = [] } of args[0]) {
      const { ends, asks } = newsOf(this.news, session)
      for (const { kind, detail, words } of entries) {
        if (kind === 'answer' && !detail?.['midway'] && !detail?.['cut']) ends.push(words as string)
      }
      if (state?.error) ends.push(state.error.message!)
      asks.push(...newAsks.map(({ id }) => id))
    }
    if (chance(0.2)) await aMoment()
    return result
  }
  override async close(): Promise<void> {}
}

/** Takes its time to be read, like a long one in a file. */
class Journal extends InMemoryRunJournal {
  override async readFrom(seq: number): ReturnType<InMemoryRunJournal['readFrom']> {
    if (chance(0.3)) await aMoment()
    return super.readFrom(seq)
  }
}

function newsOf(news: Map<string, News>, session: string): News {
  if (!news.has(session)) news.set(session, { ends: [], asks: [] })
  return news.get(session)!
}

const codeOf = (error: unknown): string | undefined => (error as { readonly code?: string } | undefined)?.code

async function oneRun(): Promise<void> {
  const store = new Store()
  const journals = new Map<string, Journal>()
  const journal = (name: string): Journal => {
    if (!journals.has(name)) journals.set(name, new Journal())
    return journals.get(name)!
  }
  const problems: string[] = []
  let [words, calls, calm] = [0, 0, false]
  const agent: SessionAgent = {
    name: 'helper',
    model: 'scripted-1',
    adapter: scripted(async function* (n, messages) {
      calls++
      problems.push(...flaws(messages))
      for (let i = Math.floor(Math.random() * 4); i > 0; i--) {
        yield `a${n}.${i} `
        if (chance(0.3)) await aMoment()
      }
      if (!calm && chance(0.1)) throw Object.assign(new Error('failed'), { status: pick([503, 401]) })
      if (calm || chance(0.5)) return {}
      return { calls: [pick([['start', { name: pick(['x', 'y']), words: `job ${n}` }], ['work', {}]])] }
    }),
    customTools: [
      { ...tool('work', () => aMoment().then(() => 'done')), repeatable: true },
      {
        ...tool('start', async ({ name, words: what }, { start }) => {
          const job = await start(name as string, what as string)
          if (chance(0.3)) await aMoment()
          return `started ${job.name}`
        }),
        repeatable: true,
      },
    ],
    onToolCall: ({ toolName }) => ({ action: toolName === 'work' && chance(0.3) ? 'suspend' : 'allow' }),
  }

  const windows: { readonly name: string; readonly window: Screen }[] = []
  for (let life = 0; life < 3; life++) {
    const pending: Promise<unknown>[] = []
    const act = (does: () => Promise<unknown>): void => {
      pending.push(does().catch((error: unknown) => {
        if (!['SESSION_STORE_FULL', 'SESSION_CLOSED', 'SESSION_TOO_DEEP', 'SESSION_NOT_OPEN'].includes(codeOf(error)!)) throw error
      }))
    }
    const settled = async (): Promise<void> => {
      for (let done = 0; done < pending.length;) await Promise.all(pending.slice(done, done = pending.length))
    }
    const answer = ({ id, state }: Ask): void => {
      // What was cut off too often is not done again before somebody has looked into it.
      if (state === 'waiting' || (calm && state === 'unsure')) act(() => calm ? oma.approve(id) : pick([() => oma.approve(id), () => oma.reject(id), () => oma.cancel(id), () => Promise.resolve()])())
    }
    const oma: OpenMultiAgent = new OpenMultiAgent({ store, onAsk: answer }, { retryDelaysMs: [1, 2], stopWaitMs: pick([1, 50]) })
    const open = (name: string, options?: SessionOptions): Session => oma.openSession(name, agent, { ...options, journal })
    const limit = (): SessionOptions | undefined => pick([undefined, undefined, { maxTokenBudget: 15 * Math.ceil(Math.random() * 60) }])
    // In any order, also those further down before those above them.
    for (const name of [...await oma.unfinished(), 'main'].sort(() => Math.random() - 0.5)) open(name, name === 'main' ? limit() : undefined)
    store.failing = pick([0, 0, 0.02])

    for (let i = 0; i < 14; i++) {
      const name = pick([...(await store.sessions()).map((record) => record.name), 'main'])
      const session = open(name)
      act(pick([
        () => session.say(`w${words++}`), () => session.say(`w${words++}`), () => session.note(`n${words++}`),
        () => session.start(pick(['x', 'y']), `w${words++}`), () => session.stop(), () => session.goOn(),
        () => session.goOn(), () => session.startOver(), () => session.close(),
        () => Screen.open(session).then((window) => windows.push({ name, window })),
        async () => void open('main', limit()),
      ]))
      if (chance(0.6)) await aMoment(6)
    }
    if (life === 2) {
      store.failing = 0
      calm = true
      await settled()
      open('main', { maxTokenBudget: Infinity })
      await until('everything is done', async () => {
        for (const { name } of await store.sessions()) {
          const session = open(name)
          const { doing, error } = await session.state()
          // With the limit gone, those go on by themselves.
          if (doing === 'stopped' || (doing === 'failed' && codeOf(error) !== 'TOKEN_BUDGET_EXCEEDED')) await session.goOn()
        }
        for (const ask of (await oma.asks()).items) answer(ask)
        await settled()
        return (await oma.unfinished()).length === 0
      }, 20_000)
      const records = await store.sessions()
      const spent = records.map((record) => record.spent.input_tokens + record.spent.output_tokens).reduce((a, b) => a + b, 0)
      const { spentInAll } = await open('main').state()
      if (spentInAll.input_tokens + spentInAll.output_tokens !== spent) problems.push(`${JSON.stringify(spentInAll)} spent in all, and ${spent} in the store`)
    }
    // At times while people are still at it.
    if (life === 2 || chance(0.5)) await settled()
    await oma.close().catch(() => {})
    await settled()
    store.failing = 0
  }

  const heard = new Map<string, News>()
  for (const { name, parent } of await store.sessions()) {
    const all = await history(store, name)
    for (const { kind, detail = {}, words: said } of all) {
      // That something was just closing is no reason to fail, because it goes on later.
      const failed = kind === 'tool' && detail['ok'] === false && detail['askId'] === undefined && !detail['stopped']
      if (failed && !/started one another already|no room left/.test(said as string)) problems.push(`a tool of ${name} failed: ${said as string}`)
      const from = kind === 'report' ? detail['from'] as string : undefined
      if (from === undefined) continue
      if (detail['askId'] === undefined) newsOf(heard, from).ends.push(said as string)
      else newsOf(heard, from).asks.push(detail['askId'] as string)
      if (from.slice(0, from.lastIndexOf('/')) !== name) problems.push(`${name} has heard of ${from}`)
    }
    if (parent !== (name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : undefined)) problems.push(`${name} was started by ${parent}`)
    const keys = all.flatMap(({ kind, key }: StoredEntry) => kind === 'said' && key !== undefined ? key : [])
    if (new Set(keys).size !== keys.length) problems.push(`${name} was told something twice`)
    const numbers = all.map(({ id }) => id)
    // What others put there may be told late by a store as slow as this one, and the session may be down by then.
    const late = new Set(all.flatMap(({ id, detail }) => detail?.['from'] !== undefined && detail['askId'] !== undefined ? id : []))
    for (const { window } of windows.filter((one) => one.name === name)) {
      const seen = [...window.entries.keys()].sort((a, b) => a - b)
      const last = seen.at(-1) ?? 0
      if (String(seen) !== String(numbers.filter((id) => id <= last && (!late.has(id) || seen.includes(id))))) {
        problems.push(`a window on ${name} has ${seen.join()} of ${numbers.join()}`)
      }
      problems.push(...window.disagreed)
    }
  }
  for (const [name, one] of journals) {
    const { failures, inconclusive, stats } = await verifyRun(one)
    problems.push(...[...failures, ...inconclusive].map((what) => `the journal of ${name}: ${JSON.stringify(what)}`))
    calls -= stats.requests
  }
  // One that is cancelled right away may not have got as far as the model.
  if (calls > 0) problems.push(`${calls} model calls are in no journal`)
  store.news.delete('main')
  for (const [name, news] of store.news) expect([name, newsOf(heard, name)]).toEqual([name, news])
  expect(problems).toEqual([])
}

it(`hear of every end of those they have started, and once, in ${RUNS} runs`, async () => {
  let next = 0
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (next++ < RUNS) await oneRun()
  }))
}, 30_000 + RUNS * 300)
