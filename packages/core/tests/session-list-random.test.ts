/**
 * Lists of steps to which anything may happen at any moment: somebody stops them,
 * goes on, hands them in again or does not want them any more, calls need somebody
 * to agree, who answers anything at any time, models fail and change their minds,
 * the store is slow or full, and the next program may have another engine. Whatever
 * comes of it has to fit together, whoever only hears of events has all that is there
 * to see, and the journal explains all that the models were told.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { InMemoryRunJournal, verifyRun } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError, type StoredSession } from '../src/session/store.js'
import type { Ask, Decision, ListResult, Step, Team, TeamSession, Tool } from '../src/session/types.js'
import { tool, until } from './helpers/session-kit.js'
import { flaws, rightNow, Screen, scripted, unlike, whole } from './helpers/session-screen.js'
import { history } from './helpers/session-store-kit.js'

// OMA_SESSION_RUNS=2000 npx vitest run tests/session-list-random.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 60)

const chance = (of: number): boolean => Math.random() < of
const pick = <T>(of: readonly T[]): T => of[Math.floor(Math.random() * of.length)]!
const aMoment = (ms = 4): Promise<void> => sleep(Math.random() * ms)

/** Outlives the program, is slow at times, and has no room left at times. */
class Store extends MemorySessionStore {
  failing = 0
  /** The next program cannot read how far the steps had got. */
  strange = false
  override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
    if (chance(0.3)) await aMoment()
    if (chance(this.failing)) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    return super.commit(...args)
  }
  override async load(session: string): Promise<StoredSession | undefined> {
    const stored = await super.load(session)
    if (!this.strange || !stored?.list) return stored
    return { ...stored, list: { ...stored.list, steps: stored.list.steps.map(({ step: { progress: _, ...one }, ...record }) => ({ ...record, step: one })) } }
  }
  override async close(): Promise<void> {}
}

/** Up to five steps, each of them after some of those before it. */
function aList(): Step[] {
  const ids = ['A', 'B', 'C', 'D', 'E'].slice(0, 1 + Math.floor(Math.random() * 5))
  return ids.map((id, i) => ({
    id, title: `${id}!`, description: `do ${id}`, assignee: 'p',
    dependsOn: ids.slice(0, i).filter(() => chance(0.4)),
    ...(chance(0.3) ? { retries: 1 } : {}),
    ...(chance(0.15) ? { verify: { by: ['judge'] } } : {}),
  }))
}

/** What the tool says about itself, and what can be said of it for that. */
const KINDS: readonly { readonly more: (did: readonly string[]) => Partial<Tool>; readonly once: boolean; readonly certain: boolean }[] = [
  { more: () => ({}), once: true, certain: false },
  { more: () => ({ repeatable: true }), once: false, certain: true },
  {
    more: (did) => ({ lookBack: async (_given, { callId }) => did.includes(callId) ? { done: true, result: { data: 'done' } } : { done: false } }),
    once: true, certain: true,
  },
]

const open = ({ state }: Ask): boolean => state === 'waiting' || state === 'doing' || state === 'unsure'

async function oneRun(): Promise<void> {
  const [store, journal] = [new Store(), new InMemoryRunJournal()]
  const problems: string[] = []
  let [requests, calm] = [0, false]
  /** Nobody stops anything, so that more gets done. */
  const gentle = chance(0.5)
  const { more, once, certain } = pick(KINDS)
  const did: string[] = []
  const times = (id: string): number => did.filter((one) => one === id).length
  const asks = new Map<string, Ask>()
  const works = new Map<string, ListResult | undefined>()
  const model = scripted(async function* (n, messages) {
    requests++
    problems.push(...flaws(messages))
    const words = messages[0]!.content.map((block) => block.type === 'text' ? block.text : '').join('')
    if (words.includes('## Your verdict')) return void (yield JSON.stringify({ accept: calm || chance(0.6), critique: 'no' }))
    yield `a${n} `
    if (chance(0.3)) await aMoment()
    if (!calm && chance(0.12)) throw Object.assign(new Error('failed'), { status: pick([503, 503, 401]) })
    return chance(calm ? 0.9 : 0.45) ? {} : { calls: [['work', { n }], ['work', { n }], ...(chance(0.1) ? [['none'] as const] : [])] }
  })
  const agents: Team['agents'] = ['p', 'judge'].map((name) => ({
    name,
    model: 'scripted-1',
    adapter: model,
    customTools: [tool('work', async (_input, { callId, step, abortSignal }) => {
      if (step === undefined) problems.push('a tool does not know its step')
      await aMoment(chance(0.2) ? 40 : 4)
      if (abortSignal!.aborted && (certain || chance(0.5))) return { data: 'interrupted', isError: true }
      did.push(callId)
      return 'done'
    }, more(did))],
    onToolCall: (): Decision => ({ action: calm ? 'allow' : pick(['allow', 'allow', 'suspend', 'suspend', 'deny']) }),
  }))
  let list = aList()
  let edits = 0
  /** The very same under other titles, and at times some of it in other words. */
  const edited = (): Step[] => {
    const [mark, reworded] = [`v${++edits}`, chance(0.5)]
    return list.map((one) => ({ ...one, title: `${one.id} ${mark}`, ...(reworded && chance(0.5) ? { description: `do ${one.id} ${mark}` } : {}) }))
  }

  for (let life = 0; life < 3; life++) {
    store.strange = chance(0.3)
    const oma = new OpenMultiAgent({ store, onAsk: (ask) => asks.set(ask.id, ask) }, { retryDelaysMs: [1, 2], stopWaitMs: pick([1, 50]) })
    const release: TeamSession = oma.openSession('r', { agents, maxAtOnce: pick([1, 2, 5]) }, { journal })
    const windows: Screen[] = []
    const openWindow = async (): Promise<void> => void windows.push(await Screen.open(release))
    const look = (): void => {
      const now = rightNow(release)
      if (now) for (const window of windows) problems.push(...window.missed(now))
    }
    const pending: Promise<unknown>[] = []
    const act = (does: () => Promise<unknown>, into = pending): void => {
      into.push(does().catch((error: { readonly code?: string }) => {
        if (!['SESSION_STORE_FULL', 'SESSION_CLOSED', 'STEPS_CHANGED', 'STEPS_UNDER_WAY'].includes(error.code!)) throw error
      }))
    }
    const handed: Promise<unknown>[] = []
    const handIn = async (id = pick([undefined, 'one', 'two'])): Promise<void> => {
      const unwanted = new AbortController()
      if (!calm && chance(gentle ? 0.05 : 0.2)) void aMoment(20).then(() => unwanted.abort(new Error('unwanted')))
      const result = await release.do(list, { id, abortSignal: unwanted.signal })
      const { ok, error, steps, doneBefore } = result
      if (ok !== (error === undefined)) problems.push(`a list that is ${ok ? '' : 'not '}done with the error ${String(error)}`)
      if (ok && steps.some(({ state }) => state !== 'done')) problems.push('a list that is done has steps that are not')
      if (!ok || id === undefined) return
      const before = works.get(id)
      if (before && JSON.stringify([before.output, before.tokens, before.steps]) !== JSON.stringify([result.output, result.tokens, steps])) problems.push(`${id} came to something else before`)
      if (!before && doneBefore !== undefined && calm) works.set(id, result)
      works.set(id, before ?? result)
    }
    const respond = async (to: readonly Ask[]): Promise<void> => {
      if (to.length === 0) return
      await pick([oma.approve, oma.approve, oma.reject, oma.cancel, oma.alreadyDone]).call(oma, pick(to).id)
    }
    store.failing = gentle ? 0 : pick([0, 0, 0.02])
    act(openWindow)
    act(handIn, handed)
    for (let i = 0; i < 12; i++) {
      act(pick([
        () => release.goOn(), () => release.goOn(), openWindow, ...(gentle ? [] : [() => release.stop(), () => release.startOver()]),
        () => oma.asks().then(({ items }) => respond(items)), () => respond([...asks.values()]), () => oma.asks().then(({ items }) => respond(items)),
      ]))
      if (chance(0.3)) act(handIn, handed)
      if (chance(0.05)) list = aList()
      else if (chance(0.15)) list = edited()
      if (chance(0.7)) await aMoment(8)
      look()
    }
    if (life === 2) {
      store.failing = 0
      calm = true
      let waiting = true
      void Promise.all(handed).then(() => { waiting = false }, () => {})
      await until('the last one is done, and nobody waits', async () => {
        // One that was handed in a moment ago may be stopped once more.
        const settled = !waiting
        const { doing } = await release.state()
        if (doing === 'failed' || doing === 'stopped') await release.goOn()
        await respond([...asks.values()].filter(open))
        return settled && doing === 'idle'
      })
      for (const id of ['one', 'two', 'three']) {
        for (let tries = 0; !works.get(id) && tries < 9; tries++) await handIn(id)
        await handIn(id)
        if (!works.get(id)) problems.push(`${id} is not done although nobody stands in its way`)
      }
    }
    for (let done = 0; done < pending.length;) await Promise.all(pending.slice(done, done = pending.length))
    look()
    const { failing } = store
    store.failing = 0
    for (let quiet = false; !quiet;) {
      const history = await whole(release)
      const now = rightNow(release)
      await sleep(1)
      // Something may have been stored in between.
      quiet = (await whole(release)).length === history.length && JSON.stringify(rightNow(release)) === JSON.stringify(now)
      if (quiet) problems.push(...unlike(history, now!))
    }
    store.failing = failing
    await oma.close().catch(() => {})
    for (const window of windows) problems.push(...window.disagreed)
    store.failing = 0
    if (!await Promise.race([Promise.all(handed).then(() => true), sleep(5_000)])) problems.push('somebody waits for a list of a session that is closed')
  }

  const all = await history(store, 'r')
  const calls = all.filter(({ kind }) => kind === 'tool')
  const ids = calls.map(({ detail }) => detail!['callId'] as string)
  if (new Set(ids).size !== ids.length) problems.push('a call is in the history twice')
  // What somebody has agreed to is done, even when the list is given up meanwhile. Then there is only the ask.
  // When a program has ended before it could store what came of a call, and that can be made again, the next
  // one knows nothing of it, and may ask somebody about it this time. See `session-list-troubles.test.ts`.
  for (const id of did) if (once && !ids.includes(id) && !asks.has(id)) problems.push(`a call was made that the history does not have: ${id}`)
  for (const { step, detail = {} } of calls) {
    const [id, ok, unsure, askId] = [detail['callId'] as string, detail['ok'], detail['unsure'], detail['askId'] as string | undefined]
    if (step === undefined) problems.push('a call that is for no step')
    if (askId === undefined && once && times(id) > 1) problems.push(`a call was made ${times(id)} times`)
    if (askId === undefined && ok && times(id) === 0) problems.push('a call that was not made has a result')
    // One that may be made twice has no mark. So when its step begins from the start, nobody
    // can tell, and neither when there is no such tool, because there may have been one.
    if (unsure && certain && once && detail['tool'] !== 'none') problems.push('nobody knows about a call, and it could have been known')
    const ask = askId === undefined ? undefined : asks.get(askId)
    if (ask && (ask.state === 'done') !== ok) problems.push(`call ${id} is ${ok ? '' : 'not '}ok whose ask ${ask.id} is ${ask.state} after ${ask.answers.map(({ kind }) => kind).join()} with ${JSON.stringify(ask.result)}`)
  }
  for (const { id, state, answers } of asks.values()) {
    const agreed = answers.filter(({ kind }) => kind === 'approved').length
    const said = `an ask that is ${state} after ${answers.map(({ kind }) => kind).join()}`
    if (state === 'waiting' || state === 'doing' || state === 'unsure') problems.push(`${said} is still open`)
    if (once && agreed === 0 && times(id) > 0) problems.push(`${said} was done all the same`)
    if (once && times(id) > agreed) problems.push(`${said} was done ${times(id)} times`)
    if (state === 'done' && answers.at(-1)!.kind !== 'already done' && times(id) === 0) problems.push(`${said} was not done`)
    if (all.filter(({ kind, detail }) => kind === 'ask' && detail?.['askId'] === id).length !== 1) problems.push(`${said} is not in the history once`)
  }
  if (all.some(({ kind }) => kind === 'report')) problems.push('a report that nobody reads')
  // In each list a step has one result.
  for (let from = 0, lists = all.map(({ kind, detail }, i) => kind === 'steps' && !detail?.['again'] ? i : -1).filter((i) => i >= 0); from < lists.length; from++) {
    const part = all.slice(lists[from], lists[from + 1])
    const results = part.filter(({ kind }) => kind === 'answer').map(({ step }) => step)
    if (new Set(results).size !== results.length) problems.push(`a step was done twice in ${part.map((entry) => `${entry.step ?? ''} ${entry.kind}`).join()}`)
  }
  const { failures, inconclusive, stats } = await verifyRun(journal)
  problems.push(...[...failures, ...inconclusive].map((what) => `the journal: ${JSON.stringify(what)}`))
  // One that is cancelled right away may not have got as far as the model.
  if (requests > stats.requests) problems.push(`the model was asked ${requests} times, and ${stats.requests} times for the journal`)
  const { asks: left, acts, list: kept } = (await store.load('r'))!
  if (left.length + acts.length > 0) problems.push(`${left.length} asks and ${acts.length} acts are left`)
  if (kept!.steps.some(({ calls: waiting = [], talks }) => waiting.length + talks.flat().length > 0)) problems.push('calls or conversations of steps are left')
  expect(problems).toEqual([])
}

it(`has steps, a history, and letters that agree with each other, in ${RUNS} runs`, async () => {
  let next = 0
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (next++ < RUNS) await oneRun()
  }))
}, 30_000 + RUNS * 300)
