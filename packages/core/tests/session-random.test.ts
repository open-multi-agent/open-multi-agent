/**
 * Sessions to which anything may happen at any moment: people talk, stop, and
 * start over, hand in work and wait for it, the program replies what it likes to `onTurn` and may not reply at
 * all, calls need somebody to agree, who answers anything at any time, model calls
 * fail, the store is slow or full, and the session is opened again. Whatever comes
 * of it has to fit together.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError } from '../src/session/store.js'
import type { AfterTurn, Ask, AskState, Decision, Entry, Result, Session, State, Tool, Turn } from '../src/session/types.js'
import type { LLMMessage } from '../src/types.js'
import { textOf, tool, until } from './helpers/session-kit.js'
import { flaws, line, Screen, scripted, whole } from './helpers/session-screen.js'
import { history } from './helpers/session-store-kit.js'

// OMA_SESSION_RUNS=2000 npx vitest run tests/session-random.test.ts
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

/** Tools that ran although the program had asked for a last answer. */
function ranAfterTheLast(history: readonly Entry[]): string[] {
  let last = false
  return history.flatMap((entry) => {
    if (entry.kind === 'nudge') last = entry.words.startsWith('last')
    // Work that is given up takes its round along, and then the next one may begin with a report.
    if (entry.kind === 'said' || entry.kind === 'fresh' || (entry.kind === 'report' && entry.opens) || (entry.kind === 'answer' && !entry.midway && !entry.cut)) last = false
    return last && entry.kind === 'tool' ? line(entry) : []
  })
}

/** What the program should have been told of the tools, worked out from the history. */
function callsIn(history: readonly Entry[]): string[] {
  const since = history.slice(history.findLastIndex((entry) =>
    entry.kind === 'said' || entry.kind === 'halt' || ((entry.kind === 'report' || entry.kind === 'nudge') && entry.opens)) + 1)
  return since.flatMap((entry) => entry.kind === 'tool' ? entry.callId : [])
}

/** Where an ask can get to from where it was. */
const NEXT: Readonly<Record<AskState, readonly AskState[]>> = {
  waiting: ['doing', 'refused', 'cancelled'],
  // When it is told to stop, it is still being done.
  doing: ['doing', 'done', 'failed', 'cancelled', 'unsure'],
  unsure: ['doing', 'done', 'refused', 'cancelled'],
  done: [], failed: [], refused: [], cancelled: [],
}
const open = ({ state }: Ask): boolean => NEXT[state].length > 0
/** What the model is told of an ask without being disturbed: with the next words, as of a note. */
const QUIET = /It was (withdrawn|stopped|told to stop)|it is not known whether it was/

/** What the tool says about itself, and what can be said of it for that. `did` has the calls that did what they were to do. */
const KINDS: readonly { readonly more: (did: readonly string[]) => Partial<Tool>; readonly once: boolean; readonly certain: boolean }[] = [
  { more: () => ({}), once: true, certain: false },
  { more: () => ({ repeatable: true }), once: false, certain: true },
  {
    more: (did) => ({ lookBack: async (_given, { callId }) => did.includes(callId) ? { done: true, result: { data: 'done' } } : { done: false } }),
    once: true, certain: true,
  },
]

async function oneRun(): Promise<void> {
  const store = new Store()
  const problems: string[] = []
  let [words, calm] = [0, false]
  const { more, once: onlyOnce, certain } = pick(KINDS)
  const did: string[] = []
  const times = (id: string): number => did.filter((one) => one === id).length
  /** As the program has been told of them, and how many answers it was told had counted. */
  const asks = new Map<string, Ask>()
  const counted = new Map<string, number>()
  /** What came of each piece of work, by the id it was handed in with, or nothing as long as it is not done. */
  const works = new Map<string, Result | undefined>()
  /** Nobody stops anything, so that more gets done. */
  const gentle = chance(0.5)
  const agent = {
    name: 'helper',
    model: 'scripted-1',
    adapter: scripted(async function* (n, messages) {
      problems.push(...flaws(messages))
      for (let i = Math.floor(Math.random() * 5); i > 0; i--) {
        yield `a${n}.${i} `
        if (chance(0.3)) await aMoment()
      }
      if (!calm && chance(0.15)) throw Object.assign(new Error('failed'), { status: pick([503, 503, 401]) })
      if (chance(calm ? 0.9 : 0.4)) return {}
      return chance(0.1) ? { stop: 'max_tokens' } : { calls: [['work', { n }], ['work', { n }]] }
    }),
    customTools: [tool('work', async (_input, { callId, progress, abortSignal }) => {
      progress('half')
      // At times longer than the program waits for it when it closes.
      await aMoment(chance(0.2) ? 40 : 4)
      // One that says what it did must not do it once nobody waits for it any more.
      if (abortSignal!.aborted && (certain || chance(0.5))) return { data: 'interrupted', isError: true }
      did.push(callId)
      return 'done'
    }, more(did))],
    onToolCall: (): Decision => ({ action: calm ? 'allow' : pick(['allow', 'allow', 'suspend', 'suspend', 'deny']) }),
  }
  const reply = async (chat: Session, { turns, calls }: Turn): Promise<AfterTurn> => {
    // Nothing is added to the calls while the program is asked.
    const [told, had] = [calls.map(({ callId }) => callId), callsIn(await whole(chat))]
    if (String(told) !== String(had)) problems.push(`told of the calls ${told.join()} when there were ${had.join()}`)
    if (turns < 1 || calls.some(({ turn }, i) => turn < (calls[i - 1]?.turn ?? 1) || turn > turns)) problems.push(`calls of the turns ${calls.map(({ turn }) => turn).join()} in turn ${turns}`)
    if (calm) return undefined
    return pick<() => AfterTurn | Promise<AfterTurn>>([
      () => undefined, () => undefined, () => undefined, () => aMoment(),
      () => ({ say: `say ${words++}` }), () => aMoment().then(() => ({ say: `say ${words++}` })),
      () => ({ say: `last ${words++}`, last: true }), () => ({ stop: 'enough' }),
      () => { throw new Error('out of order') },
      () => new Promise<never>(() => {}),
      ...(gentle ? [] : [() => chat.stop().then(() => ({ say: 'never said' }))]),
    ])()
  }

  for (let life = 0; life < 3; life++) {
    const windows: Screen[] = []
    const opening: Screen[] = []
    const onAsk = (ask: Ask): void => {
      const before = asks.get(ask.id)
      if (before ? !NEXT[before.state].includes(ask.state) : ask.state !== 'waiting') problems.push(`an ask that was ${String(before?.state)} is ${ask.state}`)
      asks.set(ask.id, ask)
      for (const window of opening) window.asked(ask)
    }
    const oma = new OpenMultiAgent({ store, onAsk }, { retryDelaysMs: [1, 2], stopWaitMs: pick([1, 50]) })
    const chat: Session = oma.openSession('a', agent, { onTurn: (turn) => reply(chat, turn) })
    const pending: Promise<unknown>[] = []
    const act = (does: () => Promise<unknown>, into = pending): void => {
      into.push(does().catch((error: { readonly code?: string }) => {
        if (error.code !== 'SESSION_STORE_FULL' && error.code !== 'SESSION_CLOSED') throw error
      }))
    }
    /** They may take until somebody has answered an ask, which nobody has to. */
    const handed: Promise<unknown>[] = []
    const handIn = async (id = pick([undefined, `d${words++}`, ...works.keys()])): Promise<void> => {
      const unwanted = new AbortController()
      if (!calm && chance(gentle ? 0.05 : 0.2)) void aMoment(20).then(() => unwanted.abort(new Error('unwanted')))
      if (id !== undefined) works.set(id, works.get(id))
      const result = await chat.do(id ?? `d${words++}`, { id, abortSignal: unwanted.signal })
      const { ok, output, tokens, error } = result
      if (ok !== (error === undefined)) problems.push(`work that is ${ok ? '' : 'not '}done with the error ${String(error)}`)
      if (id === undefined || !ok) return
      const before = works.get(id)
      if (before && JSON.stringify([output, tokens]) !== JSON.stringify([before.output, before.tokens])) problems.push(`${id} came to ${output}, and to ${before.output} before`)
      works.set(id, before ?? result)
      if (!(await whole(chat)).some((entry) => entry.kind === 'answer' && entry.words === output && !entry.midway && !entry.cut)) problems.push(`${id} came to ${output}, which nobody has said`)
    }

    const openWindow = async (): Promise<void> => {
      const window = new Screen()
      // It hears of asks from the start, like of everything else.
      opening.push(window)
      await window.open(chat)
      windows.push(window)
    }
    const respond = async (to: readonly Ask[]): Promise<void> => {
      if (to.length === 0) return
      const { id } = pick(to)
      const answer = pick([oma.approve, oma.approve, oma.reject, oma.cancel, oma.alreadyDone])
      if (await answer.call(oma, id)) counted.set(id, (counted.get(id) ?? 0) + 1)
    }
    await openWindow()
    store.failing = gentle ? 0 : pick([0, 0, 0.02])
    chat.on((event) => {
      // Some do not wait a moment.
      if (!calm && event.type === 'error' && chance(0.3)) act(() => chat.goOn())
      if (!calm && chance(0.03)) act(openWindow)
      if (event.type !== 'entry') return
      // By the time somebody hears of an entry, nothing else may contradict it.
      const { entry } = event
      let state: State | undefined
      chat.on((first) => { if (first.type === 'state') state ??= first.state })()
      if (state === undefined) return
      if (entry.kind === 'tool' && state.calls.some(({ callId }) => callId === entry.callId)) problems.push(`${line(entry)} is done and still there`)
      if (entry.kind === 'answer' && state.text !== undefined) problems.push(`${line(entry)} is said and still being said`)
      if (entry.kind === 'said' && state.unread.some(({ words: said }) => said === entry.words)) problems.push(`${line(entry)} is taken in and still waiting`)
      if ((entry.kind === 'said' || entry.kind === 'nudge') && state.doing !== 'working') problems.push(`${line(entry)} is taken in by a session that is ${state.doing}`)
    })
    for (let i = 0; i < 12; i++) {
      act(pick([
        () => chat.say(`w${words++}`), () => chat.say(`w${words++}`), () => chat.say(`w${words++}`), () => chat.say(`w${words++}`, { after: true }),
        () => chat.note(`n${words++}`), () => chat.goOn(), () => chat.goOn(), openWindow, ...(gentle ? [] : [() => chat.stop(), () => chat.startOver()]),
        // To one that is open, or was a moment ago.
        () => oma.asks().then(({ items }) => respond(items)), () => respond([...asks.values()]),
        () => oma.asks().then(({ items }) => Promise.all([respond(items), respond(items)])),
      ]))
      if (chance(0.3)) act(handIn, handed)
      if (chance(0.7)) await aMoment(8)
    }
    if (life === 2) {
      store.failing = 0
      calm = true
      await chat.stop()
      await until('everything is answered', async () => {
        const { doing, unread } = await chat.state()
        if (doing === 'failed' || doing === 'stopped') await chat.goOn()
        await respond([...asks.values()].filter(open))
        return doing === 'idle' && unread.length === 0
      })
      const all = Promise.all(handed).then(() => true)
      if (!await Promise.race([all, sleep(5_000)])) problems.push('somebody still waits for work')
      // Whatever became of it on the way, it can be done now.
      for (const id of works.keys()) {
        // Unless the model has used up its output before it said anything.
        for (let tries = 0; !works.get(id) && tries < 9; tries++) await handIn(id)
        await handIn(id)
        if (!works.get(id)) problems.push(`${id} is not done although nobody stands in its way`)
      }
      const shown = await whole(chat)
      expect((await oma.asks({ all: true })).items).toEqual([...asks.values()].reverse())
      for (const window of windows) expect(window.history()).toEqual(shown)
      problems.push(...ranAfterTheLast(shown).map((text) => `ran after the last answer: ${text}`))
    }
    for (let done = 0; done < pending.length;) await Promise.all(pending.slice(done, done = pending.length))
    await oma.close().catch(() => {})
    store.failing = 0
    if (!await Promise.race([Promise.all(handed).then(() => true), sleep(5_000)])) problems.push('somebody waits for work of a session that is closed')

    // Only an answer that waits for the word of the program is neither in the history nor void.
    const waiting = (await store.load('a'))?.loop?.state.answer?.words ?? ''
    const numbers = (await history(store, 'a')).map(({ id }) => id)
    for (const window of windows) {
      problems.push(...window.disagreed)
      if (window.last !== undefined) problems.push(`nobody said that the round was over with "${window.last}"`)
      if (window.draft !== waiting) problems.push(`"${window.draft}" left in a window, and not "${String(waiting)}"`)
      if (String([...window.entries.keys()].sort((a, b) => a - b)) !== String(numbers)) problems.push(`entries ${[...window.entries.keys()].join()} in a window, and ${numbers.join()} in the history`)
    }
  }

  // What was done was done once, and what nobody agreed to was not.
  const all = await history(store, 'a')
  for (const { kind, detail = {} } of all) {
    const [id, ok, unsure] = [detail['callId'] as string, detail['ok'], detail['unsure']]
    if (kind !== 'tool' || detail['askId'] !== undefined) continue
    if (onlyOnce && times(id) > 1) problems.push(`a call was made ${times(id)} times`)
    if (ok && times(id) === 0) problems.push('a call that was not made has a result')
    if (unsure && certain) problems.push('nobody knows about a call, and it could have been known')
  }
  for (const { id, state, answers } of asks.values()) {
    const agreed = answers.filter(({ kind }) => kind === 'approved').length
    const said = `an ask that is ${state} after ${answers.map(({ kind }) => kind).join()}`
    if (open(asks.get(id)!)) problems.push(`${said} is still open`)
    // Those that nobody gave came with work that was not wanted any more.
    if (answers.filter(({ note }) => note === undefined).length !== (counted.get(id) ?? 0)) problems.push(`${said} got ${String(counted.get(id))} answers`)
    if (agreed === 0 && times(id) > 0) problems.push(`${said} was done all the same`)
    if (onlyOnce && times(id) > agreed) problems.push(`${said} was done ${times(id)} times`)
    if (state === 'done' && answers.at(-1)!.kind !== 'already done' && times(id) === 0) problems.push(`${said} was not done`)
    const about = all.filter(({ detail }) => detail?.['askId'] === id)
    const reports = about.filter(({ kind, words: told }) => kind === 'report' && !textOf(told).includes('it is not known whether'))
    if (reports.length !== 1) problems.push(`${said} was told of ${reports.length} times`)
    if (about.filter(({ kind }) => kind === 'ask').length !== 1) problems.push(`${said} is not in the history once`)
  }
  const { asks: left, acts } = (await store.load('a'))!
  if (left.length + acts.length > 0) problems.push(`${left.length} asks and ${acts.length} acts are left`)

  // The model has been told what the history says since it last started over, in that order.
  const since = all.slice(all.findLastIndex(({ kind }) => kind === 'fresh') + 1)
  const quiet = (entry: (typeof all)[number]): boolean => entry.kind === 'note' || (entry.kind === 'report' && QUIET.test(textOf(entry.words)))
  const notes = new Set(all.flatMap((entry) => quiet(entry) ? textOf(entry.words) : []))
  const told = since.flatMap((entry) =>
    ['said', 'nudge', 'answer', 'report'].includes(entry.kind) && !quiet(entry) && !entry.detail?.['cut'] ? textOf(entry.words).trim() || [] : [])
  const { context = [] } = await store.load('a') ?? {}
  const shown = context.flatMap(({ content }) => content.flatMap((block) => block.type === 'text' ? block.text.trim() : []))
    .filter((text) => !notes.has(text))
  if (String(told) !== String(shown)) problems.push(`the history has ${told.join()} and the model ${shown.join()}`)
  // Work that was given up is handed in again in the same words.
  const once = all.flatMap(({ kind, words: said }) => (kind === 'nudge' || kind === 'said') && !/^(Go on\.|Nothing that|d)/.test(textOf(said)) ? textOf(said) : [])
  if (new Set(once).size !== once.length) problems.push(`twice in ${once.join()}`)
  expect(problems).toEqual([])
}

it(`has a history, a window, and a conversation that agree with each other, in ${RUNS} runs`, async () => {
  let next = 0
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (next++ < RUNS) await oneRun()
  }))
}, 30_000 + RUNS * 200)
