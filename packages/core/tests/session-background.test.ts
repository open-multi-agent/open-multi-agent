/**
 * Sessions that start others to do something in the background: what each of them
 * hears of the other, what they may spend together, and what becomes of that when
 * the program is started again. What happens when it dies in the middle is in
 * `session-background-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InMemoryRunJournal, verifyRun } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { Ask, Session, SessionAgent, SessionEvent, StartOptions, ToolContext, Turn } from '../src/session/types.js'
import {
  agentFor, answer, atRest, shape, stored, tool, until, use, type Answer, type Model,
} from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, Screen, told, whole } from './helpers/session-screen.js'

const lab = useLab()
afterEach(() => { vi.restoreAllMocks() })

type Given = Answer | (() => Answer | Promise<Answer>)

/** Gives each conversation its own answers in turn, told apart by how it began, and after them `ok`. */
const model = (scripts: Readonly<Record<string, readonly Given[]>>): Promise<Model> => lab.model((messages) => {
  const begins = shape(messages)[0]!.slice('user: '.length)
  const answers = scripts[Object.keys(scripts).find((words) => begins.startsWith(words)) ?? ''] ?? []
  const given = answers[messages.filter(({ role }) => role === 'assistant').length] ?? answer('ok')
  return typeof given === 'function' ? given() : given
})

/** Says nothing when it is asked for the first time. */
const atFirstSilent = (given: Answer): Given => {
  let asked = 0
  return () => asked++ === 0 ? 'silence' : given
}

/** A tool with which the model starts something: `name` and `words`. */
const starting = (options: StartOptions = {}) => ({
  ...tool('start', async ({ name, words }, context) => {
    await context.start(name as string, words as string, options)
    return `started ${String(name)}`
  }),
  repeatable: true,
})
const start = (name: string, words: string): Partial<Exclude<Answer, string>> => use(['start', { name, words }])

const lines = async (session: Session): Promise<string[]> => (await whole(session)).map(line)
/** What the model was shown last of the conversation that began with these words. */
const shown = (llm: Model, begins: string): string[] => llm.asked().filter(([first]) => first!.startsWith(`user: ${begins}`)).at(-1)!
const listen = (session: Session): SessionEvent[] => {
  const events: SessionEvent[] = []
  session.on((event) => events.push(event))
  return events
}

// ---------------------------------------------------------------------------

describe('a session in the background', () => {
  it('does what it was told while the other one goes on, and then that one hears what came of it', async () => {
    const held = gate()
    const llm = await model({
      go: [start('prices', 'check the prices'), answer('on it'), answer('it rains'), answer('the prices are fine')],
      'check the prices': [async () => { await held.passed; return answer('all good') }],
    })
    const oma = lab.program()
    const agent = agentFor(llm, { customTools: [starting()] })
    const main = oma.openSession('main', agent)
    const window = await Screen.open(main)
    await main.say('go')
    await until('it is on it', async () => (await lines(main)).includes('answer on it'))
    const job = oma.openSession('main/prices', agent)
    expect([main.name, job.name]).toEqual(['main', 'main/prices'])
    const events = listen(job)
    await main.say('and the weather?')
    await until('there is an answer', async () => (await lines(main)).includes('answer it rains'))
    expect((await job.state()).doing).toBe('working')
    held.open()
    await until('it has heard of it', async () => (await lines(main)).includes('answer the prices are fine'))

    expect(await lines(main)).toEqual([
      'said go', 'tool start: started prices', 'answer on it', 'said and the weather?', 'answer it rains',
      'report (main/prices, done) all good', 'answer the prices are fine',
    ])
    const [report] = (await whole(main)).filter(({ kind }) => kind === 'report')
    expect(report).toEqual({
      id: expect.any(Number), at: expect.any(Number), kind: 'report', words: 'all good', from: 'main/prices', ok: true, opens: true,
    })
    expect(shown(llm, 'go').at(-1)).toBe('user: Background session "prices" has finished. It said:\nall good')
    // It is a conversation of its own, and its first words have the id of the call that started it.
    const [call] = (await whole(main)).flatMap((entry) => entry.kind === 'tool' ? entry.callId : [])
    expect((await whole(job))[0]).toMatchObject({ kind: 'said', words: 'check the prices', key: call, opens: true })
    expect(shown(llm, 'check')).toEqual(['user: check the prices'])
    // Each is only heard by those who listen to it.
    expect(told(events).filter((text) => text !== 'usage')).toEqual(['text all good', 'entry answer all good', 'answer all good'])
    expect(told(window.events).filter((text) => text.startsWith('text'))).toEqual(['text on it', 'text it rains', 'text the prices are fine'])
    expect(window.disagreed).toEqual([])
    expect(window.history()).toEqual(await whole(main))
  })

  it('is the same one when its name is started again, and is told each thing once', async () => {
    const llm = await model({ one: [answer('first')], go: [] })
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    const job = await main.start('job', 'one', { id: 'j-1', data: { by: 'me' } })
    expect(await main.start('job', 'one', { id: 'j-1' })).toBe(job)
    await atRest(job)
    expect(await main.start('job', 'two', { id: 'j-2' })).toBe(job)
    await atRest(job)
    expect(oma.openSession('main/job', agentFor(llm))).toBe(job)
    expect(await lines(job)).toEqual(['said one', 'answer first', 'said two', 'answer ok'])
    expect((await whole(job))[0]).toMatchObject({ key: 'j-1', data: { by: 'me' } })
  })

  it('can be told two things by one call, which then has to tell them apart', async () => {
    const llm = await model({ go: [use(['both'])] })
    const both = tool('both', async (_input, { start: begin, callId }) => {
      await begin('a', 'job')
      await begin('a', 'nobody hears this')
      await begin('a', 'and more', { id: `${callId}-2` })
    })
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm, { customTools: [both] }))
    await main.say('go')
    await atRest(main)
    const job = oma.openSession('main/a', agentFor(llm))
    await atRest(job)
    expect((await whole(job)).flatMap((entry) => entry.kind === 'said' ? [entry.words] : [])).toEqual(['job', 'and more'])
  })

  it('is not set going by something it was told before, when somebody has stopped it since', async () => {
    const llm = await model({ one: [atFirstSilent(answer('ok'))] })
    const main = lab.program().openSession('main', agentFor(llm))
    const job = await main.start('job', 'one', { id: 'j-1' })
    await until('it is asked', () => llm.requests.length === 1)
    await job.stop()
    await main.start('job', 'one', { id: 'j-1' })
    await sleep(20)
    expect((await job.state()).doing).toBe('stopped')
    expect(llm.requests).toHaveLength(1)
    // Something new is another matter, as it is with any session.
    await main.start('job', 'two', { id: 'j-2' })
    await atRest(job)
    expect(await lines(job)).toEqual(['said one', 'stopped', 'said two', 'answer ok'])
  })

  it('can be started before anything else has happened, and by one that is itself in the background', async () => {
    const llm = await model({})
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    const inner = await (await main.start('a', 'do it')).start('b', 'do part of it')
    expect(inner.name).toBe('main/a/b')
    const last = await inner.start('c', 'do a bit of it')
    await expect(last.start('d', 'do hardly any of it')).rejects.toMatchObject({ code: 'SESSION_TOO_DEEP' })
    // What one reports sets the next one going, up to the first.
    await until('all are done', async () => (await oma.unfinished()).length === 0)
    for (const session of [main, inner]) expect((await session.state()).doing).toBe('idle')
    expect((await lines(main)).filter((text) => text.startsWith('report'))).not.toEqual([])
  })

  it('has to have a name and something to do, or there is none', async () => {
    const llm = await model({})
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    await expect(main.start('', 'go')).rejects.toThrow('needs a name')
    await expect(main.start('job', ' ')).rejects.toThrow('no words')
    await expect(main.start('job', 'go', { data: () => {} })).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
    await expect(main.start('job', 'go', { agent: { name: 'x', history: {} } as never })).rejects.toMatchObject({ code: 'SESSION_AGENT_UNSUPPORTED' })
    await oma.close()
    await expect(stored(lab.file, 'main/job')).rejects.toThrow('no session')
  })
})

describe('the name of a session in the background', () => {
  it('has the one of whoever started it in front, so two can start the same', async () => {
    const llm = await model({})
    const oma = lab.program()
    const jobs = await Promise.all(['x', 'y'].map((name) => oma.openSession(name, agentFor(llm)).start('job', `for ${name}`)))
    expect(jobs.map(({ name }) => name)).toEqual(['x/job', 'y/job'])
    for (const job of jobs) await atRest(job)
    expect(await Promise.all(jobs.map(lines))).toEqual([['said for x', 'answer ok'], ['said for y', 'answer ok']])
  })

  it.each(['open', 'stored'])('cannot be that of another one, which is %s', async (how) => {
    const llm = await model({ secret: ['silence'] })
    let oma = lab.program()
    const other = oma.openSession('main/job', agentFor(llm))
    await other.say('secret')
    await until('it is at it', () => llm.requests.length === 1)
    if (how === 'stored') {
      await oma.close()
      oma = lab.program()
    }
    const mine = vi.fn(() => agentFor(llm))
    await expect(oma.openSession('main', agentFor(llm)).start('job', 'go', { agent: mine })).rejects.toMatchObject({ code: 'SESSION_NAME_TAKEN' })
    await sleep(20)
    // Above all, it has not gone on with an agent that is not its own.
    expect(mine).not.toHaveBeenCalled()
    expect(llm.requests).toHaveLength(1)
    // Nor can one further up have it.
    await expect(oma.openSession('main', agentFor(llm)).start('a', 'go').then((a) => a.start('b', 'go'))).resolves.toBeDefined()
    await expect(oma.openSession('main', agentFor(llm)).start('a/b', 'go')).rejects.toMatchObject({ code: 'SESSION_NAME_TAKEN' })
  })

  it('can be opened before it is started, by whoever wants to hear all of it', async () => {
    const llm = await model({})
    const oma = lab.program()
    const events = listen(oma.openSession('main/job', agentFor(llm)))
    const main = oma.openSession('main', agentFor(llm))
    await main.start('job', 'go')
    await until('it is reported', async () => (await lines(main)).length === 2)
    expect(told(events)).toEqual(['entry said go', 'text ok', 'usage', 'entry answer ok', 'answer ok'])
    expect((await lines(main))[0]).toBe('report (main/job, done) ok')
  })

  it('is not taken by two at once, when somebody talks to one that nobody has started yet', async () => {
    const llm = await model({})
    for (const first of ['words', 'start']) {
      const held = gate()
      /** Takes its time with the first thing that is in the session. */
      class Slow extends MemorySessionStore {
        override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
          if (args[0][0]!.session === 'main/job' && await this.load('main/job') === undefined) await held.passed
          return super.commit(...args)
        }
      }
      const store = new Slow()
      const oma = new OpenMultiAgent({ store })
      const main = oma.openSession('main', agentFor(llm))
      await main.note('here')
      const job = oma.openSession('main/job', agentFor(llm))
      await job.state()
      const say = () => job.say('mine')
      const begin = () => main.start('job', 'yours').then(() => 'started', ({ code }: { readonly code: string }) => code)
      const [one, other] = first === 'words' ? [say(), begin()] : [begin(), sleep(5).then(say)]
      await sleep(20)
      held.open()
      expect([await one, await other]).toEqual(first === 'words' ? [undefined, 'SESSION_NAME_TAKEN'] : ['started', undefined])
      await atRest(job)
      await sleep(5)
      // What it does by itself is its own business, and else it is reported, also after a restart.
      const { parent } = (await store.load('main/job'))!.record
      expect(parent).toBe(first === 'words' ? undefined : 'main')
      expect((await lines(main)).filter((text) => text.startsWith('report'))).toHaveLength(first === 'words' ? 0 : 1)
      await oma.close()
    }
  })

  it('of one that has none is a number, and all of it stays in memory', async () => {
    const llm = await model({})
    const oma = lab.program()
    const main = oma.openSession(agentFor(llm))
    const job = await main.start('job', 'go')
    expect(job.name).toBe(`${main.name}/job`)
    expect(await main.start('job', 'again')).toBe(job)
    await until('it is reported', async () => (await lines(main)).length >= 2)
    expect((await lines(main))[0]).toBe(`report (${job.name}, done) ok`)
    expect(await oma.unfinished()).toEqual([])
  })

  it('of one that has none is that of its asks, which can be answered while the other one is busy', async () => {
    const asks: Ask[] = []
    const llm = await model({ go: [use(['send', { to: 'Ann' }]), 'silence'], mail: [use(['send', { to: 'Bob' }])] })
    const oma = lab.program({}, { onAsk: (ask) => void asks.push(ask) })
    const sent: unknown[] = []
    const main = oma.openSession(agentFor(llm, {
      customTools: [tool('send', ({ to }) => void sent.push(to))], onToolCall: () => ({ action: 'suspend' }),
    }))
    await main.say('go')
    await until('the first is asked about', () => asks.length === 1)
    const job = await main.start('job', 'mail')
    await until('the second is asked about', () => asks.length === 2)
    expect(asks.map(({ session }) => session)).toEqual([main.name, job.name])
    expect((await oma.asks()).items.map(({ id }) => id).sort()).toEqual(asks.map(({ id }) => id).sort())
    expect(await oma.approve(asks[1]!.id)).toBe(true)
    await until('it is sent', () => sent.length === 1)
    expect(sent).toEqual(['Bob'])
    expect(await oma.cancel(asks[0]!.id)).toBe(true)
    await until('it is done', async () => (await job.state()).doing === 'idle')
    expect(await oma.approve(asks[1]!.id)).toBe(false)
    await main.stop()
  })
})

// ---------------------------------------------------------------------------

describe('what is reported', () => {
  /** One that has started a job and is idle, and what it has heard by the time the job is at rest. */
  const report = async (job: Session, main: Session): Promise<readonly string[]> => {
    await atRest(job)
    await sleep(5)
    await atRest(main)
    return (await lines(main)).filter((text) => text.startsWith('report'))
  }

  it('is each end that it comes to, also when somebody else gave it more to do', async () => {
    const llm = await model({ go: [answer('first'), answer('second')] })
    const main = lab.program().openSession('main', agentFor(llm))
    const job = await main.start('job', 'go')
    expect(await report(job, main)).toEqual(['report (main/job, done) first'])
    await job.say('and more')
    expect(await report(job, main)).toEqual(['report (main/job, done) first', 'report (main/job, done) second'])
    // Each has set it going, and the model knows whose words these are.
    expect(shown(llm, 'Background')).toEqual([
      'user: Background session "job" has finished. It said:\nfirst', 'assistant: ok',
      'user: Background session "job" has finished. It said:\nsecond',
    ])
  })

  it.each([
    ['when it was finished without a word', [{}], undefined, '(main/job, done) ', 'has finished. It had nothing to say.'],
    ['when it failed', [{ status: 401 }], undefined, expect.stringMatching(/^\(main\/job, not done\) .*status 401/), expect.stringMatching(/has stopped before it was done: .*status 401/)],
    ['when the program stopped it', [answer('half')], () => ({ stop: 'That is enough.' }), '(main/job, not done) That is enough.', 'has stopped before it was done: That is enough.'],
    ['when the program had it come to an end', [use(['look']), answer('so far')], ({ turns }: Turn) => turns === 1 ? { say: 'sum up', last: true } : undefined,
      '(main/job, not done) so far', 'was told to come to an end, so it may not have done all of it. It said:\nso far'],
  ] as const)('%s', async (_when, answers, onTurn, entry, words) => {
    const llm = await model({ go: answers })
    const agent = agentFor(llm, { customTools: [tool('look', () => 'done')] })
    const main = lab.program().openSession('main', agent)
    const job = await main.start('job', 'go', { onTurn: onTurn ?? (() => undefined) })
    const [only, ...more] = await report(job, main)
    expect(more).toEqual([])
    expect(only!.slice('report '.length)).toEqual(entry)
    expect(shown(llm, 'Background')[0]!.slice('user: Background session "job" '.length)).toEqual(words)
  })

  it('is nothing when somebody stops it, unless it was just done', async () => {
    const llm = await model({ one: ['silence'], two: [answer('just done')] })
    const main = lab.program().openSession('main', agentFor(llm))
    const stopped = await main.start('a', 'one')
    await until('it is asked', () => llm.requests.length === 1)
    await stopped.stop()
    const asked: Turn[] = []
    const done = await main.start('b', 'two', { onTurn: (turn) => { asked.push(turn); return new Promise<never>(() => {}) } })
    await until('the program is asked', () => asked.length === 1)
    await done.stop()
    await until('it is reported', async () => (await lines(main)).length > 0)
    await atRest(main)
    expect((await lines(main)).filter((text) => text.startsWith('report'))).toEqual(['report (main/b, done) just done'])
  })

  it('is that it does not work, when the program has died with it too often, which is found out as it is opened', async () => {
    const store = new MemorySessionStore()
    await store.commit([{ session: 'main' }])
    await store.commit([{ session: 'main/job', parent: 'main', state: { crashes: 4 }, enqueue: [{ kind: 'said', words: 'go' }] }])
    const llm = await model({})
    const oma = new OpenMultiAgent({ store })
    // In both orders at once: the second is still being opened when the first has something to say.
    const job = oma.openSession('main/job', agentFor(llm))
    const main = oma.openSession('main', agentFor(llm))
    expect(await atRest(job)).toMatchObject({ doing: 'failed', error: { code: 'SESSION_KEEPS_CRASHING' } })
    expect(await report(job, main)).toEqual([expect.stringMatching(/^report \(main\/job, not done\) The program died 5 times/)])
    await oma.close()
  })

  it('is that somebody has to agree to something, which is no reason to wake anybody', async () => {
    const asks: Ask[] = []
    const llm = await model({
      mail: [use(['send', { to: 'Ann' }]), 'silence'],
      hello: [answer('hi'), answer('it waits for you')],
    })
    const oma = lab.program({}, { onAsk: (ask) => void asks.push(ask) })
    const send = vi.fn(() => 'sent')
    const main = oma.openSession('main', agentFor(llm, {
      customTools: [tool('send', send)], onToolCall: () => ({ action: 'suspend', reason: 'mail is public' }),
    }))
    await main.say('hello')
    await atRest(main)
    const window = await Screen.open(main)
    const job = await main.start('job', 'mail')
    await until('somebody is asked', () => asks.length === 1)
    await until('it goes on', () => llm.requests.length === 3)
    expect(asks[0]).toMatchObject({ session: 'main/job', state: 'waiting' })
    const entry = (await whole(main)).at(-1)
    expect(entry).toEqual({
      id: expect.any(Number), at: expect.any(Number), kind: 'report', from: 'main/job', askId: asks[0]!.id,
      words: 'A person has to agree to "send" with {"to":"Ann"}.',
    })
    expect(window.history().at(-1)).toEqual(entry)
    expect(await main.state()).toMatchObject({ doing: 'idle', unread: [] })
    await sleep(20)
    expect(llm.requests).toHaveLength(3)
    // Somebody asks about it, and then the model knows which one it is.
    await main.say('what about the mail?')
    await atRest(main)
    expect(shown(llm, 'hello').at(-1)).toBe(`user: Background session "job" goes on, but has handed something in: `
      + `A person has to agree to "send" with {"to":"Ann"}. This is ask ${asks[0]!.id}. + what about the mail?`)
    expect(await oma.cancel(asks[0]!.id)).toBe(true)
    await job.stop()
    expect(send).not.toHaveBeenCalled()
  })

  it('is told to whoever listens, also when it comes while the one above is being opened', async () => {
    const [held, asked] = [gate(), gate()]
    class Slow extends MemorySessionStore {
      #loaded = 0
      override async load(...args: Parameters<MemorySessionStore['load']>): ReturnType<MemorySessionStore['load']> {
        const session = await super.load(...args)
        if (args[0] === 'main' && ++this.#loaded === 2) await held.passed
        return session
      }
    }
    const llm = await model({ mail: [async () => { await asked.passed; return use(['send', { to: 'Ann' }]) }] })
    const asks: Ask[] = []
    const oma = new OpenMultiAgent({ store: new Slow(), onAsk: (ask) => void asks.push(ask) })
    const agent = agentFor(llm, { customTools: [tool('send', () => 'sent')], onToolCall: () => ({ action: 'suspend' }) })
    const main = oma.openSession('main', agent)
    const job = await main.start('job', 'mail')
    await main.close()
    const again = oma.openSession('main', agent)
    const events = listen(again)
    asked.open()
    await atRest(job)
    await sleep(5)
    expect(events).toEqual([])
    held.open()
    await until('all of it is heard', async () => (await lines(again)).length === 3)
    expect(told(events).filter((text) => text.startsWith('entry report'))).toEqual([
      `entry report (main/job) A person has to agree to "send" with {"to":"Ann"}.`, 'entry report (main/job, done) ok',
    ])
    expect(events[0]!.type).toBe('state')
    await oma.close()
  })

  it('waits until the work at hand is done, and until then it is among the unread, as what it is', async () => {
    const [working, held] = [gate(), gate()]
    const llm = await model({ go: [use(['work']), answer('done'), answer('I see')], job: [async () => { await held.passed; return answer('all good') }] })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [tool('work', () => working.passed)] }))
    await main.say('go')
    await until('the tool runs', async () => (await main.state()).calls.length === 1)
    await main.start('prices', 'job')
    held.open()
    await until('it has reported', async () => (await main.state()).unread.length === 1)
    expect((await main.state()).unread).toEqual([{ words: 'all good', from: 'main/prices', ok: true }])
    working.open()
    await until('it is answered', async () => (await lines(main)).includes('answer I see'))
    expect(await lines(main)).toEqual(['said go', 'tool work: done', 'answer done', 'report (main/prices, done) all good', 'answer I see'])
  })

  it('goes along with what somebody says, who may have asked about it', async () => {
    const held = gate()
    const llm = await model({ go: [atFirstSilent(answer('they are fine'))], job: [async () => { await held.passed; return answer('all good') }] })
    const main = lab.program().openSession('main', agentFor(llm))
    await main.say('go')
    await main.start('prices', 'job')
    held.open()
    await until('it has reported', async () => (await main.state()).unread.length === 1)
    await main.say('and the prices?')
    await atRest(main)
    expect(await lines(main)).toEqual(['said go', 'report (main/prices, done) all good', 'said and the prices?', 'answer they are fine'])
    expect(shown(llm, 'go')).toEqual(['user: go + Background session "prices" has finished. It said:\nall good + and the prices?'])
  })

  it('does not wake one that somebody has stopped, and is not handed back to them', async () => {
    const held = gate()
    const llm = await model({ go: [atFirstSilent(answer('I see'))], job: [async () => { await held.passed; return answer('all good') }] })
    const main = lab.program().openSession('main', agentFor(llm))
    await main.say('go')
    await until('it is asked', () => llm.requests.length === 1)
    const job = await main.start('prices', 'job')
    await main.stop()
    expect((await job.state()).doing).toBe('working')
    held.open()
    await atRest(job)
    await sleep(20)
    expect(await main.state()).toMatchObject({ doing: 'stopped', unread: [{ from: 'main/prices' }] })
    expect(await main.stop()).toEqual([])
    await main.goOn()
    await atRest(main)
    await until('it has heard of it', async () => (await lines(main)).some((text) => text.startsWith('report')))
  })

  it('is heard by one that has started over, and its work goes on through that', async () => {
    const held = gate()
    const llm = await model({ go: [], job: [async () => { await held.passed; return answer('all good') }] })
    const main = lab.program().openSession('main', agentFor(llm))
    await main.say('go')
    await atRest(main)
    const job = await main.start('prices', 'job')
    await main.startOver()
    expect((await job.state()).doing).toBe('working')
    held.open()
    await until('it has heard of it', async () => (await lines(main)).length === 5)
    expect(await lines(main)).toEqual(['said go', 'answer ok', 'fresh', 'report (main/prices, done) all good', 'answer ok'])
  })
})

// ---------------------------------------------------------------------------

describe('what a session in the background uses', () => {
  it('is the agent and the onTurn of whoever started it, as they are at the moment, unless it has its own', async () => {
    const llm = await lab.model((_messages, _n, { body }) => answer(body.model))
    const turns: Turn[] = []
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm, { model: 'claude-one' }), { onTurn: (turn) => void turns.push(turn) })
    const same = await main.start('same', 'go')
    const own = await main.start('own', 'go', { agent: () => agentFor(llm, { model: 'claude-own' }), onTurn: () => ({ stop: 'enough' }) })
    await atRest(same)
    await atRest(own)
    await until('both have reported', async () => (await lines(main)).filter((text) => text.startsWith('report')).length === 2)
    await atRest(main)
    oma.openSession('main', agentFor(llm, { model: 'claude-two' }))
    await same.say('again')
    await atRest(same)
    expect((await lines(same)).filter((text) => text.startsWith('answer'))).toEqual(['answer claude-one', 'answer claude-two'])
    expect((await lines(own)).filter((text) => text.startsWith('answer'))).toEqual(['answer (midway) claude-own'])
    // Whoever is asked can tell about whom.
    expect(turns.filter(({ session }) => session === 'main/same')).toHaveLength(2)
    expect(turns.filter(({ session }) => session === 'main/own')).toEqual([])
    expect(turns.some(({ session }) => session === 'main')).toBe(true)
  })

  it('can be changed by starting it again', async () => {
    const llm = await lab.model((_messages, _n, { body }) => answer(body.model))
    const main = lab.program().openSession('main', agentFor(llm, { model: 'claude-one' }))
    const job = await main.start('a', 'go')
    await atRest(job)
    await main.start('a', 'again', { agent: agentFor(llm, { model: 'claude-two' }) })
    await atRest(job)
    await main.start('a', 'and again', { onTurn: () => ({ stop: 'enough' }) })
    await atRest(job)
    await main.start('a', 'once more', { onTurn: () => undefined })
    await atRest(job)
    expect((await lines(job)).filter((text) => !text.startsWith('said')))
      .toEqual(['answer claude-one', 'answer claude-two', 'answer (midway) claude-two', 'halt enough', 'answer claude-two'])
  })

  it('tells the program which session a call is from', async () => {
    const llm = await model({ go: [use(['look'])], job: [use(['look'])] })
    const asked: string[] = []
    const main = lab.program().openSession('main', agentFor(llm, {
      customTools: [tool('look', (_input, { session }) => session)],
      onToolCall: ({ session }) => { asked.push(session); return { action: 'allow' } },
    }))
    await main.say('go')
    await atRest(main)
    const job = await main.start('a', 'job')
    await atRest(job)
    expect(asked).toEqual(['main', 'main/a'])
    expect(await lines(job)).toEqual(['said job', 'tool look: main/a', 'answer ok'])
  })

  it('stays what it was when the one that started it is put down', async () => {
    const held = gate()
    const llm = await model({ job: [async () => { await held.passed; return use(['look']) }] })
    const turns: string[] = []
    const main = lab.program().openSession(
      'main', agentFor(llm, { customTools: [tool('look', () => 'done')] }), { onTurn: ({ session }) => void turns.push(session) },
    )
    const job = await main.start('a', 'job')
    await until('it is asked', () => llm.requests.length === 1)
    await main.close()
    held.open()
    await atRest(job)
    expect(await lines(job)).toEqual(['said job', 'tool look: done', 'answer ok'])
    expect(turns).toEqual(['main/a', 'main/a'])
  })

  it('is that of the one that is open now, when it has been put down and opened again', async () => {
    const llm = await lab.model((_messages, _n, { body }) => answer(body.model))
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm, { model: 'claude-one' }))
    const job = await main.start('a', 'go')
    await atRest(job)
    await main.close()
    const turns: string[] = []
    await oma.openSession('main', agentFor(llm, { model: 'claude-two' }), { onTurn: ({ session }) => void turns.push(session) }).state()
    await job.say('again')
    await atRest(job)
    expect((await lines(job)).at(-1)).toBe('answer claude-two')
    expect(turns).toContain('main/a')
  })
})

describe('the journal of a session in the background', () => {
  const journals = new Map<string, InMemoryRunJournal>()
  const journal = (name: string): InMemoryRunJournal => {
    if (!journals.has(name)) journals.set(name, new InMemoryRunJournal())
    return journals.get(name)!
  }
  afterEach(() => { journals.clear() })
  const requests = async (name: string): Promise<number> => {
    const { ok, failures, inconclusive, stats } = await verifyRun(journal(name))
    expect({ ok, failures, inconclusive }).toEqual({ ok: true, failures: [], inconclusive: [] })
    return stats.requests
  }

  it('is another one for each, when whoever started it was given a function', async () => {
    const llm = await model({})
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm), { journal })
    const inner = await (await main.start('a', 'go')).start('b', 'go')
    await atRest(inner)
    await until('all is reported', async () => (await oma.unfinished()).length === 0 && (await lines(main)).length > 1)
    await oma.close()
    expect([...journals.keys()].sort()).toEqual(['main', 'main/a', 'main/a/b'])
    for (const [name, one] of journals) expect(new Set((await one.readFrom(0)).map(({ runId }) => runId))).toEqual(new Set([name]))
    expect(await requests('main') + await requests('main/a') + await requests('main/a/b')).toBe(llm.requests.length)
  })

  it('is not that of whoever started it, which holds only one session', async () => {
    const llm = await model({})
    const main = lab.program().openSession('main', agentFor(llm), { journal: journal('main') })
    const job = await main.start('a', 'go')
    await atRest(job)
    await until('it is reported', async () => (await lines(main)).length === 2)
    await main.close()
    expect(await requests('main')).toBe(1)
    expect(llm.requests).toHaveLength(2)
  })

  it('has the round that a report begins, also when that comes while the journal is being read', async () => {
    const [held, asked] = [gate(), gate()]
    const llm = await model({ job: [async () => { await asked.passed; return answer('all good') }] })
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm), { journal })
    const job = await main.start('a', 'job')
    await until('it is asked', () => llm.requests.length === 1)
    await main.close()
    const read = journal('main').readFrom.bind(journal('main'))
    journal('main').readFrom = async (seq) => { await held.passed; return read(seq) }
    const again = oma.openSession('main', agentFor(llm), { journal })
    const events = listen(again)
    await until('it is there', () => events.length > 0)
    asked.open()
    await atRest(job)
    await sleep(20)
    expect(llm.requests).toHaveLength(1)
    held.open()
    await until('it has heard of it', async () => (await lines(again)).length === 2)
    await oma.close()
    expect(await requests('main')).toBe(1)
  })
})

describe('the count of turns', () => {
  it('goes on through what is reported, also after a restart, and only begins again when somebody speaks', async () => {
    const llm = await model({ go: [start('a', 'job one'), answer('started'), start('b', 'job two'), answer('started'), answer('all done')] })
    const turns: Turn[] = []
    const main = (oma: OpenMultiAgent) => oma.openSession('main', agentFor(llm, { customTools: [starting()] }), {
      onTurn: (turn) => { if (turn.session === 'main') turns.push(turn) },
    })
    let oma = lab.program()
    let chat = main(oma)
    await chat.say('go')
    await until('both have reported', async () => (await lines(chat)).includes('answer all done'))
    // Nobody has spoken since, so this is all one thing to whoever wants to know how long it goes on.
    expect(turns.map(({ turns: count, calls }) => [count, calls.map(({ turn }) => turn)])).toEqual([[1, [1]], [2, [1]], [3, [1, 3]], [4, [1, 3]], [5, [1, 3]]])
    await oma.close()

    oma = lab.program()
    chat = main(oma)
    await (await chat.start('c', 'job three')).state()
    await until('it has reported', async () => (await lines(chat)).filter((text) => text.startsWith('report')).length === 3)
    await atRest(chat)
    expect(turns.at(-1)).toMatchObject({ turns: 6, calls: [{ turn: 1 }, { turn: 3 }] })
    await chat.say('thanks')
    await atRest(chat)
    expect(turns.at(-1)).toMatchObject({ turns: 1, calls: [] })
  })

  it('goes on when somebody has made it start over, which is not to say anything', async () => {
    const llm = await model({ 'Background session "a"': ['silence'], quiet: ['silence'] })
    const turns: Turn[] = []
    const main = lab.program().openSession('main', agentFor(llm), { onTurn: (turn) => { if (turn.session === 'main') turns.push(turn) } })
    await main.say('go')
    await atRest(main)
    await main.startOver()
    await main.start('a', 'job')
    await until('it is asked about the first', () => llm.asked().some(([first]) => first!.startsWith('user: Background session "a"')))
    await main.startOver()
    await main.start('b', 'job')
    await until('it has answered the second', () => turns.length === 2)
    await atRest(main)
    expect(turns.map(({ turns: count }) => count)).toEqual([1, 2])
    expect(await lines(main)).toEqual([
      'said go', 'answer ok', 'fresh', 'report (main/a, done) ok', 'fresh', 'report (main/b, done) ok', 'answer ok',
    ])
    // But when they have said something, it does not matter that nobody has answered that.
    await main.startOver()
    await main.say('quiet')
    await until('it is asked', () => llm.asked().at(-1)![0] === 'user: quiet')
    await main.startOver()
    await main.start('c', 'job')
    await until('it has answered the third', () => turns.length === 3)
    expect(turns.at(-1)!.turns).toBe(1)
  })

  it('is per round for `maxTurns`, whoever begins it', async () => {
    const llm = await model({})
    const main = lab.program().openSession('main', agentFor(llm, { maxTurns: 1 }))
    for (const name of ['a', 'b', 'c']) await atRest(await main.start(name, 'go'))
    await until('all have reported', async () => (await lines(main)).filter((text) => text.startsWith('report')).length === 3)
    expect((await atRest(main)).doing).toBe('idle')
  })
})

// ---------------------------------------------------------------------------

describe('the budget', () => {
  const costs = (words: string): Answer => answer(words, { input: 90, output: 10 })

  it('is one for all that have started one another, and says whose it is and who has used it', async () => {
    const llm = await lab.model(() => costs('ok'))
    const main = lab.program().openSession('main', agentFor(llm), { maxTokenBudget: 300 })
    await main.say('go')
    await atRest(main)
    const job = await main.start('a', 'go')
    await atRest(job)
    expect(await job.state()).toMatchObject({ doing: 'idle', spent: { input_tokens: 90, output_tokens: 10 }, spentInAll: { input_tokens: 90, output_tokens: 10 } })
    // Its report sets the other one going, and that is the third call.
    await until('it has heard of it', async () => (await main.state()).spentInAll.input_tokens === 270)
    const state = await atRest(main)
    expect(state).toMatchObject({ doing: 'idle', spent: { input_tokens: 180, output_tokens: 20 } })
    // Nobody can pay by writing down another number.
    ;(state.spentInAll as { input_tokens: number }).input_tokens = 0
    ;(state.spent as { input_tokens: number }).input_tokens = 0
    await job.say('more')
    const { doing, error } = await atRest(job)
    expect([doing, (error as { code?: string }).code]).toEqual(['failed', 'TOKEN_BUDGET_EXCEEDED'])
    expect(error!.message).toBe('Session "main" and all that it has started have used 300 tokens together, and their budget is 300. Session "main/a" has used 100 of them.')
    expect(llm.requests).toHaveLength(3)
    expect((await main.state()).spentInAll).toEqual({ input_tokens: 270, output_tokens: 30 })
  })

  it('is stored, holds when only the one in the background is open, and lets all go on once it is raised', async () => {
    const llm = await lab.model(() => costs('ok'))
    let oma = lab.program()
    let main = oma.openSession('main', agentFor(llm), { maxTokenBudget: 150 })
    await main.say('go')
    await atRest(main)
    await atRest(await main.start('a', 'go'))
    await until('the other one has run out of it too', async () => (await main.state()).doing === 'failed')
    await oma.close()
    expect((await stored(lab.file, 'main')).record.budget).toBe(150)

    oma = lab.program()
    const alone = oma.openSession('main/a', agentFor(llm))
    await alone.say('more')
    expect(await atRest(alone)).toMatchObject({ doing: 'failed', error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    expect(llm.requests).toHaveLength(2)
    // Nobody says what it is, so it is what it was.
    main = oma.openSession('main', agentFor(llm), {})
    expect(await atRest(main)).toMatchObject({ doing: 'failed', error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    oma.openSession('main', agentFor(llm), { maxTokenBudget: 10_000 })
    await until('both are done', async () => (await main.state()).doing === 'idle' && (await alone.state()).doing === 'idle')
    await until('all is reported', async () => (await lines(main)).filter((text) => text.endsWith('done) ok')).length === 2)
    await atRest(main)
    await oma.close()
    expect((await stored(lab.file, 'main')).record.budget).toBe(10_000)

    // And it can be lifted.
    oma = lab.program()
    await oma.openSession('main', agentFor(llm), { maxTokenBudget: Infinity }).state()
    await oma.close()
    expect((await stored(lab.file, 'main')).record).not.toHaveProperty('budget')
  })

  it('can be raised for one that is not open yet, which then goes on when it is opened', async () => {
    const llm = await lab.model(() => costs('ok'))
    let oma = lab.program()
    const main = oma.openSession('main', agentFor(llm), { maxTokenBudget: 50 })
    await main.say('go')
    await atRest(main)
    const job = await main.start('a', 'go')
    expect(await atRest(job)).toMatchObject({ doing: 'failed' })
    await oma.close()
    oma = lab.program()
    await oma.openSession('main', agentFor(llm), { maxTokenBudget: 10_000 }).state()
    const again = oma.openSession('main/a', agentFor(llm))
    expect((await atRest(again)).doing).toBe('idle')
    expect((await lines(again)).at(-1)).toBe('answer ok')
  })

  it('can be raised by whoever opens the first one only after the others', async () => {
    const llm = await lab.model(() => costs('ok'))
    let oma = lab.program()
    const main = oma.openSession('main', agentFor(llm), { maxTokenBudget: 50 })
    await main.say('go')
    await atRest(main)
    await atRest(await main.start('a', 'go'))
    await oma.close()
    oma = lab.program()
    const job = oma.openSession('main/a', agentFor(llm))
    expect((await atRest(job)).doing).toBe('failed')
    oma.openSession('main', agentFor(llm), { maxTokenBudget: 10_000 })
    await until('it goes on', async () => (await job.state()).doing === 'idle')
    expect((await lines(job)).at(-1)).toBe('answer ok')
  })

  it('is not there again when only one of two limits is raised, and nobody hears twice that it was not', async () => {
    const llm = await lab.model(() => costs('ok'))
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm), { maxTokenBudget: 200 })
    await main.note('here')
    const job = await main.start('a', 'go')
    oma.openSession('main/a', agentFor(llm), { maxTokenBudget: 100 })
    await atRest(job)
    await until('the other one has heard of it', async () => (await main.state()).spentInAll.input_tokens === 180)
    await job.say('more')
    const { error } = await atRest(job)
    expect(error?.message).toBe('Agent "helper" exceeded token budget: 100 tokens used (budget: 100)')
    await until('that is reported', async () => (await main.state()).doing === 'failed')
    const events = listen(job)
    oma.openSession('main/a', agentFor(llm), { maxTokenBudget: 1_000 })
    await sleep(20)
    expect((await job.state()).doing).toBe('failed')
    expect(told(events)).toEqual([])
    expect((await main.state()).unread).toHaveLength(1)
    expect(llm.requests).toHaveLength(2)
  })

  it('is known to all of them when they are opened at the same time, whoever is faster', async () => {
    const held = gate()
    /** Takes its time to say who belongs together, but only the second time. */
    class Slow extends MemorySessionStore {
      #asked = 0
      override async sessions(...args: Parameters<MemorySessionStore['sessions']>): ReturnType<MemorySessionStore['sessions']> {
        const sessions = await super.sessions(...args)
        if (args[0]?.family !== undefined && ++this.#asked === 2) await held.passed
        return sessions
      }
      override async close(): Promise<void> {}
    }
    const llm = await lab.model(() => costs('ok'))
    const store = new Slow()
    await store.commit([{ session: 'main', state: { budget: 250, spent: { input_tokens: 100, output_tokens: 0 } } }])
    await store.commit([{ session: 'main/a', parent: 'main' }])
    const oma = new OpenMultiAgent({ store })
    const main = oma.openSession('main', agentFor(llm))
    const job = oma.openSession('main/a', agentFor(llm))
    await main.say('go')
    await atRest(main)
    held.open()
    expect((await job.state()).spentInAll).toEqual({ input_tokens: 0, output_tokens: 0 })
    expect((await main.state()).spentInAll).toEqual({ input_tokens: 190, output_tokens: 10 })
    await job.say('go')
    await until('all of it is gone', async () => (await main.state()).doing === 'failed')
    expect((await main.state()).error?.message).toContain('have used 300 tokens together')
    await oma.close()
  })

  it('can be raised at the very moment that it holds somebody back', async () => {
    const held = gate()
    class Slow extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        if (args[0][0]!.entries?.[0]?.words === 'hold it') await held.passed
        return super.commit(...args)
      }
    }
    const llm = await lab.model(() => costs('ok'))
    const oma = new OpenMultiAgent({ store: new Slow() })
    const main = oma.openSession('main', agentFor(llm), { maxTokenBudget: 50 })
    const job = await main.start('a', 'go')
    await atRest(job)
    let asked = false
    // It wants to know its agent right before it finds that nothing is left. What comes of that has to wait for the note.
    await main.start('a', 'more', {
      agent: () => {
        if (!asked) void job.note('hold it')
        asked = true
        return agentFor(llm)
      },
    })
    await until('it is about to ask', () => asked)
    await sleep(5)
    oma.openSession('main', agentFor(llm), { maxTokenBudget: 10_000 })
    await sleep(5)
    held.open()
    expect((await atRest(job)).doing).toBe('idle')
    expect(await lines(job)).toEqual(['said go', 'answer ok', 'note hold it', 'said more', 'answer ok'])
    await oma.close()
  })

  it('of one in the background is for that one and those it has started, and is another limit besides the first', async () => {
    const llm = await lab.model(() => costs('ok'))
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm), { maxTokenBudget: 10_000 })
    const job = await main.start('a', 'go')
    oma.openSession('main/a', agentFor(llm), { maxTokenBudget: 150 })
    await atRest(job)
    const inner = await job.start('b', 'go')
    await atRest(inner)
    await inner.say('more')
    expect((await atRest(inner)).error?.message).toContain('Session "main/a" and all that it has started have used 200 tokens')
    await until('the others know', async () => (await job.state()).doing === 'failed')
    await main.say('go on')
    expect((await atRest(main)).doing).toBe('idle')
  })

  it('has to be a number that leaves something', async () => {
    const llm = await model({})
    const oma = lab.program()
    for (const maxTokenBudget of [0, -1, NaN]) {
      expect(() => oma.openSession('main', agentFor(llm), { maxTokenBudget })).toThrow('above 0')
    }
  })
})

// ---------------------------------------------------------------------------

describe('when the program is started again', () => {
  it('a session in the background goes on, and those that have started it are to be opened with it, and before it', async () => {
    const llm = await model({ outer: [answer('ok')], inner: [atFirstSilent(answer('all good'))] })
    let oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    const outer = await main.start('a', 'outer')
    await atRest(outer)
    await outer.start('b', 'inner')
    await until('it is at it', () => llm.asked().some(([first]) => first === 'user: inner'))
    await until('the others are done', async () => (await main.state()).doing === 'idle' && (await outer.state()).doing === 'idle')
    await oma.openSession('other', agentFor(llm)).say('something else')
    await atRest(oma.openSession('other', agentFor(llm)))
    await outer.stop()
    await oma.close()

    oma = lab.program()
    const names = await oma.unfinished()
    // Also the one that somebody has stopped, which is not woken by that.
    expect(names).toEqual(['main', 'main/a', 'main/a/b'])
    const [first, second, third] = names.map((name) => oma.openSession(name, agentFor(llm)))
    await atRest(third!)
    expect((await lines(third!)).at(-1)).toBe('answer all good')
    await sleep(10)
    expect(await second!.state()).toMatchObject({ doing: 'stopped', unread: [{ words: 'all good', from: 'main/a/b', ok: true }] })
    expect((await first!.state()).doing).toBe('idle')
  })

  it('what it reports waits in the store when the other one is not open', async () => {
    const llm = await model({ job: [atFirstSilent(answer('all good'))] })
    let oma = lab.program()
    await (oma.openSession('main', agentFor(llm))).start('a', 'job')
    await until('it is at it', () => llm.requests.length === 1)
    await oma.close()
    oma = lab.program()
    const job = oma.openSession('main/a', agentFor(llm))
    await atRest(job)
    expect(await oma.unfinished()).toEqual(['main'])
    const main = oma.openSession('main', agentFor(llm))
    await until('it has heard of it', async () => (await lines(main)).length === 2)
    expect(await lines(main)).toEqual(['report (main/a, done) all good', 'answer ok'])
  })

  it('a tool that is called again does not start anything twice', async () => {
    const llm = await model({ go: [start('a', 'job'), answer('started')], job: [answer('all good')] })
    const held = gate()
    let calls = 0
    const begin = {
      ...tool('start', async ({ name, words }, { start: startIt }) => {
        await startIt(name as string, words as string)
        if (++calls === 1) await held.passed
        return 'started'
      }),
      repeatable: true,
    }
    let oma = lab.program({ stopWaitMs: 10 })
    await oma.openSession('main', agentFor(llm, { customTools: [begin] })).say('go')
    await until('it is started', () => calls === 1)
    await until('it is done', async () => (await oma.openSession('main/a', agentFor(llm)).state()).doing === 'idle')
    await oma.close()
    held.open()
    oma = lab.program()
    const main = oma.openSession('main', agentFor(llm, { customTools: [begin] }))
    await until('it has heard of it', async () => (await lines(main)).some((text) => text.startsWith('report')))
    await atRest(main)
    expect(calls).toBe(2)
    expect(await lines(oma.openSession('main/a', agentFor(llm)))).toEqual(['said job', 'answer all good'])
    expect((await lines(main)).filter((text) => text.startsWith('report'))).toEqual(['report (main/a, done) all good'])
  })
})

describe('a tool that starts something just when it is closing', () => {
  it.each(['the program', 'the session'])('has not failed, and does it once %s is there again, whenever that is', async (what) => {
    for (let ticks = 0; ticks < 50; ticks++) {
      const llm = await model({ go: [start('a', 'job'), answer('on it')], job: [answer('all good')] })
      const [store, held] = [new MemorySessionStore(), gate()]
      store.close = async () => {}
      let calls = 0
      const begin = {
        ...tool('start', async ({ name, words }, { start: startIt }) => {
          if (++calls === 1) await held.passed
          await startIt(name as string, words as string)
          return 'started'
        }),
        repeatable: true,
      }
      const open = (oma: OpenMultiAgent): Session => oma.openSession('main', agentFor(llm, { customTools: [begin] }))
      let oma = new OpenMultiAgent({ store })
      const main = open(oma)
      await main.say('go')
      await until('the tool runs', () => calls === 1)
      const closing = what === 'the program' ? oma.close() : main.close()
      for (let i = 0; i < ticks; i++) await undefined
      held.open()
      await closing
      if (what === 'the program') oma = new OpenMultiAgent({ store })
      const again = open(oma)
      await until('it has heard of it', async () => (await lines(again)).length === 5)
      expect(await lines(again)).toEqual(['said go', 'tool start: started', 'answer on it', 'report (main/a, done) all good', 'answer ok'])
      await oma.close()
    }
  }, 60_000)

  it('has not failed either when closing takes its time, because an answer is still being stored', async () => {
    const [stored, held] = [gate(), gate()]
    class Slow extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        if (args[0][0]!.asks?.[0]?.answer?.kind === 'rejected') await stored.passed
        return super.commit(...args)
      }
      override async close(): Promise<void> {}
    }
    const llm = await model({ go: [use(['send'], ['start', { name: 'a', words: 'job' }]), answer('on it')], job: [answer('all good')] })
    const store = new Slow()
    const asks: Ask[] = []
    let calls = 0
    const begin = {
      ...tool('start', async ({ name, words }, { start: startIt }) => {
        if (++calls === 1) await held.passed
        await startIt(name as string, words as string)
        return 'started'
      }),
      repeatable: true,
    }
    const program = (): OpenMultiAgent => new OpenMultiAgent({ store, onAsk: (ask) => void asks.push(ask) })
    const agent = agentFor(llm, {
      customTools: [begin, tool('send', () => 'sent')], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    })
    const first = program()
    await first.openSession('main', agent).say('go')
    await until('somebody is asked', () => asks.length === 1 && calls === 1)
    const answering = first.reject(asks[0]!.id)
    const closing = first.close()
    held.open()
    await sleep(20)
    stored.open()
    expect(await answering).toBe(true)
    await closing

    const oma = program()
    const again = oma.openSession('main', agent)
    await until('it has heard of it', async () => (await lines(again)).includes('report (main/a, done) all good'))
    expect((await lines(again)).filter((text) => text.startsWith('tool start'))).toEqual(['tool start: started'])
    expect(calls).toBe(2)
    await atRest(again)
    await oma.close()
  })
})

describe('something that somebody has agreed to', () => {
  it('can be to start something, which is done when the session is there again, if it was just closing', async () => {
    const held = gate()
    const llm = await model({ go: [start('a', 'job'), answer('asked for it'), answer('on it')], job: [answer('all good')] })
    const asks: Ask[] = []
    const doing: string[] = []
    const begin = {
      ...tool('start', async ({ name, words }, { start: startIt, callId }) => {
        doing.push(callId)
        if (doing.length === 1) await held.passed
        await startIt(name as string, words as string)
        return 'started'
      }),
      repeatable: true,
    }
    const agent = agentFor(llm, { customTools: [begin], onToolCall: () => ({ action: 'suspend' }) })
    const first = lab.program({ stopWaitMs: 30 }, { onAsk: (ask) => void asks.push(ask) })
    await first.openSession('main', agent).say('go')
    await until('somebody is asked', () => asks.length === 1)
    await first.approve(asks[0]!.id)
    await until('it is being done', () => doing.length === 1)
    const closing = first.close()
    held.open()
    await closing

    const main = lab.program({}, { onAsk: (ask) => void asks.push(ask) }).openSession('main', agent)
    await until('it has heard of it', async () => (await lines(main)).includes('report (main/a, done) all good'))
    expect(asks.at(-1)).toMatchObject({ id: doing[0], state: 'done', result: { words: 'started' } })
    expect(doing).toEqual([doing[0], doing[0]])
  })
})

describe('a tool that was told to stop', () => {
  it('starts nothing any more', async () => {
    const held = gate()
    const contexts: ToolContext[] = []
    const wait = tool('wait', async (_input, context) => { contexts.push(context); await held.passed })
    const llm = await model({ go: [use(['wait'])] })
    const oma = lab.program({ stopWaitMs: 10 })
    const main = oma.openSession('main', agentFor(llm, { customTools: [wait] }))
    await main.say('go')
    await until('the tool runs', () => contexts.length === 1)
    await main.stop()
    await expect(contexts[0]!.start('a', 'job')).rejects.toThrow()
    held.open()
    await oma.close()
    await expect(main.start('b', 'job')).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    await expect(stored(lab.file, 'main/a')).rejects.toThrow('no session')
    await expect(stored(lab.file, 'main/b')).rejects.toThrow('no session')
  })
})
