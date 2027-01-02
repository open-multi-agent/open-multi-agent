/**
 * Pieces of work that need helpers, people, and others in the background, in programs
 * that end at every moment there is. It is played here, in this process, so that none
 * is left out. A real SIGKILL at random moments is in `session-kills-work.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { Ask, Entry, Result, SessionAgent, SessionOptions, State, Tool } from '../src/session/types.js'
import type { LLMMessage } from '../src/types.js'
import { atRest, tool, until } from './helpers/session-kit.js'
import { gate } from './helpers/session-lab.js'
import { everyLife, Program, unlessEnded, World, type End, type Life } from './helpers/session-lives.js'
import { flaws, line, scripted, whole } from './helpers/session-screen.js'

/** What the tool that sends letters says about itself. */
type Labels = (world: World) => Partial<Tool>

const SAID = /user: (.*)/
const textOf = ({ role, content }: LLMMessage): string => `${role}: ${content.map((block) => block.type === 'text' ? block.text : '').join('')}`

/**
 * The one who plans has a helper read, and somebody look at the prices in the background. The helper
 * only knows once a letter is out, which somebody has to agree to.
 */
function agentOf(program: Program, labels: Labels): SessionAgent {
  const { world } = program
  return {
    name: 'p',
    model: 'scripted-1',
    adapter: scripted(async function* (_n, messages) {
      await program.moment()
      const problems = flaws(messages)
      if (problems.length > 0) throw new Error(problems.join())
      const begins = SAID.exec(textOf(messages[0]!))![1]!
      const heard = messages.map(textOf).join('\n')
      const used = messages.some(({ content }) => content.some(({ type }) => type === 'tool_result'))
      const calls: Record<string, readonly (readonly [string, Record<string, unknown>?])[]> = {
        'plan it': [['read', { what: 'the contract' }], ['out', { name: 'prices' }]],
        'read the contract': [['send', { to: 'lin' }]],
        'look at the prices': [['look']],
      }
      if (!used) {
        yield 'let me see'
        await program.moment()
        return { calls: calls[begins] }
      }
      yield begins === 'plan it' ? heard.includes('Background session "prices" has finished') ? 'planned' : 'not yet'
        : begins === 'read the contract' ? /Ask .* "send" .* (It returned|it was done)/s.test(heard) ? '30 days' : 'asked'
          : 'all fine'
      await program.moment()
      return {}
    }),
    customTools: [
      {
        ...tool('read', async ({ what }, { start }) => {
          await program.moment()
          const { ok, output, error } = await (await start('reader')).do(`read ${String(what)}`)
          await program.moment()
          return ok ? output : { data: error!.message, isError: true }
        }),
        repeatable: true,
      },
      {
        ...tool('out', async ({ name }, { start }) => {
          await start(String(name), `look at the ${String(name)}`)
          await program.moment()
          return 'out'
        }),
        repeatable: true,
      },
      tool('send', async (_input, { callId }) => {
        await program.moment()
        world.did.push(callId)
        await program.moment()
        return 'sent'
      }, labels(world)),
      tool('look', async () => { await program.moment(); return '12' }, { consequential: false }),
    ],
    onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
  }
}

interface Ending {
  readonly result: Result
  readonly again: Result
  readonly histories: Readonly<Record<string, readonly Entry[]>>
  readonly state: State
  /** How often somebody had to find out whether a letter had been sent. */
  readonly looked: number
  /** An earlier program has come back with it. */
  readonly told: boolean
}

/**
 * Somebody who wants it planned, agrees to what is asked, and looks into the letter box when nobody
 * knows. With `options` the program has its say about each answer.
 */
function live(program: Program, labels: Labels, options?: SessionOptions): Promise<Ending | undefined> {
  const { world } = program
  const told = world.did.includes('planned')
  let looked = 0
  return unlessEnded(program, (async (): Promise<Ending> => {
    await program.start()
    const respond = async ({ id, state }: { readonly id: string; readonly state: string }): Promise<void> => {
      if (state === 'unsure') looked++
      if (state === 'waiting' || state === 'unsure') await (world.times(id) > 0 ? oma.alreadyDone(id) : oma.approve(id))
    }
    const oma: OpenMultiAgent = program.oma = new OpenMultiAgent({ store: program, onAsk: (ask) => void respond(ask).catch(() => {}) })
    const agent = agentOf(program, labels)
    for (const name of await oma.unfinished()) oma.openSession(name, agent, options)
    const main = oma.openSession('main', agent, options)
    const result = main.do('plan it', { id: 'p-1' })
    // Those from before are not told again.
    await Promise.all((await oma.asks()).items.map(respond))
    await result
    await program.moment()
    world.did.push('planned')
    await program.moment()
    const histories: Record<string, readonly Entry[]> = {}
    for (const name of ['main', 'main/reader', 'main/prices']) histories[name] = await whole(oma.openSession(name, agent))
    return { result: await result, again: await main.do('plan it', { id: 'p-1' }), histories, state: await main.state(), looked, told }
  })())
}

describe('at every moment there is, and then again at some', () => {
  beforeEach(() => {
    // So that nothing gets to the disk because time passes, which is the worst that can happen.
    vi.useFakeTimers({ toFake: ['setTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** What holds whatever the tools say about themselves. */
  async function fits({ world, ending: { result, again, histories, state, told }, program, ends }: Life<Ending>): Promise<string> {
    const at = `ended at ${ends.join(', ')}`
    expect(result, at).toMatchObject({ ok: true, output: 'planned' })
    // Whoever has been told that it is done can rely on that.
    if (told) expect(result.doneBefore, at).toEqual(expect.any(Number))
    expect(again, at).toEqual({ ...result, doneBefore: expect.any(Number) })
    // All of it was for this, and nothing else has cost anything.
    expect(result.tokens, at).toEqual(state.spentInAll)
    expect(state.doing, at).toBe('idle')

    const shown = (name: string, ...kinds: Entry['kind'][]): string[] => histories[name]!.filter(({ kind }) => kinds.includes(kind)).map(line)
    expect(shown('main', 'said', 'report', 'answer').filter((text) => !text.endsWith('not yet')), at).toEqual([
      'said plan it', 'answer (midway) let me see', 'report (main/prices, done) all fine', 'answer planned',
    ])
    expect(shown('main', 'tool').sort(), at).toEqual(['tool out: out', 'tool read: 30 days'])
    expect(shown('main/prices', 'said', 'tool', 'answer'), at).toEqual(['said look at the prices', 'answer (midway) let me see', 'tool look: 12', 'answer all fine'])
    expect(shown('main/reader', 'said', 'ask'), at).toEqual(['said read the contract', 'ask send: done'])
    expect(shown('main/reader', 'answer').at(-1), at).toBe('answer 30 days')
    expect(world.did.filter((what) => what !== 'planned').length, at).toBe(1)
    for (const name of Object.keys(histories)) {
      const { record, queue, loop, asks, acts } = (await program.load(name))!
      expect([record.work ?? [], queue, loop, asks, acts], `${name} ${at}`).toEqual([[], [], undefined, [], []])
    }
    return at
  }

  it.each<End>(['killed', 'power cut', 'closed'])('%s: the letter is sent once, somebody is asked when nobody knows, and the work is done', async (how) => {
    let looked = 0
    const moments = await everyLife(how, (program) => live(program, () => ({})), async (life) => {
      await fits(life)
      looked += life.ending.looked
    })
    expect(moments).toBeGreaterThan(60)
    if (how === 'closed') expect(looked).toBe(0)
    // Once at each of these moments, and then as often as chance has it.
    else expect(looked).toBeGreaterThan(1)
  }, 90_000)

  it.each<End>(['killed', 'power cut'])('%s: nobody is asked when the tool can find out', async (how) => {
    await everyLife(how, (program) => live(program, (world) => ({
      lookBack: async (_given, { callId }) => world.times(callId) > 0 ? { done: true, result: { data: 'sent' } } : { done: false },
    }), { onTurn: () => program.moment() }), async (life) => {
      const at = await fits(life)
      expect(life.ending.looked, at).toBe(0)
    }, 50)
  }, 90_000)
})

describe('at every moment while one piece of work is given up and another one waits for the same clerk', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  interface Ending {
    readonly weather: Result
    readonly again: Result
    readonly clerk: readonly Entry[]
    readonly doing: readonly State['doing'][]
  }

  /** The clerk never gets to the end of the prices. Once it is at them, they are not wanted any more. */
  function live(program: Program): Promise<Ending | undefined> {
    const { world } = program
    const looks = gate()
    const told = (): boolean => world.times('told that the prices are given up') > 0
    const agent: SessionAgent = {
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        await program.moment()
        const problems = flaws(messages)
        if (problems.length > 0) throw new Error(problems.join())
        const heard = messages.at(-1)!
        const [, does, what] = /(check|look at) the (prices|weather)$/.exec(textOf(heard)) ?? []
        if (!does) yield JSON.stringify(heard.content).includes('it rains') ? 'it rains' : 'well'
        await program.moment()
        return does ? { calls: [[does === 'check' ? 'out' : 'look', { what }]] } : {}
      }),
      customTools: [
        {
          ...tool('out', async ({ what }, { start }) => {
            await start('clerk', `look at the ${String(what)}`)
            await program.moment()
            return 'out'
          }),
          repeatable: true,
        },
        {
          ...tool('look', async ({ what }, { abortSignal }) => {
            await program.moment()
            if (what === 'weather') return 'it rains'
            if (told()) world.did.push('looked at the prices all the same')
            looks.open()
            await new Promise((_resolve, reject) => {
              const stop = (): void => reject(abortSignal!.reason)
              if (abortSignal!.aborted) stop()
              else abortSignal!.addEventListener('abort', stop)
            })
            return ''
          }),
          repeatable: true,
        },
      ],
      onToolCall: () => ({ action: 'allow' }),
    }
    return unlessEnded(program, (async (): Promise<Ending> => {
      await program.start()
      const oma = program.oma = new OpenMultiAgent({ store: program })
      for (const name of await oma.unfinished()) oma.openSession(name, agent)
      const main = oma.openSession('main', agent)
      const unwanted = new AbortController()
      const prices = told() ? undefined : main.do('check the prices', { id: 'p', abortSignal: unwanted.signal })
      const weather = main.do('check the weather', { id: 'w' })
      for (const result of [prices, weather]) result?.catch(() => {})
      if (prices) {
        void looks.passed.then(() => unwanted.abort())
        await prices
        await program.moment()
        world.did.push('told that the prices are given up')
      }
      await weather
      const clerk = oma.openSession('main/clerk', agent)
      await atRest(clerk)
      return {
        weather: await weather, again: await main.do('check the weather', { id: 'w' }), clerk: await whole(clerk),
        doing: [(await atRest(main)).doing, (await clerk.state()).doing],
      }
    })())
  }

  it.each<End>(['killed', 'power cut', 'closed'])('%s: the other one is done, and nobody goes on with what was given up', async (how) => {
    const seen = new Set<string>()
    const moments = await everyLife(how, live, async ({ world, ending: { weather, again, clerk, doing }, program, ends }) => {
      const at = `ended at ${ends.join(', ')}`
      expect(weather, at).toMatchObject({ ok: true, output: 'it rains' })
      expect(again, at).toEqual({ ...weather, doneBefore: expect.any(Number) })
      expect(world.times('looked at the prices all the same'), at).toBe(0)
      const told = clerk.map(line)
      for (const once of ['said look at the weather', 'tool look: it rains', 'answer it rains']) expect(told.filter((text) => text === once), at).toHaveLength(1)
      expect(doing, at).not.toContain('failed')
      const { queue } = (await program.load('main/clerk'))!
      expect(queue.filter(({ kind }) => kind !== 'note'), at).toEqual([])
      seen.add(doing.join())
    })
    expect(moments).toBeGreaterThan(40)
    // As a rule the clerk does the prices first, goes on with the weather, and has nothing left to do then.
    expect([...seen]).toContain('idle,idle')
  }, 90_000)
})

describe('a program that ends over and over', () => {
  /** Starts one after the other on what the last one has left, and leaves each where it has come to. */
  async function* programs(world: World, agent: SessionAgent): AsyncGenerator<{ readonly oma: OpenMultiAgent; readonly result: Promise<Result> }> {
    for (;;) {
      const program = new Program(world, 'killed')
      await program.start()
      const oma = new OpenMultiAgent({ store: program, onAsk: () => {} })
      for (const name of await oma.unfinished()) oma.openSession(name, agent)
      yield { oma, result: oma.openSession('main', agent).do('plan it', { id: 'p-1' }) }
      program.kill()
    }
  }

  const reading = (): Tool => ({
    ...tool('read', async (_input, { start }) => (await (await start('reader')).do('read it')).error?.message ?? 'read'), repeatable: true,
  })

  it.each([
    // The third of those that are agreed to is the call that has the asker wait for the reader.
    ['allowed', 'waits for the reader', 7], ['agreed to', 'waits for the reader', 9], ['allowed', 'sends the reader out', 9],
  ] as const)('has done nothing wrong while the reader waits for a person: the calls before were %s, and the asker %s', async (how, way, expected) => {
    const world = new World()
    let asked = 0
    const agent: SessionAgent = {
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        asked++
        const begins = textOf(messages[0]!)
        yield messages.length > 1 ? 'well' : ''
        if (messages.length > 1) return {}
        if (begins === 'user: plan it') return { calls: [['ask around'], ['look']] }
        return { calls: [begins === 'user: ask' ? [way === 'waits for the reader' ? 'read' : 'out'] : ['send']] }
      }),
      customTools: [
        reading(),
        { ...tool('out', async (_input, { start }) => void await start('reader', 'read it')), repeatable: true },
        // It is done by the time that the others begin to wait.
        tool('look', () => 'fine weather', { consequential: false }),
        { ...tool('ask around', async (_input, { start }) => (await (await start('asker')).do('ask')).output), repeatable: true },
        tool('send', () => 'sent'),
      ],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' || (toolName !== 'look' && how === 'agreed to') ? 'suspend' : 'allow' }),
    }
    let lives = 0
    for await (const { oma, result } of programs(world, agent)) {
      if (lives === 0 && how === 'agreed to') {
        for (const name of ['ask around', 'read']) {
          const asked = async (): Promise<Ask | undefined> => (await oma.asks()).items.find((ask) => ask.tool === name)
          await until(`somebody is asked about it: ${name}`, async () => await asked() !== undefined)
          await oma.approve((await asked())!.id)
        }
      }
      await until('everybody waits', async () => (await oma.openSession('main/asker/reader', agent).state()).doing === 'waiting')
      expect((await oma.openSession('main', agent).state()).doing).toBe('working')
      if (++lives < 8) continue
      await oma.approve((await oma.asks()).items.find(({ tool: name }) => name === 'send')!.id)
      expect(await result).toMatchObject({ ok: true, output: 'well' })
      break
    }
    // Each is asked once for a tool and once for an answer, and once more when it hears of what it had to ask for.
    expect(asked).toBe(expected)
  })

  it('does not do for ever what somebody has agreed to and it cannot bear, and asks that one once more', async () => {
    let sent = 0
    const agent: SessionAgent = {
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (n) { yield 'well'; return n === 0 ? { calls: [['send']] } : {} }),
      customTools: [tool('send', () => { sent++; return new Promise(() => {}) }, { repeatable: true })],
      onToolCall: () => ({ action: 'suspend' }),
    }
    let lives = 0
    for await (const { oma } of programs(new World(), agent)) {
      const ask = async (): Promise<Ask | undefined> => (await oma.asks()).items[0]
      if (++lives === 1) {
        await until('somebody is asked', ask)
        await oma.approve((await ask())!.id)
      }
      await until('it is sent, or somebody is asked once more', async () => sent === lives || (await ask())?.state === 'unsure')
      if (sent < lives) break
      if (lives > 9) throw new Error('It goes on like that for ever.')
    }
    expect(sent).toBe(5)
  })

  it('is at fault all the same when something else was at work as well', async () => {
    const world = new World()
    let asked = 0
    const agent: SessionAgent = {
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        asked++
        yield messages.length > 1 ? 'well' : ''
        if (messages.length > 1) return {}
        return { calls: textOf(messages[0]!) === 'user: plan it' ? [['read'], ['slow']] : [['send']] }
      }),
      customTools: [reading(), tool('send', () => 'sent'), tool('slow', () => new Promise(() => {}), { repeatable: true })],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }
    let lives = 0
    for await (const { oma, result } of programs(world, agent)) {
      if (++lives <= 5) {
        await until('the helper waits', async () => (await oma.openSession('main/reader', agent).state()).doing === 'waiting')
        continue
      }
      expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_KEEPS_CRASHING' } })
      break
    }
    expect(asked).toBe(3)
  })

  it('is not asked to go on by whoever only hands in the same again, when it was the helper that took it down', async () => {
    const world = new World()
    let asked = 0
    const agent: SessionAgent = {
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        asked++
        if (textOf(messages[0]!) === 'user: plan it') return { calls: [['read']] }
        yield 'the program ends here'
        await new Promise(() => {})
      }),
      customTools: [reading()],
      onToolCall: () => ({ action: 'allow' }),
    }
    let lives = 0
    for await (const { oma, result } of programs(world, agent)) {
      const main = oma.openSession('main', agent)
      if (++lives <= 5) {
        await until('the helper is at work', async () => (await oma.openSession('main/reader', agent).state()).text !== undefined)
        continue
      }
      expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_KEEPS_CRASHING', message: expect.stringContaining('goOn()') } })
      expect((await atRest(main)).doing).toBe('failed')
      if (lives === 8) break
    }
    expect(asked).toBe(6)
  })
})

describe('a program that ends after something was given up', () => {
  /** The writer does not get to the end of the letter in the first program. */
  const agentOf = (sent: string[], asked: string[], writes: () => boolean): SessionAgent => ({
    name: 'p',
    model: 'scripted-1',
    adapter: scripted(async function* (_n, messages) {
      const begins = SAID.exec(textOf(messages[0]!))![1]!
      asked.push(begins)
      if (begins === 'plan it' && messages.length === 1) return { calls: [['send']] }
      if (begins === 'write' && !writes()) await new Promise(() => {})
      yield begins === 'write' ? 'Dear Lin' : 'well'
      return {}
    }),
    customTools: [{
      ...tool('send', async (_input, { start }) => {
        const { ok, output, error } = await (await start('writer')).do('write')
        sent.push(ok ? output : error!.message)
      }),
      repeatable: true,
    }],
    onToolCall: () => ({ action: 'suspend' }),
  })

  it('goes on with what somebody had agreed to, and has the helper of that finish its part', async () => {
    const world = new World()
    const [sent, asked]: string[][] = [[], []]
    let again = false
    const agent = agentOf(sent!, asked!, () => again)
    const first = new Program(world, 'killed')
    await first.start()
    const oma = new OpenMultiAgent({ store: first, onAsk: ({ id, state }) => void (state === 'waiting' ? oma.approve(id).catch(() => {}) : undefined) })
    const main = oma.openSession('main', agent)
    const unwanted = new AbortController()
    main.do('plan it', { id: 'p-1', abortSignal: unwanted.signal }).catch(() => {})
    await until('the writer is at it', () => asked!.includes('write'))
    unwanted.abort()
    await until('that is stored', async () => (await main.state()).doing === 'stopped')
    first.kill()

    again = true
    const next = new Program(world, 'killed')
    await next.start()
    const other = new OpenMultiAgent({ store: next, onAsk: () => {} })
    for (const name of [...await other.unfinished(), 'main']) other.openSession(name, agent)
    await until('it is sent', () => sent!.length === 1)
    expect([sent, asked!.filter((begins) => begins === 'plan it').length]).toEqual([['Dear Lin'], 2])
  })
})

it('what is given up takes its helper along, also in a program in which the tool has not come back to that yet', async () => {
  const world = new World()
  const asked: string[] = []
  let [lives, atWork] = [0, 0]
  const agent: SessionAgent = {
    name: 'p',
    model: 'scripted-1',
    adapter: scripted(async function* (_n, messages) {
      const words = textOf(messages.at(-1)!)
      asked.push(words)
      if (words.endsWith('plan it')) return { calls: [['read']] }
      if (words.endsWith('read it')) await new Promise(() => {})
      yield 'well'
      return {}
    }),
    customTools: [{
      ...tool('read', async (_input, { start, abortSignal }) => {
        atWork++
        if (lives > 1) await new Promise((_resolve, reject) => { abortSignal!.addEventListener('abort', () => reject(abortSignal!.reason)) })
        await (await start('reader')).do('read it')
      }),
      repeatable: true,
    }],
    onToolCall: () => ({ action: 'allow' }),
  }
  const begin = async () => {
    lives++
    const program = new Program(world, 'killed')
    await program.start()
    const oma = new OpenMultiAgent({ store: program })
    for (const name of await oma.unfinished()) oma.openSession(name, agent)
    return { program, oma, main: oma.openSession('main', agent) }
  }
  const first = await begin()
  first.main.do('plan it', { id: 'p-1' }).catch(() => {})
  await until('it reads', () => asked.length === 2)
  first.program.kill()

  const { oma, main } = await begin()
  const unwanted = new AbortController()
  const result = main.do('plan it', { id: 'p-1', abortSignal: unwanted.signal })
  const other = main.do('how is the weather?')
  await until('it reads again, and the tool is called again', () => asked.length === 3 && atWork === 2)
  unwanted.abort(new Error('no more'))
  expect(await result).toMatchObject({ ok: false, error: { message: 'no more' } })
  expect(await other).toMatchObject({ ok: true, output: 'well' })
  expect((await oma.openSession('main/reader', agent).state()).doing).toBe('stopped')
})

it('a failure that somebody has been told of is there after a power cut, and nobody goes on', async () => {
  const world = new World()
  let asked = 0
  const agent: SessionAgent = {
    name: 'p',
    model: 'scripted-1',
    adapter: scripted(async function* () {
      asked++
      throw Object.assign(new Error('a wrong key'), { status: 401 })
    }),
  }
  const program = new Program(world, 'power cut')
  await program.start()
  const first = new OpenMultiAgent({ store: program }).openSession('main', agent)
  expect(await first.do('plan it', { id: 'p-1' })).toMatchObject({ ok: false, error: { message: 'a wrong key' } })
  program.kill()
  world.cutPower()
  const next = new Program(world, 'killed')
  await next.start()
  const { doing } = await atRest(new OpenMultiAgent({ store: next }).openSession('main', agent))
  expect([doing, asked]).toEqual(['failed', 1])
})

describe('a program that ends while something is given up', () => {
  /** The one that is sent out never finishes. `waits`: the tool waits for it. */
  const agentOf = (waits: boolean, asked: string[]): SessionAgent => ({
    name: 'p',
    model: 'scripted-1',
    adapter: scripted(async function* (_n, messages) {
      const begins = SAID.exec(textOf(messages[0]!))![1]!
      asked.push(begins)
      if (begins === 'plan it' && messages.length === 1) return { calls: [['out']] }
      yield 'well'
      if (begins === 'plan it') return {}
      await new Promise(() => {})
    }),
    customTools: [{
      ...tool('out', async (_input, { start }) => {
        if (waits) return (await (await start('a')).do('job')).error?.message ?? 'done'
        await start('a', 'job')
        return 'out'
      }),
      repeatable: true,
    }],
    onToolCall: () => ({ action: 'allow' }),
  })

  it.each<[End, string, string]>([
    ['killed', 'sent out', 'nobody wants it'], ['killed', 'waited for', 'nobody wants it'], ['killed', 'waited for', 'somebody stops it'],
    ['closed', 'sent out', 'nobody wants it'], ['closed', 'waited for', 'nobody wants it'], ['killed', 'waited for', 'somebody starts over'],
  ])('%s: what was %s does not go on in the next one, because %s', async (how, way, why) => {
    for (let moments = 1, lived = false; !lived; moments++) {
      const world = new World()
      const asked: string[] = []
      const agent = agentOf(way === 'waited for', asked)
      const program = new Program(world, how)
      await program.start()
      const oma = program.oma = new OpenMultiAgent({ store: program }, { stopWaitMs: 50 })
      const main = oma.openSession('main', agent)
      const unwanted = new AbortController()
      const result = main.do('plan it', { id: 'p-1', abortSignal: unwanted.signal })
      result.catch(() => {})
      await until('a is at work', async () => asked.includes('job') && (await main.state()).doing === (way === 'waited for' ? 'working' : 'idle'))
      program.endIn(moments)
      const stopping = why === 'somebody stops it' ? main.stop() : why === 'somebody starts over' ? main.startOver() : undefined
      stopping?.catch(() => {})
      if (!stopping) unwanted.abort()
      lived = await Promise.race([program.ended.passed.then(() => false), Promise.allSettled([result, stopping]).then(() => true)])

      const next = new Program(world, 'killed')
      await next.start()
      const other = new OpenMultiAgent({ store: next })
      const { record: { stopped }, loop } = (await next.load('main'))!
      for (const name of [...await other.unfinished(), 'main', 'main/a']) other.openSession(name, agent)
      // It may have ended before any of it was stored.
      if (!stopped && !loop?.state.stopping && (loop || why !== 'somebody starts over')) continue
      await until('it has heard of it', async () => (await other.openSession('main/a', agent).state()).doing === 'stopped')
      expect(asked.filter((begins) => begins === 'job'), `ended after ${moments}`).toHaveLength(1)
      next.kill()
    }
  }, 60_000)
})
