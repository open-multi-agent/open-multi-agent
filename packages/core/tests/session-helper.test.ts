/**
 * Sessions that do a piece of work for another one: helpers that a tool waits for,
 * and others in the background that a piece of work is not done without. What
 * happens when the program dies in the middle is in `session-helper-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'
import { waitForPeople } from '../src/session/helper.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import type { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError } from '../src/session/store.js'
import type { Ask, BackgroundOptions, Decision, Result, Session, SessionAgent, Tool, ToolContext } from '../src/session/types.js'
import { jobKey } from '../src/session/work.js'
import { agentFor, answer, atRest, follow, shape, tool, until, use, type Answer, type Model } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, whole } from './helpers/session-screen.js'

const lab = useLab()

type Given = Answer | (() => Answer | Promise<Answer>)

/** Gives each conversation its own answers in turn, told apart by how it began, and after them `ok`. */
const model = (scripts: Readonly<Record<string, readonly Given[]>>): Promise<Model> => lab.model((messages) => {
  const begins = shape(messages)[0]!.slice('user: '.length)
  const answers = scripts[Object.keys(scripts).find((words) => begins.startsWith(words)) ?? ''] ?? []
  const given = answers[messages.filter(({ role }) => role === 'assistant').length] ?? answer('ok')
  return typeof given === 'function' ? given() : given
})

/** A program in which somebody hears of every ask. */
function office(timing: Parameters<typeof lab.program>[0] = {}) {
  const heard: Ask[] = []
  return { heard, oma: lab.program(timing, { onAsk: (ask) => heard.push(ask) }) }
}

/** What the result of a piece of work says, for a model. */
const said = ({ ok, output, error }: Result): string => ok ? output : `not done: ${error!.message}`
const code = ({ error }: Result): unknown => (error as { code?: unknown } | undefined)?.code

/** A tool that has a helper read something, and waits for it. */
const reading = (options: BackgroundOptions = {}, more: Partial<Tool> = {}): Tool => ({
  ...tool('read', async ({ what = 'the contract', name = 'reader' }, { start }) => said(await (await start(String(name), options)).do(`read ${String(what)}`))),
  repeatable: true,
  ...more,
})

/** One that sends letters, once somebody has agreed, and keeps to whom. */
function post() {
  const sent: unknown[] = []
  const send = tool('send', ({ to }) => {
    sent.push(to)
    return 'sent'
  })
  const asks = ({ toolName }: { readonly toolName: string }): Decision => ({ action: toolName === 'send' ? 'suspend' : 'allow' })
  return { sent, send, asks }
}

const lines = async (session: Session): Promise<string[]> => (await whole(session)).map(line)
const only = async (oma: OpenMultiAgent): Promise<Ask> => {
  await until('something is asked', async () => (await oma.asks()).items.length === 1)
  return (await oma.asks()).items[0]!
}
/** What the model was shown last of the conversation that began with these words. */
const shown = (llm: Model, begins: string): string[] => llm.asked().filter(([first]) => first!.startsWith(`user: ${begins}`)).at(-1)!
/** How often it was asked about that conversation. */
const times = (llm: Model, begins: string): number => llm.asked().filter(([first]) => first!.startsWith(`user: ${begins}`)).length
function watch<T>(result: Promise<T>): { settled: boolean } {
  const seen = { settled: false }
  const over = (): void => { seen.settled = true }
  result.then(over, over)
  return seen
}
const cost = (calls: number) => ({ input_tokens: 500 * calls, output_tokens: 100 * calls })

// ---------------------------------------------------------------------------

describe('a session that is only opened', () => {
  it('says nothing, costs nothing, and is not stored before there is something in it', async () => {
    const llm = await model({})
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    const helper = await main.start('helper')
    expect([helper.name, (await helper.state()).doing]).toEqual(['main/helper', 'idle'])
    expect(await main.start('helper', { agent: agentFor(llm, { model: 'claude-other' }) })).toBe(helper)
    expect([llm.requests.length, await oma.unfinished(), await whole(helper)]).toEqual([0, [], []])
    expect(await helper.do('hello')).toEqual({ ok: true, output: 'ok', tokens: cost(1) })
    expect(llm.requests[0]!.body.model).toBe('claude-other')
    // Nobody who did not ask is told.
    await sleep(20)
    expect([await lines(main), llm.requests.length]).toEqual([[], 1])
  })

  it('goes on with what was left, like any that is opened, but not when somebody has stopped it', async () => {
    const llm = await model({ one: ['silence'] })
    const main = lab.program().openSession('main', agentFor(llm))
    const helper = await main.start('helper', 'one')
    await until('it is asked', () => llm.requests.length === 1)
    await helper.stop()
    expect(await main.start('helper')).toBe(helper)
    await sleep(20)
    expect([(await helper.state()).doing, llm.requests.length]).toEqual(['stopped', 1])
  })

  it('has answers of the type that its agent makes of them', async () => {
    const llm = await model({ 'how many': [answer('{"rooms":12}')] })
    const main = lab.program().openSession('main', agentFor(llm))
    const counter = await main.start('counter', { agent: { ...agentFor(llm), outputSchema: z.object({ rooms: z.number() }) } })
    const result = await counter.do('how many?')
    expectTypeOf(result.structured).toEqualTypeOf<{ rooms: number } | undefined>()
    expect(result.structured).toEqual({ rooms: 12 })
    const plain = await main.start('plain')
    expectTypeOf((await plain.do('hello')).structured).toEqualTypeOf<unknown>()
  })
})

// ---------------------------------------------------------------------------

describe('a helper that a tool waits for', () => {
  it('hands what comes of it to the tool, and to nobody else', async () => {
    const llm = await model({ plan: [use(['read']), answer('planned')], read: [use(['look']), answer('30 days net')] })
    const look = tool('look', () => 'page 3')
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [reading(), look] }))
    const events = follow(main)
    expect(await main.do('plan the payment')).toEqual({ ok: true, output: 'planned', tokens: cost(4) })
    expect(await lines(main)).toEqual(['said plan the payment', 'tool read: 30 days net', 'answer planned'])
    const helper = await main.start('reader')
    expect(await lines(helper)).toEqual(['said read the contract', 'tool look: page 3', 'answer 30 days net'])
    // It is the call that it was said for.
    const [call] = (await whole(main)).flatMap((entry) => entry.kind === 'tool' ? entry.callId : [])
    expect((await whole(helper))[0]).toMatchObject({ kind: 'said', key: call })
    expect([(await main.state()).spent, (await main.state()).spentInAll]).toEqual([cost(2), cost(4)])
    expect(events.did()).toEqual(['idle', 'working', 'idle'])
  })

  it('tells the tool why when it could not do it, and goes on when it is asked once more', async () => {
    let asked = 0
    const llm = await model({
      plan: [use(['twice']), answer('planned')],
      read: [() => asked++ === 0 ? { status: 401 } : answer('30 days net')],
    })
    const results: Result[] = []
    const twice = tool('twice', async (_input, { start }) => {
      const reader = await start('reader')
      // The same id again in the same call is no repetition after a crash.
      for (let i = 0; i < 2; i++) results.push(await reader.do('read it', { id: 'mine' }))
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [twice] }))
    await main.do('plan the payment')
    expect(results).toMatchObject([{ ok: false, output: '', error: { status: 401 } }, { ok: true, output: '30 days net' }])
    expect(await lines(await main.start('reader'))).toEqual(['said read it', 'answer 30 days net'])
    // Nor is its failure reported as if it had been in the background.
    expect((await lines(main)).filter((text) => text.startsWith('report'))).toEqual([])
  })

  it('can do several things for one call, and each is known by a name of its own', async () => {
    const llm = await lab.model((messages) => shape(messages)[0] === 'user: go' && messages.length === 1 ? use(['several'])
      : answer(`re: ${shape(messages).at(-1)!.replace('user: ', '')}`))
    const ids: (string | undefined)[] = []
    const several = tool('several', async (_input, { start, callId }) => {
      const a = await start('a')
      const b = await start('b', 'begin')
      const c = await start('c', 'begin', { id: 'own' })
      const outputs = [await a.do('one'), await a.do('two', { id: 'mine' }), await (await start('a')).do('three'), await b.do('four'), await c.do('five')].map(said)
      for (const session of [a, b, c]) {
        ids.push(...(await whole(session)).flatMap((entry) => entry.kind === 'said' ? entry.key?.replace(callId, 'call') : []))
      }
      return outputs.join(', ')
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [several] }))
    await main.say('go')
    await atRest(main)
    expect((await lines(main))[1]).toBe('tool several: re: one, re: two, re: three, re: four, re: five')
    expect(ids).toEqual(['call', 'mine', 'call/2', 'call', 'call/2', 'own', 'call'])
  })

  it('takes its turn when several calls want the same one at once', async () => {
    const llm = await model({
      go: [use(['read', { what: 'a' }], ['read', { what: 'b' }])], 'read a': [answer('a'), answer('b')], 'read b': [answer('b'), answer('a')],
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [reading()] }))
    await main.say('go')
    await atRest(main)
    expect((await lines(main)).slice(1, 3)).toEqual(['tool read: a', 'tool read: b'])
  })

  it('can ask a person, who is waited for, and the one it helps does not hear of that', async () => {
    const llm = await model({
      plan: [use(['read']), answer('planned')],
      read: [use(['send', { to: 'lin' }]), answer('I have asked lin'), answer('lin says 30 days')],
    })
    const { oma, heard } = office()
    const { send, sent, asks } = post()
    const main = oma.openSession('main', agentFor(llm, { customTools: [reading(), send], onToolCall: asks }))
    const result = main.do('plan the payment')
    const seen = watch(result)
    const ask = await only(oma)
    expect(ask).toMatchObject({ session: 'main/reader', tool: 'send', plan: { to: 'lin' } })
    await until('it has answered', () => times(llm, 'read') === 2)
    await sleep(20)
    expect([seen.settled, (await main.state()).doing]).toEqual([false, 'working'])
    await oma.approve(ask.id)
    expect(await result).toEqual({ ok: true, output: 'planned', tokens: cost(5) })
    expect(sent).toEqual(['lin'])
    expect(await lines(main)).toEqual(['said plan the payment', 'tool read: lin says 30 days', 'answer planned'])
    expect(heard.map(({ state }) => state)).toEqual(['waiting', 'doing', 'done'])
  })

  it('does not hold up the one it helps with something that it had to ask before', async () => {
    const llm = await model({
      hello: [use(['send', { to: 'lin' }]), answer('I have asked'), answer('30 days')],
      // It has heard of the ask by then.
      'Background session "reader"': [answer('noted'), use(['read']), answer('planned')],
    })
    const { oma } = office()
    const { send, asks } = post()
    const main = oma.openSession('main', agentFor(llm, { customTools: [reading(), send], onToolCall: asks }))
    const reader = await main.start('reader')
    await reader.say('hello')
    await until('it has heard that', async () => (await lines(main)).includes('answer noted'))
    expect(await main.do('plan the payment')).toMatchObject({ ok: true, output: 'planned' })
    expect((await oma.asks()).items).toHaveLength(1)
  })

  it('is a session without a name when the one it helps has none', async () => {
    const llm = await model({ plan: [use(['read']), answer('planned')], read: [use(['send', { to: 'lin' }]), answer('asked'), answer('30 days')] })
    const { oma } = office()
    const { send, asks } = post()
    const result = oma.openSession(agentFor(llm, { customTools: [reading(), send], onToolCall: asks })).do('plan the payment')
    await oma.approve((await only(oma)).id)
    expect(await result).toMatchObject({ ok: true, output: 'planned' })
    expect(await oma.unfinished()).toEqual([])
  })

  it('does what somebody has agreed to along with the tool', async () => {
    const llm = await model({ go: [use(['read']), answer('asked'), answer('all is well')], read: [answer('30 days')] })
    const { oma } = office()
    const main = oma.openSession('main', agentFor(llm, { customTools: [reading()], onToolCall: () => ({ action: 'suspend' }) }))
    const result = main.do('go')
    await oma.approve((await only(oma)).id)
    expect(await result).toMatchObject({ ok: true, output: 'all is well' })
    expect((await lines(main)).filter((text) => text.startsWith('report'))).toMatchObject([expect.stringContaining('It returned: 30 days')])
  })
})

// ---------------------------------------------------------------------------

describe('work that is given up', () => {
  it('is over once those are at rest that it has sent out, and what people have agreed to there is done', async () => {
    const { passed, open } = gate()
    const llm = await model({ plan: [use(['out']), answer('a is out')], 'job a': [use(['send', { to: 'lin' }]), answer('asked')] })
    const sent: unknown[] = []
    const send = tool('send', async ({ to }) => { await passed; sent.push(to) })
    const out = tool('out', async (_input, { start }) => void await start('a', 'job a'))
    const { oma } = office()
    const main = oma.openSession('main', agentFor(llm, { customTools: [out, send], onToolCall: post().asks }))
    const unwanted = new AbortController()
    const result = main.do('plan it', { abortSignal: unwanted.signal })
    await oma.approve((await only(oma)).id)
    unwanted.abort(new Error('no more'))
    const seen = watch(result)
    await until('a is stopped', async () => (await (await main.start('a')).state()).doing === 'stopped')
    await sleep(20)
    expect([seen.settled, sent]).toEqual([false, []])
    open()
    expect(await result).toMatchObject({ ok: false, error: { message: 'no more' } })
    expect(sent).toEqual(['lin'])
  })

  it('does not hold up what comes next until those are at rest', async () => {
    let thinks = false
    const llm = await lab.model((messages): Answer => {
      const words = shape(messages).at(-1)!.replace('user: ', '')
      if (words === 'one') return use(['out'])
      if (words === 'job') return use(['deaf'])
      if (words.endsWith('two')) return answer('two is done')
      thinks = true
      return 'silence'
    })
    const { passed, open } = gate()
    let atWork = false
    const main = lab.program({ stopWaitMs: 10_000 }).openSession('main', agentFor(llm, {
      customTools: [
        tool('out', async (_input, { start }) => void await start('b', 'job')),
        tool('deaf', async () => { atWork = true; await passed }),
      ],
    }))
    const unwanted = new AbortController()
    const first = main.do('one', { abortSignal: unwanted.signal })
    await until('b is at work, and main thinks', () => atWork && thinks)
    const second = main.do('two')
    const waiting = watch(first)
    unwanted.abort()
    expect(await second).toMatchObject({ ok: true, output: 'two is done' })
    expect(waiting.settled).toBe(false)
    open()
    expect(await first).toMatchObject({ ok: false })
  })
})

describe('a helper that is not wanted any more', () => {
  it('goes on all the same with its part of what somebody has agreed to, which is waited for', async () => {
    const { passed, open } = gate()
    const llm = await model({ plan: [use(['send'])], write: [async () => { await passed; return answer('Dear Lin') }] })
    const sent: string[] = []
    const send = tool('send', async (_input, { start }) => {
      sent.push(said(await (await start('writer')).do('write to lin')))
      return 'sent'
    })
    const { oma } = office()
    const main = oma.openSession('main', agentFor(llm, { customTools: [send], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }) }))
    const unwanted = new AbortController()
    const result = main.do('plan it', { abortSignal: unwanted.signal })
    await oma.approve((await only(oma)).id)
    await until('it writes', () => times(llm, 'write') === 1)
    unwanted.abort(new Error('no more'))
    const waiting = watch(result)
    await until('it is stopped', async () => (await main.state()).doing === 'stopped')
    await sleep(20)
    expect([waiting.settled, sent]).toEqual([false, []])
    open()
    expect(await result).toMatchObject({ ok: false, error: { message: 'no more' } })
    expect([sent, (await (await main.start('writer')).state()).doing]).toEqual([['Dear Lin'], 'idle'])
  })

  it('does not keep anybody from stopping the one above for as long as it does what somebody has agreed to', async () => {
    const { passed, open } = gate()
    const llm = await model({ plan: [use(['read'])], read: [use(['send', { to: 'lin' }]), answer('asked')] })
    const sent: unknown[] = []
    const send = tool('send', async ({ to }) => {
      await passed
      sent.push(to)
      return 'sent'
    })
    const oma = lab.program({ stopWaitMs: 50 }, { onAsk: () => {} })
    const main = oma.openSession('main', agentFor(llm, { customTools: [reading(), send], onToolCall: post().asks }))
    const result = main.do('plan the payment')
    await oma.approve((await only(oma)).id)
    await main.stop()
    expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_STOPPED' } })
    expect([sent, (await (await main.start('reader')).state()).doing]).toEqual([[], 'stopped'])
    open()
    await until('the letter is out', async () => (await oma.asks()).items.length === 0)
    expect(sent).toEqual(['lin'])
  })

  it('is stopped together with the tool, and what it has asked is withdrawn', async () => {
    const llm = await model({ plan: [use(['read'])], read: [use(['send', { to: 'lin' }]), answer('asked')] })
    const { oma, heard } = office()
    const { send, sent, asks } = post()
    const main = oma.openSession('main', agentFor(llm, { customTools: [reading(), send], onToolCall: asks }))
    const result = main.do('plan the payment')
    const ask = await only(oma)
    await until('it waits', () => times(llm, 'read') === 2)
    await main.stop()
    expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_STOPPED' } })
    const helper = await main.start('reader')
    expect((await helper.state()).doing).toBe('stopped')
    expect([heard.map(({ state }) => state), await oma.approve(ask.id)]).toEqual([['waiting', 'cancelled'], false])
    expect(sent).toEqual([])
    // The call is over, and nobody goes on with it.
    await main.goOn()
    await atRest(main)
    expect((await helper.state()).doing).toBe('stopped')
    expect((await lines(main))[2]).toBe('tool read: not done: Somebody stopped the session before this was done.')
  })

  it('is given up as well when the tool itself does not want to wait any longer', async () => {
    const llm = await model({ go: [use(['hurry']), answer('never mind')], read: ['silence'] })
    const results: Result[] = []
    const hurry = tool('hurry', async (_input, { start }) => {
      results.push(await (await start('reader')).do('read it', { abortSignal: AbortSignal.timeout(30) }))
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [hurry] }))
    expect(await main.do('go')).toMatchObject({ ok: true, output: 'never mind' })
    expect(results).toMatchObject([{ ok: false, error: { name: 'TimeoutError' } }])
    expect((await (await main.start('reader')).state()).doing).toBe('stopped')
  })

  it.each(['somebody who talks to the session', 'somebody else'])('is left alone when it is through with what it was needed for, and is at work for %s', async (who) => {
    const { passed, open } = gate()
    const llm = await lab.model(async (messages) => {
      const words = shape(messages).at(-1)!.replace('user: ', '')
      if (words === 'plan it') return use(['read', { what: 'a' }])
      if (words === 'read a') return answer('30 days')
      if (words === '[30 days]') return use(['send', { to: 'lin' }])
      if (words === 'what does b say?') return use(['read', { what: 'b' }])
      if (words !== 'read b') return answer(words.includes('60 days') ? 'b says 60 days' : 'I have asked')
      await passed
      return answer('60 days')
    })
    const { oma } = office()
    const { send, asks } = post()
    const main = oma.openSession('main', agentFor(llm, { customTools: [reading(), send], onToolCall: asks }))
    const unwanted = new AbortController()
    const planned = main.do('plan it', { abortSignal: unwanted.signal })
    await only(oma)
    await atRest(main)
    const other = who === 'somebody else' ? (await main.start('reader')).do('read b') : main.say('what does b say?')
    await until('the helper reads b', () => llm.asked().some((messages) => messages.at(-1) === 'user: read b'))
    unwanted.abort(new Error('not wanted'))
    expect(await planned).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    open()
    if (who === 'somebody else') expect(await other).toMatchObject({ ok: true, output: '60 days' })
    else await until('that is answered', async () => (await lines(main)).at(-1) === 'answer b says 60 days')
    expect((await oma.asks()).items).toEqual([])
  })

  it('cannot be begun by a call that has been told to stop, and is nobody else\'s then', async () => {
    const llm = await lab.model((_messages, n) => n === 0 ? use(['late']) : 'silence')
    let context!: ToolContext
    const late = tool('late', async (_input, given) => {
      context = given
      await new Promise((resolve) => given.abortSignal!.addEventListener('abort', resolve))
    })
    const store = new MemorySessionStore()
    const main = lab.program({}, { store }).openSession('main', agentFor(llm, { customTools: [late] }))
    await main.say('go')
    await until('the tool is at work', () => context !== undefined)
    const early = await context.start('early')
    await main.stop()
    void main.do('next').catch(() => {})
    await until('the next one is at hand', () => llm.requests.length === 2)
    await expect(context.start('late')).rejects.toMatchObject({ code: 'SESSION_STOPPED' })
    expect(await early.do('read it')).toMatchObject({ ok: false, error: { code: 'SESSION_STOPPED' } })
    expect((await store.load('main'))!.record.work).toMatchObject([{ inHand: true, jobs: [] }])
    expect(llm.requests.length).toBe(2)
  })

  it('goes on for somebody else who waits for the same', async () => {
    const { passed, open } = gate()
    const llm = await model({ plan: [use(['read'])], read: [async () => { await passed; return answer('30 days') }] })
    const read = reading({}, { execute: async (_input, { start }) => ({ data: said(await (await start('reader')).do('read it', { id: 'r-1' })) }) })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [read] }))
    await main.say('plan the payment')
    await until('the helper is asked', () => times(llm, 'read') === 1)
    const result = (await main.start('reader')).do('read it', { id: 'r-1' })
    await main.stop()
    open()
    expect(await result).toMatchObject({ ok: true, output: '30 days' })
    expect(times(llm, 'read')).toBe(1)
  })

  it.each(['allowed', 'agreed to'])('is left alone when the one it helps is only put down, and is found again later, in a call that was %s', async (how) => {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['read']), ...(how === 'allowed' ? [] : [answer('I have asked')]), answer('planned')],
      read: [async () => { await passed; return answer('30 days') }],
    })
    const { oma } = office()
    const agent = agentFor(llm, { customTools: [reading()], onToolCall: () => ({ action: how === 'allowed' ? 'allow' : 'suspend' }) })
    const main = oma.openSession('main', agent)
    const result = main.do('plan the payment', { id: 'p-1' })
    if (how === 'agreed to') await oma.approve((await only(oma)).id)
    await until('the helper is asked', () => times(llm, 'read') === 1)
    await Promise.all([main.close(), expect(result).rejects.toMatchObject({ code: 'SESSION_CLOSED' })])
    const helper = oma.openSession('main/reader', agent)
    expect((await helper.state()).doing).toBe('working')
    open()
    expect((await atRest(helper)).doing).toBe('idle')
    // It is done, and waits for whoever asks again. That is the tool, which is called again.
    expect(await oma.openSession('main', agent).do('plan the payment', { id: 'p-1' })).toMatchObject({ ok: true, output: 'planned' })
    expect(times(llm, 'read')).toBe(1)
  })

  it('is left alone as well when nothing more can be stored for the one it helps', async () => {
    const { passed, open } = gate()
    const llm = await model({ plan: [use(['read']), answer('planned')], read: [async () => { await passed; return answer('30 days') }] })
    let full = false
    class Store extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        if (full && args[0].some(({ session }) => session === 'main')) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
        return super.commit(...args)
      }
    }
    const oma = lab.program({}, { store: new Store() })
    const agent = agentFor(llm, { customTools: [reading()] })
    const main = oma.openSession('main', agent)
    const result = main.do('plan the payment', { id: 'p-1' })
    await until('the helper is asked', () => times(llm, 'read') === 1)
    full = true
    await expect(main.note('by the way')).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_STORE_FULL' } })
    full = false
    await sleep(20)
    expect((await oma.openSession('main/reader', agent).state()).doing).toBe('working')
    open()
    expect(await main.do('plan the payment', { id: 'p-1' })).toMatchObject({ ok: true, output: 'planned' })
    expect((await lines(main)).filter((text) => text.startsWith('tool'))).toEqual(['tool read: 30 days'])
    expect(times(llm, 'read')).toBe(1)
  })

  it.each([0, 2])('does not go on with what it is told while the one above is giving that up, whenever that is, with a store that takes %i ms', async (ms) => {
    for (let moment = 1, over = false; !over; moment++) {
      const llm = await lab.model((messages) => shape(messages).at(-1) === 'user: go' ? use(['out']) : 'silence')
      const unwanted = new AbortController()
      let moments = 0
      class Store extends MemorySessionStore {
        override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
          if (++moments === moment) unwanted.abort()
          if (ms > 0) await sleep(ms)
          const result = await super.commit(...args)
          if (++moments === moment) unwanted.abort()
          return result
        }
      }
      const store = new Store()
      const out = tool('out', async (_input, { start }) => void await start('a', 'job'))
      const oma = lab.program({ stopWaitMs: 50 }, { store })
      const result = oma.openSession('main', agentFor(llm, { customTools: [out] })).do('go', { abortSignal: unwanted.signal })
      // It would wait for ever for what is sent out, so by then all moments have been played.
      await Promise.race([result, until('it is sent out, and nothing happens any more', async () => (await store.sessions()).length === 2 && moments < moment && times(llm, 'job') === 1)])
      over = !unwanted.signal.aborted
      unwanted.abort()
      expect(await result).toMatchObject({ ok: false })
      await sleep(5)
      const a = await store.load('main/a')
      // Stopped, or its words have been taken back before it had seen them.
      if (a && !a.record.stopped) expect([a.queue, a.loop], `given up at moment ${moment}`).toEqual([[], undefined])
      await oma.close()
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------

describe('closing everything while a helper is at work', () => {
  /** The program is closed while a helper is at work for a tool, and another one goes on with what is there. */
  async function restarted(asked: boolean): Promise<{ readonly main: Session; readonly result: Result; readonly heard: readonly Ask[]; readonly llm: Model }> {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['read']), answer(asked ? 'I have asked' : 'planned'), answer('planned')],
      read: ['silence'],
    })
    // The second program has one that answers.
    const other = await model({ plan: [answer('planned'), answer('planned'), answer('planned')], read: [async () => { await passed; return answer('30 days') }] })
    const agent = (from: Model): SessionAgent => agentFor(from, {
      customTools: [reading()], onToolCall: () => ({ action: asked ? 'suspend' : 'allow' }),
    })
    const first = office()
    const waiting = first.oma.openSession('main', agent(llm)).do('plan the payment', { id: 'p-1' })
    if (asked) await first.oma.approve((await only(first.oma)).id)
    await until('the helper is at work', () => times(llm, 'read') === 1)
    await Promise.all([first.oma.close(), expect(waiting).rejects.toMatchObject({ code: 'SESSION_CLOSED' })])

    const { oma, heard } = office()
    expect(await oma.unfinished()).toEqual(['main', 'main/reader'])
    for (const name of await oma.unfinished()) oma.openSession(name, agent(other))
    const main = oma.openSession('main', agent(other))
    const result = main.do('plan the payment', { id: 'p-1' })
    await until('the helper is at work again', () => times(other, 'read') === 1)
    open()
    return { main, result: await result, heard, llm: other }
  }

  it('is no failure of the tool, which is called again and gets what came of it', async () => {
    const { main, result } = await restarted(false)
    expect(result).toMatchObject({ ok: true, output: 'planned' })
    expect((await lines(main)).filter((text) => text.startsWith('tool'))).toEqual(['tool read: 30 days'])
    expect(await lines(await main.start('reader'))).toEqual(['said read the contract', 'answer 30 days'])
  })

  it('is none of what somebody has agreed to either, and nobody has to agree once more', async () => {
    const { main, result, heard } = await restarted(true)
    expect(result).toMatchObject({ ok: true, output: 'planned' })
    expect(heard).toMatchObject([{ state: 'done', result: { words: '30 days' } }])
    expect(await lines(await main.start('reader'))).toEqual(['said read the contract', 'answer 30 days'])
  })
})

// ---------------------------------------------------------------------------

describe('a helper that somebody has stopped by itself', () => {
  it('has not done it, and the tool hears of that', async () => {
    const llm = await model({ plan: [use(['read']), answer('I could not read it')], read: ['silence'] })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [reading()] }))
    const result = main.do('plan the payment')
    await until('the helper is asked', () => times(llm, 'read') === 1)
    await (await main.start('reader')).stop()
    expect(await result).toMatchObject({ ok: true, output: 'I could not read it' })
    expect((await lines(main))[1]).toBe('tool read: not done: Somebody stopped the session before this was done.')
  })

  it('stays so when the call is made again, which hears the same', async () => {
    const held = gate()
    const llm = await model({ plan: [use(['read']), answer('I could not read it')], read: ['silence'] })
    const results: Result[] = []
    const slow = reading({}, {
      execute: async (_input, { start }) => {
        const result = await (await start('reader')).do('read it')
        results.push(result)
        // The first program ends before this is stored.
        if (results.length === 1) await held.passed
        return { data: said(result) }
      },
    })
    const agent = agentFor(llm, { customTools: [slow] })
    const first = lab.program()
    const main = first.openSession('main', agent)
    await main.say('plan the payment')
    await until('the helper is asked', () => times(llm, 'read') === 1)
    await (await main.start('reader')).stop()
    await until('the tool knows', () => results.length === 1)
    await first.close()
    const again = lab.program().openSession('main', agent)
    await atRest(again)
    held.open()
    expect(results.map(code)).toEqual(['SESSION_STOPPED', 'SESSION_STOPPED'])
    expect((await (await again.start('reader')).state()).doing).toBe('stopped')
    expect(times(llm, 'read')).toBe(1)
    expect((await lines(again)).at(-1)).toBe('answer I could not read it')
  })
})

// ---------------------------------------------------------------------------

describe('a piece of work', () => {
  /** A tool that sends out others, and does not wait. */
  const sending = (options: BackgroundOptions = {}): Tool => ({
    ...tool('out', async ({ name, words }, { start }) => {
      await start(String(name), String(words), options)
      return `${String(name)} is out`
    }),
    repeatable: true,
  })

  it('does not wait for what it wanted to send out when the program died, also when that one has something else to do', async () => {
    const store = new MemorySessionStore()
    // It was written down who is to do what. That one had not been told yet, and is at what somebody else has said.
    const work = { id: 'w', named: true as const, words: '"plan it"', before: cost(0), inHand: false, asks: [], jobs: [{ session: 'main/clerk', key: jobKey.words('j') }] }
    await store.commit([{ session: 'main', claim: 'w', results: [{ key: 'w', result: { work: 'open' } }], state: { work: [work] } }])
    await store.commit([{ session: 'main/clerk', parent: 'main', enqueue: [{ kind: 'said', words: 'count the chairs' }] }])
    const llm = await lab.model((messages) => shape(messages).at(-1)!.endsWith('count the chairs') ? 'silence' : answer('planned'))
    const oma = lab.program({}, { store })
    const result = oma.openSession('main', agentFor(llm)).do('plan it', { id: 'w' })
    await oma.openSession('main', agentFor(llm)).state()
    oma.openSession('main/clerk', agentFor(llm))
    expect(await result).toMatchObject({ ok: true, output: 'planned' })
  })

  it('is not done before those are that were sent out for it, and the model has heard of them', async () => {
    const [out, back] = [gate(), gate()]
    const llm = await model({
      plan: [
        use(['out', { name: 'a', words: 'job a' }], ['out', { name: 'b', words: 'job b' }]),
        () => { out.open(); return answer('both are out') }, () => { back.open(); return answer('one is back') }, answer('both are back'),
      ],
      'job a': [async () => { await out.passed; return answer('a is fine') }],
      'job b': [async () => { await back.passed; return answer('b is fine') }],
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending()] }))
    expect(await main.do('plan it')).toEqual({ ok: true, output: 'both are back', tokens: cost(6) })
    expect((await lines(main)).slice(3)).toEqual([
      'answer both are out', 'report (main/a, done) a is fine', 'answer one is back', 'report (main/b, done) b is fine', 'answer both are back',
    ])
  })

  it('waits for those, too, that were sent out by what somebody has agreed to', async () => {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }]), answer('I have asked'), () => { open(); return answer('a is out') }, answer('a is back')],
      'job a': [async () => { await passed; return answer('a is fine') }],
    })
    const { oma } = office()
    const main = oma.openSession('main', agentFor(llm, { customTools: [sending()], onToolCall: () => ({ action: 'suspend' }) }))
    const result = main.do('plan it')
    await oma.approve((await only(oma)).id)
    expect(await result).toMatchObject({ ok: true, output: 'a is back' })
  })

  it('hears of what it has sent out itself, when another one has sent out the same session', async () => {
    const held = gate()
    const llm = await lab.model(async (messages) => {
      const words = shape(messages).at(-1)!.replace('user: ', '')
      if (words.startsWith('check')) return use(['out', { name: 'clerk', words: words.replace('check', 'look at') }])
      if (words === 'look at the prices') return answer('12 a piece')
      if (words === 'look at the weather') { await held.passed; return answer('it rains') }
      if (words.includes('12 a piece')) return answer('the prices are 12 a piece')
      return answer(words.includes('it rains') ? 'the weather is bad' : 'the clerk is on it')
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending()] }))
    const prices = main.do('check the prices')
    const weather = main.do('check the weather')
    expect(await prices).toMatchObject({ ok: true, output: 'the prices are 12 a piece' })
    held.open()
    expect(await weather).toMatchObject({ ok: true, output: 'the weather is bad' })
  })

  it('hears of it in a round of its own, also when both are back by then', async () => {
    let main!: Session
    const clerk = async (): Promise<string[]> => lines(await main.start('clerk'))
    const llm = await lab.model(async (messages) => {
      const words = shape(messages).at(-1)!.replace('user: ', '')
      if (words === 'check the weather') await until('the clerk has the prices', async () => (await clerk()).includes('answer 12 a piece'))
      if (words.startsWith('check')) return use(['out', { name: 'clerk', words: words.replace('check', 'look at') }])
      if (words.startsWith('look at')) return answer(words.endsWith('prices') ? '12 a piece' : 'it rains')
      if (llm.asked().at(-1)!.includes('user: check the weather') && words.includes('is out')) {
        await until('the clerk has the weather', async () => (await clerk()).includes('answer it rains'))
      }
      return answer([/12 a piece/, /it rains/].flatMap((what) => what.exec(words)?.[0] ?? []).join(' and ') || 'the clerk is on it')
    })
    main = lab.program().openSession('main', agentFor(llm, { customTools: [sending()] }))
    const results = await Promise.all([main.do('check the prices'), main.do('check the weather')])
    expect(results.map(({ output }) => output)).toEqual(['12 a piece', 'it rains'])
  })

  describe('when another one has sent out the same session, which is still at that', () => {
    /**
     * Two pieces of work that both have the clerk look at something. It is busy with the
     * prices until `open` is called, and has to ask somebody about the weather.
     */
    async function sharing(busy: 'using a tool' | 'thinking' | 'about to begin' = 'using a tool') {
      const looking = gate()
      const llm = await lab.model(async (messages) => {
        const words = shape(messages).at(-1)!.replace('user: ', '')
        if (words.startsWith('check')) {
          const [about, more] = words.replace('check', 'look at').split(', ')
          return use(['out', { name: 'clerk', words: about }], ...more ? [['out', { name: 'clerk', words: more }] as const] : [])
        }
        if (words.endsWith('look at the prices')) {
          if (busy === 'using a tool') return use(['look'])
          await looking.passed
          return answer('12 a piece')
        }
        if (words.includes('look at the weather')) return use(['send', { to: 'the weathermen' }])
        if (words === 'hello') return use(['finish something'])
        return answer(/12 a piece|it rains/.exec(words)?.[0] ?? 'on it')
      })
      const { oma } = office({ stopWaitMs: 10_000 })
      const { asks } = post()
      let finishing = false
      const finish = tool('finish something', async () => { finishing = true; await looking.passed })
      const look = tool('look', async (_input, { abortSignal }) => {
        await Promise.race([looking.passed, new Promise((_resolve, reject) => { abortSignal!.addEventListener('abort', () => reject(abortSignal!.reason)) })])
        return '12 a piece'
      })
      const main = oma.openSession('main', agentFor(llm, { customTools: [sending(), look, finish, tool('send', () => 'it rains')], onToolCall: asks }))
      if (busy === 'about to begin') {
        const clerk = await main.start('clerk', 'hello')
        await until('it finishes something', () => finishing)
        // It does not listen, so nothing else begins before that is over.
        void clerk.stop()
      }
      const unwanted = new AbortController()
      const prices = main.do('check the prices', { abortSignal: unwanted.signal })
      const clerk = await main.start('clerk')
      if (busy === 'about to begin') await until('the clerk is told', async () => (await clerk.state()).unread.length === 1)
      else await until('the clerk looks', () => times(llm, 'look at') === 1)
      return { llm, oma, main, prices, clerk, open: looking.open, unwanted }
    }
    const waiting = (clerk: Session, lines = 1): Promise<void> => until('the clerk is to look at that, too', async () => (await clerk.state()).unread.length === lines)
    const WHOLE = ['said look at the prices', 'answer 12 a piece', 'said look at the weather', 'answer on it', 'answer it rains']
    const talk = async (session: Session): Promise<string[]> => (await lines(session)).filter((text) => !/^(tool|ask|report)/.test(text))

    it.each(['using a tool', 'thinking', 'about to begin'] as const)('comes to what that says about it, and does not wait for what the other one has to ask, when it is %s', async (busy) => {
      const { llm, oma, main, prices, clerk, open } = await sharing(busy)
      const weather = main.do('check the weather')
      await waiting(clerk, busy === 'about to begin' ? 2 : 1)
      open()
      expect(await prices).toMatchObject({ ok: true, output: '12 a piece' })
      await oma.approve((await only(oma)).id)
      expect(await weather).toMatchObject({ ok: true, output: 'it rains' })
      expect((await talk(clerk)).slice(busy === 'about to begin' ? 2 : 0)).toEqual(WHOLE)
      // Nobody has disturbed it for what comes later.
      expect(llm.asked().filter((messages) => messages.at(-1)!.endsWith('look at the prices'))).toHaveLength(1)
    })

    it('has all it says to it heard together, when it is its turn', async () => {
      const { oma, main, clerk, open } = await sharing()
      const weather = main.do('check the weather, and when it is over')
      await waiting(clerk, 2)
      open()
      await oma.approve((await only(oma)).id)
      expect(await weather).toMatchObject({ ok: true, output: 'it rains' })
      const said = (await talk(clerk)).slice(2)
      expect([said.slice(0, 2).sort(), said[2]]).toEqual([['said and when it is over', 'said look at the weather'], 'answer on it'])
    })

    it('has it going again that somebody has stopped', async () => {
      const { oma, main, prices, clerk } = await sharing()
      await clerk.stop()
      const weather = main.do('check the weather')
      await oma.approve((await only(oma)).id)
      expect(await weather).toMatchObject({ ok: true, output: 'it rains' })
      expect(await prices).toMatchObject({ ok: true, output: 'on it' })
    })

    it('waits for its turn also further down, and what that has to ask holds up nobody else', async () => {
      const looking = gate()
      const llm = await lab.model((messages) => {
        const words = shape(messages).at(-1)!.replace('user: ', '')
        if (words.startsWith('check')) return use(['out', { name: 'manager', words: words.replace('check', 'see to') }])
        if (words.startsWith('see to')) return use(['out', { name: 'clerk', words: words.replace('see to', 'look at') }])
        if (words === 'look at the prices') return use(['look'])
        if (words.includes('look at the weather')) return use(['send', { to: 'the weathermen' }])
        return answer(/12 a piece|it rains/.exec(words)?.[0] ?? 'on it')
      })
      const { oma } = office()
      const look = tool('look', async () => { await looking.passed; return '12 a piece' })
      const main = oma.openSession('main', agentFor(llm, { customTools: [sending(), look, tool('send', () => 'it rains')], onToolCall: post().asks }))
      const prices = main.do('check the prices')
      await until('the clerk looks', () => times(llm, 'look at') === 1)
      const weather = main.do('check the weather')
      const clerk = await (await main.start('manager')).start('clerk')
      await waiting(clerk)
      looking.open()
      expect(await prices).toMatchObject({ ok: true, output: '12 a piece' })
      await oma.approve((await only(oma)).id)
      expect(await weather).toMatchObject({ ok: true, output: 'it rains' })
      expect(await talk(clerk)).toEqual(WHOLE)
    })

    it('can be given up, and the other one goes on', async () => {
      const { llm, oma, main, prices, clerk, unwanted } = await sharing()
      const weather = main.do('check the weather')
      await waiting(clerk)
      unwanted.abort(new Error('we have them'))
      expect(await prices).toMatchObject({ ok: false, error: { message: 'we have them' } })
      await oma.approve((await only(oma)).id)
      expect(await weather).toMatchObject({ ok: true, output: 'it rains' })
      expect((await lines(clerk)).map((text) => text.replace(/ was stopped by .*/, ' was stopped')).slice(0, 4)).toEqual([
        'said look at the prices', 'stopped', 'tool look: Tool "look" was stopped', 'said look at the weather',
      ])
      // Nobody has gone on with the prices.
      expect(llm.asked().filter(([first]) => first === 'user: look at the prices')).toHaveLength(4)
    })
  })

  it('has more to say to one that it has sent out, which hears that at once', async () => {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['out', { name: 'clerk', words: 'look at the prices' }]), use(['out', { name: 'clerk', words: 'of chairs' }]), answer('the clerk is on it')],
      'look at': [use(['look']), answer('12 a piece')],
    })
    const look = tool('look', async () => { await passed; return 'page 3' })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending(), look] }))
    const result = main.do('plan it')
    await until('it has said so', async () => (await lines(main)).includes('answer the clerk is on it'))
    open()
    expect(await result).toMatchObject({ ok: true })
    expect(shown(llm, 'look at').at(-1)).toBe('user: [page 3] + of chairs')
  })

  it('is not what a session talks about that nobody waits for, which is heard at once, also when its answers have to fit a schema', async () => {
    const { passed, open } = gate()
    const llm = await lab.model((messages) => {
      const words = shape(messages).at(-1)!.replace('user: ', '')
      if (words.startsWith('check')) return use(...words.replace('check ', '').split(' and ').map((what) => ['out', { name: 'clerk', words: `look at ${what}` }] as const))
      return words === 'look at the sea' ? use(['look']) : answer('"well"')
    })
    const look = tool('look', async () => { await passed; return 'blue' })
    const main = lab.program().openSession('main', { ...agentFor(llm, { customTools: [sending(), look] }), outputSchema: z.string() })
    await main.say('check the sea')
    await until('the clerk looks', () => times(llm, 'look at') === 1)
    await atRest(main)
    await main.say('check the shore and the dunes')
    await atRest(main)
    await main.say('check the sky and the stars')
    const clerk = await main.start('clerk')
    await until('the clerk is told', async () => (await clerk.state()).unread.length === 4)
    open()
    await atRest(clerk)
    const talk = (await lines(clerk)).filter((text) => !text.startsWith('tool'))
    expect([...talk.slice(0, -1)].sort()).toEqual(['dunes', 'sea', 'shore', 'sky', 'stars'].map((what) => `said look at the ${what}`))
    expect(talk.at(-1)).toBe('answer "well"')
  })

  it('waits for what it has told another one that is at something else, and has not seen it yet', async () => {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'and the prices' }]), answer('a is on it'), answer('a is back')],
      job: [use(['slow']), answer('all is fine')],
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending(), tool('slow', () => passed)] }))
    await main.start('a', 'job')
    await until('a is at work', () => times(llm, 'job') === 1)
    const result = main.do('plan it')
    const seen = watch(result)
    await until('it has answered', async () => (await lines(main)).includes('answer a is on it'))
    await sleep(20)
    expect(seen.settled).toBe(false)
    open()
    expect(await result).toMatchObject({ ok: true, output: 'a is back' })
  })

  it('hears that one has failed, whatever that was at', async () => {
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job' }]), answer('a is out'), answer('a has asked'), answer('without a, then')],
      job: [use(['send', { to: 'lin' }]), answer('I have asked'), { status: 401 }],
    })
    const { oma } = office()
    const { send, asks } = post()
    const main = oma.openSession('main', agentFor(llm, { customTools: [sending(), send], onToolCall: asks }))
    const result = main.do('plan it')
    await until('it only waits for that', async () => (await lines(main)).includes('answer a has asked'))
    await (await main.start('a')).say('how is it going?')
    expect(await result).toMatchObject({ ok: true, output: 'without a, then' })
    expect((await lines(main)).slice(-2)).toEqual([expect.stringMatching(/^report \(main\/a, not done\) 401/), 'answer without a, then'])
  })

  it.each(['is at work', 'has sent out another one, which is back', 'was at something else when it was told'])('waits for one that is not open and %s, until it is opened', async (how) => {
    // The first program is closed before the last one has answered.
    let again = false
    const last = () => again ? answer('done') : 'silence'
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('so far'), answer('a is back')],
      'job a': how === 'is at work' ? [last] : [use(['out', { name: 'b', words: 'job b' }]), answer('b is out'), answer('a is done')],
      'job b': [last],
      hello: [use(['slow']), answer('hi')],
    })
    const slow = tool('slow', async (_input, { abortSignal }) => until('it is told to stop', () => abortSignal!.aborted))
    const agent = agentFor(llm, { customTools: [sending(), slow] })
    const first = lab.program()
    const before = first.openSession('main', agent)
    if (how.includes('something else')) {
      await before.start('a', 'hello')
      await until('a is at work', () => times(llm, 'hello') === 1)
    }
    void before.do('plan it', { id: 'p-1' }).catch(() => {})
    await until('it is sent out', async () => (await lines(before)).includes('answer a is out'))
    if (how.includes('another one')) {
      await until('b is at work', () => times(llm, 'job b') === 1)
      await atRest(first.openSession('main/a', agent))
      await atRest(before)
    }
    await first.close()

    again = true
    const oma = lab.program()
    const result = oma.openSession('main', agent).do('plan it', { id: 'p-1' })
    const seen = watch(result)
    if (how.includes('another one')) {
      const b = oma.openSession('main/a/b', agent)
      await until('b is back', async () => (await b.state()).doing === 'idle')
    }
    await sleep(30)
    expect(seen.settled).toBe(false)
    expect((await lines(oma.openSession('main', agent))).filter((text) => text.startsWith('nudge'))).toEqual([])
    oma.openSession('main/a', agent)
    expect(await result).toMatchObject({ ok: true })
  })

  it('does not wait for those that were sent out before it', async () => {
    const { passed, open } = gate()
    const llm = await model({ go: [answer('hi'), answer('fine weather')], job: [async () => { await passed; return answer('done') }] })
    const main = lab.program().openSession('main', agentFor(llm))
    await main.say('go')
    await atRest(main)
    const job = await main.start('a', 'job')
    expect(await main.do('how is the weather?')).toMatchObject({ ok: true, output: 'fine weather' })
    expect((await job.state()).doing).toBe('working')
    open()
  })

  it('waits for what those have asked a person, and for what they have sent out themselves', async () => {
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('so far'), answer('all is done')],
      'job a': [use(['out', { name: 'b', words: 'job b' }]), answer('b is out'), answer('b is back')],
      'job b': [use(['send', { to: 'lin' }]), answer('I have asked'), answer('lin has it')],
    })
    const { oma } = office()
    const { send, sent, asks } = post()
    const main = oma.openSession('main', agentFor(llm, { customTools: [sending(), send], onToolCall: asks }))
    const result = main.do('plan it')
    const seen = watch(result)
    const ask = await only(oma)
    await until('everybody has answered', async () => (await Promise.all(['main', 'main/a', 'main/a/b'].map((name) =>
      oma.openSession(name, agentFor(llm, { customTools: [sending(), send], onToolCall: asks })).state())))
      .map(({ doing }) => doing).join() === 'idle,idle,waiting')
    await sleep(20)
    expect([seen.settled, sent]).toEqual([false, []])
    await oma.approve(ask.id)
    expect(await result).toMatchObject({ ok: true })
    expect([sent, (await result).tokens]).toEqual([['lin'], cost(llm.requests.length)])
  })

  it('makes the model answer when one of them was stopped, and says which', async () => {
    const llm = await model({ plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('without a, then')], 'job a': ['silence'] })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending()] }))
    const result = main.do('plan it')
    await until('the model has answered', async () => (await lines(main)).includes('answer a is out'))
    await (await main.start('a')).stop()
    expect(await result).toMatchObject({ ok: true, output: 'without a, then' })
    expect(shown(llm, 'plan').at(-1)).toBe('user: Background session "a" was stopped by a person before it was done. '
      + 'Nothing that you were waiting for is open any more. Finish what you were asked to do, with what you have.')
  })

  it('also when it was stopped while the model was speaking, which says once more how it stands', async () => {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job' }]), async () => { await passed; return answer('a is on it') }, answer('without a')], job: ['silence'],
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending()] }))
    const result = main.do('plan it')
    await until('both are asked', () => times(llm, 'plan') === 2 && times(llm, 'job') === 1)
    await (await main.start('a')).stop()
    open()
    expect(await result).toMatchObject({ ok: true, output: 'without a' })
    expect(shown(llm, 'plan').at(-1)).toContain('Background session "a" was stopped by a person before it was done.')
    expect(times(llm, 'plan')).toBe(3)
  })

  it('also when it was stopped while nobody was there to hear of it', async () => {
    const llm = await model({ plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('without a, then')], 'job a': ['silence'] })
    const agent = agentFor(llm, { customTools: [sending()] })
    const first = lab.program()
    const main = first.openSession('main', agent)
    void main.do('plan it', { id: 'p-1' }).catch(() => {})
    await until('the model has answered', async () => (await lines(main)).includes('answer a is out'))
    await main.close()
    await first.openSession('main/a', agent).stop()
    await first.close()
    // And this one does not even open it.
    expect(await lab.program().openSession('main', agent).do('plan it', { id: 'p-1' })).toMatchObject({ ok: true, output: 'without a, then' })
  })

  it('does not wait for one that is not open when that has nothing left to do, because somebody has withdrawn what it asked', async () => {
    let died = false
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job' }]), () => died ? answer('a has asked') : 'silence', answer('without the letter')],
      job: [use(['send', { to: 'lin' }]), answer('I have asked')],
    })
    const { send, asks } = post()
    const agent = agentFor(llm, { customTools: [sending(), send], onToolCall: asks })
    const store = new class extends MemorySessionStore {
      override async close(): Promise<void> {}
    }()
    const first = lab.program({}, { store, onAsk: () => {} })
    void first.openSession('main', agent).do('plan it', { id: 'p' }).catch(() => {})
    const ask = await only(first)
    await until('a has answered, and main is asked', () => times(llm, 'job') === 2 && times(llm, 'plan') === 2)
    await until('that is stored', async () => (await store.load('main'))!.queue.some(({ kind }) => kind === 'report'))
    await first.cancel(ask.id)
    // As far as the store knows, that was its end.
    died = true
    const next = lab.program({}, { store, onAsk: () => {} })
    expect(await next.unfinished()).toEqual(['main'])
    expect(await next.openSession('main', agent).do('plan it', { id: 'p' })).toMatchObject({ ok: true })
  })

  it('does not say so of one that has failed, or that is through with it', async () => {
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }], ['ask b']), answer('both are out'), answer('well')],
      'job a': ['silence'],
      'job b': [{ status: 401 }],
      'job c': [answer('c is fine')],
    })
    // Nobody waits for what these do, or hears what comes of it.
    const ask = tool('ask b', async (_input, { start }) => {
      void (await start('b')).do('job b')
      await (await start('c')).do('job c')
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending(), ask] }))
    const result = main.do('plan it')
    await until('it has answered', async () => (await lines(main)).includes('answer both are out'))
    await (await main.start('c')).stop()
    await (await main.start('a')).stop()
    expect(await result).toMatchObject({ ok: true, output: 'well' })
    const nudge = (await lines(main)).find((text) => text.startsWith('nudge'))!
    expect(nudge).toContain('Background session "a" was stopped by a person')
    expect(nudge).toContain('Background session "b" has stopped before it was done')
    expect(nudge).not.toContain('"c"')
  })

  it('also when it was one that these have sent out, which nobody would report', async () => {
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('a says b is out'), answer('without b, then')],
      'job a': [use(['out', { name: 'b', words: 'job b' }]), answer('b is out')],
      'job b': ['silence'],
    })
    const agent = agentFor(llm, { customTools: [sending()] })
    const oma = lab.program()
    const main = oma.openSession('main', agent)
    const result = main.do('plan it')
    const seen = watch(result)
    await until('it has heard of a', async () => (await lines(main)).includes('answer a says b is out'))
    expect(seen.settled).toBe(false)
    await oma.openSession('main/a/b', agent).stop()
    expect(await result).toMatchObject({ ok: true, output: 'without b, then' })
  })

  it('stops those that were sent out for it when nobody wants it any more, and withdraws what they have asked', async () => {
    const llm = await model({
      hello: [answer('hi'), use(['out', { name: 'a', words: 'job a' }]), answer('a is out')],
      'job a': [use(['out', { name: 'b', words: 'job b' }], ['send', { to: 'lin' }]), answer('b is out')],
      'job b': ['silence'],
      'job c': ['silence'],
    })
    const { oma, heard } = office()
    const { send, sent, asks } = post()
    const agent = agentFor(llm, { customTools: [sending(), send], onToolCall: asks })
    const main = oma.openSession('main', agent)
    await main.say('hello')
    await atRest(main)
    // This one was sent out before, and for something else.
    const other = await main.start('c', 'job c')
    const unwanted = new AbortController()
    const result = main.do('plan it', { abortSignal: unwanted.signal })
    await only(oma)
    await until('b is at work', () => times(llm, 'job b') === 1)
    await until('a has answered', async () => (await oma.openSession('main/a', agent).state()).doing === 'waiting')
    unwanted.abort(new Error('the customer has left'))
    expect(await result).toMatchObject({ ok: false, error: { message: 'the customer has left' } })
    const doing = await Promise.all(['main', 'main/a', 'main/a/b'].map(async (name) => (await oma.openSession(name, agent).state()).doing))
    expect(doing).toEqual(['stopped', 'stopped', 'stopped'])
    expect(heard.map(({ state }) => state)).toEqual(['waiting', 'cancelled'])
    expect((await other.state()).doing).toBe('working')
    expect(sent).toEqual([])
  })

  it('stops them also when they are not open, so that nobody goes on with them later', async () => {
    const llm = await model({ plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out')], 'job a': ['silence', 'silence'] })
    const agent = agentFor(llm, { customTools: [sending()] })
    const first = lab.program()
    void first.openSession('main', agent).do('plan it', { id: 'p-1' }).catch(() => {})
    await until('both have been asked', () => times(llm, 'plan') === 2 && times(llm, 'job a') === 1)
    await sleep(20)
    await first.close()
    const oma = lab.program()
    const unwanted = new AbortController()
    const result = oma.openSession('main', agent).do('plan it', { id: 'p-1', abortSignal: unwanted.signal })
    await sleep(20)
    unwanted.abort(new Error('the customer has left'))
    expect(await result).toMatchObject({ ok: false, error: { message: 'the customer has left' } })
    // It cannot be told before it is opened.
    await until('it has heard of it', async () => (await oma.openSession('main/a', agent).state()).doing === 'stopped')
    expect(times(llm, 'job a')).toBe(1)
  })

  it('keeps in mind whom to tell that they are not wanted, for as long as they have not heard of it', async () => {
    const llm = await lab.model((messages) => {
      const words = shape(messages).at(-1)!.replace('user: ', '')
      return words.startsWith('send ') ? use(['out', { name: words.slice(-1), words: 'job' }]) : words === 'job' ? 'silence' : answer('well')
    })
    const store = new MemorySessionStore()
    const oma = lab.program({}, { store })
    const agent = agentFor(llm, { customTools: [sending()] })
    const main = oma.openSession('main', agent)
    const inMind = async (): Promise<string[]> => [...new Set((await store.load('main'))!.record.calledOff?.map(({ session }) => session))]
    const sendAndGiveUp = async (name: string, before: (session: Session) => Promise<unknown> = async () => {}): Promise<void> => {
      const unwanted = new AbortController()
      const result = main.do(`send ${name}`, { abortSignal: unwanted.signal })
      await until('it is at work', () => times(llm, 'job') === name.charCodeAt(0) - 96)
      await atRest(main)
      await before(oma.openSession(`main/${name}`, agent))
      unwanted.abort()
      expect(await result).toMatchObject({ ok: false })
    }
    // The first one is not open when it is given up, and the others are.
    await sendAndGiveUp('a', (a) => a.close())
    await sendAndGiveUp('b')
    expect(await inMind()).toEqual(['main/a', 'main/b'])
    await until('a has heard of it', async () => (await oma.openSession('main/a', agent).state()).doing === 'stopped')
    await sendAndGiveUp('c')
    expect(await inMind()).toEqual(['main/c'])
    expect(times(llm, 'job')).toBe(3)
  })

  it('leaves one as it is that has failed by then', async () => {
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job' }], ['send', { to: 'lin' }]), answer('I have asked'), answer('without a, then')],
      job: [{ status: 401 }],
    })
    const { oma } = office()
    const { send, asks } = post()
    const main = oma.openSession('main', agentFor(llm, { customTools: [sending(), send], onToolCall: asks }))
    const unwanted = new AbortController()
    const result = main.do('plan it', { abortSignal: unwanted.signal })
    await until('it has heard of a', async () => (await lines(main)).includes('answer without a, then'))
    unwanted.abort()
    expect(await result).toMatchObject({ ok: false })
    expect(await (await main.start('a')).state()).toMatchObject({ doing: 'failed', error: { status: 401 } })
  })

  it('leaves them alone when somebody stops the session, as if nobody waited', async () => {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('a is back')],
      'job a': [async () => { await passed; return answer('a is fine') }],
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [sending()] }))
    const result = main.do('plan it', { id: 'p-1' })
    await until('the model has answered', async () => (await lines(main)).includes('answer a is out'))
    await main.stop()
    expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_STOPPED' } })
    const a = await main.start('a')
    expect((await a.state()).doing).toBe('working')
    open()
    await atRest(a)
    expect(await main.do('plan it', { id: 'p-1' })).toMatchObject({ ok: true, output: 'a is back' })
  })

  it('has an answer that fits its schema only once everybody is back', async () => {
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('{"rooms":12}')], 'job a': [answer('12 rooms')],
    })
    const main = lab.program().openSession('main', {
      ...agentFor(llm, { customTools: [sending({ agent: agentFor(llm) })] }), outputSchema: z.object({ rooms: z.number() }),
    })
    expect(await main.do('plan it')).toMatchObject({ ok: true, structured: { rooms: 12 } })
    expect((await lines(main)).filter((text) => /nudge|midway/.test(text))).toEqual([])
  })

  it('is not what the schema is for when it is done by a helper, unless that has an agent of its own', async () => {
    const llm = await model({ plan: [use(['read']), answer('{"rooms":12}')], read: [answer('12 rooms')] })
    const agent = { ...agentFor(llm, { customTools: [reading()] }), outputSchema: z.object({ rooms: z.number() }) }
    const main = lab.program().openSession('main', agent)
    expect(await main.do('plan it')).toMatchObject({ ok: true, structured: { rooms: 12 } })
    expect((await lines(main))[1]).toBe('tool read: 12 rooms')
    const own = await main.start('own', { agent })
    expect(await own.do('read')).toMatchObject({ ok: false, error: { code: 'STRUCTURED_OUTPUT_VALIDATION_FAILED' } })
  })

  it('has the same answer for a session that only talks', async () => {
    const llm = await model({
      plan: [use(['out', { name: 'a', words: 'job a' }]), answer('a is out'), answer('{"rooms":12}')], 'job a': [answer('12 rooms')],
    })
    const main = lab.program().openSession('main', {
      ...agentFor(llm, { customTools: [sending({ agent: agentFor(llm) })] }), outputSchema: z.object({ rooms: z.number() }),
    })
    await main.say('plan it')
    await until('it has heard of a', async () => (await lines(main)).includes('answer {"rooms":12}'))
    expect((await lines(main)).filter((text) => /nudge|midway/.test(text))).toEqual([])
    expect((await atRest(main)).doing).toBe('idle')
  })
})

// ---------------------------------------------------------------------------

describe('work for a session in the background', () => {
  it('is reported as well when the one above has said something in the meantime, and waits for what comes of that', async () => {
    const { passed, open } = gate()
    const llm = await model({
      plan: [use(['read', { name: 'a' }], ['out', { name: 'a', words: 'and look at the prices' }]), answer('a is on it'), answer('the prices are fine')],
      read: [async () => { await passed; return answer('30 days, and the prices are fine') }],
    })
    const out = tool('out', async ({ name, words }, { start }) => {
      await until('it reads', () => times(llm, 'read') === 1)
      await start(String(name), String(words))
      open()
    })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [reading(), out] }))
    expect(await main.do('plan it')).toMatchObject({ ok: true, output: 'the prices are fine' })
    expect(await lines(main)).toEqual(expect.arrayContaining([
      'tool read: 30 days, and the prices are fine', 'report (main/a, done) 30 days, and the prices are fine',
    ]) as string[])
  })

  it('has nothing to do with what the one above says while it waits for its turn', async () => {
    const llm = await lab.model((messages) => answer(`re: ${shape(messages).at(-1)!.replace('user: ', '')}`))
    const main = lab.program().openSession('main', agentFor(llm))
    const a = await main.start('a', 'hello')
    await atRest(a)
    // Neither of them can begin before that is over.
    const [, result] = await Promise.all([a.startOver(), a.do('write to lin'), main.start('a', 'look at the prices')])
    expect(result).toMatchObject({ ok: true, output: 're: write to lin' })
    await atRest(a)
    expect((await lines(a)).slice(-4)).toEqual(['said look at the prices', 'answer re: look at the prices', 'said write to lin', 'answer re: write to lin'])
  })

  it('is for whoever waits for it, and not reported like the rest of what it does', async () => {
    const llm = await model({ job: [answer('the job is done'), answer('it is 3 o\'clock')], go: [] })
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    const a = await main.start('a', 'job')
    await until('it is reported', async () => (await lines(main)).includes('report (main/a, done) the job is done'))
    await atRest(main)
    expect(await oma.openSession('main/a', agentFor(llm)).do('what time is it?')).toMatchObject({ ok: true, output: 'it is 3 o\'clock' })
    await sleep(20)
    expect(await lines(main)).toEqual(['report (main/a, done) the job is done', 'answer ok'])
    await a.say('and now?')
    await until('that is reported again', async () => (await lines(main)).length === 4)
  })

  it('counts for the limit of the one above, whose own work ends with it', async () => {
    const llm = await model({ plan: [use(['read']), answer('planned')], read: [use(['look']), answer('30 days')] })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [reading(), tool('look', () => 'page 3')] }), { maxTokenBudget: 1100 })
    const results: Result[] = []
    results.push(await main.do('plan the payment', { id: 'p-1' }))
    expect(results.map(code)).toEqual(['TOKEN_BUDGET_EXCEEDED'])
    expect((await lines(main))[1]).toMatch(/^tool read: not done: .*budget/)
    expect(llm.requests.length).toBe(2)
  })

  it('fails for whoever waits for it alone, also when the model was never asked', async () => {
    const llm = await model({ plan: [use(['read'])] })
    const main = lab.program().openSession('main', agentFor(llm, { customTools: [reading()] }), { maxTokenBudget: 600 })
    expect(code(await main.do('plan the payment'))).toBe('TOKEN_BUDGET_EXCEEDED')
    expect(llm.requests.length).toBe(1)
    expect((await lines(main)).slice(1)).toEqual([expect.stringMatching(/^tool read: not done: .*budget/)])
    // Nor does it wait to be told of that.
    expect((await main.state()).unread).toEqual([])
  })

  it('fails for them alone as well when it only waits, and what somebody has agreed to cannot be done', async () => {
    const llm = await model({ read: [use(['send', { to: 'lin' }]), answer('I have asked')] })
    const { send, asks } = post()
    const held = { ...send, execute: () => new Promise<never>(() => {}) }
    const agent = agentFor(llm, { customTools: [held], onToolCall: asks })
    const first = office()
    const waiting = (await first.oma.openSession('main', agent).start('reader')).do('read it', { id: 'r-1' })
    await first.oma.approve((await only(first.oma)).id)
    await until('it has answered', () => times(llm, 'read') === 2)
    await Promise.all([first.oma.close(), expect(waiting).rejects.toMatchObject({ code: 'SESSION_CLOSED' })])
    // The next program has lost its agent.
    const { oma } = office()
    const main = oma.openSession('main', agent)
    const reader = await main.start('reader', { agent: () => { throw new Error('which agent?') } })
    await until('it cannot go on', async () => (await reader.state()).doing === 'failed')
    await sleep(20)
    expect(await lines(main)).toEqual([])
    expect((await reader.state()).error).toMatchObject({ message: 'which agent?' })
  })

  it('has the agent of the one that sends it out, which may be another one by now', async () => {
    const llm = await model({ go: [use(['read'])], read: [] })
    let agent: SessionAgent = agentFor(llm, { customTools: [reading()] })
    const main = lab.program().openSession('main', () => agent)
    await main.say('go')
    await atRest(main)
    agent = agentFor(llm, { model: 'claude-two', customTools: [reading()] })
    await (await main.start('reader')).do('and again')
    expect(llm.requests.map(({ body }) => body.model)).toEqual(['claude-test', 'claude-test', 'claude-test', 'claude-two'])
  })
})

it('what was called off before the program died is not done by the one it was for, and by another one with the same id all the same', async () => {
  const store = new MemorySessionStore()
  const work = { id: '1', words: '', before: cost(0), above: ['w'], job: jobKey.words('1') }
  await store.commit([{ session: 'main', state: { calledOff: [{ session: 'main/a', key: work.job }] } }])
  for (const name of ['a', 'b']) {
    await store.commit([{ session: `main/${name}`, parent: 'main', enqueue: [{ kind: 'said', words: `job ${name}`, detail: { work } }] }])
  }
  const llm = await model({})
  const oma = lab.program({}, { store })
  const [, a, b] = ['main', 'main/a', 'main/b'].map((name) => oma.openSession(name, agentFor(llm)))
  await Promise.all([atRest(a!), atRest(b!)])
  expect([await lines(a!), await lines(b!)]).toEqual([[], ['said job b', 'answer ok']])
})

it('a call only waits for a person as long as its helper has nothing else to do, and nobody has stopped that', async () => {
  const store = new MemorySessionStore()
  const work = [{ id: 'c', words: '', before: cost(0), job: jobKey.call('c'), inHand: false, asks: ['a'], jobs: [] }]
  const ask = { id: 'a', tool: 'send', plan: {}, own: false, round: 1, at: 0 }
  await store.commit([{ session: 'main' }, { session: 'main/reader', parent: 'main', state: { work }, newAsks: [ask] }])
  const waits = (): Promise<boolean> => waitForPeople(store, 'main', ['c'])
  expect(await waits()).toBe(true)
  await store.commit([{ session: 'main/reader', enqueue: [{ kind: 'note', words: 'by the way' }] }])
  expect(await waits()).toBe(true)
  await store.commit([{ session: 'main/reader', enqueue: [{ kind: 'said', words: 'and then?' }] }])
  expect(await waits()).toBe(false)
  const { queue } = (await store.load('main/reader'))!
  await store.commit([{ session: 'main/reader', dequeue: queue.map(({ id }) => id) }])
  expect(await waits()).toBe(true)
  await store.commit([{ session: 'main/reader', state: { stopped: true } }])
  expect(await waits()).toBe(false)
  // What somebody has agreed to is being done, unless that waits for a person in its turn.
  await store.commit([{ session: 'main/reader', state: { stopped: false }, asks: [{ id: 'a', state: 'doing', answer: { kind: 'approved', at: 0 } }] }])
  expect(await waits()).toBe(false)
  await store.commit([{ session: 'main/reader/deep', parent: 'main/reader', state: { work: [{ ...work[0]!, job: jobKey.call('a'), asks: ['b'] }] }, newAsks: [{ ...ask, id: 'b' }] }])
  expect(await waits()).toBe(true)
})
