/**
 * What waits for a person: how it is handed in, which answers count, and that it is
 * done once, whenever the program dies. The session around it is played here, so
 * that it can die between any two things it does.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Acts, firstMark, type Act } from '../src/session/acts.js'
import {
  Asks, MAX_WAITING, type AnyTool, type AsksChange, type AsksHost, type Found, type Outcome, type Report,
} from '../src/session/asks.js'
import type { NewAsk, StoredAsk } from '../src/session/store.js'
import type { Answer, AnswerOptions, AskState } from '../src/session/types.js'
import { gate } from './helpers/session-lab.js'

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

/** What is stored, as one program leaves it to the next. */
interface Kept {
  readonly asks: ReadonlyMap<string, StoredAsk>
  readonly acts: ReadonlyMap<string, Act>
  readonly reports: readonly Report[]
}

const NOTHING: Kept = { asks: new Map(), acts: new Map(), reports: [] }
const OPEN: readonly AskState[] = ['waiting', 'doing', 'unsure']

function apply({ asks, acts, reports }: Kept, change: AsksChange & { readonly ask?: NewAsk }): Kept {
  const nextAsks = new Map(asks)
  if (change.ask) nextAsks.set(change.ask.id, { ...change.ask, session: 'main', state: 'waiting', answers: [] })
  for (const { id, state, answer, result } of change.asks ?? []) {
    const ask = nextAsks.get(id)!
    nextAsks.set(id, {
      ...ask, state, answers: [...ask.answers, ...(answer ? [answer] : [])], ...(result ? { result } : {}),
    })
  }
  const nextActs = new Map(acts)
  for (const act of change.acts ?? []) nextActs.set(act.id, act)
  for (const id of change.over ?? []) expect(nextActs.delete(id), `act ${id} was there`).toBe(true)
  return { asks: nextAsks, acts: nextActs, reports: [...reports, ...(change.report ? [change.report] : [])] }
}

/** The disk, and what letters have been sent. Both outlive every program. */
class World {
  /** Stored. It outlives a program that is killed. */
  written = NOTHING
  /** On the disk. It is all there is when the power goes. */
  safe = NOTHING
  /** The ids under which something was done, in order. */
  readonly sent: string[] = []

  cutPower(): void {
    // The computer starts again, so it is not the run of the system that they know.
    this.written = {
      ...this.safe,
      acts: new Map([...this.safe.acts].map(([id, act]) => [id, { ...act, system: 'before the power went' }])),
    }
    this.safe = this.written
  }

  state(id = 'a'): AskState {
    return this.written.asks.get(id)!.state
  }
}

interface Ways {
  /** What the one tool is like. */
  readonly tool?: Partial<AnyTool> | null
  /** What it does, once it is under way. */
  readonly act?: (ask: StoredAsk, abortSignal: AbortSignal) => Promise<Outcome> | Outcome
  readonly look?: (world: World, abortSignal: AbortSignal) => Promise<Found | undefined> | Found | undefined
  /** It dies at this moment, counted from 1. Each step between two things it does is one. */
  readonly diesAt?: number
  /** And somebody tells it to stop at this one. */
  readonly stoppedAt?: number
  readonly canAsk?: boolean
  /** How long something that has begun is on its way to the disk. Never, if it is left out, which is the worst that can happen. */
  readonly flushDelayMs?: number
}

const SENT: Outcome = { ok: true, words: 'sent' }

/** A program with one session, and one tool that sends letters. */
class Program implements AsksHost {
  readonly asksOf: Asks
  /** What it did, one line each. */
  readonly log: string[] = []
  /** Settles when it is dead. */
  readonly death = gate()
  /** How many moments it has lived. */
  moments = 0
  /** While this says so, nothing can be stored. */
  full: (change: AsksChange) => boolean = () => false
  #tail: Promise<unknown> = Promise.resolve()

  constructor(readonly world: World, readonly ways: Ways = {}) {
    this.asksOf = new Asks(this, new Acts((build, options) => this.commit(build, options), ways.flushDelayMs ?? 60_000))
  }

  canAsk = () => this.ways.canAsk ?? true
  asks = () => new Map([...this.world.written.asks].filter(([, { state }]) => OPEN.includes(state)))
  acts = () => this.world.written.acts

  commit(
    build: () => (AsksChange & { readonly ask?: NewAsk }) | undefined,
    { flush = false, first }: { readonly flush?: boolean; readonly first?: () => void } = {},
  ): Promise<unknown> {
    const done = this.#tail.then(async () => {
      await this.moment()
      const change = build()
      if (change !== undefined) {
        if (this.full(change)) throw new Error('the disk is full')
        this.world.written = apply(this.world.written, change)
        this.log.push(`${lineOf(change)}${flush ? ' | disk' : ''}`)
        // It is stored already while the disk is waited for.
        await this.moment()
        if (flush) this.world.safe = this.world.written
        if (flush) await this.moment()
      }
      first?.()
    })
    this.#tail = done.catch(() => {})
    return done
  }

  tool(name: string): AnyTool | undefined {
    return this.ways.tool === null || name !== 'send' ? undefined : letterTool(this.ways.tool)
  }

  async carryOut(_tool: AnyTool, ask: StoredAsk, abortSignal: AbortSignal): Promise<Outcome> {
    this.log.push(`sends ${ask.id}`)
    await this.moment()
    if (this.ways.act) return this.ways.act(ask, abortSignal)
    this.world.sent.push(ask.id)
    await this.moment()
    return SENT
  }

  async lookBack(_tool: AnyTool, ask: StoredAsk, abortSignal: AbortSignal): Promise<Found | undefined> {
    this.log.push(`looks back at ${ask.id}`)
    await this.moment()
    return this.ways.look?.(this.world, abortSignal)
  }

  async cannotGoOn(error: unknown): Promise<void> {
    this.log.push(`cannot go on: ${(error as Error).message}`)
  }

  /** One step further, unless this is where it dies. Nothing happens in a dead program. */
  async moment(): Promise<void> {
    if (++this.moments === this.ways.stoppedAt) void this.answer('cancelled')
    if (this.moments === this.ways.diesAt) this.death.open()
    if (this.moments >= (this.ways.diesAt ?? Infinity)) await new Promise(() => {})
  }

  /** Hand one in and store it, as the result of the call would be. */
  async handIn(id = 'a', plan: Record<string, unknown> = { to: id }): Promise<void> {
    const { ask } = this.asksOf.handIn({ id, round: 7, tool: letterTool(), input: plan }, {})
    await this.commit(() => ({ ask: ask! }), { flush: true })
  }

  answer(kind: Answer['kind'], options?: AnswerOptions, id = 'a'): Promise<boolean> {
    return this.asksOf.answer(id, kind, options)
  }
}

function letterTool(more: Partial<AnyTool> = {}): AnyTool {
  return {
    name: 'send',
    description: 'Sends a letter.',
    inputSchema: z.object({ to: z.string() }).passthrough(),
    execute: async () => ({ data: 'never called here' }),
    ...more,
  }
}

/** `a is doing, somebody approved, about to begin`. */
function lineOf({ ask, asks = [], acts = [], over = [], report }: AsksChange & { readonly ask?: NewAsk }): string {
  return [
    ...(ask ? [`${ask.id} is handed in`] : []),
    ...asks.flatMap(({ id, state, answer }) => [`${id} is ${state}`, ...(answer ? [`somebody ${answer.kind}`] : [])]),
    ...acts.map(({ begun }) => (begun ? 'begun' : 'about to begin')),
    ...over.map(() => 'over'),
    ...(report ? [`the model ${report.wakes ? 'is told' : 'sees it next time'}`] : []),
  ].join(', ')
}

const settled = (program: Program) => Promise.race([program.asksOf.quiet(), program.death.passed])

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('handing in', () => {
  const call = (tool: AnyTool, input: unknown, id = 'a') => ({ id, round: 7, tool, input })
  const { asksOf: asks } = new Program(new World())

  it('takes the input for the plan, with what the program has to say about it', () => {
    const before = Date.now()
    const { id, ask, words } = asks.handIn(
      call(letterTool(), { to: 'lin', cc: undefined }), { reason: 'It is a new customer.', data: { risk: 2 } },
    )
    expect(ask).toEqual({
      id: 'a', tool: 'send', plan: { to: 'lin' }, own: false, round: 7, at: expect.any(Number),
      reason: 'It is a new customer.', data: { risk: 2 },
    })
    expect(ask!.at).toBeGreaterThanOrEqual(before)
    expect(id).toBe('a')
    // A model that is not told to go on or to finish waits in a shell, and hears of nothing meanwhile.
    expect(words).toBe('Submitted, and not done yet: a person has to agree first. This is ask a. That can take minutes or days. '
      + 'A new message will tell you what came of it, also when you have ended your turn. Waiting, sleeping, or checking does not bring it any sooner. '
      + 'So do what does not depend on it, then say what you are waiting for and end your turn. Do not submit it again. Why a person is asked: It is a new customer.')
  })

  it('takes a plan of the program when the tool can follow it, and the input when that is the plan', () => {
    const follows = letterTool({ carryOut: async () => ({ data: '' }) })
    expect(asks.handIn(call(follows, { to: 'lin' }), { plan: { to: 'lin', files: ['a.pdf'] } }).ask)
      .toMatchObject({ plan: { to: 'lin', files: ['a.pdf'] }, own: true })
    const input = { to: 'lin', cc: 'wu' }
    expect(asks.handIn(call(letterTool(), input), { plan: { cc: 'wu', to: 'lin' } }).ask)
      .toMatchObject({ plan: input, own: false })
    // An input that could not be stored is no trouble, as long as somebody is shown something else.
    expect(asks.handIn(call(follows, { to: 7n }), { plan: { to: '7' } }).ask).toMatchObject({ plan: { to: '7' }, own: true })
  })

  it('keeps a copy, so what the program does to it later changes nothing', () => {
    const input = { to: 'lin' }
    const data = { risk: [2] }
    const { ask } = asks.handIn(call(letterTool(), input), { data })
    input.to = 'somebody else'
    data.risk.push(3)
    expect(ask).toMatchObject({ plan: { to: 'lin' }, data: { risk: [2] } })
  })

  it('asks all the same when what is only for a screen cannot be stored as it is', () => {
    const at = new Date(0)
    expect(asks.handIn(call(letterTool(), { to: 'lin' }), { data: { at } }).ask).toMatchObject({ data: { at: at.toJSON() } })
    expect(asks.handIn(call(letterTool(), { to: 'lin' }), { data: 7n }).ask).not.toHaveProperty('data')
  })

  const transforms = z.object({ to: z.string().transform((to) => `${to}@example.com`) })
  it.each<[string, AnyTool, unknown, { plan?: unknown }, RegExp]>([
    ['a plan that the tool cannot follow', letterTool(), { to: 'lin' }, { plan: { to: 'wu' } }, /"send" has no carryOut\(\)/],
    ['a plan that is no object', letterTool({ carryOut: async () => ({ data: '' }) }), { to: 'lin' }, { plan: ['lin'] }, /plan has to be an object/],
    ['a plan that cannot be stored', letterTool({ carryOut: async () => ({ data: '' }) }), { to: 'lin' }, { plan: { at: new Date() } }, /plan\.at is a Date/],
    ['an input that cannot be stored', letterTool({ inputSchema: z.object({ at: z.coerce.date() }) }), { at: new Date() }, {}, /input\.at is a Date/],
    ['an input that the tool is not given as it is', letterTool({ inputSchema: z.object({ n: z.coerce.bigint() }) }), { n: 7 }, {}, /would not take this input as it is/],
    ['an input that would be read differently the second time', letterTool({ inputSchema: transforms }), { to: 'lin@example.com' }, {}, /would not take this input as it is/],
  ])('refuses %s, and says why', (_what, tool, input, decision, why) => {
    const { id, ask, words } = asks.handIn(call(tool, input), decision as never)
    expect([id, ask]).toEqual([undefined, undefined])
    expect(words).toMatch(why)
    expect(words).toMatch(/^Not submitted, and not done: /)
  })

  it('asks nobody when there is nobody to ask', () => {
    const alone = new Program(new World(), { canAsk: false })
    expect(alone.asksOf.handIn(call(letterTool(), { to: 'lin' }), {}))
      .toEqual({ words: 'Not done: tool "send" needs a person to agree, and nobody can be asked.' })
  })

  it('asks once for the same thing, as long as that is not settled', async () => {
    const program = new Program(new World())
    await program.handIn('a', { to: 'lin', body: { one: 1, two: 2 } })
    const again = (plan: Record<string, unknown>, besides?: NewAsk[]) =>
      program.asksOf.handIn(call(letterTool(), plan, 'b'), {}, besides)
    const twin = again({ body: { two: 2, one: 1 }, to: 'lin' })
    expect(twin).toEqual({ id: 'a', words: expect.stringContaining('already, as ask a, and is not settled yet. It was not submitted again.') })
    const other = again({ to: 'wu' })
    expect(other.ask).toMatchObject({ id: 'b' })
    // By another call of the same answer, which is not stored yet.
    expect(again({ to: 'wu' }, [{ ...other.ask!, id: 'c' }])).toMatchObject({ id: 'c' })
    expect(again({ to: 'wu' }, [{ ...other.ask!, id: 'c', tool: 'call' }])).toMatchObject({ id: 'b' })

    await program.answer('rejected')
    expect(again({ to: 'lin', body: { one: 1, two: 2 } }).ask).toMatchObject({ id: 'b' })
  })

  it(`takes no more than ${MAX_WAITING} that wait at the same time`, async () => {
    const program = new Program(new World(), { act: () => new Promise(() => {}) })
    for (let i = 0; i < MAX_WAITING; i++) await program.handIn(`a${i}`)
    const one = (to: string, besides?: NewAsk[]) => program.asksOf.handIn(call(letterTool(), { to }, to), {}, besides)
    expect(one('b')).toEqual({ words: expect.stringMatching(/^Not submitted, and not done: 100 asks are waiting/) })
    // What is being done does not wait for anybody.
    await program.answer('approved', {}, 'a0')
    const { ask } = one('b')
    expect(ask).toMatchObject({ id: 'b' })
    expect(one('c', [ask!]).id).toBeUndefined()
  })
})

describe('answers', () => {
  const outcomes: Record<AskState, Partial<Record<Answer['kind'], AskState>>> = {
    waiting: { approved: 'doing', rejected: 'refused', cancelled: 'cancelled' },
    doing: { cancelled: 'doing' },
    unsure: { approved: 'doing', rejected: 'refused', cancelled: 'cancelled', 'already done': 'done' },
    done: {}, failed: {}, refused: {}, cancelled: {},
  }
  const kinds: Answer['kind'][] = ['approved', 'rejected', 'cancelled', 'already done']

  it.each(Object.entries(outcomes) as [AskState, (typeof outcomes)[AskState]][])('that count when it is %s', async (state, expected) => {
    for (const kind of kinds) {
      const world = new World()
      const program = new Program(world, { act: () => new Promise(() => {}) })
      await program.handIn()
      const ask = { ...world.written.asks.get('a')!, state }
      world.written = { ...world.written, asks: new Map([['a', ask]]), acts: new Map(state === 'doing' ? [['a', firstMark('a')]] : []) }
      const counted = await program.answer(kind, { by: { id: 'lin' } })
      expect([kind, counted, world.state()]).toEqual([kind, kind in expected, expected[kind] ?? state])
      expect(world.written.asks.get('a')!.answers).toHaveLength(kind in expected ? 1 : 0)
    }
  })

  it('count once: of two at the same time, the later is told that it was late', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    expect(await Promise.all([
      program.answer('rejected', { by: { id: 'lin' } }), program.answer('approved', { by: { id: 'wu' } }), program.answer('rejected'),
    ])).toEqual([true, false, false])
    await settled(program)
    expect(world.sent).toEqual([])
    expect(world.written.asks.get('a')!.answers).toMatchObject([{ kind: 'rejected', by: { id: 'lin' } }])
  })

  it('count once: two that say yes do it once', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    expect(await Promise.all([program.answer('approved'), program.answer('approved')])).toEqual([true, false])
    await settled(program)
    expect(world.sent).toEqual(['a'])
  })

  it('say who and when, and what they said, and make nothing up', async () => {
    const world = new World()
    const program = new Program(world)
    for (const id of ['a', 'b']) await program.handIn(id)
    const before = Date.now()
    await program.answer('rejected', { by: { id: 'u-1', name: 'Lin', role: 'boss' } as never, note: 'On Friday.' })
    await program.answer('cancelled', undefined, 'b')
    const at = expect.any(Number)
    const answers = [...world.written.asks.values()].map((ask) => ask.answers)
    expect(answers).toEqual([
      [{ kind: 'rejected', at, by: { id: 'u-1', name: 'Lin' }, note: 'On Friday.' }],
      [{ kind: 'cancelled', at }],
    ])
    expect(answers[0]![0]!.at).toBeGreaterThanOrEqual(before)
  })

  it.each([[{ by: 'lin' }, 'by has to have an id.'], [{ note: 7 }, 'note has to be a string.']])(
    'do not count when they make no sense: %j', async (options, message) => {
      const world = new World()
      const program = new Program(world)
      await program.handIn()
      await expect(program.answer('approved', options as never)).rejects.toThrow(message)
      expect(world.state()).toBe('waiting')
    })

  it.each<[string, Ways['tool'], RegExp]>([
    ['the tool is gone', null, /there is no tool "send" any more/],
    ['its schema has changed', { inputSchema: z.object({ to: z.string(), subject: z.string() }) }, /would not take this input as it is/],
  ])('yes is refused when %s, and it goes on waiting', async (_what, tool, why) => {
    const world = new World()
    await new Program(world).handIn()
    const program = new Program(world, { tool })
    await expect(program.answer('approved')).rejects.toMatchObject({ code: 'SESSION_ASK_STALE', message: expect.stringMatching(why) })
    expect(world.written.asks.get('a')).toMatchObject({ state: 'waiting', answers: [] })
    expect(await program.answer('rejected')).toBe(true)
  })

  it('yes is refused when the tool has lost the function that follows the plan', async () => {
    const world = new World()
    const handsIn = new Program(world)
    const { ask } = handsIn.asksOf.handIn(
      { id: 'a', round: 1, tool: letterTool({ carryOut: async () => ({ data: '' }) }), input: { to: 'lin' } }, { plan: { file: 7 } },
    )
    await handsIn.commit(() => ({ ask: ask! }))
    await expect(new Program(world).answer('approved')).rejects.toThrow('has no carryOut()')
    expect(await new Program(world, { tool: { carryOut: async () => ({ data: '' }) } }).answer('approved')).toBe(true)
  })
})

describe('after a yes', () => {
  it('it is on the disk that it is about to begin, and then it is done, and the model is told', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    await program.answer('approved', { note: 'Go ahead.' })
    await settled(program)
    expect(program.log).toEqual([
      'a is handed in | disk',
      'a is doing, somebody approved, about to begin | disk',
      'begun',
      'sends a',
      'a is done, over, the model is told',
    ])
    expect(world.written.asks.get('a')).toMatchObject({ state: 'done', result: { at: expect.any(Number), words: 'sent' } })
    expect(world.written.reports).toEqual([{
      ask: 'a', wakes: true,
      words: 'Ask a, "send" with {"to":"a"}. A person agreed, and it was done.\nThe person who agreed said: Go ahead.\nIt returned: sent',
    }])
    expect(world.written.acts.size).toBe(0)
  })

  it('the tool gets the ask with the plan, and what it had for a screen is kept apart', async () => {
    const given: StoredAsk[] = []
    const world = new World()
    const program = new Program(world, {
      act: (ask) => { given.push(ask); return { ok: false, words: [{ type: 'text', text: 'no such address' }], data: { code: 550 } } },
    })
    await program.handIn()
    await program.answer('approved')
    await settled(program)
    expect(given).toMatchObject([{ id: 'a', round: 7, plan: { to: 'a' }, state: 'doing' }])
    expect(world.written.asks.get('a')).toMatchObject({
      state: 'failed', result: { words: [{ type: 'text', text: 'no such address' }], data: { code: 550 } },
    })
    expect(world.written.reports[0]!.words).toContain('A person agreed, but it failed.\nIt returned: no such address')
  })

  it('what came of it is on the disk soon, and nobody waits for that', async () => {
    const world = new World()
    // It takes longer than its second mark is on the way.
    const program = new Program(world, { flushDelayMs: 5, act: async () => { await sleep(30); return SENT } })
    await program.handIn()
    await program.answer('approved')
    await settled(program)
    expect([world.state(), world.safe.asks.get('a')!.state]).toEqual(['done', 'doing'])
    await sleep(30)
    expect(world.safe).toBe(world.written)
  })

  it('several are done at the same time', async () => {
    const world = new World()
    const program = new Program(world)
    for (const id of ['a', 'b', 'c']) await program.handIn(id)
    await Promise.all(['a', 'b', 'c'].map((id) => program.answer('approved', {}, id)))
    await settled(program)
    expect(world.sent).toEqual(['a', 'b', 'c'])
    expect(['a', 'b', 'c'].map((id) => world.state(id))).toEqual(['done', 'done', 'done'])
  })

  it('a plan is shortened for the model, but not in the middle of a character', async () => {
    const world = new World()
    const program = new Program(world)
    // `{"to":"` and 192 more, so that the limit falls between the halves of the first picture.
    await program.handIn('a', { to: `${'x'.repeat(192)}📄📄` })
    await program.answer('rejected')
    const [{ words }] = world.written.reports as [Report]
    expect(words).toBe(`Ask a, "send" with {"to":"${'x'.repeat(192)}…. A person rejected it. Nothing was done.`)
  })
})

describe('what is being done', () => {
  /** A letter that takes its time, and can be stopped. */
  const slow = (end: Outcome) => (_ask: StoredAsk, signal: AbortSignal) =>
    new Promise<Outcome>((resolve) => signal.addEventListener('abort', () => resolve(end)))
  const underWay = async (world: World, ways: Ways): Promise<Program> => {
    const program = new Program(world, ways)
    await program.handIn()
    await program.answer('approved', { by: { id: 'lin' } })
    while (!program.log.includes('sends a')) await Promise.resolve()
    return program
  }

  it('can be told to stop, once, and then says how far it got', async () => {
    const world = new World()
    const program = await underWay(world, { act: slow({ ok: false, words: 'broke off', data: { part: 1 } }) })
    expect(await Promise.all([program.answer('cancelled', { note: 'Wait!' }), program.answer('cancelled')])).toEqual([true, false])
    await settled(program)
    expect(world.written.asks.get('a')).toMatchObject({
      state: 'cancelled',
      answers: [{ kind: 'approved' }, { kind: 'cancelled', note: 'Wait!' }],
      result: { words: 'It was stopped while it was being done, so part of it may have been done. It ended with: broke off', data: { part: 1 } },
    })
    expect(world.written.reports).toMatchObject([{ wakes: false, words: expect.stringMatching(/may have been done\.\nThe person who called it off said: Wait!\nIt ended with: broke off$/) }])
  })

  it('is done when it was done before it could stop, and the model hears who said what', async () => {
    const world = new World()
    const program = new Program(world, { act: slow(SENT) })
    await program.handIn()
    await program.answer('approved', { note: 'Up to 500.' })
    while (!program.log.includes('sends a')) await Promise.resolve()
    await program.answer('cancelled', { note: 'Wrong account!' })
    await settled(program)
    expect(world.written.asks.get('a')).toMatchObject({ state: 'done', result: { words: 'sent' } })
    expect(world.written.reports.at(-1)!.words).toBe('Ask a, "send" with {"to":"a"}. A person agreed, and it was done. It was told to stop, but not in time.\n'
      + 'The person who agreed said: Up to 500.\nThe person who called it off said: Wrong account!\nIt returned: sent')
  })

  it('is not done a second time by whoever goes on with what nobody is doing', async () => {
    const world = new World()
    const letter = gate()
    const program = await underWay(world, { act: async () => { await letter.passed; world.sent.push('a'); return SENT } })
    await program.asksOf.resume()
    letter.open()
    await settled(program)
    expect([world.sent, world.state()]).toEqual([['a'], 'done'])
    expect(program.log.filter((line) => line === 'sends a')).toHaveLength(1)
  })

  it('is waited for when the program closes, and can be left to the next one', async () => {
    const world = new World()
    const program = await underWay(world, { act: slow({ ok: false, words: 'broke off' }) })
    let quiet = false
    void program.asksOf.quiet().then(() => { quiet = true })
    await sleep(5)
    expect(quiet).toBe(false)

    program.asksOf.leave()
    await program.asksOf.quiet()
    // What it says now is only that it was broken off. The next program finds out more.
    expect(world.state()).toBe('doing')
    const next = new Program(world, { tool: { lookBack: async () => undefined }, look: () => ({ done: true, outcome: SENT }) })
    await next.asksOf.resume()
    await settled(next)
    expect(world.state()).toBe('done')
  })

  it('can be told to stop before it has begun, and then nothing was done', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    expect(await Promise.all([program.answer('approved'), program.answer('cancelled')])).toEqual([true, true])
    await settled(program)
    expect(world.sent).toEqual([])
    expect(world.written.asks.get('a')).toMatchObject({
      state: 'cancelled', result: { words: 'It was stopped before it began. Nothing was done.' },
    })
    expect(world.written.acts.size).toBe(0)
  })

  it.each(['before somebody agrees', 'before it begins'])('is not begun any more once the program is closing, %s, and is done by the next one', async (when) => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    if (when === 'before somebody agrees') await program.asksOf.finish()
    else {
      program.commit = (build, options) => {
        // Unlike the yes with the first mark, the second one does not wait for the disk.
        if (!options?.flush) queueMicrotask(() => program.asksOf.leave())
        return Program.prototype.commit.call(program, build, options)
      }
    }
    expect(await program.answer('approved')).toBe(true)
    await program.asksOf.quiet()
    expect([world.sent, world.state()]).toEqual([[], 'doing'])
    const next = new Program(world)
    await next.asksOf.resume()
    await settled(next)
    expect([world.sent, world.state()]).toEqual([['a'], 'done'])
  })
})

describe('when the store fails', () => {
  it('before it began, it has not been done, and is once the store works again', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    program.full = ({ acts = [] }) => acts.some(({ begun }) => begun)
    expect(await program.answer('approved')).toBe(true)
    await settled(program)
    expect([world.sent, world.state()]).toEqual([[], 'doing'])
    program.full = () => false
    await program.asksOf.resume()
    await settled(program)
    expect([world.sent, world.state()]).toEqual([['a'], 'done'])
  })

  it('after it was done, what came of it is not forgotten, and it is not done again', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    program.full = ({ over = [] }) => over.length > 0
    await program.answer('approved')
    await settled(program)
    // Still full, which must not be taken for a dead program.
    await program.asksOf.resume()
    expect([world.sent, world.state()]).toEqual([['a'], 'doing'])
    program.full = () => false
    await program.asksOf.resume()
    expect([world.sent, world.state()]).toEqual([['a'], 'done'])
    expect(world.written.reports).toHaveLength(1)
  })

  it('and neither when the program closes, once there is room again', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    program.full = ({ over = [] }) => over.length > 0
    await program.answer('approved')
    await settled(program)
    program.full = () => false
    await program.asksOf.finish()
    expect([world.sent, world.state(), world.written.acts.size]).toEqual([['a'], 'done', 0])
  })

  it('an answer that cannot be stored is not one', async () => {
    const world = new World()
    const program = new Program(world)
    await program.handIn()
    program.full = () => true
    await expect(program.answer('approved')).rejects.toThrow('the disk is full')
    expect([world.sent, world.state()]).toEqual([[], 'waiting'])
  })
})

describe('after a crash', () => {
  /** One that somebody agreed to, left behind by a program that died while it was sending it, or just before. */
  const leftBehind = async (sent: boolean, ways: Ways = {}): Promise<World> => {
    const world = new World()
    const program = new Program(world, { ...ways, act: () => { if (sent) world.sent.push('a'); return new Promise(() => {}) } })
    await program.handIn()
    await program.answer('approved', { by: { id: 'lin' }, note: 'Go ahead.' })
    while (!program.log.includes('sends a')) await Promise.resolve()
    await Promise.resolve()
    return world
  }
  const open = async (world: World, ways: Ways = {}): Promise<Program> => {
    const program = new Program(world, ways)
    await program.asksOf.resume()
    return program
  }

  it('it is not done again, and a person is asked to find out', async () => {
    const world = await leftBehind(true)
    await open(world)
    expect(world.state()).toBe('unsure')
    expect(world.written.acts.size).toBe(0)
    expect(world.written.reports).toEqual([{
      ask: 'a', wakes: false,
      words: expect.stringContaining('The program ended while it was being done, and it is not known whether it was. '
        + 'A person is asked to find out. Do not submit it again.'),
    }])
    expect(world.sent).toEqual(['a'])
  })

  it('a person can say that it was done, or agree once more when it was not, and both are on record', async () => {
    const done = await leftBehind(true)
    await (await open(done)).answer('already done', { by: { id: 'wu' } })
    expect(done.written.asks.get('a')).toMatchObject({
      state: 'done', answers: [{ kind: 'approved', by: { id: 'lin' } }, { kind: 'already done', by: { id: 'wu' } }],
    })
    expect(done.written.asks.get('a')!.result).toBeUndefined()
    expect(done.written.reports.at(-1)).toMatchObject({ wakes: true, words: expect.stringContaining('a person has found out that it was done') })
    expect(done.sent).toEqual(['a'])

    const not = await leftBehind(false)
    const program = await open(not)
    await program.answer('approved', { by: { id: 'wu' }, note: 'It was not sent.' })
    await settled(program)
    expect(not.written.asks.get('a')).toMatchObject({ state: 'done', answers: [{ by: { id: 'lin' } }, { by: { id: 'wu' } }] })
    expect(not.sent).toEqual(['a'])
    // Each note is told once.
    expect(not.written.reports.map(({ words }) => words.split('\n').slice(1))).toEqual([
      ['The person who agreed said: Go ahead.'], ['The person who agreed said: It was not sent.', 'It returned: sent'],
    ])
  })

  it('not knowing is stored once, however many want to go on, so it does not undo a yes right behind it', async () => {
    const world = await leftBehind(false)
    const letter = gate()
    const program = new Program(world, { act: async () => { await letter.passed; return SENT } })
    program.full = () => true
    await program.asksOf.resume()
    program.full = () => false
    // One waits for the store behind the other.
    const all = [program.asksOf.resume(), program.answer('approved'), program.asksOf.resume()] as const
    expect(await all[1]).toBe(true)
    await Promise.all(all)
    expect(world.state()).toBe('doing')
    letter.open()
    await settled(program)
    expect([world.state(), world.written.reports.length]).toEqual(['done', 2])
  })

  it.each([['rejected', 'refused', true], ['cancelled', 'cancelled', false]] as const)(
    'when it is %s then, the result says that it may have been done', async (kind, state, wakes) => {
      const world = await leftBehind(true)
      await (await open(world)).answer(kind)
      expect(world.written.asks.get('a')).toMatchObject({ state, result: { words: expect.stringContaining('may have been done') } })
      expect(world.written.reports.at(-1)).toMatchObject({ wakes, words: expect.stringContaining('may have been done') })
    })

  it.each([true, false])('somebody who had told it to stop is not asked again, whether it was sent: %s', async (sent) => {
    const world = await leftBehind(sent)
    const ask = world.written.asks.get('a')!
    world.written = apply(world.written, { asks: [{ id: 'a', state: ask.state, answer: { kind: 'cancelled', at: 1 } }] })
    await open(world)
    expect(world.written.asks.get('a')).toMatchObject({
      state: 'cancelled', result: { words: 'It was told to stop, and the program ended before it had. Part or all of it may have been done.' },
    })
  })

  describe('a tool that can look back', () => {
    const looks = { lookBack: async () => undefined }

    it.each<[string, boolean, Ways['look'], AskState, number]>([
      ['says that it was done', true, () => ({ done: true, outcome: SENT }), 'done', 1],
      ['says that it had failed', false, () => ({ done: true, outcome: { ok: false, words: 'no such address' } }), 'failed', 0],
      ['says that it was not done, and then it is done now', false, () => ({ done: false }), 'done', 1],
      ['cannot tell', true, () => undefined, 'unsure', 1],
    ])('%s', async (_what, sent, look, state, letters) => {
      const world = await leftBehind(sent)
      const program = await open(world, { tool: looks, look })
      await settled(program)
      expect(program.log).toContain('looks back at a')
      expect([world.state(), world.sent.length]).toEqual([state, letters])
      expect(world.written.acts.size).toBe(0)
    })

    it('is not asked when it is certain that nothing was done', async () => {
      const world = new World()
      const program = new Program(world)
      await program.handIn()
      // Dies with the first mark stored, and not the second.
      program.full = ({ acts = [] }) => acts.some(({ begun }) => begun)
      await program.answer('approved')
      await settled(program)
      const next = await open(world, { tool: looks, look: () => undefined })
      await settled(next)
      expect(next.log).not.toContain('looks back at a')
      expect([world.state(), world.sent]).toEqual(['done', ['a']])
    })

    it.each<[string, Found | undefined, string]>([
      ['nothing was done', { done: false }, 'It was stopped before it began. Nothing was done.'],
      ['it cannot tell', undefined, 'It was told to stop, and the program ended before it had. Part or all of it may have been done.'],
    ])('can be told to stop while it looks, and says when %s', async (_what, found, words) => {
      const world = await leftBehind(false)
      const program = await open(world, {
        tool: looks, look: (_world, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(found))),
      })
      await program.answer('cancelled')
      await settled(program)
      expect(world.written.asks.get('a')).toMatchObject({ state: 'cancelled', result: { words } })
      expect(world.sent).toEqual([])
    })
  })

  it('a tool that may do it twice does, but not for ever when it takes the program down each time', async () => {
    const world = await leftBehind(true)
    const ways = { tool: { repeatable: true }, act: () => { world.sent.push('a'); return new Promise<Outcome>(() => {}) } }
    for (let opened = 1; world.state() === 'doing' && opened < 20; opened++) {
      const program = await open(world, ways)
      for (let i = 0; i < 50; i++) await Promise.resolve()
      expect(program.log.filter((line) => line === 'sends a').length).toBe(world.state() === 'doing' ? 1 : 0)
    }
    expect([world.state(), world.sent.length]).toEqual(['unsure', 5])

    const fine = await leftBehind(true)
    await settled(await open(fine, { tool: { repeatable: true } }))
    expect([fine.state(), fine.sent]).toEqual(['done', ['a', 'a']])
  })

  describe('something that is to be done again, and was not, may have been done by the program that died', () => {
    const again = { repeatable: true }
    const perhaps = 'It was told to stop, and the program ended before it had. Part or all of it may have been done.'

    it('so that is what it says when it is told to stop before it has begun again', async () => {
      const world = await leftBehind(true)
      const program = new Program(world, { tool: again })
      await Promise.all([program.asksOf.resume(), program.answer('cancelled')])
      await settled(program)
      expect(world.written.asks.get('a')).toMatchObject({ state: 'cancelled', result: { words: perhaps } })
      expect([world.sent, world.written.acts.size]).toEqual([['a'], 0])
    })

    it('also when the program closes at that very moment, and the next one has to say it', async () => {
      const world = await leftBehind(true)
      const program = new Program(world, { tool: again })
      const resuming = program.asksOf.resume()
      await program.answer('cancelled')
      program.asksOf.leave()
      await Promise.all([resuming, program.asksOf.quiet()])
      expect(world.state()).toBe('doing')
      await open(world, { tool: again })
      expect(world.written.asks.get('a')).toMatchObject({ state: 'cancelled', result: { words: perhaps } })
    })

    it('and the next program knows, when this one has died before it did it again', async () => {
      const world = await leftBehind(true)
      const program = new Program(world, { tool: again })
      program.full = ({ acts = [] }) => acts.some(({ begun }) => begun)
      await program.asksOf.resume()
      await settled(program)
      expect(world.sent).toEqual(['a'])
      await open(world, { tool: null })
      expect(world.state()).toBe('unsure')
    })
  })

  it('a tool that takes the program down while it looks back is not asked for ever either', async () => {
    const world = await leftBehind(true)
    let looked = 0
    for (let opened = 1; world.state() === 'doing' && opened < 20; opened++) {
      await open(world, { tool: { lookBack: async () => undefined }, look: () => { looked++; return new Promise(() => {}) } })
      for (let i = 0; i < 50; i++) await Promise.resolve()
    }
    expect([world.state(), looked]).toEqual(['unsure', 4])
  })

  it('and both count as one try when the same program does them', async () => {
    const world = await leftBehind(false)
    let sends = 1
    for (let opened = 1; world.state() === 'doing' && opened < 20; opened++) {
      await open(world, {
        tool: { lookBack: async () => undefined }, look: () => ({ done: false }), act: () => { sends++; return new Promise(() => {}) },
      })
      for (let i = 0; i < 50; i++) await Promise.resolve()
    }
    expect([world.state(), sends]).toEqual(['unsure', 5])
  })

  it.each([
    ['nothing was done', false, 'failed', 'A person agreed, but nothing was done: '],
    ['it may have been done', true, 'unsure', 'it is not known whether it was'],
  ] as const)('a tool that is gone cannot do it, and it says that %s', async (_what, begun, state, words) => {
    const world = new World()
    const program = new Program(world, { act: () => new Promise(() => {}) })
    await program.handIn()
    if (!begun) program.full = ({ acts = [] }) => acts.some((act) => act.begun)
    await program.answer('approved')
    for (let i = 0; i < 50; i++) await Promise.resolve()
    await open(world, { tool: null })
    expect(world.state()).toBe(state)
    expect(world.written.reports.at(-1)!.words).toContain(words)
  })
})

// ---------------------------------------------------------------------------
// At every moment
// ---------------------------------------------------------------------------

it('told to stop at every moment there is: it comes to an end, and says truly whether it was done', async () => {
  const ends: string[] = []
  for (let stoppedAt = 1, moments = Infinity; stoppedAt <= moments; stoppedAt++) {
    const world = new World()
    const program = new Program(world, { stoppedAt })
    await program.handIn()
    await program.answer('approved')
    await settled(program)
    const { state, result } = world.written.asks.get('a')!
    expect([stoppedAt, state, world.sent, world.written.acts.size]).toEqual([stoppedAt, state, state === 'done' ? ['a'] : [], 0])
    ends.push(`${state}: ${String(result?.words ?? 'nobody had agreed')}`)
    moments = program.moments
  }
  expect(ends.filter((end, i) => end !== ends[i - 1])).toEqual([
    'cancelled: nobody had agreed', 'cancelled: It was stopped before it began. Nothing was done.', 'done: sent',
  ])
})

describe('killed at every moment there is', () => {
  /**
   * Somebody who wants the letter sent: says yes to it, and after a crash looks into
   * the letter box before saying more. Returns what the program that is left when
   * everybody is content has to say, or nothing when this one died.
   */
  async function live(world: World, ways: Ways): Promise<'died' | 'content'> {
    const program = new Program(world, ways)
    const living = (async () => {
      if (!world.written.asks.has('a')) await program.handIn()
      await program.asksOf.resume()
      await program.asksOf.quiet()
      const sentBefore = world.sent.length
      const state = world.state()
      // Nobody is asked as if nothing had happened about a letter that is on its way.
      if (state === 'waiting') expect(sentBefore).toBe(0)
      if (state === 'done') expect(sentBefore).toBeGreaterThan(0)
      if (state === 'waiting') await program.answer('approved')
      if (state === 'unsure') await program.answer(sentBefore > 0 ? 'already done' : 'approved')
      await program.asksOf.quiet()
    })()
    return Promise.race([program.death.passed.then(() => 'died' as const), living.then(() => 'content' as const)])
  }

  /** Every way to die that many times in a row, or fewer. */
  async function everyLife(
    deaths: number, ways: Ways, how: 'killed' | 'power cut', check: (world: World, unsure: number, diedAt: readonly number[]) => void,
  ): Promise<number> {
    let lives = 0
    const from = async (diedAt: readonly number[]): Promise<boolean> => {
      const world = new World()
      let unsure = 0
      for (const diesAt of [...diedAt, undefined]) {
        const end = await live(world, { ...ways, diesAt })
        if (diesAt !== undefined && end === 'content') return false
        if (diesAt !== undefined && how === 'power cut') world.cutPower()
        const reports = world.written.reports.filter(({ words }) => words.includes('it is not known whether'))
        unsure = reports.length
      }
      lives++
      check(world, unsure, diedAt)
      return true
    }
    const all = async (diedAt: readonly number[]): Promise<void> => {
      for (let moment = 1; await from([...diedAt, moment]); moment++) {
        if (diedAt.length + 1 < deaths) await all([...diedAt, moment])
      }
    }
    await all([])
    return lives
  }

  it.each(['killed', 'power cut'] as const)('%s up to three times: the letter is sent once, and the model is told once how it ended', async (how) => {
    const lives = await everyLife(3, {}, how, (world, _unsure, diedAt) => {
      expect([diedAt, world.sent, world.state()]).toEqual([diedAt, ['a'], 'done'])
      expect([diedAt, world.written.reports.filter(({ wakes }) => wakes).length]).toEqual([diedAt, 1])
      expect(world.written.acts.size).toBe(0)
    })
    expect(lives).toBeGreaterThan(600)
  }, 30_000)

  it('nobody has to find out anything unless it had begun', async () => {
    const asked: string[] = []
    const ways: Ways = {}
    await everyLife(1, ways, 'killed', (_world, unsure, [diedAt]) => { if (unsure > 0) asked.push(`killed at ${diedAt}`) })
    await everyLife(1, ways, 'power cut', (_world, unsure, [diedAt]) => { if (unsure > 0) asked.push(`power cut at ${diedAt}`) })
    // 1 to 3 hand it in, 4 to 6 are the yes. Then the second mark, the letter, and what came of it.
    const moments = { beforeIt: 7, begun: 8, sends: 9, sent: 10, storesIt: 11, stored: 12 }
    expect(asked).toEqual([
      ...[moments.begun, moments.sends, moments.sent, moments.storesIt].map((at) => `killed at ${at}`),
      // The marks that did not wait for the disk are gone, so it cannot be told from then on.
      ...[6, moments.beforeIt, moments.begun, moments.sends, moments.sent, moments.storesIt, moments.stored].map((at) => `power cut at ${at}`),
    ])
  })

  it.each(['killed', 'power cut'] as const)('%s up to three times: nobody has to find out anything when the tool can', async (how) => {
    const ways: Ways = {
      tool: { lookBack: async () => undefined },
      look: ({ sent }) => (sent.length > 0 ? { done: true, outcome: SENT } : { done: false }),
    }
    const lives = await everyLife(3, ways, how, (world, unsure, diedAt) => {
      expect([diedAt, world.sent, world.state(), unsure]).toEqual([diedAt, ['a'], 'done', 0])
    })
    expect(lives).toBeGreaterThan(600)
  }, 30_000)

  it.each(['killed', 'power cut'] as const)('%s up to three times: a tool that may do it twice does it until it is done', async (how) => {
    const lives = await everyLife(3, { tool: { repeatable: true } }, how, (world, unsure, diedAt) => {
      expect([diedAt, world.state(), unsure]).toEqual([diedAt, 'done', 0])
      expect(world.sent.length).toBeGreaterThan(0)
      expect(world.sent.length).toBeLessThanOrEqual(1 + diedAt.length)
    })
    expect(lives).toBeGreaterThan(500)
  }, 30_000)
})
