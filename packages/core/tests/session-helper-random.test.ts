/**
 * Sessions that have one another do pieces of work while anything may happen to any
 * of them: people talk to them, hand in work, lose interest in it, stop them, put them
 * down, and agree to things or not, model calls fail, the budget runs out, the store is
 * slow or full, and the program is closed or killed. Whatever comes of it, nobody waits
 * for ever, each end is heard of by whoever it is for and by nobody else, nothing is
 * done that nobody has agreed to, or done twice, and the journal of each session
 * explains all that its model was told.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { InMemoryRunJournal, verifyRun, type RunJournal } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError, type SessionStore, type StoredEntry, type StoredSession } from '../src/session/store.js'
import type { Ask, Decision, Result, Session, SessionAgent, SessionOptions, Tool } from '../src/session/types.js'
import { textOf, tool } from './helpers/session-kit.js'
import { flaws, scripted } from './helpers/session-screen.js'
import { history } from './helpers/session-store-kit.js'

// OMA_SESSION_RUNS=2000 npx vitest run tests/session-helper-random.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 60)

const chance = (of: number): boolean => Math.random() < of
const pick = <T>(of: readonly T[]): T => of[Math.floor(Math.random() * of.length)]!
const aMoment = (ms = 4): Promise<void> => sleep(Math.random() * ms)
const never = (): Promise<never> => new Promise(() => {})

/** The ends of a session: those that the one above it has to hear of, and those that it may. */
interface Ends { readonly reported: string[]; readonly perhaps: string[] }

type Commit = MemorySessionStore['commit']

/** Outlives the programs, and keeps account of how the sessions end. */
class Store extends MemorySessionStore {
  readonly ends = new Map<string, Ends>()
  #tail: Promise<unknown> = Promise.resolve()

  /** One after the other, and nothing for a program that is dead by then. */
  write(args: Parameters<Commit>, isDead: () => boolean): ReturnType<Commit> {
    const written = this.#tail.then(() => isDead() ? undefined : this.#write(args))
    this.#tail = written.catch(() => {})
    return written.then((result) => result ?? never())
  }

  async #write(args: Parameters<Commit>): ReturnType<Commit> {
    const before = new Map(await Promise.all(args[0].map(async ({ session }) => [session, await super.load(session)] as const)))
    const result = await super.commit(...args)
    for (const { session, entries = [], state } of args[0]) {
      const { loop, record } = before.get(session) ?? {} as Partial<StoredSession>
      const work = record?.work ?? []
      const inHand = loop ? work.filter((one) => one.inHand) : []
      const { reported, perhaps } = endsOf(this.ends, session)
      // It is for the one above when that has said something, and otherwise for whoever
      // can ask for it by its id. The store cannot tell whether anybody waits for one without.
      const ends = inHand.some(({ above }) => above) ? reported : inHand.some(({ named }) => named) ? undefined
        : inHand.length > 0 ? perhaps : reported
      for (const { kind, detail, words } of entries) {
        if (kind === 'answer' && !detail?.['midway'] && !detail?.['cut']) ends?.push(words as string)
      }
      // With no round under way, it may have been about what somebody waits for. And it
      // may be the end of more than what is in hand.
      if (state?.error) (loop && ends ? ends : perhaps).push(state.error.message!)
    }
    return result
  }
  override async close(): Promise<void> {}
}

function endsOf(ends: Map<string, Ends>, session: string): Ends {
  if (!ends.has(session)) ends.set(session, { reported: [], perhaps: [] })
  return ends.get(session)!
}

interface Life {
  /** Slow at times, and has no room left at times. */
  readonly store: SessionStore
  failing: number
  isDead: boolean
}

/** What one program sees of the store, until it dies. */
function lifeOf(store: Store): Life {
  const commit = async (...args: Parameters<Commit>): ReturnType<Commit> => {
    if (chance(0.3)) await aMoment()
    if (chance(life.failing)) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    const result = await store.write(args, () => life.isDead)
    if (chance(0.2)) await aMoment()
    return result
  }
  const life: Life = {
    failing: 0,
    isDead: false,
    store: new Proxy(store, {
      get(target, key) {
        const value: unknown = key === 'commit' ? commit : Reflect.get(target, key)
        if (typeof value !== 'function') return value
        return async (...given: unknown[]) => {
          if (life.isDead) return never()
          const result: unknown = await value.apply(target, given)
          return life.isDead ? never() : result
        }
      },
    }) as SessionStore,
  }
  return life
}

/** What the tool that sends letters says about itself. */
const KINDS: readonly { readonly more: (did: readonly string[]) => Partial<Tool>; readonly once: boolean; readonly certain: boolean }[] = [
  { more: () => ({}), once: true, certain: false },
  { more: () => ({ repeatable: true }), once: false, certain: false },
  {
    more: (did) => ({ lookBack: async (_given, { callId }) => did.includes(callId) ? { done: true, result: { data: 'sent' } } : { done: false } }),
    once: true, certain: true,
  },
]

const isOpen = ({ state }: Ask): boolean => state === 'waiting' || state === 'doing' || state === 'unsure'
const codeOf = (error: unknown): string | undefined => (error as { readonly code?: string } | undefined)?.code
const EXPECTED = ['SESSION_STORE_FULL', 'SESSION_CLOSED', 'SESSION_TOO_DEEP', 'SESSION_NOT_OPEN']

async function oneRun(): Promise<void> {
  const store = new Store()
  const journals = new Map<string, InMemoryRunJournal>()
  const problems: string[] = []
  let [words, requests, calm, killed] = [0, 0, false, false]
  /** Nobody stops anything, so that more gets done. */
  const gentle = chance(0.5)
  const { more, once, certain } = pick(KINDS)
  const did: string[] = []
  const asks = new Map<string, Ask>()
  /** What tools were told that their helpers had done, by session. */
  const told: { readonly name: string; readonly result: Result }[] = []

  const agentOf = (own: Life): SessionAgent => {
    /** Nothing happens in a dead program. */
    const alive = async (ms?: number): Promise<void> => {
      await aMoment(ms)
      if (own.isDead) await never()
    }
    return {
      name: 'helper',
      model: 'scripted-1',
      adapter: scripted(async function* (n, messages) {
        requests++
        problems.push(...flaws(messages))
        if (chance(0.5)) await alive()
        yield `a${n}.${words++}`
        if (!calm && chance(0.08)) throw Object.assign(new Error(`failed ${words++}`), { status: pick([503, 401]) })
        if (chance(calm ? 0.85 : 0.45)) return {}
        const call = () => pick<readonly [string, object]>([
          ['help', { name: pick(['h1', 'h2']) }], ['help', { name: pick(['h1', 'h2']), twice: true }], ['out', { name: pick(['b1', 'b2']) }], ['send', { n: words++ }],
        ])
        return { calls: (chance(0.3) ? [call(), call()] : [call()]) as never }
      }),
      customTools: [
        {
          ...tool('help', async ({ name, twice }, { start }) => {
            const helper = await start(String(name))
            const results = [await helper.do(`w${words++}`, !calm && chance(0.05) ? { abortSignal: AbortSignal.timeout(5) } : {})]
            if (twice) results.push(await helper.do(`w${words++}`))
            await alive()
            for (const result of results) told.push({ name: helper.name, result })
            return results.map(({ ok, output }) => `${ok ? 'ok' : 'not ok'} ${output}`).join()
          }),
          repeatable: true,
        },
        {
          ...tool('out', async ({ name }, { start }) => {
            await start(String(name), `w${words++}`)
            await alive()
            return 'out'
          }),
          repeatable: true,
        },
        tool('send', async (_input, { callId, abortSignal }) => {
          await alive(chance(0.1) ? 40 : 4)
          // One that says what it did must not do it once nobody waits for it any more.
          if (abortSignal!.aborted && (certain || chance(0.5))) return { data: 'interrupted', isError: true }
          did.push(callId)
          await alive()
          return 'sent'
        }, more(did)),
      ],
      onToolCall: ({ toolName }): Decision => ({ action: toolName === 'send' && !calm ? pick(['allow', 'suspend', 'suspend', 'deny']) : 'allow' }),
    }
  }

  const works = new Map<string, Result | undefined>()
  for (let lives = 0; lives < 4; lives++) {
    const own = lifeOf(store)
    const agent = agentOf(own)
    const pending: Promise<unknown>[] = []
    const handed: Promise<unknown>[] = []
    const act = (does: () => Promise<unknown>, into = pending): void => {
      into.push(does().catch((error: unknown) => {
        if (!EXPECTED.includes(codeOf(error)!)) throw error
      }))
    }
    const settled = async (): Promise<void> => {
      for (let done = 0; done < pending.length;) await Promise.all(pending.slice(done, done = pending.length))
    }
    const oma: OpenMultiAgent = new OpenMultiAgent({
      store: own.store, onAsk: (ask) => { if (!own.isDead) asks.set(ask.id, ask) },
    }, { retryDelaysMs: [1, 2], stopWaitMs: pick([1, 50]) })
    const taken = new Map<string, RunJournal>()
    /** It outlives the program, which writes nothing more to it once it is dead. */
    const journal = (name: string): RunJournal => {
      if (!journals.has(name)) journals.set(name, new InMemoryRunJournal())
      const all = journals.get(name)!
      if (!taken.has(name)) {
        taken.set(name, {
          append: async (events) => own.isDead ? never() : all.append(events),
          readFrom: async (seq) => own.isDead ? never() : all.readFrom(seq),
          close: async () => {},
        })
      }
      return taken.get(name)!
    }
    const open = (name: string, options?: SessionOptions): Session => oma.openSession(name, agent, { ...options, journal })
    const limit = (): SessionOptions | undefined => pick([undefined, undefined, undefined, { maxTokenBudget: 15 * Math.ceil(Math.random() * 60) }])
    const respond = async (to: readonly Ask[]): Promise<void> => {
      if (to.length > 0) await (calm ? oma.approve : pick([oma.approve, oma.approve, oma.reject, oma.cancel, oma.alreadyDone])).call(oma, pick(to).id)
    }
    const handIn = async (name: string, id = pick([undefined, `d${words++}`, ...[...works.keys()].flatMap((key) => key.startsWith(`${name} `) ? key.slice(name.length + 1) : [])])): Promise<void> => {
      const unwanted = new AbortController()
      if (!calm && chance(gentle ? 0.05 : 0.25)) void aMoment(20).then(() => unwanted.abort(new Error('unwanted')))
      const key = `${name} ${String(id)}`
      if (id !== undefined) works.set(key, works.get(key))
      const result = await open(name).do(id ?? `w${words++}`, { id, abortSignal: unwanted.signal })
      if (result.ok !== (result.error === undefined)) problems.push(`work that is ${result.ok ? '' : 'not '}done with the error ${String(result.error)}`)
      if (id === undefined || !result.ok) return
      const before = works.get(key)
      if (before && JSON.stringify([before.output, before.tokens]) !== JSON.stringify([result.output, result.tokens])) problems.push(`${key} came to ${result.output}, and to ${before.output} before`)
      works.set(key, before ?? result)
    }

    // In any order, also those further down before those above them.
    for (const name of [...await oma.unfinished(), 'main'].sort(() => Math.random() - 0.5)) open(name, name === 'main' ? limit() : undefined)
    own.failing = gentle ? 0 : pick([0, 0, 0.01])

    for (let i = 0; i < 14; i++) {
      const name = pick(['main', ...(await store.sessions()).map((record) => record.name)])
      const session = open(name)
      act(pick([
        () => session.say(`w${words++}`), () => session.note(`n${words++}`), () => session.goOn(), () => session.goOn(),
        () => session.close(), () => session.start('h1').then(() => {}), async () => void open('main', limit()),
        ...(gentle ? [] : [() => session.stop(), () => session.stop(), () => session.startOver()]),
        () => oma.asks().then(({ items }) => respond(items)), () => oma.asks().then(({ items }) => respond(items)), () => respond([...asks.values()]),
      ]))
      if (chance(0.5)) act(() => handIn(name), handed)
      if (chance(0.6)) await aMoment(6)
    }

    if (lives < 3 && chance(0.5)) {
      // A kill. What it had under way is never heard of again.
      own.isDead = killed = true
      continue
    }
    if (lives === 3) {
      own.failing = 0
      calm = true
      await settled()
      open('main', { maxTokenBudget: Infinity })
      let over = false
      void Promise.all(handed).then(() => { over = true }, () => {})
      const calmDown = async (): Promise<void> => {
        for (const end = Date.now() + 15_000; ;) {
          for (const { name } of await store.sessions()) {
            const session = open(name)
            const { doing, error } = await session.state()
            // With the limit gone, those go on by themselves.
            if (doing === 'stopped' || (doing === 'failed' && codeOf(error) !== 'TOKEN_BUDGET_EXCEEDED')) await session.goOn()
          }
          await respond((await oma.asks()).items)
          await settled()
          if (over && (await oma.unfinished()).length === 0) return
          if (Date.now() > end) {
            const states = await Promise.all((await store.sessions()).map(async ({ name }) => {
              const { record, queue, loop } = (await store.load(name))!
              return `${name} is ${(await open(name).state()).doing} with ${JSON.stringify([record.work, queue, loop?.state.phase])}`
            }))
            return void problems.push(`it does not come to an end, and ${over ? 'nobody waits' : 'somebody waits'}`, ...states)
          }
          await aMoment()
        }
      }
      await calmDown()
      // Whatever became of it on the way, it can be done now.
      if (problems.length === 0) {
        for (const key of works.keys()) {
          const [name, id] = key.split(' ') as [string, string]
          const agreeing = setInterval(() => { void oma.asks().then(({ items }) => respond(items)).catch(() => {}) }, 2)
          for (let tries = 0; !works.get(key) && tries < 9; tries++) await handIn(name, id)
          clearInterval(agreeing)
          if (!works.get(key)) problems.push(`${key} is not done although nobody stands in its way`)
        }
        // And some of that may have set others going.
        await calmDown()
      }
      const records = await store.sessions()
      const spent = records.map((record) => record.spent.input_tokens + record.spent.output_tokens).reduce((a, b) => a + b, 0)
      const { spentInAll } = await open('main').state()
      if (spentInAll.input_tokens + spentInAll.output_tokens !== spent) problems.push(`${JSON.stringify(spentInAll)} spent in all, and ${spent} in the store`)
    }
    await settled()
    await oma.close().catch(() => {})
    await settled()
    if (!await Promise.race([Promise.all(handed).then(() => true), sleep(5_000)])) problems.push('somebody waits for work of a session that is closed')
  }

  for (const { name, parent } of await store.sessions()) {
    const all = await history(store, name)
    const { asks: left, acts, record, queue: items, loop } = (await store.load(name))!
    const queue = items.filter(({ kind }) => kind !== 'note')
    if (left.length + acts.length + queue.length + (loop ? 1 : 0) > 0) problems.push(`${name} is not done: ${JSON.stringify([left, acts, queue, loop])}`)
    if (record.work?.some((one) => one.named || one.inHand)) problems.push(`${name} still has work: ${JSON.stringify(record.work)}`)
    // The id of a call is used for one piece of work, whatever becomes of that.
    const keys = all.flatMap(({ kind, key }: StoredEntry) => kind === 'said' && key !== undefined && !key.startsWith('d') ? key : [])
    if (new Set(keys).size !== keys.length) problems.push(`${name} was told something twice: ${keys.join()}`)
    if (parent === undefined) continue
    const { reported, perhaps } = endsOf(store.ends, name)
    const heard = (await history(store, parent)).flatMap(({ kind, detail, words: said }) =>
      kind === 'report' && detail?.['from'] === name && detail['askId'] === undefined ? textOf(said) : [])
    const unasked = [...heard]
    for (const end of reported) {
      const at = unasked.indexOf(end)
      if (at < 0) problems.push(`${parent} has not heard that ${name} came to "${end}"`)
      else unasked.splice(at, 1)
    }
    for (const end of perhaps) if (unasked.includes(end)) unasked.splice(unasked.indexOf(end), 1)
    if (unasked.length > 0) problems.push(`${parent} has heard that ${name} came to ${unasked.join()}, which was for somebody else`)
  }
  for (const [name, journal] of journals) {
    const { failures, inconclusive, stats } = await verifyRun(journal)
    problems.push(...[...failures, ...inconclusive].map((what) => `the journal of ${name}: ${JSON.stringify(what)}`))
    requests -= stats.requests
  }
  // A kill takes some of them with it, and one that is cancelled right away may not have got as far as the model.
  if (!killed && requests > 0) problems.push(`${requests} requests are in no journal`)
  for (const { name, result: { ok, output } } of told) {
    const all = await history(store, name)
    if (ok && !all.some(({ kind, words: said, detail }) => kind === 'answer' && said === output && !detail?.['midway'] && !detail?.['cut'])) problems.push(`${name} was said to have said "${output}"`)
  }
  for (const { id, state, answers } of asks.values()) {
    const agreed = answers.filter(({ kind }) => kind === 'approved').length
    const times = did.filter((one) => one === id).length
    const said = `an ask that is ${state} after ${answers.map(({ kind }) => kind).join()}`
    // Before a program that died, one that may be done twice could have been allowed.
    if (once && times > agreed) problems.push(`${said} was done ${times} times`)
  }
  for (const { kind, detail } of (await Promise.all((await store.sessions()).map(({ name }) => history(store, name)))).flat()) {
    const times = did.filter((one) => one === detail?.['callId']).length
    if (kind === 'tool' && detail!['tool'] === 'send' && detail!['askId'] === undefined && once && times > 1) problems.push(`a letter was sent ${times} times`)
  }
  for (const ask of (await store.asks({ all: true })).items) if (isOpen({ ...asks.get(ask.id)!, state: ask.state })) problems.push(`an ask is still ${ask.state}`)
  expect(problems).toEqual([])
}

it(`do what they are asked to, or say why not, in ${RUNS} runs`, async () => {
  let next = 0
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (next++ < RUNS) await oneRun()
  }))
}, 30_000 + RUNS * 300)
