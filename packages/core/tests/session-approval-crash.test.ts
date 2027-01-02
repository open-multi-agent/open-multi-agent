/**
 * What must not be done twice, in a program that ends at every moment there is. It
 * is played here, in this process, so that none is left out. A real SIGKILL at
 * random moments is in `session-kills-approval.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { CommitOptions, CommitResult, SessionChange } from '../src/session/store.js'
import type { Ask, Entry, SessionAgent, Session, SessionOptions, Tool } from '../src/session/types.js'
import { tool } from './helpers/session-kit.js'
import { gate } from './helpers/session-lab.js'
import { flaws, scripted, whole } from './helpers/session-screen.js'

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

/** What outlives a program: what it has stored, and the letters it has sent. */
class World {
  /** Every change, in order. */
  written: (readonly SessionChange[])[] = []
  /** How many of them are on the disk, which is all there is once the power has gone. */
  safe = 0
  /** The ids of the calls that sent them, in order. */
  readonly letters: string[] = []
  /** And of all that had the mark that they have begun. */
  readonly begun = new Set<string>()
  /** How often somebody was asked before that was on the disk. */
  hasty = 0
  /** Asks that somebody was told their answer to had counted. */
  readonly answered = new Set<string>()

  cutPower(): void {
    // The computer starts again, so it is not the run of the system that they know.
    this.written = this.written.slice(0, this.safe).map((changes) => changes.map(({ acts, ...change }) => ({
      ...change, ...(acts ? { acts: acts.map((act) => ({ ...act, system: 'before the power went' })) } : {}),
    })))
  }

  sent(id: string): number {
    return this.letters.filter((letter) => letter === id).length
  }
}

type End = 'killed' | 'power cut' | 'closed'

/** A program, which ends at a moment that is counted from 1. Each step between two things it does is one. */
class Program extends MemorySessionStore {
  readonly ended = gate()
  moments = 0
  oma!: OpenMultiAgent

  constructor(readonly world: World, readonly how: End, private endsAt = Infinity) {
    super()
  }

  die(): void {
    this.endsAt = 0
    this.ended.open()
  }

  /** Nothing happens in a dead program. One that is closed does what it has to until that is done. */
  async moment(): Promise<void> {
    const now = ++this.moments === this.endsAt
    if (this.how === 'closed') {
      if (now) void this.oma.close().then(() => this.ended.open())
      return
    }
    if (now) this.ended.open()
    if (this.moments >= this.endsAt) await new Promise(() => {})
  }

  async start(): Promise<void> {
    for (const changes of this.world.written) await super.commit(changes)
  }

  override async commit(changes: readonly SessionChange[], { flush = false }: CommitOptions = {}): Promise<CommitResult> {
    await this.moment()
    const result = await super.commit(changes)
    this.world.written.push(structuredClone(changes))
    for (const { acts = [] } of changes) for (const { id, begun } of acts) if (begun) this.world.begun.add(id)
    // It is stored already while the disk is waited for.
    await this.moment()
    if (flush) this.world.safe = this.world.written.length
    if (flush) await this.moment()
    return result
  }

  override async close(): Promise<void> {}
}

/** What the two tools that send letters say about themselves. */
type Labels = (world: World) => Partial<Tool>

/** The model wants one letter that somebody has to agree to, one that nobody has to, and a look at something. */
function agentOf(program: Program, labels: Labels): SessionAgent {
  const { world } = program
  const more = labels(world)
  const sends = async (_input: unknown, { callId }: { callId: string }): Promise<string> => {
    await program.moment()
    world.letters.push(callId)
    await program.moment()
    return 'sent'
  }
  return {
    name: 'helper',
    model: 'scripted-1',
    adapter: scripted(async function* (_n, messages) {
      await program.moment()
      const problems = flaws(messages)
      if (problems.length > 0) throw new Error(problems.join())
      if (messages.some(({ content }) => content.some(({ type }) => type === 'tool_use'))) yield 'noted'
      else return { calls: [['ask for it', { to: 'lin' }], ['send', { to: 'wu' }], ['look']] }
      await program.moment()
      return {}
    }),
    customTools: [
      tool('ask for it', sends, more), tool('send', sends, more),
      tool('look', async () => { await program.moment(); return 'a key' }, { consequential: false }),
    ],
    onToolCall: ({ toolName }) => ({ action: toolName === 'ask for it' ? 'suspend' : 'allow' }),
  }
}

/**
 * One that does not rest before it has heard what came of its letter, and looks around
 * until then. Somebody answers by then, so that is in the middle of its round.
 */
function waiting(program: Program, labels: Labels): SessionAgent {
  const agent = agentOf(program, labels)
  const answers = async (): Promise<void> => {
    for (const { id, state } of (await program.oma.asks()).items) {
      if (await (state === 'unsure' && program.world.sent(id) > 0 ? program.oma.alreadyDone(id) : program.oma.approve(id))) program.world.answered.add(id)
    }
  }
  return {
    ...agent,
    maxTurns: 60,
    adapter: scripted(async function* (_n, messages) {
      await program.moment()
      const problems = flaws(messages)
      if (problems.length > 0) throw new Error(problems.join())
      const all = JSON.stringify(messages)
      const calls = messages.some(({ content }) => content.some(({ type }) => type === 'tool_use'))
      if (!calls) return { calls: [['ask for it', { to: 'lin' }], ['send', { to: 'wu' }]] }
      if (!/it was done|that it was done/.test(all)) return { calls: [['look']] }
      yield 'it is out'
      await program.moment()
      return {}
    }),
    customTools: [...agent.customTools!.filter(({ name }) => name !== 'look'), tool('look', async () => {
      await answers()
      return 'a key'
    }, { consequential: false })],
  }
}

const atRest = (chat: Session): Promise<void> => new Promise((resolve) => {
  chat.on((event) => { if (event.type === 'state' && event.state.doing !== 'working') resolve() })
})

interface Ending {
  readonly history: readonly Entry[]
  /** How often somebody had to find out whether a letter had been sent. */
  readonly looked: number
}

/**
 * Somebody who wants both letters sent: says so until it is stored, agrees to the
 * one, and looks into the letter box when nobody knows. Returns what there is to
 * see once there is nothing left to do, or nothing when this program has ended.
 */
async function live(program: Program, labels: Labels, agent: typeof agentOf = agentOf): Promise<Ending | undefined> {
  const { world } = program
  const living = (async (): Promise<Ending> => {
    await program.start()
    const oma = program.oma = new OpenMultiAgent({
      store: program,
      // Nobody is asked about something that could be gone after a power cut.
      onAsk: ({ state }) => { if (state === 'waiting' && world.safe < world.written.length) world.hasty++ },
    })
    const chat = oma.openSession('a', agent(program, labels))
    await chat.say('write to them', { id: 'm-1' })
    for (let looked = 0; ;) {
      await atRest(chat)
      const { items: [ask] } = await oma.asks()
      if (ask === undefined) return { history: await whole(chat), looked }
      const sent = world.sent(ask.id)
      // Nobody is asked as if nothing had happened.
      if (ask.state === 'waiting') expect([sent, world.answered.has(ask.id)]).toEqual([0, false])
      if (ask.state === 'unsure') looked++
      // Only a power cut can take with it that something has not begun.
      if (ask.state === 'unsure' && program.how !== 'power cut') expect(world.begun).toContain(ask.id)
      if (await (ask.state === 'unsure' && sent > 0 ? oma.alreadyDone(ask.id) : oma.approve(ask.id))) world.answered.add(ask.id)
    }
  })()
  // What a program says that is being closed is of no use.
  const end = program.ended.passed.then(() => undefined)
  return Promise.race([end, living.catch((error: { readonly code?: string }) => {
    if (error.code === 'SESSION_CLOSED') return end
    throw error
  })])
}

interface Life {
  readonly world: World
  readonly ending: Ending
  /** What the store has at the end. */
  readonly program: Program
  /** When the programs before it ended. */
  readonly ends: readonly number[]
}

/** Programs that end at these moments, and one that lives. Nothing when one of them had nothing left to do by then. */
async function lives(how: End, ends: readonly number[], labels: Labels, agent?: typeof agentOf): Promise<Life | undefined> {
  const world = new World()
  for (const endsAt of ends) {
    if (await live(new Program(world, how, endsAt), labels, agent)) return undefined
    if (how === 'power cut') world.cutPower()
  }
  const program = new Program(world, how)
  return { world, ending: (await live(program, labels, agent))!, program, ends }
}

/** One after the other for each moment there is, and then some that end two or three times. */
async function everyLife(how: End, labels: Labels, check: (life: Life) => Promise<void>, agent?: typeof agentOf): Promise<number> {
  let last = 1
  for (let life; (life = await lives(how, [last], labels, agent)); last++) await check(life)
  const some = (): number => 1 + Math.floor(Math.random() * last)
  for (let i = 0; i < 150; i++) {
    const life = await lives(how, Array.from({ length: 2 + i % 2 }, some), labels, agent)
    if (life) await check(life)
  }
  return last - 1
}

// ---------------------------------------------------------------------------
// At every moment
// ---------------------------------------------------------------------------

describe('at every moment there is, and then again at some', () => {
  beforeEach(() => {
    // So that nothing gets to the disk because time passes, which is the worst that can happen.
    vi.useFakeTimers({ toFake: ['setTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** What holds whatever the tools say about themselves. Returns the ask, and the call that nobody had to agree to. */
  async function fits({ world, ending: { history }, program, ends }: Life): Promise<{ ask: Ask; send: Entry & { kind: 'tool' }; at: string }> {
    const at = `ended at ${ends.join(', ')}`
    const { asks, acts, queue, loop, record } = (await program.load('a'))!
    expect([asks, acts, queue, loop, record.crashes, world.hasty], at).toEqual([[], [], [], undefined, 0, 0])
    const { items } = await program.asks({ all: true })
    expect(items, at).toMatchObject([{ state: 'done', plan: { to: 'lin' } }])
    const ask = items[0]!

    // In the order they were done, which is not always the same.
    const calls = history.flatMap((entry) => entry.kind === 'tool' ? entry : []).sort((a, b) => a.tool.localeCompare(b.tool))
    expect(calls.map(({ tool: name, ok, unsure, askId }) => [name, ok || unsure, askId]), at).toEqual([
      ['ask for it', true, ask.id], ['look', true, undefined], ['send', true, undefined],
    ])
    expect(history.filter(({ kind }) => kind === 'said'), at).toHaveLength(1)
    expect(history.filter(({ kind }) => kind === 'ask'), at).toMatchObject([{ ask: { id: ask.id, state: 'done' } }])
    // How it ended is told once. That nobody knew is no end.
    const reports = history.flatMap((entry) => entry.kind === 'report' ? entry.words : [])
    expect(reports.filter((words) => !words.includes('it is not known whether it was')), at).toHaveLength(1)
    // Every letter belongs to one of the two calls.
    const send = calls[2]!
    expect(world.letters.filter((letter) => letter !== ask.id && letter !== send.callId), at).toEqual([])
    return { ask, send, at }
  }

  it.each<End>(['killed', 'power cut', 'closed'])('%s: a letter is sent once, and if it may not have been, somebody is told', async (how) => {
    let [looked, unsure] = [0, 0]
    const moments = await everyLife(how, () => ({}), async (life) => {
      const { ask, send, at } = await fits(life)
      expect(life.world.sent(ask.id), at).toBe(1)
      if (send.unsure) expect(life.world.sent(send.callId), at).toBeLessThan(2)
      else expect(life.world.sent(send.callId), at).toBe(1)
      if (send.unsure && how !== 'power cut') expect(life.world.begun, at).toContain(send.callId)
      looked += life.ending.looked
      unsure += send.unsure ? 1 : 0
    })
    expect(moments).toBeGreaterThan(40)
    // Otherwise none of them came at the right moment.
    if (how !== 'closed') expect(Math.min(looked, unsure)).toBeGreaterThan(0)
    // A program that is closed properly leaves no doubts.
    else expect([looked, unsure]).toEqual([0, 0])
  }, 60_000)

  it.each<End>(['killed', 'power cut'])('%s: a letter is sent once, and nobody has to look for it, when the tool can', async (how) => {
    let found = 0
    await everyLife(how, (world) => ({
      lookBack: async (_given, { callId }) => {
        found++
        return world.sent(callId) > 0 ? { done: true, result: { data: 'sent' } } : { done: false }
      },
    }), async (life) => {
      const { ask, send, at } = await fits(life)
      expect([ask.id, send.callId].map((id) => life.world.sent(id)), at).toEqual([1, 1])
      expect([send.unsure, life.ending.looked], at).toEqual([undefined, 0])
    })
    expect(found).toBeGreaterThan(5)
  }, 60_000)

  it.each<End>(['killed', 'power cut'])('%s: a letter that may be sent twice is sent until that is certain', async (how) => {
    let twice = 0
    await everyLife(how, () => ({ repeatable: true }), async (life) => {
      const { ask, send, at } = await fits(life)
      for (const times of [ask.id, send.callId].map((id) => life.world.sent(id))) {
        expect(times, at).toBeGreaterThan(0)
        expect(times, at).toBeLessThanOrEqual(1 + life.ends.length)
        if (times > 1) twice++
      }
      expect([send.unsure, life.ending.looked], at).toEqual([undefined, 0])
    })
    expect(twice).toBeGreaterThan(5)
  }, 60_000)
})

describe('a model that waits for what comes of its letter, at every moment there is', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each<End>(['killed', 'power cut', 'closed'])('%s: hears of it once, before its round is over, and the letter is sent once', async (how) => {
    const moments = await everyLife(how, () => ({}), async ({ world, ending: { history }, program, ends }) => {
      const at = `ended at ${ends.join(', ')}`
      const { context, queue, loop, asks } = (await program.load('a'))!
      expect([queue, loop, asks, world.hasty], at).toEqual([[], undefined, [], 0])
      const { items: [ask] } = await program.asks({ all: true })
      expect([ask!.state, world.sent(ask!.id)], at).toEqual(['done', 1])
      const reports = history.filter((entry) => entry.kind === 'report' && !String(entry.words).includes('it is not known whether it was'))
      expect(reports, at).toHaveLength(1)
      expect(JSON.stringify(context).split(JSON.stringify(reports[0]!.words).slice(1, -1)), at).toHaveLength(2)
      // All of it was one round, which began with what somebody said.
      expect(history.filter((entry) => 'opens' in entry).map(({ kind }) => kind), at).toEqual(['said'])
      expect(history.at(-1), at).toMatchObject({ kind: 'answer', words: 'it is out' })
    }, waiting)
    expect(moments).toBeGreaterThan(40)
  }, 60_000)
})

// ---------------------------------------------------------------------------
// Again and again
// ---------------------------------------------------------------------------

describe('a tool that takes the program down each time', () => {
  /** Programs that die in `deadly`, until one does not. The model does not learn from it. */
  async function untilItLives(more: Partial<Tool>, besides: readonly string[], options?: SessionOptions) {
    const world = new World()
    let [requests, deaths, harmless] = [0, 0, false]
    for (;;) {
      const program = new Program(world, 'killed')
      await program.start()
      const chat = new OpenMultiAgent({ store: program }).openSession('a', () => ({
        name: 'helper',
        model: 'scripted-1',
        adapter: scripted(async function* () {
          requests++
          yield 'again'
          return harmless ? {} : { calls: [...besides, 'deadly'].map((name) => [name] as const) }
        }),
        customTools: [
          tool('deadly', async () => {
            if (harmless) return 'done'
            await sleep(5)
            program.die()
            return new Promise(() => {})
          }, more),
          tool('works', () => 'done'),
          // Returns from the second time on, before the other has done its harm.
          tool('works at times', () => deaths > 0 ? 'done' : new Promise(() => {})),
        ],
        onToolCall: () => ({ action: 'allow' }),
      }), options)
      if (deaths === 0) await chat.say('go')
      else if (harmless) await chat.goOn()
      if (await Promise.race([program.ended.passed.then(() => false), atRest(chat).then(() => true)])) {
        const { doing, error } = await chat.state()
        const end = { doing, code: (error as { code?: string } | undefined)?.code, requests, deaths }
        if (harmless) return { ...end, crashes: (await program.load('a'))!.record.crashes, unsure: (await whole(chat)).filter((entry) => entry.kind === 'tool' && entry.unsure).length }
        expect(end).toMatchObject({ doing: 'failed', code: 'SESSION_KEEPS_CRASHING' })
        harmless = true
      } else if (++deaths > 20) throw new Error('It goes on like that for ever.')
    }
  }

  it('is not one that was at work once, when the session gets on and the program dies again and again for other reasons', async () => {
    const world = new World()
    let [asked, deaths] = [0, 0]
    for (;;) {
      const program = new Program(world, 'killed')
      await program.start()
      const chat = new OpenMultiAgent({ store: program }).openSession('a', {
        name: 'helper',
        model: 'scripted-1',
        adapter: scripted(async function* () {
          // Every other call to the model is the last thing that a program does, and the next one makes it again.
          if (++asked % 2 === 1 && asked > 1 && asked < 20) {
            program.die()
            await new Promise(() => {})
          }
          yield 'next'
          return asked < 20 ? { calls: [[asked === 1 ? 'once' : 'works']] } : {}
        }),
        customTools: [
          tool('once', () => { program.die(); return new Promise(() => {}) }),
          tool('works', () => 'done'),
        ],
        onToolCall: () => ({ action: 'allow' }),
      })
      if (deaths === 0) await chat.say('go')
      if (await Promise.race([program.ended.passed.then(() => false), atRest(chat).then(() => true)])) {
        expect([deaths, await chat.state()]).toMatchObject([10, { doing: 'idle' }])
        expect((await whole(chat)).flatMap((entry) => entry.kind === 'tool' ? entry.tool : [])).toEqual(['once', ...Array(9).fill('works')])
        return
      }
      if (++deaths > 20) throw new Error('It goes on like that for ever.')
    }
  })

  it('is not one that has returned in between', async () => {
    const world = new World()
    // Eight deaths in one round, and after the fourth it works for once.
    for (let deaths = 0; ;) {
      const program = new Program(world, 'killed')
      await program.start()
      const chat = new OpenMultiAgent({ store: program }).openSession('a', {
        name: 'helper',
        model: 'scripted-1',
        adapter: scripted(async function* () {
          yield 'again'
          return deaths < 8 ? { calls: [['at times']] } : {}
        }),
        customTools: [tool('at times', () => {
          if (deaths === 4 && world.letters.push('works') === 1) return 'done'
          program.die()
          return new Promise(() => {})
        })],
        onToolCall: () => ({ action: 'allow' }),
      })
      if (deaths === 0) await chat.say('go')
      if (await Promise.race([program.ended.passed.then(() => false), atRest(chat).then(() => true)])) {
        expect([deaths, await chat.state()]).toMatchObject([8, { doing: 'idle' }])
        return
      }
      if (++deaths > 20) throw new Error('It goes on like that for ever.')
    }
  })

  it.each<[string, Partial<Tool>, readonly string[], number, number, SessionOptions?]>([
    ['and is called again by the session', { repeatable: true }, [], 1, 0],
    // It is told that nobody knows how far it got, which does not keep it from trying.
    ['and is called again by the model', {}, [], 5, 5],
    ['and is called again by the model with another one, which works', {}, ['works'], 5, 5],
    ['and is called again by the model with another one, which was at it the first time', {}, ['works at times'], 5, 6],
    ['and is called again by the model, which the program does not mind', {}, [], 5, 5, { onTurn: () => {} }],
  ])('%s: that ends after five times', async (_what, more, besides, paid, unsure, options) => {
    const end = await untilItLives(more, besides, options)
    // One more when somebody says so, because that may have changed something.
    expect(end).toEqual({ doing: 'idle', code: undefined, deaths: 5, requests: paid + 1, crashes: 0, unsure })
  })
})
