/**
 * Teams that somebody leads, to which anything may happen at any moment: people talk to
 * the lead, hand in goals and lists and lose interest in them, stop everything, go on and
 * start over, plans and calls need somebody to agree, models fail, the lead has steps done
 * again or others instead, and the store is slow or full. Whatever comes of it, whoever
 * only hears of events has all that is there to see, nobody waits for ever, and the
 * journal explains all that the models were told.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { InMemoryRunJournal, verifyRun } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError } from '../src/session/store.js'
import type { Ask, Decision, SessionAgent, Step, Team } from '../src/session/types.js'
import { tool, until } from './helpers/session-kit.js'
import { flaws, rightNow, Screen, scripted, unlike, whole } from './helpers/session-screen.js'

// OMA_SESSION_RUNS=2000 npx vitest run tests/session-lead-random.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 60)

const chance = (of: number): boolean => Math.random() < of
const pick = <T>(of: readonly T[]): T => of[Math.floor(Math.random() * of.length)]!
const aMoment = (ms = 4): Promise<void> => sleep(Math.random() * ms)

/** Outlives the program, is slow at times, and has no room left at times. */
class Store extends MemorySessionStore {
  failing = 0
  override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
    if (chance(0.3)) await aMoment()
    if (chance(this.failing)) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    return super.commit(...args)
  }
  override async close(): Promise<void> {}
}

/** Up to four steps, each of them after some of those before it. At times they say something else than the last time. */
function aList(): Step[] {
  const ids = ['A', 'B', 'C', 'D'].slice(0, 1 + Math.floor(Math.random() * 4))
  const mark = chance(0.3) ? ` ${Math.random()}` : ''
  return ids.map((id, i) => ({ id, title: `${id}${mark}`, description: `do ${id}${chance(0.3) ? mark : ''}`, assignee: 'p', dependsOn: ids.slice(0, i).filter(() => chance(0.4)) }))
}

const EXPECTED = ['SESSION_STORE_FULL', 'SESSION_CLOSED', 'STEPS_CHANGED', 'STEPS_UNDER_WAY']

async function oneRun(): Promise<void> {
  const [store, journal] = [new Store(), new InMemoryRunJournal()]
  const problems: string[] = []
  const asks = new Map<string, Ask>()
  let [words, calm] = [0, false]
  /** Nobody stops anything, so that more gets done. */
  const gentle = chance(0.5)
  const agent = (name: string, calls: () => readonly [string, object]): SessionAgent => ({
    name,
    model: 'scripted-1',
    adapter: scripted(async function* (n, messages) {
      problems.push(...flaws(messages))
      yield `${name}${n} `
      if (chance(0.3)) await aMoment()
      if (!calm && chance(0.1)) throw Object.assign(new Error('failed'), { status: pick([503, 503, 401]) })
      return chance(calm ? 0.85 : 0.5) ? {} : { calls: [calls()] as never }
    }),
    customTools: [tool('work', async () => { await aMoment() }, { repeatable: true })],
    onToolCall: (): Decision => ({ action: calm ? 'allow' : pick(['allow', 'allow', 'allow', 'suspend', 'deny']) }),
  })
  const team: Team = {
    agents: [agent('p', () => ['work', { n: words++ }])],
    lead: agent('boss', () => pick([['start_steps', { steps: aList() }], ['start_steps', { steps: aList() }], ['check_steps', {}]])),
  }

  for (let life = 0; life < 3; life++) {
    const oma = new OpenMultiAgent({ store, onAsk: (ask) => asks.set(ask.id, ask) }, { retryDelaysMs: [1, 2], stopWaitMs: pick([1, 50]) })
    const chat = oma.openSession('a', team, { journal })
    const windows: Screen[] = []
    const openWindow = async (): Promise<void> => void windows.push(await Screen.open(chat))
    const look = (): void => {
      const now = rightNow(chat)
      if (now) for (const window of windows) problems.push(...window.missed(now))
    }
    const pending: Promise<unknown>[] = []
    const handed: Promise<unknown>[] = []
    const act = (does: () => Promise<unknown>, into = pending): void => {
      into.push(does().catch((error: { readonly code?: string }) => {
        if (!EXPECTED.includes(error.code!)) throw error
      }))
    }
    const handIn = async (): Promise<void> => {
      const unwanted = new AbortController()
      if (!calm && chance(gentle ? 0.05 : 0.2)) void aMoment(20).then(() => unwanted.abort(new Error('unwanted')))
      const abortSignal = unwanted.signal
      const { ok, error } = chance(0.6) ? await chat.do(`g${words++}`, { id: pick([undefined, 'goal', 'aim']), abortSignal })
        : await chat.do(aList(), { id: pick([undefined, 'one']), abortSignal })
      if (ok !== (error === undefined)) problems.push(`work that is ${ok ? '' : 'not '}done with the error ${String(error)}`)
    }
    const respond = async (): Promise<void> => {
      const { items } = await oma.asks()
      if (items.length > 0) await (calm ? oma.approve : pick([oma.approve, oma.approve, oma.reject, oma.cancel])).call(oma, pick(items).id)
    }
    store.failing = gentle ? 0 : pick([0, 0, 0.02])
    act(openWindow)
    act(handIn, handed)
    for (let i = 0; i < 12; i++) {
      act(pick([
        () => chat.say(`w${words++}`), () => chat.say(`w${words++}`), () => chat.goOn(), () => chat.goOn(), openWindow, respond, respond,
        ...(gentle ? [] : [() => chat.stop(), () => chat.startOver()]),
      ]))
      if (chance(0.3)) act(handIn, handed)
      if (chance(0.7)) await aMoment(8)
      look()
    }
    const { failing } = store
    store.failing = 0
    if (life === 2) {
      calm = true
      let waiting = true
      void Promise.all(handed).then(() => { waiting = false }, () => {})
      await until('everything is done, and nobody waits', async () => {
        const settled = !waiting
        const { doing } = await chat.state()
        if (doing === 'failed' || doing === 'stopped') await chat.goOn()
        await respond()
        return settled && doing === 'idle'
      }, 20_000)
    }
    for (let done = 0; done < pending.length;) await Promise.all(pending.slice(done, done = pending.length))
    look()
    for (let quiet = false; !quiet;) {
      const history = await whole(chat)
      const now = rightNow(chat)
      await sleep(1)
      // Something may have been stored in between.
      quiet = (await whole(chat)).length === history.length && JSON.stringify(rightNow(chat)) === JSON.stringify(now)
      // A list that nobody wants any more may be gone without a word in the history.
      if (quiet && now!.steps) problems.push(...unlike(history, now!))
    }
    store.failing = failing
    await oma.close().catch(() => {})
    for (const window of windows) problems.push(...window.disagreed)
    store.failing = 0
    if (!await Promise.race([Promise.all(handed).then(() => true), sleep(5_000)])) problems.push('somebody waits for work of a session that is closed')
  }
  const { failures, inconclusive } = await verifyRun(journal)
  problems.push(...[...failures, ...inconclusive].map((what) => `the journal: ${JSON.stringify(what)}`))
  expect(problems).toEqual([])
}

it(`has a lead, steps, and a window that agree with each other, in ${RUNS} runs`, async () => {
  let next = 0
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (next++ < RUNS) await oneRun()
  }))
}, 30_000 + RUNS * 300)
