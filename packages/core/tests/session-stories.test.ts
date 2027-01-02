/**
 * What people go through with a session, from the first word to the last, in a real
 * program that is killed on the way with a real SIGKILL. Each story ends with what
 * is in the post and what the model was told, and not with how that came about.
 */

import { describe, expect, it } from 'vitest'
import type { Ask, AskPage, Entry, ListResult, Result, State, Step } from '../src/session/types.js'
import type { Settings } from './fixtures/session-story-child.js'
import { answer, outOfTurn, resultsIn, shape, until, use, type WireMessage } from './helpers/session-kit.js'
import { place, start, starts, type Place, type Program } from './helpers/session-program.js'
import { about } from './helpers/session-steps-kit.js'

/** The methods of the program and its sessions by name, as in `say` or `say@main/a`. */
interface Story extends Pick<Program, 'events' | 'kill' | 'gone'> {
  ask<T = void>(method: string, ...args: unknown[]): Promise<T>
  /** When there is nothing more to do by itself. */
  rest(session?: string): Promise<State>
  /** What people have been or are asked, newest first. */
  asks(page?: object): Promise<readonly Ask[]>
  history(session?: string): Promise<readonly Entry[]>
  /** The answers that were heard, as `main: hello`. */
  answers(): string[]
}

async function open(at: Place, settings: Settings = {}): Promise<Story> {
  const program = await start(at, { fixture: 'session-story-child.ts' })
  const ask = program.call as Story['ask']
  await ask('begin', settings)
  const state = (session: string): Promise<State> => ask(`state@${session}`)
  return {
    ...program,
    ask,
    async rest(session = 'main') {
      await until(`${session} comes to rest`, async () => (await state(session)).doing !== 'working')
      return state(session)
    },
    asks: async (page = {}) => (await ask<AskPage>('asks', page)).items,
    history: async (session = 'main') => (await ask<{ items: Entry[] }>(`history@${session}`)).items,
    answers: () => (program.events as { event: string; session?: string; output?: string }[])
      .flatMap(({ event, session, output }) => event === 'answer' ? `${session}: ${output}` : []),
  }
}

interface Begun { readonly tool: string; readonly input: Readonly<Record<string, unknown>>; readonly session: string; readonly callId: string }
const begun = (at: Place): Begun[] => starts(at) as unknown as Begun[]
const post = (at: Place): Begun[] => begun(at).filter(({ tool }) => tool === 'send')
const read = (at: Place): unknown[] => begun(at).filter(({ tool }) => tool === 'read').map(({ input }) => input['name'])

const firstOf = (messages: readonly WireMessage[]): string => shape(messages)[0]!
const lastOf = (messages: readonly WireMessage[]): string => shape(messages).at(-1)!
/** The last thing the model was told, which has to be a conversation that providers take. */
function told({ model }: Place): string {
  expect(outOfTurn(model.requests)).toEqual([])
  return lastOf(model.requests.at(-1)!.body.messages)
}

const ann = { id: 'u-1', name: 'Ann' }
const bo = { id: 'u-2', name: 'Bo' }

/** Writes one letter, and has something to say about everything else. */
const writes = (letter: object) => (messages: readonly WireMessage[]) =>
  resultsIn(messages) === 0 ? use(['send', letter]) : answer('I see')

// ---------------------------------------------------------------------------

describe('a letter that somebody has to agree to', () => {
  it('goes out once, as it was shown, however long it is and however often the program dies', async () => {
    const body = Array.from({ length: 3_000 }, (_, i) => `${i}. Grüße 🌻, "第${i}页"\r\n`).join('')
    expect(body.length).toBeGreaterThan(60_000)
    const at = await place(writes({ to: 'lin', body }))

    const first = await open(at)
    await first.ask('say', 'write to lin')
    expect((await first.rest()).doing).toBe('waiting')
    const [shown, ...more] = await first.asks()
    expect(more).toEqual([])
    expect(shown).toMatchObject({ state: 'waiting', answers: [] })
    expect(shown!.plan).toEqual({ to: 'lin', body, signed: 'The office' })
    await first.kill()
    expect(post(at)).toEqual([])

    const second = await open(at)
    expect(await second.asks()).toEqual([shown])
    expect(await second.ask('approve', shown!.id, { by: ann })).toBe(true)
    await until('it is out', () => post(at).length > 0)
    expect((await second.rest()).doing).toBe('idle')
    await second.kill()

    const third = await open(at)
    expect((await third.rest()).doing).toBe('idle')
    expect(await third.ask('approve', shown!.id, { by: bo })).toBe(false)
    expect(await third.asks({ all: true })).toMatchObject([{ state: 'done', plan: shown!.plan, answers: [{ kind: 'approved', by: ann }] }])
    expect(post(at)).toEqual([{ tool: 'send', input: shown!.plan, session: 'main', callId: shown!.id }])
    expect(told(at)).toMatch(/A person agreed, and it was done\.\nIt returned: sent$/)
    expect(at.model.requests).toHaveLength(3)
  })

  it('does not go out when they say no, and the model is told why', async () => {
    const at = await place(writes({ to: 'lin', body: 'Yo!' }))
    const first = await open(at)
    await first.ask('say', 'write to lin')
    await first.rest()
    const [{ id }] = await first.asks() as [Ask]
    expect(await first.ask('reject', id, { by: ann, note: 'Not in that tone.' })).toBe(true)
    await first.kill()

    // Whether or not it still got to tell the model before that.
    const second = await open(at)
    expect((await second.rest()).doing).toBe('idle')
    expect(told(at)).toMatch(/A person rejected it\. Nothing was done\.\n.*said: Not in that tone\.$/)
    expect(await second.ask('approve', id)).toBe(false)
    expect(post(at)).toEqual([])
  })

  it('is the same one all the time, while people go on talking and the program dies again and again', async () => {
    const at = await place(writes({ to: 'lin', body: 'Hello' }))
    let shown: readonly Ask[] = []
    // More often than a program may die with the same step at hand.
    for (let i = 0; i < 7; i++) {
      const program = await open(at)
      await program.ask('say', i === 0 ? 'write to lin' : `and ${i}?`)
      expect((await program.rest()).doing).toBe('waiting')
      expect(program.answers()).toEqual(['main: I see'])
      const asks = await program.asks()
      if (i === 0) shown = asks
      expect(asks).toEqual(shown)
      await program.kill()
    }
    expect(shown).toHaveLength(1)
    expect(told(at)).toBe('user: and 6?')
    expect(post(at)).toEqual([])
  }, 60_000)

  it('is not sent again when the program dies right after that, until somebody has looked', async () => {
    const at = await place(writes({ to: 'lin', body: 'Hello' }))
    const first = await open(at, { stuck: 'send' })
    await first.ask('say', 'write to lin')
    await first.rest()
    const [{ id }] = await first.asks() as [Ask]
    expect(await first.ask('approve', id, { by: ann, note: 'Good.' })).toBe(true)
    await until('it is out', () => post(at).length > 0)
    await first.kill()

    const second = await open(at)
    await second.rest()
    expect(await second.asks()).toMatchObject([{ id, state: 'unsure' }])
    expect(second.events).toContainEqual({ event: 'ask', askId: id, state: 'unsure' })
    // Somebody else has looked.
    expect(await second.ask('alreadyDone', id, { by: bo, note: 'Lin has it.' })).toBe(true)
    await second.rest()
    expect(told(at)).toMatch(/ said: Lin has it\.$/)
    await second.kill()

    const third = await open(at)
    const [ask] = await third.asks({ all: true }) as [Ask]
    expect(ask).toMatchObject({ id, state: 'done', answers: [{ kind: 'approved', by: ann, note: 'Good.' }, { kind: 'already done', by: bo, note: 'Lin has it.' }] })
    expect(ask.answers[1]!.at).toBeGreaterThan(ask.answers[0]!.at)
    expect(post(at)).toHaveLength(1)
  })

  it('is not held up by what the model wanted besides, nor is any of that done twice', async () => {
    const at = await place((messages) => resultsIn(messages) === 0
      ? use(['read', { name: 'a' }], ['send', { to: 'lin' }], ['read', { name: 'b' }]) : answer('I see'))
    const first = await open(at, { stuck: 'b' })
    await first.ask('say', 'read both, and write to lin')
    await until('all but one is done', async () => (await first.history()).filter(({ kind }) => kind === 'tool').length === 2 && read(at).includes('b'))
    const shown = await first.asks()
    expect(shown).toMatchObject([{ state: 'waiting', plan: { to: 'lin' } }])
    await first.kill()

    const second = await open(at)
    expect((await second.rest()).doing).toBe('waiting')
    expect(read(at)).toEqual(['a', 'b', 'b'])
    expect(await second.asks()).toEqual(shown)
    expect(told(at)).toMatch(/^user: \[read a\] \+ \[Submitted, and not done yet: .*\] \+ \[read b\]$/)
    expect(await second.ask('approve', shown[0]!.id)).toBe(true)
    expect((await second.rest()).doing).toBe('idle')
    expect(post(at)).toHaveLength(1)
  })

  it('does not go out when nobody can be asked, also not one that somebody was asked about before', async () => {
    const at = await place((messages) => {
      const name = /write to (\w+)$/.exec(lastOf(messages))?.[1]
      return name ? use(['send', { to: name }]) : answer('I see')
    })
    const first = await open(at)
    await first.ask('say', 'write to lin')
    await first.rest()
    const shown = await first.asks()
    await first.kill()

    const second = await open(at, { nobody: true })
    await second.ask('say', 'write to wu')
    await second.rest()
    expect(told(at)).toBe('user: [Not done: tool "send" needs a person to agree, and nobody can be asked.]')
    await second.kill()
    expect(post(at)).toEqual([])

    const third = await open(at)
    expect(await third.asks({ all: true })).toEqual(shown)
    expect(await third.ask('approve', shown[0]!.id)).toBe(true)
    await third.rest()
    expect(post(at).map(({ input }) => input['to'])).toEqual(['lin'])
  })

  it('is another one than the next, also when the provider gives both the same id', async () => {
    const at = await place((messages) => resultsIn(messages) < 2
      ? use(['send', { to: resultsIn(messages) === 0 ? 'lin' : 'wu' }, 'toolu_same']) : answer('I see'))
    const first = await open(at)
    await first.ask('say', 'write to both')
    await first.rest()
    const shown = await first.asks()
    expect(shown.map(({ plan }) => plan['to'])).toEqual(['wu', 'lin'])
    await first.kill()

    const second = await open(at)
    expect(await second.asks()).toEqual(shown)
    const [wu, lin] = shown as [Ask, Ask]
    expect(await second.ask('reject', lin.id, { by: ann })).toBe(true)
    expect(await second.ask('approve', wu.id, { by: ann })).toBe(true)
    expect((await second.rest()).doing).toBe('idle')
    expect(post(at)).toMatchObject([{ callId: wu.id, input: { to: 'wu' } }])
    expect((await second.asks({ all: true })).map(({ id, state }) => [id, state])).toEqual([[wu.id, 'done'], [lin.id, 'refused']])
  })
})

// ---------------------------------------------------------------------------

/** `main` starts what it is told to, and each of those reads three things. */
const jobs = (hold: () => Promise<unknown> = async () => {}) => async (messages: readonly WireMessage[]) => {
  const name = /^user: job (\w+)/.exec(firstOf(messages))?.[1]
  if (name) {
    await hold()
    const n = resultsIn(messages) + 1
    return n <= 3 ? use(['read', { name: `${name}${n}` }]) : answer(`${name} is done`)
  }
  const names = /^user: start (.*)$/.exec(lastOf(messages))?.[1]!.split(' ')
  return names ? use(...names.map((of) => ['start', { name: of, words: `job ${of}` }] as const)) : answer(`heard: ${lastOf(messages).slice('user: '.length)}`)
}
const report = (name: string): RegExp => new RegExp(`^main: heard: .*"${name}" has finished.*${name} is done$`, 's')

describe('work in the background', () => {
  it('leaves room to talk, and says by itself when it is done', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const at = await place(jobs(() => held))
    const program = await open(at)
    await program.ask('say', 'start a')
    await program.rest()
    await program.ask('say', 'and you?')
    await program.rest()
    expect(program.answers()).toEqual([expect.stringContaining('started a'), 'main: heard: and you?'])
    expect(await program.ask('state@main/a')).toMatchObject({ doing: 'working' })
    release()
    await until('it says so', () => program.answers().length === 4)
    expect(program.answers()[2]).toBe('main/a: a is done')
    expect(program.answers()[3]).toMatch(report('a'))
    expect(read(at)).toEqual(['a1', 'a2', 'a3'])
  })

  it('goes on by itself when the program is there again, from the step that it was at', async () => {
    const at = await place(jobs())
    const first = await open(at, { stuck: 'a2' })
    await first.ask('say', 'start a')
    await until('it is at the second step', () => read(at).includes('a2'))
    await first.rest()
    await first.kill()

    // Nobody says a word.
    const second = await open(at)
    await until('it says so', () => second.answers().length === 2)
    expect(second.answers()).toEqual(['main/a: a is done', expect.stringMatching(report('a'))])
    expect(read(at)).toEqual(['a1', 'a2', 'a2', 'a3'])
    expect(begun(at).filter(({ tool }) => tool === 'start')).toHaveLength(1)
  })

  it('can be stopped, which the rest does not notice, and it stays stopped until somebody says otherwise', async () => {
    const at = await place(jobs())
    const first = await open(at, { stuck: 'a2' })
    await first.ask('say', 'start a')
    await until('it is at the second step', () => read(at).includes('a2'))
    await first.ask('stop@main/a')
    await first.ask('say', 'start b')
    await until('the other one is done', () => first.answers().some((text) => report('b').test(text)))
    await first.kill()

    const second = await open(at)
    expect((await second.rest()).doing).toBe('idle')
    expect(await second.ask('state@main/a')).toMatchObject({ doing: 'stopped' })
    expect(read(at)).toEqual(['a1', 'a2', 'b1', 'b2', 'b3'])
    await second.ask('goOn@main/a')
    await until('it says so', () => second.answers().some((text) => report('a').test(text)))
    expect(read(at).slice(5)).toEqual(['a3'])
  })
})

// ---------------------------------------------------------------------------

/**
 * `main` has as many helpers as it is told names, all at once, and passes on what they
 * say. Each writes to whom it is named after, or reads something if that is `archive`.
 */
const helpers = (messages: readonly WireMessage[]) => {
  const names = /^user: ask (.*)$/.exec(firstOf(messages))?.[1]!.split(' ')
  if (names) {
    return resultsIn(messages) === 0
      ? use(...names.map((name) => ['help', { name, words: `find out from ${name}` }] as const))
      : answer(`heard: ${lastOf(messages).slice('user: '.length)}`)
  }
  const name = /^user: find out from (\w+)$/.exec(firstOf(messages))![1]!
  if (resultsIn(messages) === 0) return name === 'archive' ? use(['read', { name }]) : use(['send', { to: name }])
  const last = lastOf(messages)
  return answer(last.includes('it was done') ? `${name} has it` : last.includes('rejected') ? `${name} gets nothing` : `I have asked about ${name}`)
}
const asked = ({ model }: Place): number => model.requests.length
const standing = (program: Story, ...names: string[]): Promise<string[]> =>
  Promise.all(names.map(async (name) => (await program.ask<State>(`state@${name}`)).doing))
/** Before it has been told what to do, a helper has nothing to do. */
const waits = (program: Story, name: string): Promise<void> =>
  until(`${name} waits for somebody`, async () => (await standing(program, name))[0] === 'waiting')

describe('a helper that the model waits for', () => {
  it('can have people agree, and is done when they have and not when it has asked', async () => {
    const at = await place(helpers)
    const program = await open(at)
    await program.ask('say', 'ask lin wu')
    for (const name of ['main/lin', 'main/wu']) await waits(program, name)
    const shown = await program.asks()
    expect(shown.map(({ session, plan }) => [session, plan['to']]).sort()).toEqual([['main/lin', 'lin'], ['main/wu', 'wu']])
    const of = (name: string): string => shown.find(({ plan }) => plan['to'] === name)!.id

    expect(await program.ask('approve', of('lin'), { by: ann })).toBe(true)
    await until('one is through', () => program.answers().includes('main/lin: lin has it'))
    expect(await standing(program, 'main')).toEqual(['working'])
    expect(await program.ask('reject', of('wu'), { by: ann })).toBe(true)
    expect((await program.rest()).doing).toBe('idle')

    // It has never heard that they had only asked, and is not told again when they are through.
    expect(program.answers().at(-1)).toBe('main: heard: [lin has it] + [wu gets nothing]')
    expect((await program.history()).map(({ kind }) => kind).sort()).toEqual(['answer', 'said', 'tool', 'tool'])
    expect(post(at)).toMatchObject([{ session: 'main/lin', input: { to: 'lin' } }])
    expect(asked(at)).toBe(2 + 2 * 3)
  })

  it('still waits for them when the program is there again, however often it dies, and then goes on with what it has', async () => {
    const at = await place(helpers)
    let shown: readonly Ask[] = []
    // More often than a program may die with the same step at hand.
    for (let i = 0; i < 7; i++) {
      const program = await open(at)
      // As a program does that is started again and again.
      program.ask('do', 'ask lin', { id: 'p-1' }).catch(() => {})
      await until('the helper is waited for', () => begun(at).filter(({ tool }) => tool === 'help').length === i + 1)
      await waits(program, 'main/lin')
      expect(await standing(program, 'main')).toEqual(['working'])
      const asks = await program.asks()
      if (i === 0) shown = asks
      expect(asks).toEqual(shown)
      await program.kill()
    }
    expect(shown).toMatchObject([{ session: 'main/lin', state: 'waiting', plan: { to: 'lin' } }])
    expect([asked(at), post(at)]).toEqual([3, []])

    const last = await open(at)
    const result = last.ask<Result>('do', 'ask lin', { id: 'p-1' })
    expect(await last.ask('approve', shown[0]!.id, { by: bo })).toBe(true)
    expect(await result).toEqual({ ok: true, output: 'heard: [lin has it]', tokens: { input_tokens: 2_500, output_tokens: 500 } })
    expect(post(at)).toEqual([{ tool: 'send', input: shown[0]!.plan, session: 'main/lin', callId: shown[0]!.id }])
    await last.kill()

    const after = await open(at)
    expect(await after.ask('do', 'ask lin', { id: 'p-1' })).toEqual({ ...await result, doneBefore: expect.any(Number) })
    expect([asked(at), post(at).length]).toEqual([5, 1])
  }, 60_000)

  it('is stopped along with it, whatever it is at, and nobody goes on with it when the program is there again', async () => {
    const at = await place(helpers)
    const first = await open(at, { stuck: 'archive' })
    await first.ask('say', 'ask lin archive')
    await until('one is at work', () => read(at).includes('archive'))
    await waits(first, 'main/lin')
    const [{ id }] = await first.asks() as [Ask]
    await first.ask('stop')
    const all = ['main', 'main/lin', 'main/archive']
    expect(await standing(first, ...all)).toEqual(['stopped', 'stopped', 'stopped'])
    expect(await first.asks({ all: true })).toMatchObject([{ id, state: 'cancelled' }])
    await first.kill()

    const second = await open(at)
    expect(await standing(second, ...all)).toEqual(['stopped', 'stopped', 'stopped'])
    expect(await second.ask('approve', id)).toBe(false)
    await second.ask('say', 'never mind')
    expect((await second.rest()).doing).toBe('idle')
    expect(told(at)).toMatch(/^user: \[Tool "help" was stopped by the user .*\] \+ \[Tool "help" was stopped by the user .*\] \+ never mind$/)
    expect(await standing(second, ...all)).toEqual(['idle', 'stopped', 'stopped'])
    expect([post(at), read(at)]).toEqual([[], ['archive']])
  })
})

// ---------------------------------------------------------------------------

it('several roles do a list together, each its own part with what the others have found, however often the program dies', async () => {
  const roles = ['analyst', 'lawyer', 'writer', 'editor']
  const steps: readonly Step[] = [
    { id: 'prices', title: 'Prices', assignee: 'analyst', description: 'Find out what it costs.' },
    { id: 'terms', title: 'Terms', assignee: 'lawyer', description: 'Find out when it is paid.' },
    { id: 'offer', title: 'Offer', assignee: 'writer', description: 'Write to lin.', dependsOn: ['prices', 'terms'] },
    { id: 'summary', title: 'Summary', assignee: 'editor', description: 'Say what came of it.', dependsOn: ['offer'] },
  ]
  /** Who was asked, in turn. The helper has not been told that it is anybody. */
  const asked: string[] = []
  const at = await place((messages, _n, { body }) => {
    const who = /You are the (\w+)\./.exec(JSON.stringify(body.system ?? ''))?.[1] ?? 'nobody'
    const isHelper = firstOf(messages) === 'user: look up the prices'
    asked.push(isHelper ? 'helper' : who)
    const begins = resultsIn(messages) === 0
    if (isHelper) return begins ? use(['read', { name: 'prices' }]) : answer('12 each')
    // Whatever it knows of the work of the others, it was told.
    const known = ['12 each', '30 days', 'lin has it'].filter((text) => about(messages).prompt.includes(text)).join(', ')
    switch (who) {
      case 'analyst': return begins ? use(['help', { name: 'clerk', words: 'look up the prices' }]) : answer(`It costs ${/\[(.*)\]$/.exec(lastOf(messages))![1]}.`)
      case 'lawyer': return begins ? use(['read', { name: 'terms' }]) : answer('Paid after 30 days.')
      case 'writer': return begins ? use(['send', { to: 'lin', body: known }]) : answer('lin has it')
      default: return asked.filter((name) => name === 'editor').length === 1 ? 'silence' : answer(`All done: ${known}`)
    }
  })
  const how = async (program: Story): Promise<string> =>
    ((await program.ask<State>('state')).steps ?? []).map(({ id, state }) => `${id} ${state}`).join(', ')

  // Two of them begin at once. One is done when the program dies, the other waits for a helper that is in the middle of something.
  const first = await open(at, { team: roles, stuck: 'prices' })
  first.ask('do', steps).catch(() => {})
  await until('one is done and the helper is at work', async () => read(at).includes('prices') && (await how(first)).includes('terms done'))
  expect(await how(first)).toBe('prices working, terms done, offer waiting, summary waiting')
  await first.kill()

  // Nobody hands it in again.
  const second = await open(at, { team: roles })
  await until('somebody is asked', async () => (await how(second)).includes('offer asking'))
  const shown = await second.asks()
  expect(shown).toMatchObject([{ session: 'main', step: 'offer', state: 'waiting', plan: { to: 'lin', body: '12 each, 30 days', signed: 'The office' } }])
  expect((await second.ask<State>('state')).doing).toBe('waiting')
  await second.kill()

  const third = await open(at, { team: roles })
  await until('it waits again', async () => (await how(third)) === 'prices done, terms done, offer asking, summary waiting')
  expect(await third.asks()).toEqual(shown)
  expect(await third.ask('approve', shown[0]!.id, { by: ann })).toBe(true)
  await until('the last one is asked', () => asked.includes('editor'))
  await third.kill()

  const fourth = await open(at, { team: roles })
  const result = await fourth.ask<ListResult>('do', steps)
  // Each was asked as often as it takes, and the one that the program died on once more.
  expect(Object.fromEntries([...roles, 'helper'].map((role) => [role, asked.filter((name) => name === role).length])))
    .toEqual({ analyst: 2, lawyer: 2, writer: 2, editor: 2, helper: 2 })
  expect(result).toMatchObject({
    ok: true, output: 'All done: lin has it',
    steps: [
      { id: 'prices', state: 'done', output: 'It costs 12 each.' }, { id: 'terms', state: 'done', output: 'Paid after 30 days.' },
      { id: 'offer', state: 'done', output: 'lin has it' }, { id: 'summary', state: 'done', output: 'All done: lin has it' },
    ],
  })
  expect(post(at)).toEqual([{ tool: 'send', input: shown[0]!.plan, session: 'main', callId: shown[0]!.id }])
  expect(read(at).sort()).toEqual(['prices', 'prices', 'terms'])
  await fourth.kill()

  const fifth = await open(at, { team: roles })
  expect(await fifth.ask('do', steps)).toEqual({ ...result, doneBefore: expect.any(Number) })
  expect(asked).toHaveLength(10)
  expect(outOfTurn(at.model.requests)).toEqual([])
})

// ---------------------------------------------------------------------------

it('somebody who changes their mind halfway is heard at the next step, also when the program dies right then', async () => {
  const at = await place((messages) => {
    const n = resultsIn(messages) + 1
    const colour = shape(messages).join().includes('blue instead') ? 'blue' : 'red'
    return n <= 4 ? use(['read', { name: `${colour} ${n}` }]) : answer('done')
  })
  const first = await open(at, { stuck: 'red 2' })
  await first.ask('say', 'four red ones')
  await until('it is at the second', () => read(at).includes('red 2'))
  await first.ask('say', 'blue instead')
  await first.kill()

  const second = await open(at)
  expect((await second.rest()).doing).toBe('idle')
  expect(read(at)).toEqual(['red 1', 'red 2', 'red 2', 'blue 3', 'blue 4'])
  expect(lastOf(at.model.requests[2]!.body.messages)).toBe('user: [read red 2] + blue instead')
  expect(told(at)).toBe('user: [read blue 4]')
})

it('a budget is for the whole life of a session, however often the program is started', async () => {
  // 600 tokens each.
  const at = await place(() => answer('I see'))
  const first = await open(at, { maxTokenBudget: 1_500 })
  for (const words of ['one', 'two']) {
    await first.ask('say', words)
    await first.rest()
  }
  await first.kill()

  const second = await open(at)
  await second.ask('say', 'three')
  expect((await second.rest()).doing).toBe('idle')
  await second.ask('say', 'four')
  expect(await second.rest()).toMatchObject({
    doing: 'failed', error: { code: 'TOKEN_BUDGET_EXCEEDED' }, unread: [{ words: 'four' }], spentInAll: { input_tokens: 1_500, output_tokens: 300 },
  })
  await second.kill()
  expect(at.model.requests).toHaveLength(3)

  const third = await open(at, { maxTokenBudget: 10_000 })
  expect((await third.rest()).doing).toBe('idle')
  expect(told(at)).toBe('user: four')
})
