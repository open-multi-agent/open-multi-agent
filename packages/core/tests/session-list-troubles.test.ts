/**
 * Lists of steps that something gets in the way of: a store without room, agents and
 * tools that are not there any more, tools that do not listen, and another list that is
 * handed in before the last one has come to rest. Programs that die at every moment are
 * in `session-list-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { InMemoryRunJournal } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError, type StoredSession } from '../src/session/store.js'
import { SessionError, type Ask, type Decision, type ListResult, type Session, type SessionEvent, type Step, type StepStands, type Team, type TeamAgent, type TeamSession, type Tool } from '../src/session/types.js'
import { agentFor, answer, atRest, countingFetch, shape, stored, tool, until, use, type Answer, type Model } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { Program, World } from './helpers/session-lives.js'
import { Screen, scripted, whole } from './helpers/session-screen.js'
import { about, stands, step, type About } from './helpers/session-steps-kit.js'

const lab = useLab()

/** Answers each request by what it is about. */
const model = (script: (about: About) => Answer | Promise<Answer> = ({ step: of }) => answer(`did ${of}`)): Promise<Model> =>
  lab.model((messages) => script(about(messages)))
/** Uses this tool in step A, and has done every other step at once. */
const using = (name: string): Promise<Model> => model(({ step: of, used }) => of === 'A' && used === 0 ? use([name]) : answer(`did ${of}`))
const teamOf = (llm: Model, more: Parameters<typeof agentFor>[1] = {}): Team => ({ agents: [agentFor(llm, { name: 'p', ...more })] })
const suspend = (): Decision => ({ action: 'suspend' })
const now = async (session: Session): Promise<string> => stands((await session.state()).steps ?? [])
const code = ({ error }: Pick<ListResult, 'error'>): unknown => (error as { readonly code?: unknown } | undefined)?.code
const cost = (calls: number) => ({ input_tokens: 500 * calls, output_tokens: 100 * calls })

/** Keeps what it has for the next program. */
class Store extends MemorySessionStore {
  full = false
  ms = 0
  override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
    if (this.ms > 0) await sleep(this.ms)
    if (this.full) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    return super.commit(...args)
  }
  override async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------

describe('a list whose store is full for a moment', () => {
  const LIST = [step('A'), step('B', { dependsOn: ['A'] })]

  it.each([['with', 'one'], ['without', undefined]])('goes on when it is handed in again %s an id', async (_how, id) => {
    const store = new Store()
    const llm = await model(({ step: of }) => {
      if (llm.requests.length === 1) store.full = true
      return answer(`did ${of}`)
    })
    const release = lab.program({}, { store }).openSession('release', teamOf(llm))
    expect(code(await release.do(LIST, { id }))).toBe('SESSION_STORE_FULL')
    expect((await release.state()).doing).toBe('failed')
    store.full = false
    expect(await release.do(LIST, { id })).toMatchObject({ ok: true, output: 'did B' })
    expect((await release.state()).doing).toBe('idle')
  })

  it('is done when it is handed in again, which could not be stored the first time', async () => {
    const store = new Store()
    const release = lab.program({}, { store }).openSession('release', teamOf(await model()))
    await release.state()
    store.full = true
    expect(code(await release.do(LIST, { id: 'one' }))).toBe('SESSION_STORE_FULL')
    store.full = false
    expect(await release.do(LIST, { id: 'one' })).toMatchObject({ ok: true, output: 'did B' })
  })

  it('goes on when its budget is raised in the moment in which it runs out, and that takes a while to be stored', async () => {
    const store = new Store()
    const llm = await model()
    const oma = lab.program({}, { store })
    const release = oma.openSession('release', teamOf(llm), { maxTokenBudget: 600 })
    release.on((event) => {
      if (event.type !== 'step' || event.step.id !== 'B' || event.step.state !== 'working' || store.ms > 0) return
      store.ms = 30
      oma.openSession('release', teamOf(llm), { maxTokenBudget: 60_000 })
    })
    expect(await release.do(LIST)).toMatchObject({ ok: true, output: 'did B' })
    expect(llm.requests).toHaveLength(2)
  })

  it('does not send a letter again that is still on its way', async () => {
    const { passed, open } = gate()
    const [began, sent]: string[][] = [[], []]
    const store = new Store()
    const llm = await model(async ({ step: of, used }) => {
      if (of === 'A' && used === 0) return use(['send'])
      if (llm.requests.length === 2) {
        await until('the letter is on its way', () => began!.length === 1)
        store.full = true
      }
      return answer(`did ${of}`)
    })
    const send = tool('send', async (_input, { callId }) => {
      began!.push(callId)
      await passed
      sent!.push(callId)
      return 'it has gone out'
    }, { lookBack: async (_given, { callId }) => sent!.includes(callId) ? { done: true, result: { data: 'sent' } } : { done: false } })
    const release = lab.program({ stopWaitMs: 20 }, { store }).openSession('release', teamOf(llm, { customTools: [send] }))
    expect(code(await release.do([step('A'), step('B')], { id: 'one' }))).toBe('SESSION_STORE_FULL')
    store.full = false
    await release.goOn()
    await sleep(50)
    open()
    await atRest(release)
    expect([await now(release), began!.length, sent!.length]).toEqual(['A done, B done', 1, 1])
    // It has said so itself, and nobody had to find out.
    expect((await whole(release)).flatMap((entry) => entry.kind === 'tool' ? [entry.words] : [])).toEqual(['it has gone out'])
  })

  it('makes a call again that was cut off because of that, as the same call', async () => {
    const ids: string[] = []
    const store = new Store()
    const llm = await model(async ({ step: of, used }) => {
      if (of === 'A' && used === 0) return use(['work'])
      if (llm.requests.length === 2) {
        await until('the tool is at work', () => ids.length === 1)
        store.full = true
      }
      return answer(`did ${of}`)
    })
    const work = tool('work', (_input, { callId, abortSignal }) => new Promise((resolve) => {
      ids.push(callId)
      if (ids.length > 1) return resolve('all of it')
      abortSignal!.addEventListener('abort', () => resolve({ data: 'interrupted', isError: true }))
    }), { repeatable: true })
    const release = lab.program({}, { store }).openSession('release', teamOf(llm, { customTools: [work] }))
    expect(code(await release.do([step('A'), step('B')], { id: 'one' }))).toBe('SESSION_STORE_FULL')
    store.full = false
    expect(await release.do([step('A'), step('B')], { id: 'one' })).toMatchObject({ ok: true })
    expect(ids).toEqual([ids[0], ids[0]])
    expect((await whole(release)).flatMap((entry) => entry.kind === 'tool' ? [entry.words] : [])).toEqual(['all of it'])
  })
})

it('a list has each message of a conversation stored once, however long that gets', async () => {
  let stored = 0
  class Counting extends Store {
    override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
      for (const { steps = [] } of args[0]) for (const { talks = [] } of steps) for (const { items } of talks) stored += items.length
      return super.commit(...args)
    }
  }
  const llm = await model(({ step: of, used }) => used < 12 ? use(['look']) : answer(`did ${of}`))
  const release = lab.program({}, { store: new Counting() }).openSession('release', teamOf(llm, { customTools: [tool('look', () => 'a key')] }))
  expect(await release.do([step('A')])).toMatchObject({ ok: true })
  // What there is to do, and twelve times a call and its result. With its answer the step is done, and nothing of this is kept.
  expect(stored).toBe(1 + 2 * 12)
})

describe('a list that is stopped', () => {
  it('is that at once, also while something is done that somebody has agreed to', async () => {
    const { passed, open } = gate()
    let [ask, sending]: [Ask | undefined, boolean] = [undefined, false]
    const oma = lab.program({ stopWaitMs: 5_000 }, { onAsk: (one) => { ask = one } })
    const send = tool('send', async () => { sending = true; await passed; return 'sent' })
    const release = oma.openSession('release', teamOf(await using('send'), { customTools: [send], onToolCall: suspend }))
    const result = release.do([step('A')])
    await until('somebody is asked', () => ask?.state === 'waiting')
    await oma.approve(ask!.id)
    await until('it is being sent', () => sending)
    const begun = Date.now()
    await release.stop()
    expect(Date.now() - begun).toBeLessThan(2_500)
    expect(code(await result)).toBe('SESSION_STOPPED')
    open()
    await until('it is sent', () => ask!.state === 'done')
  })

  it.each<readonly [string, unknown]>([
    ['an object without words for the model', { data: { sent: 3 }, isError: true }],
    ['the same and no error', { data: { sent: 3 } }],
    ['an error with pictures in it', { data: 'x', modelOutput: [], isError: true }],
  ])('goes on later, whatever a tool says when it is told to stop: %s', async (_what, given) => {
    let working = false
    const work: Tool = {
      ...tool('work', () => ''),
      execute: async (_input, { abortSignal }) => {
        working = true
        await until('it is told to stop', () => abortSignal!.aborted)
        return given as never
      },
    }
    const release = lab.program().openSession('release', teamOf(await using('work'), { customTools: [work] }))
    const first = release.do([step('A')], { id: 'one' })
    await until('the tool is at work', () => working)
    await release.stop()
    expect(code(await first)).toBe('SESSION_STOPPED')
    expect(await release.do([step('A')], { id: 'one' })).toMatchObject({ ok: true, output: 'did A' })
  })

  it('asks nobody any more, also when that was just being decided', async () => {
    const store = new Store()
    store.ms = 20
    const oma = lab.program({}, { store, onAsk: () => {} })
    const sessions: unknown[] = []
    let stopped: Promise<unknown> | undefined
    const release: TeamSession = oma.openSession('release', teamOf(await using('send'), {
      customTools: [tool('send', () => 'sent')],
      onToolCall: ({ session }) => {
        sessions.push(session)
        // That it is stopped takes a while to be stored, and the call has gone on by then.
        stopped = release.stop()
        return { action: 'suspend' }
      },
    }))
    expect(code(await release.do([step('A')]))).toBe('SESSION_STOPPED')
    await stopped
    expect([(await oma.asks({ all: true })).items, sessions]).toEqual([[], ['release']])
  })

  it.each([['in time', 300], ['late, and in time for what is stored last', 1]])('keeps what a tool comes to after all once it was told to stop, and does not call it again: %s', async (_when, stopWaitMs) => {
    const store = new Store()
    let calls = 0
    const work = tool('work', async (_input, { abortSignal }) => {
      calls++
      await until('it is told to stop', () => abortSignal!.aborted)
      await sleep(20)
      return 'found it'
    }, { repeatable: true })
    const llm = await using('work')
    const first = lab.program({ stopWaitMs }, { store })
    const team = teamOf(llm, { customTools: [work] })
    first.openSession('release', team).do([step('A')], { id: 'one' }).catch(() => {})
    await until('the tool is at work', () => calls === 1)
    // Something else is being stored, and takes a while.
    store.ms = 200
    first.openSession('release', team, { maxTokenBudget: 1_000_000 })
    await sleep(5)
    await first.close()
    store.ms = 0
    expect(await lab.program({}, { store }).openSession('release', teamOf(llm, { customTools: [work] })).do([step('A')], { id: 'one' })).toMatchObject({ ok: true, output: 'did A' })
    expect([calls, llm.asked().at(-1)!.at(-1)]).toEqual([1, 'user: [found it]'])
  })

  it('does not say that it is going to ask its model again', async () => {
    const llm = await model(() => 'silence')
    const release = lab.program().openSession('release', teamOf(llm))
    const seen: string[] = []
    release.on((event) => {
      if (event.type === 'step') seen.push(`step ${event.step.state} ${event.step.retryAt === undefined ? '' : 'for now'}`)
      if (event.type === 'state') seen.push(`${event.state.doing} ${event.state.steps?.[0]?.retryAt === undefined ? '' : 'for now'}`)
    })
    void release.do([step('A')])
    await until('the model is asked', () => llm.requests.length === 1)
    await release.stop()
    expect(seen.map((text) => text.trim())).toEqual(['idle', 'step waiting', 'working', 'step working', 'working', 'stopped'])
  })

  it.each(['stop', 'startOver'] as const)('says that it does not try again any more when it was going to, and somebody calls %s()', async (how) => {
    const release = lab.program({ retryDelaysMs: [60_000] }).openSession('release', teamOf(await model(() => ({ status: 503 }))))
    const window = await Screen.open(release)
    void release.do([step('A')])
    await until('it waits', () => window.steps?.get('A')?.retryAt !== undefined)
    await release[how]()
    const told = window.events.flatMap((event) => event.type === 'step' ? event.step : [])
    expect(told.at(-1)).toEqual({ id: 'A', title: 'A', state: 'working' })
    expect([window.disagreed, window.missed(await release.state())]).toEqual([[], []])
  })

  it('is no longer one that has failed', async () => {
    const oma = lab.program()
    const release = oma.openSession('release', teamOf(await model(() => ({ status: 401 }))))
    expect(await release.do([step('A')])).toMatchObject({ ok: false })
    expect([(await release.state()).doing, await oma.unfinished()]).toEqual(['failed', ['release']])
    await release.stop()
    expect([(await release.state()).doing, await oma.unfinished()]).toEqual(['stopped', []])
  })

  it('says how its steps stood and what all of it has cost, also when the session is started over', async () => {
    const counting = countingFetch()
    const llm = await model(({ step: of }) => of === 'B' ? 'silence' : answer(`did ${of}`))
    const release = lab.program().openSession('release', teamOf(llm, { fetch: counting.fetch }))
    const result = release.do([step('A'), step('B', { dependsOn: ['A'] })])
    await until('the provider is at work for B', () => counting.responses === 2)
    await release.startOver()
    const { ok, steps, tokens } = await result
    expect([ok, stands(steps), tokens.output_tokens]).toEqual([false, 'A done, B working', cost(1).output_tokens])
    // The call that was cut off is paid for as well.
    expect(tokens.input_tokens).toBeGreaterThan(cost(1).input_tokens)
    expect((await release.state()).spentInAll).toEqual(tokens)
  })

  it('leaves no mark of a tool that did not listen once it is started over', async () => {
    const { passed, open } = gate()
    let working = false
    const oma = lab.program({ stopWaitMs: 20 })
    const release = oma.openSession('release', teamOf(await using('work'), { customTools: [tool('work', async () => { working = true; await passed })] }))
    void release.do([step('A')])
    await until('the tool is at work', () => working)
    await release.startOver()
    open()
    await oma.close()
    const { acts, asks, list, history } = await stored(lab.file, 'release')
    expect([acts, asks, list]).toEqual([[], [], undefined])
    expect(history.map(({ kind }) => kind)).toEqual(['steps', 'tool', 'fresh'])
  })

  it('is put down with everything else when nobody waits for it, also without a name', async () => {
    let [well, signal]: [boolean, AbortSignal | undefined] = [false, undefined]
    const llm = await model(({ used }) => !well ? { status: 401 } : used === 0 ? use(['work']) : answer('ok'))
    const oma = lab.program()
    const release = oma.openSession(teamOf(llm, {
      customTools: [tool('work', (_input, { abortSignal }) => {
        signal = abortSignal
        return until('it is told to stop', () => abortSignal!.aborted)
      })],
    }))
    expect(await release.do([step('A')])).toMatchObject({ ok: false })
    well = true
    await release.goOn()
    await until('the tool is at work', () => signal !== undefined)
    await oma.close()
    expect(signal!.aborted).toBe(true)
  })
})

it.each(['goes on with it', 'begins it from the start'])('what came of a call that can be made again is lost with the disk, so the next program asks anew, whether it %s', async (how) => {
  const store = new Store()
  const forgets = how === 'begins it from the start'
  store.load = async (name): Promise<StoredSession | undefined> => {
    const stored = await MemorySessionStore.prototype.load.call(store, name)
    return !forgets || !stored?.list ? stored
      : { ...stored, list: { ...stored.list, steps: stored.list.steps.map(({ step: { progress: _, ...one }, ...record }) => ({ ...record, step: one })) } }
  }
  const did: string[] = []
  let suspends = false
  const llm = await model(({ used }) => used === 0 ? use(['look']) : answer('ok'))
  const team = teamOf(llm, {
    customTools: [tool('look', (_input, { callId }) => { did.push(callId); store.full = true; return 'seen' }, { repeatable: true })],
    onToolCall: () => ({ action: suspends ? 'suspend' : 'allow' }),
  })
  const first = new OpenMultiAgent({ store })
  expect(code(await first.openSession('release', team).do([step('A')], { id: 'one' }))).toBe('SESSION_STORE_FULL')
  await first.close().catch(() => {})
  store.full = false
  suspends = true

  let ask: Ask | undefined
  const second = lab.program({}, { store, onAsk: (one) => { ask = one } })
  const again = second.openSession('release', team)
  const result = again.do([step('A')], { id: 'one' })
  await until('somebody is asked', () => ask?.state === 'waiting')
  await second.cancel(ask!.id)
  expect(await result).toMatchObject({ ok: true })
  // Nobody had to agree the first time, and nothing was done since they were asked.
  expect(did).toHaveLength(1)
  expect(did.includes(ask!.id)).toBe(!forgets)
  expect((await whole(again)).flatMap((one) => one.kind === 'tool' ? [[one.callId, String(one.words)]] : [])).toEqual([
    // As far as the next program can know.
    ...(forgets ? [[did[0], expect.stringMatching(/was interrupted, because the program ended\. Whether it had done all/)]] : []),
    [ask!.id, 'It was withdrawn. Nothing was done.'],
  ])
})

describe('when what goes with giving something up is refused by the store', () => {
  /** Says so once, as it does when the engine itself has made a mistake. */
  class Refusing extends MemorySessionStore {
    refuses = false
    override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
      if (this.refuses) {
        this.refuses = false
        throw new SessionStoreError('SESSION_STORE_INVALID', 'There is no such ask.')
      }
      return super.commit(...args)
    }
  }

  it.each(['a list', 'a piece of work'])('the session says so and comes to rest, and does not go on with %s without a word', async (what) => {
    const store = new Refusing()
    const signals: AbortSignal[] = []
    const work = tool('work', (_input, { abortSignal }) => {
      signals.push(abortSignal!)
      return until('it is told to stop', () => abortSignal!.aborted)
    })
    const llm = await lab.model(() => use(['work']))
    const oma = lab.program({}, { store })
    const unwanted = new AbortController()
    const options = { abortSignal: unwanted.signal }
    const errors: string[] = []
    const watched = <S extends Session>(session: S): S => {
      session.on((event) => { if (event.type === 'error') errors.push(event.error.message) })
      return session
    }
    const list = what === 'a list' ? watched(oma.openSession('a', teamOf(llm, { customTools: [work] }))) : undefined
    const chat = list ?? watched(oma.openSession('a', agentFor(llm, { customTools: [work] })))
    const result = list ? list.do([step('A')], options) : chat.do('go', options)
    await until('the tool is at work', () => signals.length === 1)
    store.refuses = true
    unwanted.abort(new Error('not wanted'))
    expect(await result).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    await sleep(20)
    expect([errors, (await chat.state()).doing, signals.map(({ aborted }) => aborted)]).toEqual([['There is no such ask.'], 'failed', [true]])
  })
})

describe('a list that is handed in again while it is still coming to rest', () => {
  const listOf = (how: string, words = how): Step[] => ['A', 'B'].map((id) => ({ id, title: `${id} ${how}`, description: `do ${id} ${words}`, assignee: 'p' }))
  const newest = async (session: Session): Promise<readonly Step[]> => (await whole(session)).flatMap((entry) => entry.kind === 'steps' ? [entry.steps] : []).at(-1)!

  it('has a step do what it says now, also when it was just about to begin with what it said before', async () => {
    const prompts: string[] = []
    const llm = await model(({ prompt }) => {
      prompts.push(prompt.split('\n').at(-1)!)
      return answer('done')
    })
    const release = lab.program().openSession('release', teamOf(llm))
    let again: Promise<ListResult> | undefined
    release.on((event) => {
      // In this moment the other one begins as well.
      if (event.type !== 'step' || event.step.state !== 'working' || again) return
      void release.stop()
      again = release.do(listOf('now'), { id: 'one' })
    })
    await release.do(listOf('before'), { id: 'one' })
    expect(await again).toMatchObject({ ok: true })
    // The first one had begun already, so that one is done as it was.
    const [first, second] = await newest(release)
    expect([first, second]).toMatchObject([{ title: 'A now', description: 'do A before' }, { title: 'B now', description: 'do B now' }])
    expect([...new Set(prompts)].sort()).toEqual(['do A before', 'do B now'])
  })

  it('keeps the titles that it was given last, whatever comes of the steps at work', async () => {
    const { passed, open } = gate()
    let working = false
    const work = tool('work', async () => { working = true; await passed })
    const release = lab.program({ stopWaitMs: 10_000 }).openSession('release', teamOf(await using('work'), { customTools: [work] }))
    const seen: string[][] = []
    release.on((event) => { if (event.type === 'state') seen.push((event.state.steps ?? []).map(({ title }) => title)) })
    void release.do([{ ...step('A'), id: 'a' }, { ...step('B'), id: 'b' }], { id: 'one' })
    await until('the tool is at work', () => working)
    void release.stop()
    await until('it is stopped', async () => (await release.state()).doing === 'stopped')
    const again = release.do([{ ...step('A'), id: 'a', title: 'First' }, { ...step('B'), id: 'b', title: 'Second' }], { id: 'one' })
    await until('it goes on', async () => (await release.state()).doing === 'working')
    open()
    expect((await again).steps).toMatchObject([{ title: 'First', state: 'done' }, { title: 'Second', state: 'done' }])
    expect((await newest(release)).map(({ title }) => title)).toEqual(['First', 'Second'])
    // Once they were told, the old ones do not come back.
    expect(new Set(seen.slice(seen.findIndex(([title]) => title === 'First')).map(String))).toEqual(new Set(['First,Second']))
  })
})

describe('a list that another one comes after while it is still coming to rest', () => {
  /** Step A works until `open` is called, whatever it is told. */
  async function stopping(signal?: AbortSignal, next = step('Z'), ofNext?: AbortSignal) {
    const { passed, open } = gate()
    let working = false
    const work = tool('work', async () => { working = true; await passed })
    const llm = await lab.model((messages, n) => n === 0 ? use(['work']) : answer(`did ${about(messages).prompt.split('\n').at(-1)}`))
    const release = lab.program({ stopWaitMs: 10_000 }).openSession('release', teamOf(llm, { customTools: [work] }))
    const first = release.do([step('A')], { id: 'one', abortSignal: signal })
    await until('the tool is at work', () => working)
    const stopped = release.stop()
    await until('it is stopped', async () => (await release.state()).doing === 'stopped')
    const second = release.do([next], { id: 'two', abortSignal: ofNext })
    await until('the next one is there', async () => await now(release) === `${next.title} waiting`)
    return { release, first, second, stopped, open }
  }

  it('says how its own steps stood', async () => {
    const { first, second, stopped, open } = await stopping()
    open()
    const { ok, steps } = await first
    expect([ok, stands(steps)]).toEqual([false, 'A working'])
    await stopped
    expect(await second).toMatchObject({ ok: true, output: 'did do Z' })
  })

  it('has nothing that comes of it taken for the other one, which may have a step of the same name', async () => {
    const { release, second, open } = await stopping(undefined, step('A', { description: 'do it another way' }))
    open()
    expect(await second).toMatchObject({ ok: true, output: 'did do it another way' })
    // The note is for whoever leads the team.
    expect((await whole(release)).map(({ kind }) => kind)).toEqual(['steps', 'stopped', 'tool', 'steps', 'answer', 'note'])
  })

  it('has none of what it did told to a step of the other one that has the same name, and is done over', async () => {
    const { passed, open } = gate()
    let working = 0
    const prompts: string[] = []
    const llm = await lab.model((messages): Answer => {
      const { used, prompt } = about(messages)
      if (!prompt.includes('another way')) return use(['work', { n: 1 }], ['work', { n: 2 }])
      if (used === 0) prompts.push(prompt)
      if (prompts.length > 1) return answer('did it')
      // For longer than the model call is made again.
      return used === 0 ? use(['look', { n: 3 }]) : { status: 500 }
    })
    const tools = [tool('work', async () => { working++; await passed }), tool('look', () => 'nothing there')]
    const release = lab.program({ stopWaitMs: 10_000 }).openSession('release', teamOf(llm, { customTools: tools }))
    void release.do([step('A')], { id: 'one' })
    await until('the tool is at work', () => working === 2)
    void release.stop()
    await until('it is stopped', async () => (await release.state()).doing === 'stopped')
    const second = release.do([step('A', { description: 'do it another way', retries: 1 })], { id: 'two' })
    await until('the next one is there', async () => await now(release) === 'A waiting')
    open()
    expect(await second).toMatchObject({ ok: true, output: 'did it' })
    expect(prompts[1]!.match(/^- .* with .*?}/gm)).toEqual(['- "look" with {"n":3}'])
  })

  it.each(['somebody', 'nobody'] as const)('is given up without the other one, which %s waits for', async (who) => {
    const [unwanted, leaving] = [new AbortController(), new AbortController()]
    const { release, first, second, open } = await stopping(unwanted.signal, undefined, leaving.signal)
    if (who === 'nobody') {
      leaving.abort(new SessionError('SESSION_CLOSED', 'Whoever has handed it in is closed.'))
      await expect(second).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    }
    unwanted.abort(new Error('not wanted'))
    let told = false
    void first.then(() => { told = true })
    await sleep(20)
    // Whoever has given it up can be sure that nothing of it happens any more once they are told.
    expect(told).toBe(false)
    open()
    expect(await first).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    if (who === 'somebody') expect(await second).toMatchObject({ ok: true, output: 'did do Z' })
    await until('the other one is done', async () => await now(release) === 'Z done')
  })

  it('does not hold up the other one with what somebody has agreed to in it, also when that is not wanted any more', async () => {
    const { passed, open } = gate()
    let [ask, sending]: [Ask | undefined, boolean] = [undefined, false]
    const oma = lab.program({ stopWaitMs: 5_000 }, { onAsk: (one) => { ask = one } })
    const llm = await model(({ step: of }) => of === 'A' ? use(['send']) : 'silence')
    const send = tool('send', async () => { sending = true; await passed; return 'sent' })
    const release = oma.openSession('release', teamOf(llm, { customTools: [send], onToolCall: suspend }))
    void release.do([step('A')], { id: 'one' })
    await until('somebody is asked', () => ask?.state === 'waiting')
    await oma.approve(ask!.id)
    await until('it is being sent', () => sending)
    await release.stop()
    const unwanted = new AbortController()
    const second = release.do([step('Z')], { id: 'two', abortSignal: unwanted.signal })
    await until('the model is asked about the next one', () => llm.requests.length === 2)
    unwanted.abort(new Error('not wanted'))
    expect(await second).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    expect(ask!.state).toBe('doing')
    open()
    await until('it is sent', () => ask!.state === 'done')
  })

  it.each(['is done', 'fails'])('is not given for what came of the other one, when that %s before it has come to rest', async (how) => {
    const { passed, open } = gate()
    let [ask, sending]: [Ask | undefined, boolean] = [undefined, false]
    const oma = lab.program({}, { onAsk: (one) => { ask = one } })
    const llm = await model(({ step: of }) => of === 'A' ? use(['send']) : how === 'is done' ? answer(`did ${of}`) : { status: 401 })
    const send = tool('send', async () => { sending = true; await passed; return 'sent' })
    const release = oma.openSession('release', teamOf(llm, { customTools: [send], onToolCall: suspend }))
    const unwanted = new AbortController()
    const first = release.do([step('A')], { id: 'one', abortSignal: unwanted.signal })
    let told = false
    void first.then(() => { told = true })
    await until('somebody is asked', () => ask?.state === 'waiting')
    await oma.approve(ask!.id)
    await until('it is being sent', () => sending)
    unwanted.abort(new Error('not wanted'))
    await until('it is stopped', async () => (await release.state()).doing === 'stopped')
    expect(await release.do([step('Z')], { id: 'two' })).toMatchObject({ ok: how === 'is done' })
    await sleep(20)
    expect(told).toBe(false)
    open()
    expect(await first).toMatchObject({ ok: false, error: { message: 'not wanted' }, steps: [{ id: 'A' }] })
  })

  it('is told of as well when somebody starts over just as the other one takes its place', async () => {
    const llm = await model(() => 'silence')
    const release = lab.program().openSession('release', teamOf(llm))
    const first = release.do([step('A')], { id: 'one' })
    await until('the model is asked', () => llm.requests.length === 1)
    const second = release.do([step('Z')], { id: 'two' })
    await release.startOver()
    expect(await Promise.all([first, second])).toMatchObject([
      { ok: false, error: { code: 'SESSION_STARTED_OVER' }, steps: [{ id: 'A' }] }, { ok: false, error: { code: 'SESSION_STARTED_OVER' }, steps: [{ id: 'Z' }] },
    ])
  })

  it.each(['in memory', 'in a file'])('tells nobody of its steps any more, with a store %s', async (where) => {
    const llm = await model(({ step: of }) => of === 'A' ? 'silence' : answer(`did ${of}`))
    const release = lab.program({}, where === 'in a file' ? {} : { store: new Store() }).openSession('release', teamOf(llm))
    const events: SessionEvent[] = []
    release.on((event) => events.push(event))
    void release.do([step('A')], { id: 'one' })
    await until('the model is asked', () => llm.requests.length === 1)
    void release.stop()
    expect(await release.do([step('Z')], { id: 'two' })).toMatchObject({ ok: true })
    const told = events.flatMap((event) => event.type === 'step' ? `${event.step.id} ${event.step.state}` : [])
    expect(told).toEqual(['A waiting', 'A working', 'Z waiting', 'Z working', 'Z done'])
  })

  it.each(['in memory', 'in a file'])('has those stopped that it has sent out, when nobody wants it any more, with a store %s', async (where) => {
    const llm = await lab.model((messages): Answer => {
      const { step: of, used } = about(messages)
      if (of === 'A') return used === 0 ? use(['out']) : answer('did A')
      return of === 'B' || of === '' ? 'silence' : answer(`did ${of}`)
    })
    const out: Tool = { ...tool('out', async (_input, { start }) => void await start('job', 'work on it')), repeatable: true }
    const agent = agentFor(llm, { customTools: [out] })
    const oma = lab.program({}, where === 'in a file' ? {} : { store: new Store() })
    const release = oma.openSession('release', { agents: [{ ...agent, name: 'p' }] })
    const unwanted = new AbortController()
    const first = release.do([step('A'), step('B', { dependsOn: ['A'] })], { id: 'one', abortSignal: unwanted.signal })
    await until('all are at work', () => llm.requests.length === 4)
    const job = oma.openSession('release/job', agent)
    unwanted.abort(new Error('not wanted'))
    const second = release.do([step('Z')], { id: 'two' })
    expect(await first).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    expect(await second).toMatchObject({ ok: true })
    expect((await job.state()).doing).toBe('stopped')
  })

  it('does not have it wait for those that are sent out late, by what somebody had agreed to', async () => {
    const { passed, open } = gate()
    let [ask, begun]: [Ask | undefined, boolean] = [undefined, false]
    const llm = await lab.model((messages): Answer => {
      const { step: of, used } = about(messages)
      if (of === 'A') return used === 0 ? use(['out']) : answer('did A')
      return of === '' ? 'silence' : answer(`did ${of}`)
    })
    const out = tool('out', async (_input, { start }) => {
      begun = true
      await passed
      await start('job', 'work on it')
    })
    const oma = lab.program({ stopWaitMs: 20 }, { onAsk: (one) => { ask = one } })
    const release = oma.openSession('release', teamOf(llm, { customTools: [out], onToolCall: suspend }))
    void release.do([step('A')], { id: 'one' })
    await until('somebody is asked', () => ask?.state === 'waiting')
    await oma.approve(ask!.id)
    await until('it has begun', () => begun)
    await release.stop()
    const second = release.do([step('Y'), step('Z', { dependsOn: ['Y'] })], { id: 'two' })
    open()
    expect(await second).toMatchObject({ ok: true })
  })
})

describe('a list whose team has changed since', () => {
  const LIST = [step('A'), step('B', { assignee: 'q', dependsOn: ['A'] })]
  const people = (llm: Model, ...names: string[]): Team => ({ agents: names.map((name) => agentFor(llm, { name })) })

  it.each([['with', 'one'], ['without', undefined]])('goes on without the one who has done the first step, when it is handed in again %s an id', async (_how, id) => {
    let well = false
    const llm = await model(({ step: of }) => of === 'B' && !well ? { status: 401 } : answer(`did ${of}`))
    const first = lab.program()
    expect(await first.openSession('release', people(llm, 'p', 'q')).do(LIST, { id })).toMatchObject({ ok: false })
    await first.close()
    well = true
    const result = await lab.program().openSession('release', people(llm, 'q')).do(LIST, { id })
    expect([stands(result.steps), result.doneBefore]).toEqual(['A done, B done', undefined])
  })

  it('has failed when it is opened without somebody who has something to do yet, and goes on once they are back', async () => {
    const llm = await lab.model((messages, n) => n === 0 ? 'silence' : answer(`did ${about(messages).step}`))
    const first = lab.program()
    first.openSession('release', people(llm, 'p', 'q')).do(LIST, { id: 'one' }).catch(() => {})
    await until('the model is asked', () => llm.requests.length === 1)
    await first.close()
    const oma = lab.program()
    const release = oma.openSession('release', people(llm, 'p'))
    const { doing, error } = await atRest(release)
    expect([doing, error?.message]).toEqual(['failed', expect.stringMatching(/"B".*"q"/)])
    expect(llm.requests).toHaveLength(1)
    oma.openSession('release', people(llm, 'p', 'q'))
    await release.goOn()
    expect(await release.do(LIST, { id: 'one' })).toMatchObject({ ok: true, output: 'did B' })
  })

  it.each(['has failed', 'took the program down too often'] as const)('is refused without somebody who has to try again, and nothing of it is changed, when it %s', async (what) => {
    const llm = await model()
    const store = new MemorySessionStore()
    const error = { kind: 'callback', name: 'SessionError', message: 'no luck', ...(what === 'has failed' ? {} : { code: 'SESSION_KEEPS_CRASHING' }) } as const
    const [A, B] = LIST.map((one) => ({ ...one, id: one.title }))
    await store.commit([{
      session: 'release',
      entries: [{ kind: 'steps', key: 'one', detail: { steps: [A, B] } }],
      newList: {
        list: { id: 'one', named: true, state: 'failed', before: cost(0), error },
        steps: [
          { step: { ...A!, state: what === 'has failed' ? 'done' : 'working' }, ...(what === 'has failed' ? {} : { crashes: 5 }) },
          { step: { ...B!, state: 'failed', error: { code: 'STEP_FAILED', message: 'no luck either' } } },
        ],
      },
    }])
    const before = structuredClone(await store.load('release'))
    const release = lab.program({}, { store }).openSession('release', people(llm, 'p'))
    await expect(release.do([{ ...LIST[0]!, title: 'A', description: 'now like this' }, LIST[1]!], { id: 'one' })).rejects.toMatchObject({
      code: 'STEPS_INVALID', problems: ['Step "B" is for agent "q", but there is no such agent.'],
    })
    expect((await store.load('release'))!.list).toEqual(before!.list)
    expect(llm.requests).toEqual([])
  })

  it('has nobody asked any more about a tool that is not there any more', async () => {
    const llm = await using('send')
    const first = lab.program({}, { onAsk: () => {} })
    first.openSession('release', teamOf(llm, { customTools: [tool('send', () => 'sent')], onToolCall: suspend })).do([step('A')], { id: 'one' }).catch(() => {})
    await until('somebody is asked', async () => (await first.asks()).items.length === 1)
    await first.close()
    const oma = lab.program({}, { onAsk: () => {} })
    expect(await oma.openSession('release', teamOf(llm)).do([step('A')], { id: 'one' })).toMatchObject({ ok: true, output: 'did A' })
    expect((await oma.asks({ all: true })).items).toMatchObject([{ state: 'cancelled', answers: [{ kind: 'cancelled', note: 'The step that asked for it goes on without it.' }] }])
  })

  it('has its result when it was done, whoever has left', async () => {
    const llm = await model()
    const first = lab.program()
    const result = await first.openSession('release', people(llm, 'p', 'q')).do(LIST, { id: 'one' })
    await first.close()
    expect(await lab.program().openSession('release', people(llm, 'q')).do(LIST, { id: 'one' })).toEqual({ ...result, doneBefore: expect.any(Number) })
  })

  it('has somebody look into a letter of the last list that was on its way when the program died', async () => {
    const world = new World()
    let sending = false
    const agentIn = (life: number): TeamAgent => ({
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        const { step: of } = about(messages as never)
        if (of === 'Z' && life === 1) await new Promise(() => {})
        yield `did ${of}`
        return of === 'A' ? { calls: [['send']] } : {}
      }),
      customTools: [tool('send', () => { sending = true; return new Promise(() => {}) })],
      onToolCall: suspend,
    })
    const programs = [1, 2].map(() => new Program(world, 'killed'))
    await programs[0]!.start()
    const oma: OpenMultiAgent = new OpenMultiAgent({ store: programs[0], onAsk: ({ id, state }) => { if (state === 'waiting') void oma.approve(id).catch(() => {}) } }, { stopWaitMs: 1 })
    const release = oma.openSession('release', { agents: [agentIn(1)] })
    void release.do([step('A')], { id: 'one' }).catch(() => {})
    await until('the letter is on its way', () => sending)
    await release.stop()
    void release.do([step('Z')], { id: 'two' }).catch(() => {})
    await until('the next list is under way', async () => await now(release) === 'Z working')
    programs[0]!.kill()

    await programs[1]!.start()
    const next = new OpenMultiAgent({ store: programs[1], onAsk: () => {} })
    const again = next.openSession('release', { agents: [agentIn(2)] })
    expect(await again.do([step('Z')], { id: 'two' })).toMatchObject({ ok: true, output: 'did Z' })
    expect((await next.asks()).items).toMatchObject([{ tool: 'send', state: 'unsure' }])
  })

  it('has a letter sent by the one who wanted to, who leaves in the moment in which somebody agrees', async () => {
    const llm = await using('send')
    const sent: string[] = []
    const team = (name: string): Team => ({ agents: [agentFor(llm, { name, customTools: [tool('send', () => { sent.push(name) })], onToolCall: suspend })] })
    const store = new Store()
    let ask: Ask | undefined
    const oma = lab.program({}, { store, onAsk: (one) => { ask = one } })
    const result = oma.openSession('release', team('p')).do([step('A')])
    await until('somebody is asked', () => ask?.state === 'waiting')
    store.ms = 20
    const agreed = oma.approve(ask!.id)
    await sleep(10)
    oma.openSession('release', team('q'))
    expect(await agreed).toBe(true)
    expect(await result).toMatchObject({ ok: true })
    expect([ask!.state, sent]).toEqual(['done', ['p']])
  })

  it.each([['is still there', true], ['has left', false]])('has another one do a step that took the program down too often, when the first one %s', async (_what, stays) => {
    const world = new World()
    let begun = 0
    const agentOf = (name: string, deadly: boolean): TeamAgent => ({
      name,
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        yield `${name} did it`
        return deadly && about(messages as never).used === 0 ? { calls: [['work']] } : {}
      }),
      customTools: [tool('work', () => { begun++; return new Promise(() => {}) }, { lookBack: async () => ({ done: false }) })],
      onToolCall: () => ({ action: 'allow' }),
    })
    for (let life = 1; life <= 5; life++) {
      const program = new Program(world, 'killed')
      await program.start()
      new OpenMultiAgent({ store: program }).openSession('release', { agents: [agentOf('p', true)] }).do([step('A')], { id: 'one' }).catch(() => {})
      await until('the tool is at work', () => begun === life)
      program.kill()
    }
    const program = new Program(world, 'killed')
    await program.start()
    const release = new OpenMultiAgent({ store: program }).openSession('release', { agents: [agentOf('q', false), ...(stays ? [agentOf('p', true)] : [])] })
    expect(code(await release.do([step('A', { assignee: 'q' })], { id: 'one' }))).toBe('SESSION_KEEPS_CRASHING')
    await release.goOn()
    const { doing, steps } = await atRest(release)
    expect([doing, steps?.[0]?.output, begun]).toEqual(['idle', 'q did it', 5])
  })
})

describe('a call that was under way when the program died', () => {
  /** What the model was told last is put into `told`. */
  const teamWith = (tools: readonly Tool[], told: string[], onToolCall: () => Decision = () => ({ action: 'allow' })): Team => ({
    agents: [{
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        told.push(shape(messages as never).at(-1)!)
        yield 'ok'
        return about(messages as never).used === 0 ? { calls: [['send', { to: 'lin' }]] } : {}
      }),
      customTools: tools,
      onToolCall,
    }],
  })
  async function next(world: World, onAsk?: (ask: Ask) => void): Promise<{ readonly program: Program; readonly oma: OpenMultiAgent }> {
    const program = new Program(world, 'killed')
    await program.start()
    return { program, oma: new OpenMultiAgent({ store: program, onAsk }, { stopWaitMs: 50 }) }
  }
  const call = async (release: Session) => (await whole(release)).flatMap((entry) => entry.kind === 'tool' ? entry : [])[0]!

  const LATER: readonly (readonly [string, readonly Tool[]])[] = [
    ['has the same tool', [tool('send', () => 'sent')]],
    ['has it under another name', [tool('post', () => 'sent')]],
    ['has one that takes another input', [tool('send', () => 'sent', { inputSchema: z.object({ address: z.string() }) })]],
  ]

  it.each(LATER)('may have been done, and the model is told so, when the next program %s', async (_what, tools) => {
    const world = new World()
    const first = await next(world)
    const told: string[] = []
    let sending = false
    first.oma.openSession('release', teamWith([tool('send', () => { sending = true; return new Promise(() => {}) })], told)).do([step('A')], { id: 'one' }).catch(() => {})
    await until('it is being sent', () => sending)
    first.program.kill()
    const release = (await next(world)).oma.openSession('release', teamWith(tools, told))
    expect(await release.do([step('A')], { id: 'one' })).toMatchObject({ ok: true })
    expect([told.at(-1), (await call(release)).unsure]).toEqual([expect.stringContaining('Whether it had done all, part, or nothing'), true])
  })

  it.each(LATER)('was done when somebody had agreed to it, and the model is told so, when the next program %s', async (_what, tools) => {
    const world = new World()
    const [told, sent]: string[][] = [[], []]
    let ask: Ask | undefined
    const first = await next(world, (one) => { ask = one })
    const before = first.oma.openSession('release', teamWith([tool('send', () => { sent!.push('lin') })], told!, suspend))
    const waiting = before.do([step('A')], { id: 'one' })
    await until('somebody is asked', () => ask !== undefined)
    await before.stop()
    await waiting
    await first.oma.approve(ask!.id)
    await until('it is sent, and that is stored', () => ask!.state === 'done')
    first.program.kill()
    const release = (await next(world, () => {})).oma.openSession('release', teamWith(tools, told!))
    expect(await release.do([step('A')], { id: 'one' })).toMatchObject({ ok: true })
    expect([sent, told!.at(-1), await call(release)]).toMatchObject([['lin'], 'user: [done]', { ok: true, askId: ask!.id }])
  })

  it.each<readonly [string, Partial<Tool>]>([['must not be made twice', {}], ['can be made twice', { repeatable: true }]])('is not said to have done nothing when it had been told to stop, if it %s', async (_what, more) => {
    const world = new World()
    const first = await next(world)
    const told: string[] = []
    let sending = false
    const before = first.oma.openSession('release', teamWith([tool('send', () => { sending = true; return new Promise(() => {}) }, more)], told))
    before.do([step('A')], { id: 'one' }).catch(() => {})
    await until('it is being sent', () => sending)
    before.stop().catch(() => {})
    await until('it is stopped', async () => (await before.state()).doing === 'stopped')
    first.program.kill()
    const release = (await next(world)).oma.openSession('release', teamWith([tool('send', () => 'sent', more)], told))
    expect(await release.do([step('A')], { id: 'one' })).toMatchObject({ ok: true })
    expect((await call(release)).words).toContain('Part of its work may have been done')
  })

  it('has no mark any more when it was found not to have been done, and somebody is asked this time', async () => {
    const store = new Store()
    let working = false
    const work = tool('work', () => { working = true; return new Promise(() => {}) }, { lookBack: async () => ({ done: false }) })
    const first = lab.program({ stopWaitMs: 1 }, { store })
    first.openSession('release', teamOf(await using('work'), { customTools: [work] })).do([step('A')]).catch(() => {})
    await until('the tool is at work', () => working)
    await first.close()
    const marks = async (): Promise<number> => (await store.load('release'))!.acts.length
    expect(await marks()).toBe(1)
    const oma = lab.program({}, { store, onAsk: () => {} })
    oma.openSession('release', teamOf(await using('work'), { customTools: [work], onToolCall: suspend }))
    await until('somebody is asked', async () => (await oma.asks()).items.length === 1)
    expect(await marks()).toBe(0)
  })

  it('is settled once when the list is stopped while its tool still finds out, and its step begins from the start', async () => {
    const { passed, open } = gate()
    const world = new World()
    let [made, looks] = [0, 0]
    const work = tool('work', () => { made++; return new Promise(() => {}) }, { lookBack: async () => { looks++; await passed; return { done: true, result: { data: 'found it' } } } })
    const teamIn = (life: number): Team => ({
      agents: [{
        name: 'p',
        model: 'scripted-1',
        adapter: scripted(async function* () { yield 'ok'; return life === 1 ? { calls: [['work']] } : {} }),
        customTools: [work],
        onToolCall: () => ({ action: 'allow' }),
      }],
    })
    const first = new Program(world, 'killed')
    await first.start()
    new OpenMultiAgent({ store: first }).openSession('release', teamIn(1)).do([step('A')], { id: 'one' }).catch(() => {})
    await until('the tool is at work', () => made === 1)
    first.kill()

    const second = new OtherProgram(world, 'killed')
    await second.start()
    const release = new OpenMultiAgent({ store: second }, { stopWaitMs: 1 }).openSession('release', teamIn(2))
    await until('the tool is asked what came of it', () => looks === 1)
    await release.stop()
    // It says so too late.
    open()
    await sleep(20)
    await release.goOn()
    expect(await release.do([step('A')], { id: 'one' })).toMatchObject({ ok: true, output: 'ok' })
    expect((await whole(release)).filter(({ kind }) => kind === 'tool')).toHaveLength(1)
  })

  it('is found out about once more when that was cut short because the store had failed, and its step begins from the start', async () => {
    const world = new World()
    let [made, looks, full] = [0, 0, false]
    const work = tool('work', () => { made++; return new Promise(() => {}) }, {
      lookBack: async (_given, { abortSignal }) => {
        if (++looks > 1) return { done: true, result: { data: 'found it' } }
        await until('it is told to stop', () => abortSignal!.aborted)
        throw new Error('This does not say what came of it.')
      },
    })
    const teamIn = (life: number): Team => ({
      agents: [{
        name: 'p',
        model: 'scripted-1',
        adapter: scripted(async function* (_n, messages) {
          const { step: of } = about(messages as never)
          if (life === 1 && of === 'B') await new Promise(() => {})
          if (life === 2 && of === 'B') await until('the tool is asked what came of it', () => looks > 0)
          if (looks === 1) full = true
          yield 'ok'
          return life === 1 ? { calls: [['work']] } : {}
        }),
        customTools: [work],
        onToolCall: () => ({ action: 'allow' }),
      }],
    })
    const first = new Program(world, 'killed')
    await first.start()
    new OpenMultiAgent({ store: first }).openSession('release', teamIn(1)).do([step('A'), step('B')], { id: 'one' }).catch(() => {})
    await until('the tool is at work', () => made === 1)
    first.kill()

    const second = new class extends OtherProgram {
      override async commit(...args: Parameters<Program['commit']>): ReturnType<Program['commit']> {
        if (full) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
        return super.commit(...args)
      }
    }(world, 'killed')
    await second.start()
    const release = new OpenMultiAgent({ store: second }).openSession('release', teamIn(2))
    expect(code(await release.do([step('A'), step('B')], { id: 'one' }))).toBe('SESSION_STORE_FULL')
    full = false
    expect(await release.do([step('A'), step('B')], { id: 'one' })).toMatchObject({ ok: true })
    expect([await call(release), looks]).toMatchObject([{ kind: 'tool', words: 'found it' }, 2])
    expect(await call(release)).not.toHaveProperty('unsure')
  })

  /** What another engine has written down about a step means nothing to this one. */
  class OtherProgram extends Program {
    override async load(session: string): Promise<StoredSession | undefined> {
      const stored = await super.load(session)
      if (!stored?.list) return stored
      return { ...stored, list: { ...stored.list, steps: stored.list.steps.map(({ step: { progress: _, ...one }, ...record }) => ({ ...record, step: one })) } }
    }
  }

  it.each([['goes on where it was', Program], ['has to begin from the start', OtherProgram]])('is made five times and no more when it is what ends the program, and the step %s', async (_what, Kind) => {
    const world = new World()
    let begun = 0
    const deadly: Team = {
      agents: [{
        name: 'p',
        model: 'scripted-1',
        adapter: scripted(async function* () { yield 'ok'; return { calls: [['work']] } }),
        customTools: [tool('work', () => { begun++; return new Promise(() => {}) })],
        onToolCall: () => ({ action: 'allow' }),
      }],
    }
    let result: ListResult | undefined
    for (let lives = 0; result === undefined && lives < 12; lives++) {
      const program = new Kind(world, 'killed')
      await program.start()
      const before = begun
      new OpenMultiAgent({ store: program }).openSession('release', deadly).do([step('A')], { id: 'one' }).then((given) => { result = given }, () => {})
      await until('it has come as far as it gets', () => begun > before || result !== undefined)
      program.kill()
    }
    expect([result && code(result), begun]).toEqual(['SESSION_KEEPS_CRASHING', 5])
  })
})

it.each(['store', 'journal'] as const)('a list goes on when a session in the background reports while the %s is still being read', async (which) => {
  const [a, b, read] = [gate(), gate(), gate()]
  let [reading, isSlow] = [0, false]
  const slow = async (): Promise<void> => {
    if (!isSlow) return
    reading++
    await read.passed
  }
  const store = new class extends Store {
    override async entries(...args: Parameters<MemorySessionStore['entries']>): ReturnType<MemorySessionStore['entries']> {
      if (which === 'store' && args[0] === 'release') await slow()
      return super.entries(...args)
    }
  }()
  const journal = new class extends InMemoryRunJournal {
    override async readFrom(...args: Parameters<InMemoryRunJournal['readFrom']>): ReturnType<InMemoryRunJournal['readFrom']> {
      if (which === 'journal') await slow()
      return super.readFrom(...args)
    }
  }()
  const asked = { B: 0, job: 0 }
  const llm = await lab.model(async (messages): Promise<Answer> => {
    const { step: of, used } = about(messages)
    if (of === 'A') return used === 0 ? use(['out']) : answer('did A')
    if (of === 'B') {
      if (++asked.B === 1) return 'silence'
      await b.passed
      return answer('did B')
    }
    asked.job++
    await a.passed
    return answer('all is fine')
  })
  const agent = agentFor(llm, { customTools: [{ ...tool('out', async (_input, { start }) => void await start('a', 'job a')), repeatable: true }] })
  const team: Team = { agents: [{ ...agent, name: 'p' }] }
  const list = [step('A'), step('B', { dependsOn: ['A'] })]
  const first = lab.program({}, { store })
  first.openSession('release', team, { journal }).do(list, { id: 'one' }).catch(() => {})
  await until('B is asked, and a', () => asked.B === 1 && asked.job === 1)
  await first.close()

  const oma = lab.program({}, { store })
  isSlow = true
  oma.openSession('release/a', agent)
  await until('a is asked again', () => asked.job === 2)
  const result = oma.openSession('release', team, { journal }).do(list, { id: 'one' })
  await until('it is being read', () => reading > 0)
  a.open()
  await sleep(20)
  read.open()
  await sleep(20)
  b.open()
  expect(await result).toMatchObject({ ok: true, output: 'did B' })
})

it('a list tells of every step that is to be done again once there is more budget', async () => {
  let well = false
  const { passed, open } = gate()
  const llm = await model(async ({ step: of }) => {
    if (of === 'A' && !well) return { status: 401 }
    if (of === 'C') await passed
    return answer(`did ${of}`)
  })
  const oma = lab.program()
  const release = oma.openSession('release', teamOf(llm), { maxTokenBudget: 600 })
  /** As somebody has them who only hears of events. */
  const board = new Map<string, StepStands['state']>()
  const wrong: string[] = []
  release.on((event) => {
    if (event.type === 'step') board.set(event.step.id, event.step.state)
    if (event.type === 'state') wrong.push(...(event.state.steps ?? []).flatMap(({ id, state }) => board.get(id) === state ? [] : `${id} is ${state}, and was told to be ${String(board.get(id))}`))
  })
  const first = release.do([step('A'), step('B', { dependsOn: ['A'] }), step('C'), step('D', { dependsOn: ['C'] })])
  await until('A has failed', async () => (await release.state()).steps?.[0]?.state === 'failed')
  open()
  expect(code(await first)).toBe('TOKEN_BUDGET_EXCEEDED')
  well = true
  oma.openSession('release', teamOf(llm), { maxTokenBudget: 60_000 })
  await until('it is done', async () => (await release.state()).doing === 'idle')
  expect([await now(release), wrong]).toEqual(['A done, B done, C done, D done', []])
})
