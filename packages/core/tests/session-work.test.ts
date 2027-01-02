/**
 * Pieces of work that somebody hands in and waits for: when one is done, what comes
 * of it, and that nobody ever waits in vain.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'
import { InvalidMessageError } from '../src/errors.js'
import { wordsToTake } from '../src/session/attempt.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import type { Mirror } from '../src/session/mirror.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SessionStoreError } from '../src/session/store.js'
import { cannotStore, Works } from '../src/session/work.js'
import { SessionError, type Ask, type Decision, type Result, type Session, type SessionAgent, type Tool } from '../src/session/types.js'
import { agentFor, answer, atRest, follow, shape, stored, tool, until, use, type Answer, type Model } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { Program, World } from './helpers/session-lives.js'
import { line, scripted, whole } from './helpers/session-screen.js'

const lab = useLab()

/** Gives these answers in turn, and after them `ok`. Each has the same {@link cost}. */
const model = (...answers: readonly Answer[]): Promise<Model> => lab.model((_messages, n) => answers[n] ?? answer('ok'))

/** Answers with what it was asked last. */
const echo = (): Promise<Model> => lab.model((messages) => answer(`re: ${last(messages)}`))
const last = (messages: Parameters<typeof shape>[0]): string => shape(messages).at(-1)!.replace('user: ', '')

/** A program in which somebody hears of every ask. */
function office(...options: Parameters<typeof lab.program>) {
  const heard: Ask[] = []
  return { heard, oma: lab.program(options[0], { onAsk: (ask) => heard.push(ask), ...options[1] }) }
}

/** Sends letters, once somebody has agreed, and keeps to whom. */
function post(more: Partial<Tool> = {}) {
  const sent: unknown[] = []
  const send = tool('send', ({ to }) => {
    sent.push(to)
    return 'sent'
  }, more)
  return { sent, send, asks: { customTools: [send], onToolCall: (): Decision => ({ action: 'suspend' }) } }
}

const lines = async (chat: Session): Promise<string[]> => (await whole(chat)).map(line)
const asked = (llm: Model): string[] => llm.requests.map(({ body }) => shape(body.messages).at(-1)!)
const only = async (oma: OpenMultiAgent): Promise<Ask> => {
  await until('something is asked', async () => (await oma.asks()).items.length === 1)
  return (await oma.asks()).items[0]!
}
/** Whether it is still waited for. */
function watch<T>(result: Promise<T>): { settled: boolean } {
  const seen = { settled: false }
  const over = (): void => { seen.settled = true }
  result.then(over, over)
  return seen
}
const cost = (calls: number) => ({ input_tokens: 500 * calls, output_tokens: 100 * calls })
const code = ({ error }: Result): unknown => (error as { code?: unknown } | undefined)?.code

// ---------------------------------------------------------------------------

describe('what the model is told next', () => {
  const report = (id: number, from: string, job: string) => ({ id, at: 0, kind: 'report', words: '', after: true, detail: { from, jobs: [job] } })
  const work = (id: string, ...keys: string[]) => ({ id, named: true, words: '', before: cost(0), inHand: false, asks: [], jobs: keys.map((key) => ({ session: 'clerk', key })) })
  const next = (...queue: readonly ReturnType<typeof report>[]): number[] =>
    wordsToTake({ queue, loop: undefined, work: [work('a', 'one', 'three'), work('b', 'two')] } as unknown as Mirror).map(({ id }) => id)

  it('is about one piece of work, and nothing that a session has reported after something that is for later', () => {
    expect(next(report(1, 'clerk', 'one'), report(2, 'painter', 'walls'), report(3, 'clerk', 'three'))).toEqual([1, 3])
    expect(next(report(1, 'clerk', 'one'), report(2, 'clerk', 'two'), report(3, 'clerk', 'three'))).toEqual([1])
    // Or about none.
    expect(next(report(2, 'painter', 'walls'), report(3, 'clerk', 'three'), report(4, 'painter', 'doors'))).toEqual([2, 4])
    // What another session does may have been given the same id.
    expect(next(report(1, 'painter', 'one'), report(2, 'clerk', 'one'))).toEqual([1])
  })

  it('is what came of an ask for the work at hand, also in the middle of it, and nothing else that waits for its turn', () => {
    const came = (id: number, askId: string) => ({ id, at: 0, kind: 'report', words: '', after: true, detail: { askId } })
    const its = (id: string, inHand: boolean, ...asks: string[]) => ({ ...work(id), inHand, asks })
    const queue = [came(1, 'of a'), came(2, 'of b'), came(3, 'of both'), came(4, 'of none'), report(5, 'clerk', 'one'), { ...came(6, 'of a'), detail: { steps: 'list' } }]
    const during = (...all: readonly ReturnType<typeof its>[]): number[] =>
      wordsToTake({ queue, loop: {}, work: all } as unknown as Mirror).map(({ id }) => id)
    expect(during(its('a', true, 'of a', 'of both'), its('b', false, 'of b', 'of both'))).toEqual([1])
    expect(during(its('a', true, 'of a', 'of both'), its('b', true, 'of b', 'of both'))).toEqual([1, 2, 3])
    // When somebody has only said something, it is not for whoever waits for their work.
    expect(during(its('a', false, 'of a', 'of both'), its('b', false, 'of b', 'of both'))).toEqual([4])
    expect(during()).toEqual([1, 2, 3, 4])
  })

  it('only has that one finished with what it has that the nudge is about, whoever else has waited for the same', () => {
    const works = new Works({ nameless: false, spent: () => cost(0), busy: () => false, isStopped: () => false })
    const nudge = { id: 1, at: 0, kind: 'nudge' as const, words: '', after: true as const, detail: { about: 'a' } }
    const kept = { work: [work('a', 'one'), work('b', 'one'), work('c', 'two')], queue: [] } as unknown as Mirror
    expect(works.takeUp(kept, [nudge, report(2, 'clerk', 'one') as never]).map(({ id, inHand, nudged }) => [id, inHand, nudged]))
      .toEqual([['a', true, true], ['b', true, undefined], ['c', false, undefined]])
  })
})

describe('a piece of work', () => {
  it('comes to what the model says in the end, and to what all of it has cost', async () => {
    const llm = await model(use(['work']), answer('two offices'))
    const planner = lab.program().openSession(agentFor(llm, { customTools: [tool('work', () => 'measured')] }))
    const seen = follow(planner)
    const result = await planner.do('plan the move')
    expect(result).toEqual({ ok: true, output: 'two offices', tokens: cost(2) })
    expectTypeOf(result.structured).toEqualTypeOf<unknown>()
    // Whoever shows the session has heard of it by then.
    expect(seen.told()).toEqual(['answer two offices'])
    expect(await lines(planner)).toEqual(['said plan the move', 'tool work: measured', 'answer two offices'])
    expect((await planner.state()).doing).toBe('idle')
  })

  it('is not done before somebody has settled what was handed in for it, and the model has heard of that', async () => {
    const llm = await model(use(['send', { to: 'lin' }], ['send', { to: 'mo' }]), answer('I have asked'), answer('one is out'), answer('both are'))
    const { oma } = office()
    const { asks, sent } = post()
    const chat = oma.openSession('a', agentFor(llm, asks))
    const result = chat.do('write to both')
    const seen = watch(result)
    await until('it waits for both', async () => (await chat.state()).doing === 'waiting')
    const { items: [mo, lin] } = await oma.asks()
    await oma.approve(lin!.id)
    await until('the model has heard of one', () => llm.requests.length === 3)
    expect((await atRest(chat)).doing).toBe('waiting')
    expect(seen.settled).toBe(false)
    await oma.reject(mo!.id)
    expect(await result).toEqual({ ok: true, output: 'both are', tokens: cost(4) })
    expect(sent).toEqual(['lin'])
  })

  it('does not wait for what was handed in before it', async () => {
    const llm = await model(use(['send']), answer('I have asked'), answer('fine weather'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    await chat.say('write to lin')
    await atRest(chat)
    expect(await chat.do('how is the weather?')).toEqual({ ok: true, output: 'fine weather', tokens: cost(1) })
    expect((await chat.state()).doing).toBe('waiting')
  })

  it('waits along for what was handed in before, when it wants the very same thing', async () => {
    const llm = await model(use(['send']), answer('I have asked'), use(['send']), answer('still waiting'), answer('it is out'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    await chat.say('write to lin')
    await atRest(chat)
    const result = chat.do('write to lin, please')
    const seen = watch(result)
    await until('the model has answered', () => llm.requests.length === 4)
    await atRest(chat)
    expect(seen.settled).toBe(false)
    await oma.approve((await only(oma)).id)
    expect(await result).toMatchObject({ ok: true, output: 'it is out' })
  })

  it('comes to the answer after whatever somebody has said in the meantime', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (messages, n) => {
      if (n === 0) await passed
      return answer(`re: ${last(messages)}`)
    })
    const chat = lab.program().openSession('a', agentFor(llm))
    const result = chat.do('sort the contracts')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.say('begin with the third')
    open()
    expect(await result).toMatchObject({ ok: true, output: 're: sort the contracts + begin with the third' })
    expect(await lines(chat)).toEqual(['said sort the contracts', 'said begin with the third', 'answer re: sort the contracts + begin with the third'])
  })

  it('has a round of its own, after what is at hand and before what was handed in later', async () => {
    const llm = await echo()
    const chat = lab.program().openSession('a', agentFor(llm))
    await chat.say('hello')
    const results = await Promise.all([chat.do('one'), chat.do('two'), chat.do('three')])
    expect(results.map(({ output }) => output)).toEqual(['re: one', 're: two', 're: three'])
    expect(results.map(({ tokens }) => tokens)).toEqual([cost(2), cost(3), cost(4)])
    const history = await whole(chat)
    expect(history.map(line)).toEqual([
      'said hello', 'answer re: hello', 'said one', 'answer re: one', 'said two', 'answer re: two', 'said three', 'answer re: three',
    ])
    expect(history.filter((entry) => entry.kind === 'said' && entry.opens)).toHaveLength(4)
  })

  it('is done in the round in which the model hears of all that it has handed in, if that is still under way', async () => {
    const held = gate()
    const llm = await model(use(['send', { to: 'lin' }], ['work']), answer('it is out'))
    const { oma } = office()
    const { asks, sent } = post()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [...asks.customTools, tool('work', () => held.passed)],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const result = chat.do('write to lin')
    await oma.approve((await only(oma)).id)
    await until('it is out', async () => (await oma.asks()).items.length === 0)
    held.open()
    expect(await result).toEqual({ ok: true, output: 'it is out', tokens: cost(2) })
    expect(sent).toEqual(['lin'])
    expect((await chat.state()).doing).toBe('idle')
  })

  it.each(['another piece of work', 'something that somebody has said'])('hears of what was handed in for it once %s is done, and that hears nothing of it', async (what) => {
    const held = gate()
    const llm = await lab.model((messages) => {
      const words = last(messages)
      return words === 'write to lin' ? use(['send', { to: 'lin' }]) : words === 'add it up' ? use(['work']) : answer(`re: ${words.slice(0, 9)}`)
    })
    const { oma } = office()
    const { asks } = post()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [...asks.customTools, tool('work', () => held.passed)],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const letter = chat.do('write to lin')
    const ask = await only(oma)
    await until('it only waits for that', async () => (await chat.state()).doing === 'waiting')
    const sum = what === 'another piece of work' ? chat.do('add it up') : chat.say('add it up')
    await until('that is under way', async () => (await chat.state()).calls.length === 1)
    await oma.reject(ask.id)
    held.open()
    if (what === 'another piece of work') expect(await sum).toMatchObject({ ok: true, output: 're: [done]' })
    expect(await letter).toMatchObject({ ok: true, output: `re: Ask ${ask.id.slice(0, 5)}` })
    expect((await lines(chat)).slice(-4)).toEqual([
      'tool work: done', 'answer re: [done]', `report Ask ${ask.id}, "send" with {"to":"lin"}. A person rejected it. Nothing was done.`, `answer re: Ask ${ask.id.slice(0, 5)}`,
    ])
  })

  it('does not hold up the next one while it only waits for somebody', async () => {
    const llm = await lab.model((messages) => {
      const words = last(messages)
      return words === 'write to lin' ? use(['send']) : answer(`re: ${words.slice(0, 9)}`)
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const first = chat.do('write to lin')
    const seen = watch(first)
    const ask = await only(oma)
    expect(await chat.do('add it up')).toMatchObject({ ok: true, output: 're: add it up' })
    expect(seen.settled).toBe(false)
    await oma.approve(ask.id)
    expect(await first).toMatchObject({ ok: true, output: `re: Ask ${ask.id.slice(0, 5)}` })
  })

  it('sets a session going that was stopped, or had failed, and begins a round there', async () => {
    const llm = await model({ status: 401 }, answer('better'), answer('on it'))
    const chat = lab.program().openSession('a', agentFor(llm))
    await chat.say('hello')
    expect((await atRest(chat)).doing).toBe('failed')
    expect(await chat.do('try this')).toMatchObject({ ok: true, output: 'better' })
    await chat.stop()
    expect(await chat.do('and this')).toMatchObject({ ok: true, output: 'on it' })
    expect((await chat.state()).doing).toBe('idle')
    expect((await whole(chat)).filter((entry) => entry.kind === 'said' && entry.opens).map(line)).toEqual(['said hello', 'said try this', 'said and this'])
  })

  it.each(['withdrawn', 'stopped while it was being done'])('is finished all the same when what it waits for is %s, which does not wake a model', async (how) => {
    const { passed, open } = gate()
    const llm = await model(use(['send']), answer('I have asked'), answer('then not'))
    const { oma } = office()
    const send = tool('send', async (_input, { abortSignal }) => {
      open()
      await until('it is told to stop', () => abortSignal!.aborted)
      throw new Error('half of it')
    })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: () => ({ action: 'suspend' }) }))
    const result = chat.do('write to lin')
    const ask = await only(oma)
    await atRest(chat)
    if (how !== 'withdrawn') {
      await oma.approve(ask.id)
      await passed
    }
    await oma.cancel(ask.id)
    expect(await result).toEqual({ ok: true, output: 'then not', tokens: cost(3) })
    expect(asked(llm).at(-1)).toContain(how === 'withdrawn' ? 'It was withdrawn. Nothing was done.' : 'It was stopped while it was being done')
    expect(asked(llm).at(-1)).toContain('Nothing that you were waiting for is open any more.')
    const nudge = (await whole(chat)).find(({ kind }) => kind === 'nudge')
    expect(nudge).toMatchObject({ opens: true })
    expect((await atRest(chat)).doing).toBe('idle')
  })

  it('waits for what was handed in for it, and not for what others have', async () => {
    const llm = await model(use(['send', { to: 'lin' }]), answer('lin is asked'), use(['send', { to: 'mo' }]), answer('mo is asked'), answer('lin has it'), answer('mo has it'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const first = chat.do('write to lin')
    await until('lin is asked', async () => (await lines(chat)).includes('answer lin is asked'))
    const second = chat.do('write to mo')
    const seen = watch(second)
    await until('mo is asked', async () => (await lines(chat)).includes('answer mo is asked'))
    const { items } = await oma.asks()
    await oma.approve(items.find(({ plan }) => plan['to'] === 'lin')!.id)
    expect(await first).toMatchObject({ ok: true, output: 'lin has it' })
    expect(seen.settled).toBe(false)
    await oma.approve(items.find(({ plan }) => plan['to'] === 'mo')!.id)
    expect(await second).toMatchObject({ ok: true, output: 'mo has it' })
  })

  it('hears what came of its own by itself, when something was settled for two at once', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (messages) => {
      const words = last(messages)
      if (words.startsWith('write to')) return use(['send', { to: words.slice('write to '.length) }])
      if (words === 'sort the post') await passed
      return answer(words.includes('"to":"lin"') ? 'lin has it' : words.includes('"to":"mo"') ? 'mo has it' : 'well')
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const results = [chat.do('write to lin'), chat.do('write to mo')]
    await until('both are asked', async () => (await oma.asks()).items.length === 2)
    await atRest(chat)
    const third = chat.do('sort the post')
    await until('it is at something else', () => asked(llm).includes('user: sort the post'))
    await Promise.all((await oma.asks()).items.map(({ id }) => oma.approve(id)))
    await until('both are out', async () => (await oma.asks()).items.length === 0)
    open()
    expect((await Promise.all([...results, third])).map(({ output }) => output)).toEqual(['lin has it', 'mo has it', 'well'])
  })

  it('is told together with what somebody has said right after it, which may be about it', async () => {
    const llm = await echo()
    const chat = lab.program().openSession('a', agentFor(llm))
    await chat.say('hello')
    await atRest(chat)
    // Neither of them can begin before that is over.
    const [, result] = await Promise.all([chat.startOver(), chat.do('write to lin'), chat.say('be quick')])
    expect(result.output).toMatch(/^re: write to lin.*be quick$/s)
  })

  it.each<readonly [string, (chat: Session) => readonly Promise<unknown>[]]>([
    ['stopped and started over', (chat) => [chat.stop(), chat.startOver()]],
    ['started over and stopped', (chat) => [chat.startOver(), chat.stop()]],
  ])('is done, like words are answered, when the session was %s right before, and nobody has waited for that', async (_how, both) => {
    // It takes a moment to come to rest.
    const work = tool('work', async (_input, { abortSignal }) => {
      await until('it is told to stop', () => abortSignal!.aborted)
      await sleep(20)
      throw new Error('half of it')
    })
    const llm = await lab.model((messages) => last(messages) === 'begin' ? use(['work']) : answer(`re: ${last(messages)}`))
    const oma = lab.program()
    for (const hand of ['do', 'say'] as const) {
      const chat = oma.openSession(hand, agentFor(llm, { customTools: [work] }))
      await chat.say('begin')
      await until('the tool is at work', async () => (await chat.state()).calls.length === 1)
      const before = both(chat)
      if (hand === 'do') expect(await chat.do('something new')).toMatchObject({ ok: true, output: 're: something new' })
      else await chat.say('something new')
      await Promise.all(before)
      expect((await atRest(chat)).doing).toBe('idle')
      expect((await lines(chat)).slice(-3)).toEqual(['fresh', 'said something new', 'answer re: something new'])
    }
  })

  it('has the model finish one after the other when nothing is left that they wait for, and says which', async () => {
    const llm = await model(
      use(['send', { to: 'lin' }]), answer('lin is asked'), use(['send', { to: 'mo' }]), answer('mo is asked'), answer('not to lin'), answer('not to mo'),
    )
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const results = [chat.do('write to lin'), chat.do('write to mo')]
    await until('both are asked', async () => (await lines(chat)).includes('answer mo is asked'))
    await Promise.all((await oma.asks()).items.map(({ id }) => oma.cancel(id)))
    expect((await Promise.all(results)).map(({ output }) => output)).toEqual(['not to lin', 'not to mo'])
    expect((await lines(chat)).filter((text) => text.startsWith('nudge'))).toEqual([
      'nudge Nothing that you were waiting for is open any more. Finish this now, with what you have: "write to lin"',
      'nudge Nothing that you were waiting for is open any more. Finish this now, with what you have: "write to mo"',
    ])
    // And each hears what became of its own.
    expect(asked(llm).slice(4).map((words) => words.match(/"to":"\w+"/g))).toEqual([['"to":"lin"'], ['"to":"mo"']])
  })

  it('has the model finish each of them once when they have waited for the very same', async () => {
    const llm = await lab.model((messages) => last(messages).startsWith('write') ? use(['send', { to: 'lin' }]) : answer('well'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const results = [chat.do('write to lin'), chat.do('write to lin, please')]
    await until('both wait for it', async () => (await lines(chat)).filter((text) => text === 'answer well').length === 2)
    await oma.cancel((await only(oma)).id)
    expect(await Promise.all(results)).toMatchObject([{ ok: true }, { ok: true }])
    await sleep(20)
    expect(asked(llm).map((words) => [words.includes('It was withdrawn'), words.includes('Nothing that you were waiting for')])).toEqual([
      ...Array.from({ length: 4 }, () => [false, false]), [true, true], [false, true],
    ])
  })

  it('can hand in something more instead, and is not done while it speaks of that either when that is withdrawn as well', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 3) await passed
      return [use(['send', { to: 'lin' }]), answer('I have asked'), use(['send', { to: 'mo' }]), answer('I have asked about mo instead'), answer('nobody is told')][n] ?? answer('ok')
    })
    const { oma } = office()
    const result = oma.openSession('a', agentFor(llm, post().asks)).do('write to somebody')
    await oma.cancel((await only(oma)).id)
    await until('the model speaks of the next one', () => llm.requests.length === 4)
    await oma.cancel((await only(oma)).id)
    open()
    expect(await result).toMatchObject({ ok: true, output: 'nobody is told' })
  })

  it('has the model hear of what was withdrawn with the next words, whatever they are about, as long as it still waits for something else', async () => {
    const llm = await model(use(['send', { to: 'lin' }], ['send', { to: 'mo' }]), answer('I have asked'), answer('hello to you'), answer('mo has it'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const result = chat.do('write to both')
    await until('somebody is asked about both', async () => (await oma.asks()).items.length === 2)
    await atRest(chat)
    const { items } = await oma.asks()
    await oma.cancel(items.find(({ plan }) => plan['to'] === 'lin')!.id)
    await chat.say('hello')
    await atRest(chat)
    expect(asked(llm)[2]).toMatch(/It was withdrawn\. Nothing was done\. \+ hello$|^user: hello \+ .*It was withdrawn\. Nothing was done\.$/s)
    await oma.approve(items.find(({ plan }) => plan['to'] === 'mo')!.id)
    expect(await result).toMatchObject({ ok: true, output: 'mo has it' })
  })

  it('hears of that at once when it is at hand, whoever else waits for the same and hears of it later', async () => {
    const { passed, open } = gate()
    let atWork = false
    const llm = await model(
      use(['send', { to: 'lin' }]), answer('I have asked'), use(['send', { to: 'lin' }]), use(['work']), answer('the second is not to lin'), answer('the first is not to lin'),
    )
    const { oma } = office()
    const { send } = post()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [send, tool('work', async () => { atWork = true; await passed; return 'worked' })],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const first = chat.do('write to lin')
    const ask = await only(oma)
    await atRest(chat)
    const second = chat.do('write to lin, please')
    await until('the tool is at work', () => atWork)
    await oma.cancel(ask.id)
    open()
    expect(await Promise.all([first, second])).toMatchObject([{ output: 'the first is not to lin' }, { output: 'the second is not to lin' }])
    expect(asked(llm)[4]).toMatch(/^user: \[worked\] \+ Ask .*It was withdrawn\./)
    expect(llm.requests).toHaveLength(6)
  })

  it('is only to be finished then, and does not wait for what was handed in later', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (messages) => {
      const words = last(messages)
      if (words === 'write to lin') return use(['send', { to: 'lin' }])
      if (words === 'two') await passed
      return answer(words.includes('withdrawn') ? 'not to lin' : `re: ${words}`)
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const first = chat.do('write to lin')
    const ask = await only(oma)
    await atRest(chat)
    const others = [chat.do('two'), chat.do('three')]
    await until('it is at the second', async () => (await chat.state()).doing === 'working' && llm.requests.length === 3)
    await oma.cancel(ask.id)
    open()
    expect(await first).toMatchObject({ ok: true, output: 'not to lin' })
    expect(await Promise.all(others)).toMatchObject([{ output: 're: two' }, { output: 're: three' }])
    expect((await lines(chat)).filter((text) => text.startsWith('answer')).slice(1)).toEqual(['answer re: two', 'answer not to lin', 'answer re: three'])
  })

  it('is not done with an answer that was under way when somebody withdrew what was handed in for it', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 1) await passed
      return [use(['send', { to: 'lin' }]), answer('I wait for a yes'), answer('lin has not been told')][n] ?? answer('ok')
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const result = chat.do('write to lin')
    const ask = await only(oma)
    await until('the model is asked', () => llm.requests.length === 2)
    // Something new does not begin before that is finished.
    const next = chat.do('two')
    await oma.cancel(ask.id)
    open()
    expect(await result).toMatchObject({ ok: true, output: 'lin has not been told' })
    expect(asked(llm)[2]).toMatch(/It was withdrawn\. Nothing was done\..*Nothing that you were waiting for is open any more\./s)
    expect(await next).toMatchObject({ ok: true, output: 'ok' })
  })

  it('is not done with such an answer either when that was about something else it had waited for', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 2) await passed
      return [use(['send', { to: 'lin' }], ['send', { to: 'mo' }]), answer('I wait for both'), answer('lin has it, and I wait for mo'), answer('mo is not told')][n] ?? answer('ok')
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const result = chat.do('write to both')
    await until('somebody is asked about both', async () => (await oma.asks()).items.length === 2)
    await atRest(chat)
    const { items } = await oma.asks()
    const of = (to: string): string => items.find(({ plan }) => plan['to'] === to)!.id
    await oma.approve(of('lin'))
    await until('the model hears of that', () => llm.requests.length === 3)
    await oma.cancel(of('mo'))
    open()
    expect(await result).toMatchObject({ ok: true, output: 'mo is not told' })
  })

  it('leaves a model alone that nobody waits for', async () => {
    const llm = await model(use(['send']), answer('I have asked'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    await chat.say('write to lin')
    await atRest(chat)
    await oma.cancel((await only(oma)).id)
    await sleep(20)
    expect((await chat.state()).doing).toBe('idle')
    expect(llm.requests).toHaveLength(2)
  })

  it('keeps a session without a name for as long as somebody waits, and no longer', async () => {
    const llm = await model(use(['send']), answer('I have asked'), answer('it is out'))
    const { oma } = office()
    const handedIn = (): { readonly chat: WeakRef<Session>; readonly result: Promise<Result> } => {
      const chat = oma.openSession(agentFor(llm, post().asks))
      return { chat: new WeakRef(chat), result: chat.do('write to lin') }
    }
    const { chat, result } = handedIn()
    const ask = await only(oma)
    await oma.approve(ask.id)
    expect(await result).toMatchObject({ ok: true, output: 'it is out' })
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    await until('it is out of memory', () => { collect(); return chat.deref() === undefined })
  })
})

// ---------------------------------------------------------------------------

describe('work that is not done', () => {
  it('says so when somebody stops the session, once that has come to rest', async () => {
    const llm = await model(use(['work']))
    let over = false
    const work = tool('work', async (_input, { abortSignal }) => {
      await until('it is told to stop', () => abortSignal!.aborted)
      await sleep(30)
      over = true
      throw new Error('stopped')
    })
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [work] }))
    const result = chat.do('work')
    await until('the tool runs', async () => (await chat.state()).calls.length === 1)
    await chat.stop()
    expect(await result).toMatchObject({ ok: false, output: '', tokens: cost(1), error: { code: 'SESSION_STOPPED' } })
    expect(over).toBe(true)
  })

  it.each(['stopped', 'failed'])('says so to everybody who waits when it has %s, and takes words back that the model has not seen', async (how) => {
    const llm = await lab.model((messages, n) => n === 0 ? 'silence' : answer(`re: ${last(messages)}`))
    const chat = lab.program({ idleTimeoutMs: how === 'failed' ? 100 : 10_000, retryDelaysMs: [] }).openSession('a', agentFor(llm))
    const first = chat.do('one')
    await until('the model is asked', () => llm.requests.length === 1)
    const waiting = [first, chat.do('two', { id: 'w-2' }), chat.do('three')]
    await until('they are handed in', async () => (await chat.state()).unread.length === 2)
    // They go back to whoever handed them in, and not to whoever stopped it.
    if (how === 'stopped') expect(await chat.stop()).toEqual([])
    const codes = (await Promise.all(waiting)).map(code)
    expect(codes).toEqual(how === 'stopped' ? Array(3).fill('SESSION_STOPPED') : Array(3).fill('LLM_IDLE_TIMEOUT'))
    expect((await chat.state()).unread).toEqual([])
    // So it can be handed in again, and only what the model knows of goes on.
    await chat.goOn()
    await atRest(chat)
    expect(await chat.do('two', { id: 'w-2' })).toMatchObject({ ok: true, output: 're: two' })
    expect(await lines(chat)).toEqual([
      'said one', ...(how === 'stopped' ? ['stopped'] : []), 'answer re: one', 'said two', 'answer re: two',
    ])
  })

  it.each<readonly [string, unknown, (chat: Session) => unknown, Partial<SessionAgent>, readonly Answer[], string]>([
    ['it is started over', 'SESSION_STARTED_OVER', (chat) => chat.startOver(), {}, ['silence'], ''],
    ['the key is wrong', undefined, () => {}, {}, [{ status: 401 }], ''],
    ['the agent may ask no more', 'SESSION_MAX_TURNS', () => {}, { maxTurns: 1, customTools: [tool('work', () => 'done')] }, [use(['work'])], ''],
  ])('says why when %s', async (_when, wanted, act, more, answers, output) => {
    const llm = await model(...answers)
    const chat = lab.program().openSession('a', agentFor(llm, more))
    const result = chat.do('work')
    await until('the model is asked', () => llm.requests.length === 1)
    await act(chat)
    expect(await result).toMatchObject({ ok: false, output, error: expect.any(Error) })
    expect(code(await result)).toBe(wanted)
  })

  it.each(['stopped', 'not wanted any more'])('has cost what the call has that was cut off, too, when it is %s', async (how) => {
    const agent: SessionAgent = {
      name: 'helper', model: 'scripted-1',
      adapter: scripted(async function* () {
        yield 'half of an answer'
        await new Promise(() => {})
      }),
    }
    const chat = lab.program().openSession('a', agent)
    const unwanted = new AbortController()
    const result = chat.do('work', { abortSignal: unwanted.signal })
    await until('half of it is there', async () => (await chat.state()).text !== undefined)
    if (how === 'stopped') await chat.stop()
    else unwanted.abort()
    const { ok, tokens } = await result
    expect([ok, tokens]).toEqual([false, (await chat.state()).spentInAll])
    expect(tokens.output_tokens).toBeGreaterThan(0)
  })

  it('says why when the budget is used up, and goes on when that is raised', async () => {
    const llm = await model(use(['work']), answer('there'))
    const agent = agentFor(llm, { customTools: [tool('work', () => 'done')] })
    const oma = lab.program()
    const chat = oma.openSession('a', agent, { maxTokenBudget: 600 })
    expect(await chat.do('work', { id: 'w' })).toMatchObject({ ok: false, tokens: cost(1), error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    oma.openSession('a', agent, { maxTokenBudget: 6_000 })
    expect(await chat.do('work', { id: 'w' })).toMatchObject({ ok: true, output: 'there', tokens: cost(2) })
    expect(asked(llm)).toEqual(['user: work', 'user: [done]'])
  })

  it('says what the program had against it', async () => {
    const llm = await model(answer('half of it'), answer('stuck at the third'))
    const chat = lab.program().openSession('a', agentFor(llm), {
      onTurn: ({ text }) => text === 'half of it' ? { say: 'Say where you are stuck.', last: true } : undefined,
    })
    const result = await chat.do('work', { id: 'w' })
    expect(result).toMatchObject({ ok: false, output: 'stuck at the third', tokens: cost(2), error: { code: 'SESSION_HALTED' } })
    // That round is over, and the session has nothing against another one.
    expect((await chat.state()).doing).toBe('idle')

    const other = lab.program({}, { store: undefined }).openSession('b', agentFor(await model(answer('hm'))), { onTurn: () => ({ stop: 'going in circles' }) })
    const halted = await other.do('work')
    expect(halted).toMatchObject({ ok: false, output: '', error: { code: 'SESSION_HALTED', message: 'going in circles' } })
    expect((await other.state()).doing).toBe('failed')
  })

  it('has come to an end with its last answer, whatever it still waits for', async () => {
    const llm = await model(use(['send']), answer('I have asked'), answer('stuck at the letter'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks), {
      onTurn: ({ text }) => text === 'I have asked' ? { say: 'Say where you are stuck.', last: true } : undefined,
    })
    expect(await chat.do('write', { id: 'w' })).toMatchObject({ ok: false, output: 'stuck at the letter', error: { code: 'SESSION_HALTED' } })
    expect((await oma.asks()).items).toHaveLength(1)
    expect((await chat.state()).doing).toBe('waiting')
  })

  it('says so when nothing can be stored any more, or could not be from the start', async () => {
    let full = false
    const store = new class extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        if (full) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
        return super.commit(...args)
      }
    }()
    const llm = await model('silence')
    const chat = lab.program({}, { store }).openSession('a', agentFor(llm))
    const result = chat.do('work')
    await until('the model is asked', () => llm.requests.length === 1)
    full = true
    await chat.note('n').catch(() => {})
    expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_STORE_FULL' } })
    expect(await chat.do('more')).toMatchObject({ ok: false, output: '', tokens: cost(0), error: { code: 'SESSION_STORE_FULL' } })
    full = false
  })

  it.each([
    ['gone on with', 'w'], ['closed and opened again', 'w'], ['handed in again', 'w'], ['gone on with', undefined], ['closed and opened again', undefined],
  ] as const)('says words once that were given up for want of room, when that is over and the session is %s, and they had the id %s', async (how, id) => {
    let full = false
    const store = new class extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        if (full) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
        return super.commit(...args)
      }
      override async close(): Promise<void> {}
    }()
    const llm = await lab.model((messages, n) => n === 0 ? 'silence' : answer(`re: ${last(messages)}`))
    const agent = agentFor(llm)
    const first = lab.program({}, { store })
    let chat = first.openSession('a', agent)
    const results = [chat.do('one'), chat.do('two', { id })]
    await until('the model is asked', () => llm.requests.length === 1)
    await until('the other one waits', async () => (await chat.state()).unread.length === 1)
    full = true
    await chat.note('n').catch(() => {})
    expect((await Promise.all(results)).map(code)).toEqual(['SESSION_STORE_FULL', 'SESSION_STORE_FULL'])
    full = false
    if (how === 'gone on with') await chat.goOn()
    if (how === 'closed and opened again') {
      await first.close()
      chat = lab.program({}, { store }).openSession('a', agent)
    }
    await sleep(20)
    await atRest(chat)
    // Whoever was told that it is not done hands it in again.
    expect(await chat.do('two', { id })).toMatchObject({ ok: true, output: expect.stringMatching(/two$/) as string })
    expect((await lines(chat)).filter((text) => text === 'said two')).toHaveLength(1)
  })

  it('is not taken for done when the session is stopped without its agent, because nobody knows whether it is what was asked for', async () => {
    const store = new class extends MemorySessionStore { override async close(): Promise<void> {} }()
    const llm = await model(answer('first'), answer('again'))
    const first = lab.program({ stopWaitMs: 10 }, { store })
    // The program has not said whether that is the end of it.
    first.openSession('a', agentFor(llm), { onTurn: () => new Promise(() => {}) }).do('plan it', { id: 'p' }).catch(() => {})
    await until('it has answered', async () => (await store.load('a'))?.loop?.state.answer !== undefined)
    await first.close()
    const second = lab.program({}, { store })
    await second.openSession('a', () => { throw new Error('there is none any more') }).stop()
    await second.close()
    const result = await lab.program({}, { store }).openSession('a', agentFor(llm)).do('plan it', { id: 'p' })
    expect([result.ok, result.output, result.doneBefore]).toEqual([true, 'again', undefined])
  })

  it('is no result at all when the session is closed, or the words are wrong', async () => {
    const llm = await model('silence')
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm))
    await expect(chat.do('  ')).rejects.toThrow(InvalidMessageError)
    await expect(chat.do('work', { data: new Date() })).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
    const waiting = [chat.do('one'), chat.do('two')]
    const closed = Promise.all(waiting.map((result) => expect(result).rejects.toMatchObject({ code: 'SESSION_CLOSED' })))
    await until('the model is asked', () => llm.requests.length === 1)
    await oma.close()
    await closed
    await expect(chat.do('three')).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
  })
})

// ---------------------------------------------------------------------------

it('is only the fault of the store when the store has failed, and not when it was given something that it cannot hold', () => {
  const codes = ['SESSION_STORE_FULL', 'SESSION_STORE_IO', 'SESSION_STORE_INVALID'] as const
  expect(codes.map((one) => cannotStore(new SessionStoreError(one, 'no')))).toEqual([true, true, false])
  expect(cannotStore(new Error('no'))).toBe(false)
})

describe('the same id', () => {
  it('has what came of it, and is not done again, also by another program', async () => {
    const llm = await model(answer('sorted'))
    const before = Date.now()
    const first = lab.program()
    const chat = first.openSession('a', agentFor(llm))
    const done = await chat.do('sort them', { id: 'w-1', data: { from: 'ui' } })
    expect(done).toEqual({ ok: true, output: 'sorted', tokens: cost(1) })
    await chat.say('thanks')
    await atRest(chat)

    const again = { ...done, doneBefore: expect.any(Number) }
    // By then it is a fact, whatever the words are now.
    expect(await chat.do('sort them, please', { id: 'w-1' })).toEqual(again)
    await first.close()
    const other = lab.program().openSession('a', agentFor(llm))
    const later = await other.do('sort them', { id: 'w-1' })
    expect(later).toEqual(again)
    expect(later.doneBefore).toBeGreaterThanOrEqual(before)
    expect(later.doneBefore).toBeLessThanOrEqual(Date.now())
    expect(llm.requests).toHaveLength(2)
    expect(await lines(other)).toEqual(['said sort them', 'answer sorted', 'said thanks', 'answer ok'])
    expect((await whole(other))[0]).toMatchObject({ key: 'w-1', data: { from: 'ui' } })
  })

  it('waits along while it is under way, and the words count once', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (messages) => {
      await passed
      return answer(`re: ${last(messages)}`)
    })
    const chat = lab.program().openSession('a', agentFor(llm))
    const results = [chat.do('one', { id: 'w' }), chat.do('one', { id: 'w' })]
    await until('the model is asked', () => llm.requests.length === 1)
    results.push(chat.do('one', { id: 'w' }))
    await sleep(10)
    open()
    expect(await Promise.all(results)).toEqual(Array(3).fill({ ok: true, output: 're: one', tokens: cost(1) }))
    expect(await lines(chat)).toEqual(['said one', 'answer re: one'])
  })

  it('goes on where it was when it was not done, and says what all of it has cost', async () => {
    const llm = await model(use(['work']), { status: 401 }, answer('there'))
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }))
    expect(await chat.do('work', { id: 'w' })).toMatchObject({ ok: false, tokens: cost(1) })
    expect(await chat.do('work', { id: 'w' })).toEqual({ ok: true, output: 'there', tokens: cost(2) })
    expect(asked(llm)).toEqual(['user: work', 'user: [done]', 'user: [done]'])
  })

  it('has the result when the session went on by itself, after a stop or in another program', async () => {
    const llm = await lab.model((messages, n) => n === 0 || n === 2 ? 'silence' : answer(`re: ${last(messages)}`))
    const first = lab.program()
    const chat = first.openSession('a', agentFor(llm))
    const stopped = chat.do('one', { id: 'w-1' })
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.stop()
    expect(await stopped).toMatchObject({ ok: false })
    await chat.goOn()
    await atRest(chat)
    expect(await chat.do('one', { id: 'w-1' })).toMatchObject({ ok: true, output: 're: one', doneBefore: expect.any(Number) })

    const closed = expect(chat.do('two', { id: 'w-2' })).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    await until('the model is asked', () => llm.requests.length === 3)
    await first.close()
    await closed
    const other = lab.program().openSession('a', agentFor(llm))
    await atRest(other)
    expect(await other.do('two', { id: 'w-2' })).toMatchObject({ ok: true, output: 're: two', doneBefore: expect.any(Number) })
    expect(llm.requests).toHaveLength(4)
  })

  it('still waits for what was handed in when another program goes on with it', async () => {
    const llm = await model(use(['send']), answer('I have asked'), answer('it is out'))
    const { sent, asks } = post()
    const first = office().oma
    const before = first.openSession('a', agentFor(llm, asks))
    void before.do('write to lin', { id: 'w' }).catch(() => {})
    await until('it waits', async () => (await before.state()).doing === 'waiting')
    await first.close()

    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, asks))
    const result = chat.do('write to lin', { id: 'w' })
    const seen = watch(result)
    await atRest(chat)
    await sleep(10)
    expect(seen.settled).toBe(false)
    await oma.approve((await only(oma)).id)
    expect(await result).toEqual({ ok: true, output: 'it is out', tokens: cost(3) })
    expect(sent).toHaveLength(1)
  })

  it('makes a model answer that another program has left waiting for nothing', async () => {
    const llm = await model(use(['send']), answer('I have asked'), answer('then not'))
    const first = office().oma
    const { asks } = post()
    const chat = first.openSession('a', agentFor(llm, asks))
    void chat.do('write to lin', { id: 'w' }).catch(() => {})
    const ask = await only(first)
    await atRest(chat)
    // Withdrawn while nothing may wake the model, and nobody gets to hear of it.
    await chat.stop()
    await first.cancel(ask.id)
    await first.close()
    const other = office().oma.openSession('a', agentFor(llm, asks))
    expect(await other.do('write to lin', { id: 'w' })).toMatchObject({ ok: true, output: 'then not' })
  })

  it('says the words again once it was given up, because somebody said something else or started over', async () => {
    const llm = await lab.model((messages, n) => n === 0 ? { status: 401 } : answer(`re: ${last(messages)}`))
    const chat = lab.program().openSession('a', agentFor(llm))
    expect(await chat.do('one', { id: 'w' })).toMatchObject({ ok: false })
    await chat.say('how is the weather?')
    await atRest(chat)
    // Otherwise it would have come to the weather.
    expect(await chat.do('one', { id: 'w' })).toEqual({ ok: true, output: 're: one', tokens: cost(1) })
    expect(await lines(chat)).toEqual([
      'said one', 'said how is the weather?', 'answer re: one + how is the weather?', 'said one', 'answer re: one',
    ])
  })

  it('says the words again as well when it only waited, so that it does not come to the answer to something else', async () => {
    const llm = await model(use(['send']), answer('I have asked'), answer('it rains'), answer('lin has it'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const first = chat.do('write to lin', { id: 'letter' })
    const ask = await only(oma)
    await atRest(chat)
    await chat.stop()
    expect(code(await first)).toBe('SESSION_STOPPED')
    await oma.approve(ask.id)
    await until('it is sent', async () => (await oma.asks()).items.length === 0)
    expect(await chat.do('how is the weather?')).toMatchObject({ output: 'it rains' })
    expect(asked(llm)[2]).toContain('A person agreed, and it was done.')
    const again = await chat.do('write to lin', { id: 'letter' })
    expect(again).toMatchObject({ ok: true, output: 'lin has it' })
    expect(again).not.toHaveProperty('doneBefore')
    expect((await lines(chat)).filter((text) => text === 'said write to lin')).toHaveLength(2)
  })

  it('begins anew after the session was started over', async () => {
    const llm = await lab.model((messages, n) => n === 0 ? 'silence' : answer(`re: ${last(messages)}`))
    const chat = lab.program().openSession('a', agentFor(llm))
    const waiting = [chat.do('one', { id: 'w-1' }), chat.do('two', { id: 'w-2' })]
    await until('the model is asked', () => llm.requests.length === 1)
    await until('the other one waits', async () => (await chat.state()).unread.length === 1)
    await chat.startOver()
    expect((await Promise.all(waiting)).map(code)).toEqual(['SESSION_STARTED_OVER', 'SESSION_STARTED_OVER'])
    await atRest(chat)
    expect(llm.requests).toHaveLength(1)
    expect(await chat.do('one', { id: 'w-1' })).toMatchObject({ ok: true, output: 're: one' })
    expect(await chat.do('two', { id: 'w-2' })).toMatchObject({ ok: true, output: 're: two' })
  })

  it('cannot be one that other words have', async () => {
    const llm = await model()
    const chat = lab.program().openSession('a', agentFor(llm))
    await chat.say('hello', { id: 'm-1' })
    await atRest(chat)
    await chat.note('by the way', { id: 'm-2' })
    await expect(chat.do('hello', { id: 'm-1' })).rejects.toMatchObject({ code: 'SESSION_ID_TAKEN' })
    await expect(chat.do('hello', { id: 'm-2' })).rejects.toMatchObject({ code: 'SESSION_ID_TAKEN' })
    // The other way round it is the same words, and counts once.
    await chat.do('work', { id: 'w' })
    await chat.say('work', { id: 'w' })
    await atRest(chat)
    expect(await lines(chat)).toEqual(['said hello', 'answer ok', 'note by the way', 'said work', 'answer ok'])
  })
})

// ---------------------------------------------------------------------------

describe('a program that is started over and over, because it takes itself down', () => {
  /** Starts one after the other, each of which does this with the session, and ends in the middle of an answer. */
  async function* programs(begins: (chat: Session, life: number) => Promise<unknown>) {
    const world = new World()
    const asked: string[] = []
    const agent: SessionAgent = {
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        asked.push(messages.map(({ content }) => content.map((block) => block.type === 'text' ? block.text : '').join()).at(-1)!)
        yield 'the program ends here'
        await new Promise(() => {})
      }),
    }
    for (let life = 1; ; life++) {
      const program = new Program(world, 'killed')
      await program.start()
      const chat = new OpenMultiAgent({ store: program }).openSession('a', agent)
      const begun = begins(chat, life)
      begun.catch(() => {})
      await until('it has come as far as it gets', async () => ['failed', undefined].includes((await chat.state()).doing) || (await chat.state()).text !== undefined)
      yield { life, chat, begun, asked }
      program.kill()
    }
  }

  it.each<[string, (chat: Session) => Promise<unknown>]>([
    ['hands in the same piece of work', (chat) => chat.do('the hard one', { id: 'h-1' })],
    ['says the same words', (chat) => chat.say('the hard one', { id: 'h-1' })],
  ])('does not get the model asked for ever when it %s', async (what, begins) => {
    for await (const { life, chat, begun, asked } of programs(begins)) {
      expect(asked.length, `program ${life}`).toBe(Math.min(life, 5))
      if (life <= 5) continue
      // It says so at once, each time, and how to go on.
      const error = { code: 'SESSION_KEEPS_CRASHING', message: expect.stringMatching(/until somebody calls goOn\(\), or says something new/) }
      expect(await chat.state()).toMatchObject({ doing: 'failed', error })
      const result = await begun
      if (what.startsWith('hands')) expect(result).toMatchObject({ ok: false, output: '', error })
      if (life === 8) break
    }
  })

  it('goes on when somebody says so, or says something new', async () => {
    for await (const { life, chat, asked } of programs((chat) => chat.do('the hard one', { id: 'h-1' }))) {
      if (life < 6) continue
      if (life === 6) await chat.goOn()
      if (life === 7) expect(asked).toHaveLength(7)
      if (life < 11) continue
      expect(asked).toHaveLength(10)
      void chat.do('an easy one').catch(() => {})
      await until('it is asked that', () => asked.length === 11)
      expect(asked.at(-1)).toContain('an easy one')
      break
    }
  })
})

// ---------------------------------------------------------------------------

describe('work that nobody wants any more', () => {
  it('only has its part taken back while it waits, and nobody is told that the session was stopped', async () => {
    const llm = await model(use(['send', { to: 'lin' }]), answer('I have asked'), use(['send', { to: 'mo' }]), answer('I have asked'), answer('mo has it'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const unwanted = new AbortController()
    const first = chat.do('write to lin', { abortSignal: unwanted.signal })
    await only(oma)
    await atRest(chat)
    const second = chat.do('write to mo')
    await until('somebody is asked about both', async () => (await oma.asks()).items.length === 2)
    await atRest(chat)
    unwanted.abort(new Error('no more'))
    expect(await first).toMatchObject({ ok: false, error: { message: 'no more' } })
    expect((await chat.state()).doing).toBe('waiting')
    expect(await lines(chat)).not.toContain('stopped')
    await oma.approve((await only(oma)).id)
    expect(await second).toMatchObject({ ok: true, output: 'mo has it' })
  })

  it('stops the session, and withdraws what was handed in for it, but what somebody agreed to is done', async () => {
    const [lin, ann] = [gate(), gate()]
    const llm = await model(
      use(['send', { to: 'early' }]), answer('I have asked'), use(['send', { to: 'lin' }], ['send', { to: 'mo' }], ['send', { to: 'ann' }]), answer('I have asked'),
    )
    const sent: unknown[] = []
    const send = tool('send', async ({ to }) => {
      await (to === 'lin' ? lin : ann).passed
      sent.push(to)
      return 'sent'
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: () => ({ action: 'suspend' }) }))
    await chat.say('one early on')
    await atRest(chat)
    const unwanted = new AbortController()
    const result = chat.do('write to both', { abortSignal: unwanted.signal })
    await until('it waits for all of them', async () => (await oma.asks()).items.length === 4)
    await atRest(chat)
    for (const { id, plan } of (await oma.asks()).items) if (plan['to'] === 'lin' || plan['to'] === 'ann') await oma.approve(id)
    const why = new Error('we have another office')
    unwanted.abort(why)
    const waiting = watch(result)
    await until('it is stopped', async () => (await oma.asks()).items.length === 3 && (await chat.state()).doing === 'stopped')
    lin.open()
    await until('lin has it', () => sent.length === 1)
    await sleep(20)
    // Whoever has given it up can be sure that nothing of it happens any more once they are told.
    expect(waiting.settled).toBe(false)
    ann.open()
    const { error, ...rest } = await result
    expect(rest).toEqual({ ok: false, output: '', tokens: cost(2) })
    expect(error).toBe(why)
    expect(sent).toEqual(['lin', 'ann'])
    expect((await oma.asks({ all: true })).items.map(({ plan, state, answers }) => [plan['to'], state, answers.map(({ kind }) => kind)]))
      .toEqual([['ann', 'done', ['approved']], ['mo', 'cancelled', ['cancelled']], ['lin', 'done', ['approved']], ['early', 'waiting', []]])
    expect((await chat.state()).doing).toBe('stopped')
    expect(llm.requests).toHaveLength(4)
  })

  it('only has its words taken back when the model has not seen them', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (messages, n) => {
      if (n === 0) await passed
      return answer(`re: ${last(messages)}`)
    })
    const chat = lab.program().openSession('a', agentFor(llm))
    const unwanted = new AbortController()
    const first = chat.do('one')
    const second = chat.do('two', { abortSignal: unwanted.signal, id: 'w' })
    await until('it waits', async () => (await chat.state()).unread.length === 1)
    unwanted.abort()
    expect(await second).toMatchObject({ ok: false, error: { name: 'AbortError' }, tokens: cost(0) })
    open()
    expect(await first).toMatchObject({ ok: true, output: 're: one' })
    await sleep(20)
    expect([(await chat.state()).doing, llm.requests.length]).toEqual(['idle', 1])
    expect(await chat.do('two', { id: 'w' })).toMatchObject({ ok: true, output: 're: two' })
    expect(await lines(chat)).toEqual(['said one', 'answer re: one', 'said two', 'answer re: two'])
  })

  it('leaves the session with nothing to do when all that has come in is about it', async () => {
    const llm = await model(use(['send', { to: 'lin' }], ['work']))
    const { oma } = office()
    const { sent, send } = post()
    const work = tool('work', (_input, { abortSignal }) => until('it is told to stop', () => abortSignal!.aborted))
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [send, work], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const unwanted = new AbortController()
    const result = chat.do('write to lin', { abortSignal: unwanted.signal })
    await oma.approve((await only(oma)).id)
    await until('the letter is out', async () => (await oma.asks()).items.length === 0)
    unwanted.abort()
    expect(await result).toMatchObject({ ok: false })
    await sleep(20)
    expect([sent, (await chat.state()).doing, llm.requests.length]).toEqual([['lin'], 'stopped', 1])
  })

  it('ends the round that is about it, and the session goes on with what else it has to do', async () => {
    const llm = await model(
      use(['send', { to: 'lin' }]), answer('I have asked'), use(['work'], ['work', { deaf: true }]), answer('two is done'), answer('lin has it'),
    )
    const { oma } = office()
    const { sent, send } = post()
    const work = tool('work', async ({ deaf }, { abortSignal }) => {
      if (deaf) await sleep(50)
      else await new Promise((_resolve, reject) => { abortSignal!.addEventListener('abort', () => reject(abortSignal!.reason)) })
      return 'worked'
    })
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [send, work], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const seen = follow(chat)
    const waits = chat.do('write to lin')
    await only(oma)
    await atRest(chat)
    const unwanted = new AbortController()
    const first = chat.do('one', { id: 'one', abortSignal: unwanted.signal })
    await until('it works', async () => (await chat.state()).calls.length === 2)
    const second = chat.do('two')
    unwanted.abort(new Error('no more'))
    expect(await first).toEqual({ ok: false, output: '', tokens: cost(1), error: new Error('no more') })
    expect(await second).toMatchObject({ ok: true, output: 'two is done' })
    // Providers want a result for each call, whatever comes next.
    const results = llm.requests[3]!.body.messages.at(-1)!.content as { type: string; content?: string; text?: string }[]
    expect(results.map(({ type, content, text }) => `${type}: ${content ?? text}`)).toEqual([
      expect.stringMatching(/^tool_result: Tool "work" was stopped by the user before it was done\. Part of its work may have been done\./),
      // It did not listen, and was done all the same.
      'tool_result: worked',
      'text: two',
    ])
    expect(seen.events.flatMap((event) => event.type === 'state' ? event.state.doing : [])).not.toContain('stopped')
    // And what only waited still does.
    await oma.approve((await only(oma)).id)
    expect(await waits).toMatchObject({ ok: true, output: 'lin has it' })
    expect(sent).toEqual(['lin'])
    expect((await lines(chat)).slice(4).map((text) => text.replace(/ was stopped by .*/, ' was stopped'))).toEqual([
      'said one', 'stopped', 'tool work: worked', 'tool work: Tool "work" was stopped', 'said two', 'answer two is done',
      expect.stringMatching(/^report .*A person agreed, and it was done/), 'answer lin has it',
    ])
    // It is over and not only interrupted, so the same words begin anew.
    expect(await chat.do('one', { id: 'one' })).toMatchObject({ ok: true, output: 'ok' })
  })

  it('ends its round also when the model is only thinking, or has said all there is to say about it', async () => {
    for (const how of ['thinking', 'answered'] as const) {
      const llm = await model(how === 'thinking' ? 'silence' : answer('one is done'), answer('two is done'))
      const { passed, open } = gate()
      const chat = lab.program({}, { store: new MemorySessionStore() }).openSession(how, agentFor(llm), {
        // It has the answer, and may still want more.
        onTurn: async ({ text }) => { if (text === 'one is done') await passed },
      })
      const seen = follow(chat)
      const unwanted = new AbortController()
      const first = chat.do('one', { abortSignal: unwanted.signal })
      await until('the model is at it', async () => how === 'thinking' ? llm.requests.length === 1 : (await chat.state()).text === 'one is done')
      const second = chat.do('two')
      unwanted.abort(new Error('no more'))
      expect(await first).toMatchObject({ ok: false, output: '', error: { message: 'no more' } })
      expect(await second).toMatchObject({ ok: true, output: 'two is done' })
      open()
      expect(await whole(chat)).toMatchObject([
        { kind: 'said', words: 'one' }, ...how === 'thinking' ? [] : [{ kind: 'answer', words: 'one is done', midway: true }], { kind: 'stopped' },
        { kind: 'said', words: 'two' }, { kind: 'answer', words: 'two is done' },
      ])
      expect(seen.told().filter((text) => text.startsWith('answer'))).toEqual(['answer two is done'])
    }
  })

  it('does not have a session go on with what it was stopped at, when it is given up before it has begun', async () => {
    const llm = await model(use(['work']), answer('two is done'))
    const work = tool('work', () => new Promise(() => {}))
    const store = new MemorySessionStore()
    const chat = lab.program({ stopWaitMs: 10 }, { store }).openSession('a', agentFor(llm, { customTools: [work] }))
    await chat.say('hello')
    await until('it works', async () => (await chat.state()).calls.length === 1)
    await chat.stop()
    const handedIn = (words: string) => {
      const unwanted = new AbortController()
      return { unwanted, result: chat.do(words, { abortSignal: unwanted.signal }) }
    }
    const one = handedIn('write to lin')
    one.unwanted.abort()
    expect(await one.result).toMatchObject({ ok: false })
    await sleep(20)
    expect([(await chat.state()).doing, llm.requests.length, (await store.load('a'))!.queue]).toEqual(['stopped', 1, []])
    // The same when there is something else to do by then, which is done.
    const [another, two] = [handedIn('write to lin'), handedIn('two')]
    another.unwanted.abort()
    expect(await another.result).toMatchObject({ ok: false })
    expect(await two.result).toMatchObject({ ok: true, output: 'two is done' })
    expect(shape(llm.requests[1]!.body.messages).join()).not.toContain('lin')
    expect([(await atRest(chat)).doing, llm.requests.length]).toEqual(['idle', 2])
    // And one that was stopped when it had nothing to do stays so.
    await chat.stop()
    const last = handedIn('write to mo')
    last.unwanted.abort()
    expect(await last.result).toMatchObject({ ok: false })
    expect([(await chat.state()).doing, llm.requests.length]).toEqual(['stopped', 2])
  })

  it('leaves what somebody else has said in the meantime, who gets an answer', async () => {
    const llm = await model('silence', answer('noted'))
    const chat = lab.program().openSession('a', agentFor(llm))
    const unwanted = new AbortController()
    const result = chat.do('work', { abortSignal: unwanted.signal })
    await until('the model is asked', () => llm.requests.length === 1)
    // In the same moment, so that the model cannot have seen them.
    const saying = chat.say('buy milk')
    unwanted.abort()
    expect(await result).toMatchObject({ ok: false, error: { name: 'AbortError' } })
    await saying
    await until('that is answered', async () => (await lines(chat)).includes('answer noted'))
    expect([(await atRest(chat)).doing, await lines(chat)]).toEqual(['idle', ['said work', 'stopped', 'said buy milk', 'answer noted']])
  })

  it('is left alone by whoever makes the model answer for another one', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 4) await passed
      return [use(['send', { to: 'lin' }]), answer('lin is asked'), use(['send', { to: 'mo' }]), answer('mo is asked'), answer('without lin')][n] ?? answer('ok')
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const first = chat.do('write to lin')
    await until('lin is asked', async () => (await lines(chat)).includes('answer lin is asked'))
    const unwanted = new AbortController()
    const second = chat.do('write to mo', { abortSignal: unwanted.signal })
    await until('mo is asked', async () => (await lines(chat)).includes('answer mo is asked'))
    await oma.cancel((await oma.asks()).items.find(({ plan }) => plan['to'] === 'lin')!.id)
    await until('the model is asked about that', () => llm.requests.length === 5)
    unwanted.abort(new Error('no more'))
    expect(await second).toMatchObject({ ok: false, error: { message: 'no more' } })
    open()
    expect(await first).toMatchObject({ ok: true, output: 'without lin' })
    expect((await oma.asks()).items).toEqual([])
  })

  it('goes on without whoever has only gone, and no model is asked for them any more', async () => {
    const llm = await model(use(['send']), answer('I have asked'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const gone = new AbortController()
    const result = chat.do('write', { abortSignal: gone.signal })
    const ask = await only(oma)
    await until('the model has answered', () => llm.requests.length === 2)
    await atRest(chat)
    gone.abort(new SessionError('SESSION_CLOSED', 'It has been closed.'))
    await expect(result).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    expect((await chat.state()).doing).toBe('waiting')
    await oma.cancel(ask.id)
    await sleep(20)
    expect([(await atRest(chat)).doing, llm.requests.length]).toEqual(['idle', 2])
    // And nothing is left of it once there has been another round.
    await chat.say('hello')
    await atRest(chat)
    await oma.close()
    expect((await stored(lab.file, 'a')).record).not.toHaveProperty('work')
  })

  it('is stopped with nothing left over when the model was just going to be asked to finish it', async () => {
    const llm = await model(use(['send']), answer('I have asked'), answer('there'))
    let chat!: Session
    /** Somebody stops the session in the moment that the model is to be told that nothing is open any more. */
    class Store extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        const result = await super.commit(...args)
        if (args[0].some(({ enqueue = [] }) => enqueue.some(({ kind }) => kind === 'nudge'))) void chat.stop()
        return result
      }
    }
    const store = new Store()
    const { oma } = office({}, { store })
    chat = oma.openSession('a', agentFor(llm, post().asks))
    const result = chat.do('write', { id: 'w' })
    const ask = await only(oma)
    await until('it waits', async () => (await chat.state()).doing === 'waiting')
    await oma.cancel(ask.id)
    expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_STOPPED' } })
    expect((await store.load('a'))!.queue.map(({ kind }) => kind)).toEqual(['note'])
  })

  it('leaves alone what others want, as long as it only waits itself', async () => {
    const llm = await lab.model((messages) => {
      const words = last(messages)
      return words.startsWith('write') ? use(['send', { to: words }]) : answer('ok')
    })
    const { oma } = office()
    const { asks } = post()
    const chat = oma.openSession('a', agentFor(llm, asks))
    const unwanted = new AbortController()
    const first = chat.do('write to lin', { id: 'l', abortSignal: unwanted.signal })
    const second = chat.do('write to mo')
    await until('both wait', async () => (await oma.asks()).items.length === 2)
    await atRest(chat)
    unwanted.abort()
    expect(await first).toMatchObject({ ok: false })
    const ask = await only(oma)
    expect(ask.plan).toEqual({ to: 'write to mo' })
    await oma.approve(ask.id)
    expect(await second).toMatchObject({ ok: true })
    expect(await oma.unfinished()).toEqual([])
  })

  it('goes alone when the round at hand is about other work as well, and what that waits for stays', async () => {
    const { passed, open } = gate()
    const llm = await lab.model((messages) => {
      const words = last(messages)
      if (words === 'write to lin') return use(['send', { to: 'lin' }])
      if (words === 'sort the post') return use(['sort'])
      if (words.includes('sorted')) return use(['out'], ['send', { to: 'mo' }])
      if (words === 'job') return answer('nothing for us')
      return answer(words.includes('mo') ? 'mo has it' : words.includes('nothing for us') ? 'nothing for us' : 'well')
    })
    const { oma } = office()
    const { send } = post()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [
        send, tool('sort', async () => { await passed; return 'sorted' }),
        tool('out', async (_input, { start }) => void await start('clerk', 'job')),
      ],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const unwanted = new AbortController()
    const first = chat.do('write to lin', { abortSignal: unwanted.signal })
    const ask = await only(oma)
    await atRest(chat)
    const second = chat.do('sort the post')
    await until('it sorts', async () => (await chat.state()).calls.length === 1)
    await oma.approve(ask.id)
    await until('the letter is out', async () => (await oma.asks()).items.length === 0)
    // That takes the news of the letter along, into the round of the other one.
    await chat.say('be quick')
    open()
    await until('it has asked for the next letter', async () => (await oma.asks()).items.length === 1)
    unwanted.abort(new Error('no more'))
    expect(await first).toMatchObject({ ok: false, error: { message: 'no more' } })
    expect((await chat.state()).doing).not.toBe('stopped')
    await oma.approve((await only(oma)).id)
    expect(await second).toMatchObject({ ok: true })
    expect(await lines(chat)).not.toContain('stopped')
    expect(await lines(await chat.start('clerk'))).toEqual(['said job', 'answer nothing for us'])
  })

  it('leaves an ask alone that other work waits for as well', async () => {
    const llm = await lab.model((messages) => last(messages).startsWith('write') ? use(['send', { to: 'lin' }]) : answer('well'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const unwanted = new AbortController()
    const first = chat.do('write to lin', { abortSignal: unwanted.signal })
    const second = chat.do('write to lin, please')
    await until('both wait for it', async () => (await lines(chat)).filter((text) => text === 'answer well').length === 2)
    unwanted.abort()
    expect(await first).toMatchObject({ ok: false })
    await oma.approve((await only(oma)).id)
    expect(await second).toMatchObject({ ok: true })
  })

  it('asks the model for nothing any more when that was just about to finish it', async () => {
    const llm = await lab.model((messages) => last(messages).startsWith('write') ? use(['send', { to: last(messages) }]) : answer('well'))
    const unwanted = new AbortController()
    /** It is given up in the moment that the model is to be told that nothing is open any more. */
    class Store extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        const result = await super.commit(...args)
        if (args[0].some(({ enqueue = [] }) => enqueue.some(({ kind }) => kind === 'nudge'))) unwanted.abort()
        return result
      }
    }
    const store = new Store()
    const { oma } = office({}, { store })
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const first = chat.do('write to lin', { abortSignal: unwanted.signal })
    chat.do('write to mo').catch(() => {})
    await until('both wait', async () => (await lines(chat)).filter((text) => text === 'answer well').length === 2)
    await oma.cancel((await oma.asks()).items.find(({ plan }) => plan['to'] === 'write to lin')!.id)
    expect(await first).toMatchObject({ ok: false })
    await sleep(20)
    expect([llm.requests.length, (await store.load('a'))!.queue.filter(({ kind }) => kind !== 'note')]).toEqual([4, []])
  })

  it.each(['do', 'say'] as const)('goes alone when something else has just been handed in with %s()', async (how) => {
    const llm = await model(use(['send']), answer('I have asked'), answer('it rains'))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, post().asks))
    const unwanted = new AbortController()
    const first = chat.do('write to lin', { abortSignal: unwanted.signal })
    await only(oma)
    await atRest(chat)
    const other = chat[how]('how is the weather?')
    unwanted.abort(new Error('no more'))
    expect(await first).toMatchObject({ ok: false, error: { message: 'no more' } })
    await other
    await until('that is answered', async () => (await lines(chat)).at(-1) === 'answer it rains')
    expect([(await atRest(chat)).doing, (await oma.asks()).items]).toEqual(['idle', []])
    // No person has said that, so the model is not told that one has.
    expect(asked(llm).at(-1)).toMatch(/It was withdrawn\. Nothing was done\. The work it was for is not wanted any more\.\]?$/)
  })

  it('leaves an ask alone that somebody had handed in before, or wants as well since', async () => {
    const llm = await lab.model((messages) => last(messages).startsWith('write') ? use(['send', { to: 'lin' }]) : answer('I have asked'))
    for (const order of [['say', 'do'], ['do', 'say'], ['say', 'do', 'do'], ['do', 'do', 'say']] as const) {
      const { oma } = office()
      const chat = oma.openSession(order.join(), agentFor(llm, post().asks))
      const unwanted = new AbortController()
      const results: Promise<unknown>[] = []
      for (const how of order) {
        results.push(how === 'say' ? chat.say('write to lin') : chat.do('write to lin', { abortSignal: unwanted.signal }))
        await until('the model has answered', async () => (await lines(chat)).filter((text) => text === 'answer I have asked').length === results.length)
      }
      unwanted.abort()
      await Promise.all(results)
      expect((await oma.asks({ session: chat.name })).items).toMatchObject([{ state: 'waiting' }])
      await oma.close()
    }
  })

  it('stays so when everything is closed in the same moment', async () => {
    const llm = await lab.model((_messages, n) => n === 0 ? 'silence' : answer('done after all'))
    const agent = agentFor(llm)
    const first = lab.program()
    const unwanted = new AbortController()
    const result = first.openSession('a', agent).do('work', { id: 'w', abortSignal: unwanted.signal })
    result.catch(() => {})
    await until('the model is asked', () => llm.requests.length === 1)
    unwanted.abort()
    await first.close()
    const chat = lab.program().openSession('a', agent)
    await sleep(20)
    expect([(await chat.state()).doing, llm.requests.length]).toEqual(['stopped', 1])
  })

  it('is not asked of the model when its words were just on their way there', async () => {
    const llm = await echo()
    const store = new class extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        await sleep(5)
        return super.commit(...args)
      }
    }()
    const unwanted = new AbortController()
    let calls = 0
    const chat = lab.program({}, { store }).openSession('a', () => {
      // It is given up right when the agent is looked up to ask the model about it.
      if (++calls === 1) unwanted.abort()
      return agentFor(llm)
    })
    const results = await Promise.all([chat.do('one', { abortSignal: unwanted.signal }), chat.do('two')])
    expect(results).toMatchObject([{ ok: false, error: { name: 'AbortError' } }, { ok: true, output: 're: two' }])
    expect(asked(llm)).toEqual(['user: two'])
    expect((await atRest(chat)).doing).toBe('idle')
  })

  it('does not hold up what else there is to do, however long that takes to stop that was sent out for it', async () => {
    const llm = await lab.model((messages) => {
      const words = last(messages)
      return words === 'one' ? use(['out']) : words === 'job' ? use(['deaf']) : answer('well')
    })
    const { passed, open } = gate()
    let atWork = false
    const chat = lab.program({ stopWaitMs: 10_000 }).openSession('a', agentFor(llm, {
      customTools: [
        tool('out', async (_input, { start }) => void await start('b', 'job')),
        tool('deaf', async () => { atWork = true; await passed }),
      ],
    }))
    const unwanted = new AbortController()
    const first = chat.do('one', { abortSignal: unwanted.signal })
    await until('b is at work', () => atWork)
    await atRest(chat)
    const second = chat.do('two')
    const waiting = watch(first)
    unwanted.abort()
    expect(await second).toMatchObject({ ok: true })
    // It is only told once all of that has come to rest.
    expect(waiting.settled).toBe(false)
    open()
    expect(await first).toMatchObject({ ok: false })
  })

  it('leaves nothing behind in a session without a name, even when what it has sent out takes a while to stop', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (messages) => {
      const words = last(messages)
      if (words === 'one') return use(['out'])
      if (words === 'job') return use(['slow'])
      if (words === 'two') await passed
      return answer('ok')
    })
    let atWork = false
    const tools = [
      tool('out', async (_input, { start }) => void await start('b', 'job')),
      tool('slow', async () => { atWork = true; await sleep(200) }),
    ]
    const { oma } = office()
    const handedIn = (signal: AbortSignal) => {
      const chat = oma.openSession(agentFor(llm, { customTools: tools }))
      return { chat: new WeakRef(chat), first: chat.do('one', { abortSignal: signal }), two: () => chat.do('two') }
    }
    const unwanted = new AbortController()
    let { chat, first, two }: Partial<ReturnType<typeof handedIn>> = handedIn(unwanted.signal)
    await until('b is at work', () => atWork)
    await atRest(chat.deref()!)
    const second = two()
    two = undefined
    await until('it is asked', () => llm.asked().some((messages) => messages.at(-1) === 'user: two'))
    unwanted.abort()
    await sleep(20)
    open()
    expect((await Promise.all([first, second])).map(({ ok }) => ok)).toEqual([false, true])
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    await until('it is out of memory', () => { collect(); return chat.deref() === undefined })
  })

  it('goes on for somebody else who waits for the same', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async () => { await passed; return answer('there') })
    const chat = lab.program().openSession('a', agentFor(llm))
    const [one, other] = [new AbortController(), new AbortController()]
    const results = [one, other, new AbortController()].map(({ signal }) => chat.do('work', { id: 'w', abortSignal: signal }))
    await until('the model is asked', () => llm.requests.length === 1)
    one.abort(new Error('no more'))
    expect(await results[0]).toEqual({ ok: false, output: '', tokens: cost(0), error: new Error('no more') })
    expect((await chat.state()).doing).toBe('working')
    open()
    expect(await Promise.all(results.slice(1))).toMatchObject([{ ok: true, output: 'there' }, { ok: true, output: 'there' }])
    expect(await lines(chat)).toEqual(['said work', 'answer there'])
  })

  it('is given up once the last of those who waited has had enough', async () => {
    const llm = await model('silence')
    const chat = lab.program().openSession('a', agentFor(llm))
    const unwanted = new AbortController()
    const results = [1, 2].map(() => chat.do('work', { id: 'w', abortSignal: unwanted.signal }))
    await until('the model is asked', () => llm.requests.length === 1)
    unwanted.abort(new Error('no more'))
    expect(await Promise.all(results)).toMatchObject([1, 2].map(() => ({ ok: false, error: { message: 'no more' } })))
    await until('it is stopped', async () => (await chat.state()).doing === 'stopped')
  })

  it('is nothing at all when that is known from the start', async () => {
    const llm = await model()
    const store = new MemorySessionStore()
    const chat = lab.program({}, { store }).openSession('a', agentFor(llm))
    expect(await chat.do('work', { id: 'w', abortSignal: AbortSignal.abort(new Error('no')) })).toEqual({ ok: false, output: '', tokens: cost(0), error: new Error('no') })
    // Somebody who is closing everything only leaves.
    const closed = new SessionError('SESSION_CLOSED', 'It has been closed.')
    await expect(chat.do('work', { id: 'w', abortSignal: AbortSignal.abort(closed) })).rejects.toBe(closed)
    expect(await store.sessions()).toEqual([])
    expect(await chat.do('work', { id: 'w' })).toMatchObject({ ok: true })
  })

  it('goes on when it is wanted after all', async () => {
    const llm = await model('silence', answer('there'))
    const chat = lab.program().openSession('a', agentFor(llm))
    const unwanted = new AbortController()
    const result = chat.do('work', { id: 'w', abortSignal: unwanted.signal })
    await until('the model is asked', () => llm.requests.length === 1)
    unwanted.abort()
    expect(await result).toMatchObject({ ok: false })
    expect(await chat.do('work', { id: 'w' })).toMatchObject({ ok: true, output: 'there' })
    expect(await lines(chat)).toEqual(['said work', 'stopped', 'answer there'])
  })
})

// ---------------------------------------------------------------------------

const plan = z.object({ people: z.number(), moved: z.string().transform((day) => new Date(day)) })
const fits = '{"people":6,"moved":"2027-02-01"}'

describe('an answer that has to fit a schema', () => {
  it('is returned as what the schema makes of it', async () => {
    const llm = await model(answer(`Here it is:\n${fits}`))
    const planner = lab.program().openSession({ ...agentFor(llm), outputSchema: plan })
    const result = await planner.do('plan it')
    expectTypeOf(result.structured).toEqualTypeOf<{ people: number; moved: Date } | undefined>()
    expect(result).toEqual({
      ok: true, output: `Here it is:\n${fits}`, structured: { people: 6, moved: new Date('2027-02-01') }, tokens: cost(1),
    })
    // The model has been told what it has to fit.
    expect(String(JSON.stringify(llm.requests[0]!.body.system))).toContain('Output Format')
    expect(llm.requests).toHaveLength(1)
  })

  it('is returned like that by a session without a name whatever it is, also when it is asked for again', async () => {
    const schema = z.object({ moved: z.string().transform((day) => new Date(day)) })
    const llm = await lab.model((messages) => last(messages) === 'go' ? use(['read']) : answer('{"moved":"2027-02-01"}'))
    const made = { ok: true, structured: { moved: new Date('2027-02-01') } }
    const planner = lab.program().openSession({ ...agentFor(llm), outputSchema: schema })
    expect(await planner.do('plan it', { id: 'w' })).toMatchObject(made)
    expect(await planner.do('plan it', { id: 'w' })).toMatchObject({ ...made, doneBefore: expect.any(Number) as number })
    // What a tool has its helper do always has an id.
    const results: Result[] = []
    const read = tool('read', async (_input, { start }) => {
      const helper = await start('reader', { agent: { ...agentFor(llm), outputSchema: schema } })
      for (const _ of [1, 2]) results.push(await helper.do('read it', { id: 'r' }))
    })
    await lab.program().openSession(agentFor(llm, { customTools: [read] })).do('go')
    expect(results).toMatchObject([made, { ...made, doneBefore: expect.any(Number) as number }])
  })

  it('is given once more when it does not fit, and the model is told why', async () => {
    const llm = await model(answer('{"people":"six"}'), answer(fits))
    const planner = lab.program().openSession('a', { ...agentFor(llm), outputSchema: plan.pick({ people: true }) })
    const seen = follow(planner)
    expect(await planner.do('plan it')).toEqual({ ok: true, output: fits, structured: { people: 6 }, tokens: cost(2) })
    const history = await whole(planner)
    expect(history.map(line)).toEqual([
      'said plan it', 'answer (midway) {"people":"six"}', expect.stringMatching(/^nudge Your previous response did not produce valid JSON[^]*people/), `answer ${fits}`,
    ])
    expect(asked(llm)[1]).toBe(`user: ${(history[2] as { words: string }).words}`)
    expect(seen.told()).toEqual([`answer ${fits}`])
  })

  it('is no result when it does not fit either, and can be tried again', async () => {
    const llm = await model(answer('six'), answer('six, I said'), answer('6'), answer(fits))
    const planner = lab.program().openSession('a', { ...agentFor(llm), outputSchema: plan.pick({ people: true }) })
    const result = await planner.do('plan it', { id: 'w' })
    expect(result).toMatchObject({ ok: false, output: 'six, I said', tokens: cost(2), error: { code: 'STRUCTURED_OUTPUT_VALIDATION_FAILED' } })
    expect(result).not.toHaveProperty('structured')
    expect(await planner.state()).toMatchObject({ doing: 'failed', error: { code: 'STRUCTURED_OUTPUT_VALIDATION_FAILED' } })
    expect(await planner.do('plan it', { id: 'w' })).toMatchObject({ ok: false, output: '6' })
    expect(await planner.do('plan it', { id: 'w' })).toMatchObject({ ok: true, structured: { people: 6 } })
    expect(await planner.do('plan it', { id: 'w' })).toMatchObject({ ok: true, structured: { people: 6 }, doneBefore: expect.any(Number) as number })
    expect(asked(llm).slice(1)).toEqual([expect.stringContaining('valid JSON'), expect.stringContaining('valid JSON'), expect.stringContaining('valid JSON')])
  })

  it('says nothing of it to whoever waits for other work', async () => {
    const llm = await lab.model(async () => { await sleep(10); return answer('it is a secret') })
    const planner = lab.program().openSession('a', { ...agentFor(llm), outputSchema: plan })
    const results = await Promise.all([planner.do('one'), planner.do('two')])
    expect(results.map((result) => [code(result), result.output])).toEqual([
      ['STRUCTURED_OUTPUT_VALIDATION_FAILED', 'it is a secret'], ['STRUCTURED_OUTPUT_VALIDATION_FAILED', ''],
    ])
  })

  it.each(['stop', 'startOver'] as const)('is not taken for one that fits when %s() comes before anybody in this program has looked at it', async (how) => {
    const store = new class extends MemorySessionStore {
      override async close(): Promise<void> {}
    }()
    const llm = await lab.model(() => answer('six'))
    const agent = { ...agentFor(llm), outputSchema: plan }
    for (const isLast of [false, true]) {
      let asked = false
      const oma = lab.program({}, { store })
      const planner = oma.openSession('a', agent, { onTurn: () => { asked = true; return new Promise(() => {}) } })
      const result = planner.do('plan it', { id: 'w' })
      result.catch(() => {})
      await until('the program is asked about it', () => asked)
      if (!isLast) await oma.close()
      else {
        await planner[how]()
        expect(await result).toMatchObject({ ok: false, output: '', error: { code: how === 'stop' ? 'SESSION_STOPPED' : 'SESSION_STARTED_OVER' } })
      }
    }
    expect(llm.requests).toHaveLength(1)
  })

  it('has to fit when nobody waits for it and nothing more is to come, although something was withdrawn while it was given', async () => {
    const { passed, open } = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 1) await passed
      return [use(['send']), answer('I wait for a yes'), answer(fits)][n] ?? answer('ok')
    })
    const { oma } = office()
    const chat = oma.openSession('a', { ...agentFor(llm, post().asks), outputSchema: plan })
    await chat.say('write to lin')
    const ask = await only(oma)
    await until('the model is asked', () => llm.requests.length === 2)
    await oma.cancel(ask.id)
    open()
    await until('it has answered as it should', async () => (await lines(chat)).at(-1) === `answer ${fits}`)
    expect(llm.requests).toHaveLength(3)
  })

  it('has to fit as well when somebody only talks to the session', async () => {
    const llm = await model(answer('six'), answer(fits), answer('no'), answer('no'))
    const planner = lab.program().openSession('a', { ...agentFor(llm), outputSchema: plan.pick({ people: true }) })
    const seen = follow(planner)
    await planner.say('plan it')
    await atRest(planner)
    await planner.say('and again')
    expect((await atRest(planner)).doing).toBe('failed')
    expect(seen.told()).toEqual([`answer ${fits}`, 'error STRUCTURED_OUTPUT_VALIDATION_FAILED'])
  })

  it.each(['do', 'say'] as const)('need not fit before all that was asked for with %s() is settled', async (how) => {
    const llm = await model(use(['send']), answer('I have asked'), answer(fits))
    const { oma } = office()
    const planner = oma.openSession('a', { ...agentFor(llm, post().asks), outputSchema: plan.pick({ people: true }) })
    const result = planner[how]('write to lin')
    const { id } = await only(oma)
    expect((await atRest(planner)).doing).toBe('waiting')
    await oma.approve(id)
    await result
    await atRest(planner)
    expect(llm.requests).toHaveLength(3)
    expect((await lines(planner)).filter((text) => text.startsWith('answer'))).toEqual(['answer I have asked', `answer ${fits}`])
  })

  it('is not asked for again in a round that is over, also when there are words for the next one', async () => {
    let planner!: Session
    const llm = await lab.model(async (_messages, n) => {
      if (n === 1) await planner.say('and then?', { after: true })
      return [answer('first'), answer('stuck'), answer(fits)][n] ?? 'silence'
    })
    planner = lab.program().openSession('a', { ...agentFor(llm), outputSchema: plan.pick({ people: true }) }, {
      onTurn: ({ text }) => text === 'first' ? { say: 'Finish now.', last: true } : undefined,
    })
    await planner.say('plan it')
    await until('it has answered both', async () => (await lines(planner)).at(-1) === `answer ${fits}`)
    expect(asked(llm)).toEqual(['user: plan it', 'user: Finish now.', 'user: and then?'])
  })

  it('is looked at once the program has nothing to say to it, and not when that wanted it to be the last', async () => {
    const llm = await model(answer('first'), answer(fits), answer('first'), answer('stuck'))
    const planner = lab.program().openSession('a', { ...agentFor(llm), outputSchema: plan.pick({ people: true }) }, {
      onTurn: ({ text }) => text === 'first' ? { say: 'More.', last: llm.requests.length > 2 } : undefined,
    })
    expect(await planner.do('plan it')).toMatchObject({ ok: true, output: fits })
    expect(await planner.do('plan it')).toMatchObject({ ok: false, output: 'stuck', error: { code: 'SESSION_HALTED' } })
    expect(llm.requests).toHaveLength(4)
  })

  it('has to be one that can be stored when the session has a name', async () => {
    const llm = await model(answer(fits))
    const planner = lab.program().openSession('a', { ...agentFor(llm), outputSchema: plan })
    const result = await planner.do('plan it')
    expect(result).toMatchObject({ ok: false, output: fits })
    expect((result.error as { cause?: Error }).cause?.message).toContain('moved is a Date')
    // Another answer would not be any better, so none is asked for.
    expect(llm.requests).toHaveLength(1)
  })

  it('is read the way the provider has made the model write it', async () => {
    const llm = await lab.model(() => answer('{"value":[1,2]}'))
    const list = z.array(z.number())
    const planner = lab.program().openSession({ ...agentFor(llm), outputSchema: list, outputSchemaMode: 'auto' })
    expect((await planner.do('count')).structured).toEqual([1, 2])
    const strict = lab.program().openSession({ ...agentFor(llm), outputSchema: list })
    expect((await strict.do('count')).ok).toBe(false)
  })

  it('is no reason to hold on to the thinking of the time when it had to fit another one', async () => {
    const llm = await lab.model(() => answer(fits))
    for (const schema of [plan, plan, plan.extend({ desks: z.number().optional() })]) {
      const oma = lab.program()
      await oma.openSession('a', { ...agentFor(llm), outputSchema: schema }).do('plan it')
      await oma.close()
    }
    const setups = (await stored(lab.file, 'a')).history.flatMap(({ kind, detail }) => kind === 'answer' ? detail!['setup'] as string : [])
    expect([setups.length, new Set(setups).size, setups[0]]).toEqual([3, 2, setups[1]])
  })

  it('is checked by another program when the last one died before it got to that', async () => {
    const store = new class extends MemorySessionStore {
      override async close(): Promise<void> {}
    }()
    const llm = await model(answer('six'), answer(fits))
    const agent = { ...agentFor(llm), outputSchema: plan.pick({ people: true }) }
    const first = lab.program({}, { store })
    const planner = first.openSession('a', agent, { onTurn: () => new Promise(() => {}) })
    void planner.do('plan it', { id: 'w' }).catch(() => {})
    await until('the program is asked', async () => (await store.load('a'))?.loop?.state.answer !== undefined)
    await first.close()
    const other = lab.program({}, { store }).openSession('a', agent)
    expect(await other.do('plan it', { id: 'w' })).toMatchObject({ ok: true, output: fits, structured: { people: 6 } })
  })
})
