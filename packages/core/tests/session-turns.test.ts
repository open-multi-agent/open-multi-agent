/**
 * `onTurn`: what the program is asked after each answer of the model, and what
 * comes of its reply. What happens when the program dies in the middle of that is
 * in `session-turns-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import type { AfterTurn, Session, SessionOptions, Turn } from '../src/session/types.js'
import { agentFor, answer, atRest, shape, stored, tool, until, use, type Answer, type Model, type WireMessage } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, Screen, told, whole } from './helpers/session-screen.js'

const lab = useLab()
afterEach(() => { vi.restoreAllMocks() })

/** Replies what the list says, one after the other, and then nothing. */
const replies = (...list: readonly AfterTurn[]) => {
  const asked: Turn[] = []
  return { asked, onTurn: (turn: Turn): AfterTurn => list[asked.push(turn) - 1] }
}

/** Gives these answers in turn, and after them `ok`. */
const model = (...answers: readonly Answer[]): Promise<Model> => lab.model((_messages, n) => answers[n] ?? answer('ok'))

const listen = (chat: Session) => {
  const events: Parameters<typeof told>[0][number][] = []
  chat.on((event) => events.push(event))
  return () => told(events).filter((text) => !/^(text|usage)/.test(text))
}

const lines = async (chat: Session): Promise<string[]> => (await whole(chat)).map(line)
/** What the model was shown, as of its last call. */
const shown = (llm: Model): string[] => shape(llm.requests.at(-1)!.body.messages)
const counts = (asked: readonly Turn[]): (readonly [turns: number, text: string])[] => asked.map(({ turns, text }) => [turns, text])

// ---------------------------------------------------------------------------

describe('the program is asked', () => {
  it('after each answer, when its tools are done and the model has not been asked again', async () => {
    const llm = await model(
      { ...use(['look', { at: 'the shelf' }], ['fail']), text: ['let me', ' look'] }, use(['look', { at: 'the floor' }]), answer('found it'),
    )
    const asked: Turn[] = []
    const requests: number[] = []
    const histories: string[][] = []
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [
        tool('look', async ({ at }) => { await sleep(5); return { data: { at }, modelOutput: 'a key' } }),
        tool('fail', () => ({ data: 'no', isError: true })),
      ],
    }), {
      onTurn: async (turn) => {
        asked.push(turn)
        requests.push(llm.requests.length)
        histories.push(await lines(chat))
      },
    })
    const events = listen(chat)
    await chat.say('where is it')
    await atRest(chat)
    expect(asked.map(({ turns, text, truncated }) => [turns, text, truncated])).toEqual([[1, 'let me look', false], [2, '', false], [3, 'found it', false]])
    expect(requests).toEqual([1, 2, 3])

    // Each time it is told of all calls so far, and these are the very entries of the history.
    const calls = (await whole(chat)).filter(({ kind }) => kind === 'tool')
    expect(calls).toHaveLength(3)
    expect(calls[2]).toMatchObject({ tool: 'look', input: { at: 'the floor' }, ok: true, words: 'a key', data: { at: 'the floor' }, callId: expect.any(String) })
    const inTurn = (turn: number) => (entry: object) => ({ ...entry, turn })
    const [first, second] = [calls.slice(0, 2).map(inTurn(1)), calls.slice(2).map(inTurn(2))]
    expect(asked.map((turn) => turn.calls)).toEqual([first, [...first, ...second], [...first, ...second]])

    // The last answer may not have been the last, so it was not in the history when it was asked about that.
    expect(histories[2]).not.toContain('answer found it')
    // The program had nothing to say, so everything is as if nobody had asked.
    expect(events().slice(-2)).toEqual(['entry answer found it', 'answer found it'])
    expect(shown(llm)).toEqual([
      'user: where is it', 'assistant: let me look + <look> + <fail>', 'user: [a key] + [no]', 'assistant: <look>', 'user: [a key]',
    ])
  })

  it('once about each answer, however often the next call has to be made', async () => {
    const held = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 1) return { status: 503 }
      if (n === 2) return 'silence'
      if (n === 3) await held.passed
      return n === 0 ? use(['work']) : answer('ok')
    })
    const { asked, onTurn } = replies()
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), { onTurn })
    await chat.say('go')
    await until('the call hangs', () => llm.requests.length === 3)
    await chat.stop()
    await chat.goOn()
    await until('the last call is made', () => llm.requests.length === 4)
    expect(counts(asked)).toEqual([[1, '']])
    held.open()
    await atRest(chat)
    // Neither a failure nor a stop is somebody speaking.
    expect(counts(asked)).toEqual([[1, ''], [2, 'ok']])
    expect(asked[1]!.calls).toMatchObject([{ tool: 'work', turn: 1 }])
  })

  it('with a count that begins when somebody speaks, and a note or what it says itself is not that', async () => {
    const llm = await lab.model((messages) => (shape(messages).at(-1)!.includes('enough') ? answer('ok') : use(['work'])))
    const seen: [turns: number, calls: (number | undefined)[]][] = []
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), {
      onTurn: async ({ turns, calls }) => {
        seen.push([turns, calls.map(({ turn }) => turn)])
        if (seen.length === 1) await chat.note('by the way')
        if (seen.length === 2) return { say: 'hurry up' }
        if (seen.length === 3) await chat.say('this way')
        if (seen.length === 5) await chat.say('enough')
      },
    })
    await chat.say('go')
    await atRest(chat)
    await chat.say('enough, again')
    await atRest(chat)
    expect(seen).toEqual([[1, [1]], [2, [1, 2]], [3, [1, 2, 3]], [1, [1]], [2, [1, 2]], [1, []], [1, []]])
  })

  it('by the function that the session was last opened with', async () => {
    const llm = await model(use(['work']), use(['work']), use(['work']))
    const [first, second] = [replies(), replies()]
    const oma = lab.program()
    const agent = agentFor(llm, { customTools: [tool('work', () => 'done')] })
    const chat = oma.openSession('a', agent, {
      onTurn: (turn) => {
        // Without options, they stay as they were.
        oma.openSession('a', agent)
        if (turn.turns === 2) oma.openSession('a', agent, { onTurn: second.onTurn })
        return first.onTurn(turn)
      },
    })
    await chat.say('go')
    await atRest(chat)
    expect([first, second].map(({ asked }) => asked.map(({ turns }) => turns))).toEqual([[1, 2], [3, 4]])
    expect(second.asked[1]!.calls.map(({ turn }) => turn)).toEqual([1, 2, 3])
  })

  it('without reading the history again each time', async () => {
    const steps = 20
    const llm = await lab.model((messages) => (messages.length < 2 * steps ? use(['work', { n: messages.length }]) : answer('done')))
    const read = vi.spyOn(SqliteSessionStore.prototype, 'entries')
    const { asked, onTurn } = replies()
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', ({ n }) => `did ${String(n)}`)] }), { onTurn })
    await chat.say('go')
    await atRest(chat)
    expect(asked).toHaveLength(steps + 1)
    expect(read.mock.calls.length).toBeLessThan(3)
    read.mockRestore()
    expect(asked.at(-1)!.calls.map(({ turn, words }) => [turn, words])).toEqual(Array.from({ length: steps }, (_, i) => [i + 1, `did ${2 * i + 1}`]))
  })
})

// ---------------------------------------------------------------------------

describe('when it has something to say', () => {
  it('while there is work: the model gets it with the results, as the program and not as somebody who speaks', async () => {
    const rounds: number[] = []
    const llm = await model(use(['work']), use(['work']), answer('stuck on the lock'))
    const { asked, onTurn } = replies(undefined, { say: 'say what you are stuck on', data: { rule: 'twice the same' } })
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('work', (_input, { round }) => { rounds.push(round) })],
    }), { onTurn })
    const events = listen(chat)
    await chat.say('open the door', { id: 'm-1' })
    await atRest(chat)
    expect(shown(llm)).toEqual([
      'user: open the door', 'assistant: <work>', 'user: [done]', 'assistant: <work>', 'user: [done] + say what you are stuck on',
    ])
    const all = await whole(chat)
    expect(all.map(line)).toEqual([
      'said open the door', 'tool work: done', 'tool work: done', 'nudge say what you are stuck on', 'answer stuck on the lock',
    ])
    expect(all[3]).toEqual({
      id: expect.any(Number), at: expect.any(Number), kind: 'nudge', words: 'say what you are stuck on', data: { rule: 'twice the same' },
    })
    expect(events().slice(-3)).toEqual(['entry nudge say what you are stuck on', 'entry answer stuck on the lock', 'answer stuck on the lock'])
    // No new round has begun with it, and the count goes on.
    expect(asked.map(({ turns }) => turns)).toEqual([1, 2, 3])
    expect(rounds).toEqual([all[0]!.id, all[0]!.id])
  })

  it('when the model is finished: it goes on, and the round was not over with what it had said', async () => {
    const held = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 0) return answer('half of it')
      await held.passed
      return answer('the rest')
    })
    const { asked, onTurn } = replies({ say: 'and the rest?' })
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn })
    const events = listen(chat)
    await chat.say('all of it, please')
    await until('it is asked again', () => llm.requests.length === 2)
    expect((await chat.state()).doing).toBe('working')
    held.open()
    await atRest(chat)
    expect(shown(llm)).toEqual(['user: all of it, please', 'assistant: half of it', 'user: and the rest?'])
    expect(events()).toEqual([
      'entry said all of it, please', 'entry answer (midway) half of it', 'entry nudge and the rest?', 'entry answer the rest', 'answer the rest',
    ])
    expect(counts(asked)).toEqual([[1, 'half of it'], [2, 'the rest']])
  })

  it('when the model said nothing at all, which leaves no message of its own behind', async () => {
    const llm = await model({}, answer('here'))
    const { asked, onTurn } = replies({ say: 'are you there?' })
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn })
    await chat.say('hello')
    await atRest(chat)
    expect(asked[0]).toEqual({ session: 'a', turns: 1, text: '', calls: [], truncated: false })
    expect(shown(llm)).toEqual(['user: hello + are you there?'])
    expect(await lines(chat)).toEqual(['said hello', 'nudge are you there?', 'answer here'])
  })

  it.each([
    ['in the middle of its answer', { text: ['one, two'], stop: 'max_tokens' }, 'one, two',
      ['user: count', 'assistant: one, two', 'user: go on'], ['said count', 'answer (midway) one, two', 'nudge go on', 'answer ok']],
    ['while it was still thinking', { reasoning: ['hm', ' hm'], stop: 'max_tokens' }, '',
      ['user: count + go on'], ['said count', 'nudge go on', 'answer ok']],
  ] as const)('when the model ran out of output %s', async (_when, first, text, request, history) => {
    const llm = await model(first)
    const { asked, onTurn } = replies({ say: 'go on' })
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn })
    await chat.say('count')
    await atRest(chat)
    expect(asked).toEqual([{ session: 'a', turns: 1, text, calls: [], truncated: true }, { session: 'a', turns: 2, text: 'ok', calls: [], truncated: false }])
    expect(shown(llm)).toEqual(request)
    expect(await lines(chat)).toEqual(history)
  })

  it.each([
    ['says to go on, and then the model hears it', (chat: Session) => chat.goOn(), ['nudge sum up', 'answer ok'], 'user: [done] + sum up'],
    ['says something else, and then the model does not', (chat: Session) => chat.say('never mind'), ['said never mind', 'answer ok'], 'user: [done] + never mind'],
  ] as const)('and somebody stops the session before the model has heard it, and then %s', async (_what, then, history, request) => {
    const llm = await model(use(['work']))
    const { asked, onTurn } = replies({ say: 'sum up' })
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), { onTurn })
    const window = await Screen.open(chat)
    // A store that takes its time, and somebody who stops it while the reply is being stored.
    const { commit } = SqliteSessionStore.prototype
    let stopping: Promise<unknown> | undefined
    const spy = vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(async function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.loop?.state.review?.say) stopping ??= chat.stop()
      await sleep(3)
      return commit.call(this, changes, options)
    })
    await chat.say('go')
    await until('it is stopped', () => stopping !== undefined)
    await stopping
    spy.mockRestore()
    // Nothing happens any more after that.
    expect(window.history().map(line)).toEqual(['said go', 'tool work: done', 'stopped'])
    expect(llm.requests).toHaveLength(1)
    await then(chat)
    await atRest(chat)
    expect(shown(llm)).toEqual(['user: go', 'assistant: <work>', request])
    expect(window.history().map(line).slice(3)).toEqual(history)
    expect(asked).toHaveLength(2)
  })

  it('and when it has not, an answer that was all thinking is the failure it always was', async () => {
    const llm = await model({ reasoning: ['hm'], text: ['\n'], stop: 'max_tokens' })
    const { asked, onTurn } = replies()
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn })
    const events = listen(chat)
    await chat.say('hello')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'OUTPUT_TRUNCATED' } })
    expect(asked).toHaveLength(1)
    // There was a line break, and it is not an answer.
    expect(events()).toEqual(['entry said hello', 'cut retry', 'error OUTPUT_TRUNCATED'])
    await chat.goOn()
    await atRest(chat)
    expect(llm.asked()).toEqual([['user: hello'], ['user: hello']])
    expect(await lines(chat)).toEqual(['said hello', 'answer ok'])
  })
})

describe('when it wants the next answer to be the last', () => {
  const refused = 'Tool "work" was not run, because no more tools were allowed in this round. Nothing was done.'

  it('does not run the tools that are still asked for, tells nobody but the model, and can be talked to after that', async () => {
    const work = vi.fn(() => 'done')
    const llm = await model(use(['work', { n: 1 }]), { ...use(['work', { n: 2 }], ['work', { n: 3 }]), text: ['one more try'] })
    const { asked, onTurn } = replies({ say: 'sum up', last: true })
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('work', work)] }), { onTurn })
    const events = listen(chat)
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'idle', calls: [] })
    expect(work).toHaveBeenCalledTimes(1)
    expect(llm.requests).toHaveLength(2)
    // It is shown its tools all the same.
    expect(llm.requests[1]!.body.tools).toEqual(llm.requests[0]!.body.tools)
    expect(asked).toHaveLength(1)
    // They were neither done nor did they fail.
    expect(events()).toEqual(['entry said go', 'entry tool work: done', 'entry nudge sum up', 'entry answer one more try', 'answer one more try'])

    await chat.say('thanks')
    await atRest(chat)
    expect(shown(llm).slice(-3)).toEqual(['user: [done] + sum up', 'assistant: one more try + <work> + <work>', `user: [${refused}] + [${refused}] + thanks`])
    expect(asked.at(-1)).toMatchObject({ turns: 1, calls: [] })
    expect(await oma.unfinished()).toEqual([])
  })

  it('takes an answer without tools as it is, and does not ask about it', async () => {
    const llm = await model(use(['work']), answer('that is all'))
    const { asked, onTurn } = replies({ say: 'sum up', last: true })
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), { onTurn })
    await chat.say('go')
    await atRest(chat)
    expect(asked).toHaveLength(1)
    expect((await lines(chat)).slice(-2)).toEqual(['nudge sum up', 'answer that is all'])
    // That was for this round only.
    await chat.say('and now')
    await atRest(chat)
    expect(counts(asked)).toEqual([[1, ''], [1, 'ok']])
  })

  it('still wants that after a failed call, a stop, and a restart', async () => {
    const work = vi.fn(() => 'done')
    const llm = await model(use(['work']), { status: 503 }, 'silence', 'silence', { ...use(['work']), text: ['that is all'] })
    const agent = agentFor(llm, { customTools: [tool('work', work)] })
    const first = lab.program()
    const { asked, onTurn } = replies({ say: 'sum up', last: true })
    const chat = first.openSession('a', agent, { onTurn })
    await chat.say('go')
    await until('the third call is made', () => llm.requests.length === 3)
    await chat.stop()
    await chat.goOn()
    await until('the fourth call is made', () => llm.requests.length === 4)
    await first.close()
    const again = lab.program().openSession('a', agent, { onTurn })
    expect(await atRest(again)).toMatchObject({ doing: 'idle' })
    expect(asked).toHaveLength(1)
    expect(work).toHaveBeenCalledTimes(1)
    expect(llm.asked().slice(1)).toEqual(Array(4).fill(['user: go', 'assistant: <work>', 'user: [done] + sum up']))
    expect((await lines(again)).filter((text) => text.startsWith('nudge'))).toHaveLength(1)
  })

  it('no longer wants that once somebody says something, who could not get anything done otherwise', async () => {
    const work = vi.fn(() => 'done')
    const llm = await model(use(['work']), 'silence', use(['work']))
    const { asked, onTurn } = replies({ say: 'sum up', last: true })
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', work)] }), { onTurn })
    await chat.say('go')
    await until('the second call is made', () => llm.requests.length === 2)
    await chat.say('no, go on')
    await atRest(chat)
    expect(work).toHaveBeenCalledTimes(2)
    expect(asked.map(({ turns }) => turns)).toEqual([1, 1, 2])
    expect(llm.asked()[2]!.at(-1)).toBe('user: [done] + sum up + no, go on')
  })
})

describe('when it says to stop', () => {
  it('waits for somebody, with the reason, and goes on with a new count', async () => {
    const llm = await model(use(['work']), use(['work']), use(['work']))
    const { asked, onTurn } = replies(undefined, { stop: 'This leads nowhere.', data: { after: 2 } })
    const agent = agentFor(llm, { customTools: [tool('work', () => 'done')] })
    const first = lab.program()
    const chat = first.openSession('a', agent, { onTurn })
    const events = listen(chat)
    await chat.say('go')
    const halted = { doing: 'failed', error: { code: 'SESSION_HALTED', message: 'This leads nowhere.' } }
    expect(await atRest(chat)).toMatchObject(halted)
    expect(events().slice(-2)).toEqual(['entry halt This leads nowhere.', 'error SESSION_HALTED'])
    expect((await whole(chat)).at(-1)).toEqual({
      id: expect.any(Number), at: expect.any(Number), kind: 'halt', words: 'This leads nowhere.', data: { after: 2 },
    })
    expect(llm.requests).toHaveLength(2)
    await first.close()

    const second = lab.program()
    expect(await second.unfinished()).toEqual(['a'])
    const again = second.openSession('a', agent, { onTurn })
    expect(await again.state()).toMatchObject(halted)
    await sleep(20)
    expect(llm.requests).toHaveLength(2)
    await again.goOn()
    expect(await atRest(again)).toMatchObject({ doing: 'idle' })
    expect(asked.map(({ turns, calls }) => [turns, calls.map(({ turn }) => turn)])).toEqual([[1, [1]], [2, [1, 2]], [1, [1]], [2, [1]]])
    // The model knows nothing of it.
    expect(shown(llm)).toEqual(['user: go', 'assistant: <work>', 'user: [done]', 'assistant: <work>', 'user: [done]', 'assistant: <work>', 'user: [done]'])
  })

  it('goes on all the same when it is told to the moment it says so', async () => {
    const llm = await model(use(['work']), use(['work']), use(['work']))
    const { asked, onTurn } = replies({ stop: 'one' }, { stop: 'two' }, { stop: 'three' })
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), { onTurn })
    const events = listen(chat)
    const going: Promise<void>[] = []
    chat.on(({ type }) => { if (type === 'error') going.push(chat.goOn()) })
    await chat.say('go')
    await until('there is an answer', () => events().some((text) => text.startsWith('answer')))
    await Promise.all(going)
    expect(going).toHaveLength(3)
    expect(counts(asked)).toEqual([[1, ''], [1, ''], [1, ''], [1, 'ok']])
    expect(await lines(chat)).toEqual(['said go', 'tool work: done', 'halt one', 'tool work: done', 'halt two', 'tool work: done', 'halt three', 'answer ok'])
  })

  it.each([
    ['after the model was finished', answer('half'), ['user: count', 'assistant: half', 'user: Go on.'],
      ['said count', 'answer (midway) half', 'halt not good enough', 'nudge Go on.', 'answer ok']],
    ['after it said nothing', {}, ['user: count'], ['said count', 'halt not good enough', 'answer ok']],
    ['after it only thought', { reasoning: ['hm'], stop: 'max_tokens' }, ['user: count'], ['said count', 'halt not good enough', 'answer ok']],
  ] as const)('%s: the round is not over, and the model is really asked again', async (_when, first, request, history) => {
    const llm = await model(first)
    const { asked, onTurn } = replies({ stop: 'not good enough' })
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn })
    const events = listen(chat)
    await chat.say('count')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'SESSION_HALTED' } })
    expect(events().filter((text) => text.startsWith('answer'))).toEqual([])
    await chat.goOn()
    await atRest(chat)
    expect(shown(llm)).toEqual(request)
    expect(await lines(chat)).toEqual(history)
    expect(events().filter((text) => text.startsWith('answer'))).toEqual(['answer ok'])
    expect(asked.map(({ turns }) => turns)).toEqual([1, 1])
  })

  it('needs no prompting when somebody speaks instead, and a note is no such thing', async () => {
    const llm = await model(answer('one'), answer('two'))
    const { onTurn } = replies({ stop: 'enough' }, { stop: 'enough' })
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn })
    await chat.say('count')
    await atRest(chat)
    await chat.say('slower')
    await atRest(chat)
    await chat.note('in English')
    await chat.goOn()
    await atRest(chat)
    expect(shown(llm)).toEqual(['user: count', 'assistant: one', 'user: slower', 'assistant: two', 'user: Go on. + in English'])
  })

  it('stops although somebody has spoken, who can say to go on', async () => {
    const llm = await model(use(['work']))
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), {
      onTurn: async ({ calls }) => {
        if (calls.length === 0) return
        await chat.say('this way')
        return { stop: 'Where to?' }
      },
    })
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', unread: [{ words: 'this way' }] })
    await chat.goOn()
    expect(await atRest(chat)).toMatchObject({ doing: 'idle', unread: [] })
    expect(shown(llm).at(-1)).toBe('user: [done] + this way')
  })
})

describe('when it fails', () => {
  it('so does the session, which does not try again by itself, and asks again when it goes on', async () => {
    const llm = await model(use(['work']), answer('done and dusted'))
    const given: (() => AfterTurn)[] = [
      () => { throw Object.assign(new Error('try later'), { status: 503 }) }, () => undefined,
      () => { throw new Error('out of order') },
    ]
    const asked: Turn[] = []
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), {
      onTurn: async (turn) => given[asked.push(turn) - 1]?.(),
    })
    const events = listen(chat)
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { message: 'try later' } })
    expect(llm.requests).toHaveLength(1)
    await chat.goOn()
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { message: 'out of order' }, text: 'done and dusted' })
    // Whether the round was over with that answer is still open, so the history does not have it yet.
    expect(await lines(chat)).toEqual(['said go', 'tool work: done'])
    await chat.goOn()
    expect(await atRest(chat)).not.toHaveProperty('text')
    expect(llm.requests).toHaveLength(2)
    expect(asked.map(({ turns }) => turns)).toEqual([1, 1, 2, 2])
    expect(events()).toEqual([
      'entry said go', 'entry tool work: done', 'error try later', 'error out of order', 'entry answer done and dusted', 'answer done and dusted',
    ])
  })

  it('also when it has spoken itself before that, which would set a session going that only has to ask the model again', async () => {
    const llm = await model(answer('one'), answer('two'))
    const asked: Turn[] = []
    const chat = lab.program().openSession('a', agentFor(llm), {
      onTurn: async (turn) => {
        if (asked.push(turn) > 1) return
        await chat.say('and more')
        throw new Error('out of order')
      },
    })
    const events = listen(chat)
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { message: 'out of order' }, unread: [{ words: 'and more' }], text: 'one' })
    expect(asked).toHaveLength(1)
    await chat.goOn()
    await atRest(chat)
    expect(events()).toEqual([
      'entry said go', 'error out of order', 'entry answer one', 'answer one', 'entry said and more', 'entry answer two', 'answer two',
    ])
  })

  it('but goes on when somebody speaks before that is stored, and the answer that waited is not void', async () => {
    const llm = await model(answer('one'), answer('two'))
    const held = gate()
    const { commit } = SqliteSessionStore.prototype
    vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(async function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.entries?.some(({ kind }) => kind === 'note')) await held.passed
      return commit.call(this, changes, options)
    })
    const asked: Turn[] = []
    const others: Promise<unknown>[] = []
    const chat: Session = lab.program().openSession('a', agentFor(llm), {
      onTurn: (turn) => {
        if (asked.push(turn) > 1) return
        others.push(chat.note('by the way'))
        throw new Error('out of order')
      },
    })
    const window = await Screen.open(chat)
    await chat.say('go')
    await until('it fails', () => asked.length === 1)
    await sleep(20)
    // Nobody knows yet, because the store still has to take the note.
    others.push(chat.say('and more'))
    held.open()
    await Promise.all(others)
    await atRest(chat)
    expect(counts(asked)).toEqual([[1, 'one'], [1, 'one'], [1, 'two']])
    expect(told(window.events).filter((text) => /^(cut|error)/.test(text))).toEqual([])
    expect(window.history().map(line)).toEqual(['said go', 'note by the way', 'answer one', 'said and more', 'answer two'])
    expect(window.disagreed).toEqual([])
  })

  it.each([[{}], [{ say: ' ' }], ['go on'], [{ last: true }]])('which is what %j is too, since it says nothing', async (reply) => {
    const llm = await model()
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn: () => reply as never })
    await chat.say('go')
    expect((await atRest(chat)).error?.message).toMatch(/^onTurn has to return/)
  })

  it('and data that cannot be stored, before any of it is', async () => {
    const llm = await model()
    const { onTurn } = replies({ say: 'more', data: { at: new Date() } })
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn })
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'SESSION_STORE_INVALID' } })
    await chat.goOn()
    await atRest(chat)
    expect(await lines(chat)).toEqual(['said go', 'answer ok'])
  })
})

// ---------------------------------------------------------------------------

describe('while it is asked', () => {
  /** In a program that would wait for a minute for a tool that does not listen. */
  const patient = () => lab.program({ stopWaitMs: 60_000 })

  it('can look at the session and use it', async () => {
    const llm = await model(answer('one'), answer('two'))
    const seen: unknown[] = []
    const chat = lab.program().openSession('a', agentFor(llm), {
      onTurn: async ({ text }) => {
        if (text !== 'one') return
        const { doing, text: soFar } = await chat.state()
        seen.push(doing, soFar, await lines(chat))
        await chat.note('a note')
        await chat.say('and more')
        seen.push((await chat.state()).unread)
      },
    })
    const events = listen(chat)
    await chat.say('go')
    await atRest(chat)
    expect(seen).toEqual(['working', 'one', ['said go'], [{ words: 'and more' }]])
    expect(events()).toEqual([
      'entry said go', 'entry note a note', 'entry answer one', 'answer one', 'entry said and more', 'entry answer two', 'answer two',
    ])
  })

  it.each([
    ['stop', { doing: 'stopped' }, ['said go', 'tool work: done', 'stopped']],
    ['startOver', { doing: 'idle' }, ['said go', 'tool work: done', 'fresh']],
  ] as const)('can call %s() and wait for it, and its reply counts for nothing then', async (how, state, history) => {
    const llm = await model(use(['work']))
    let returned = false
    const chat = patient().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), {
      onTurn: async () => {
        if (returned) return
        await chat[how]()
        returned = true
        return { say: 'never said' }
      },
    })
    await chat.say('go')
    await until('it has returned', () => returned)
    await sleep(10)
    expect(await chat.state()).toMatchObject(state)
    expect(await lines(chat)).toEqual(history)
    expect(llm.requests).toHaveLength(1)
  })

  it('can close the program and wait for it, and is asked again by the next one', async () => {
    const llm = await model(answer('one'))
    const first = patient()
    let closed = false
    const chat = first.openSession('a', agentFor(llm), {
      onTurn: async () => {
        await first.close()
        closed = true
        return { say: 'never said' }
      },
    })
    await chat.say('go')
    await until('it has returned', () => closed)
    const { asked, onTurn } = replies()
    const again = lab.program().openSession('a', agentFor(llm), { onTurn })
    const window = await Screen.open(again)
    await atRest(again)
    expect(asked).toEqual([{ session: 'a', turns: 1, text: 'one', calls: [], truncated: false }])
    expect(window.history().map(line)).toEqual(['said go', 'answer one'])
    expect(window.disagreed).toEqual([])
    expect(llm.requests).toHaveLength(1)
  })

  it('is not waited for when somebody stops the session while there is work, and is asked again when it goes on', async () => {
    const llm = await model(use(['work']), answer('at last'))
    const asked: Turn[] = []
    const chat = patient().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), {
      onTurn: (turn) => asked.push(turn) === 1 ? new Promise<never>(() => {}) : undefined,
    })
    await chat.say('go')
    await until('it is asked', () => asked.length === 1)
    expect(await chat.stop()).toEqual([])
    expect((await chat.state()).doing).toBe('stopped')
    await chat.goOn()
    await atRest(chat)
    expect(counts(asked)).toEqual([[1, ''], [1, ''], [2, 'at last']])
    expect(llm.requests).toHaveLength(2)
  })

  it.each(['stop', 'startOver'] as const)('has no say any more in an answer that was complete when somebody called %s()', async (how) => {
    const llm = await model(use(['work']), answer('at last'))
    const asked: Turn[] = []
    const chat = patient().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), {
      onTurn: (turn) => asked.push(turn) === 2 ? new Promise<never>(() => {}) : undefined,
    })
    const events = listen(chat)
    await chat.say('go')
    await until('it is asked about that', () => asked.length === 2)
    await chat[how]()
    // All of it was there, so it was not cut off, and the round is over.
    expect(events().slice(-3)).toEqual(['entry answer at last', `entry ${how === 'stop' ? 'stopped' : 'fresh'}`, 'answer at last'])
    expect(await chat.state()).not.toHaveProperty('text')
    await chat.goOn()
    expect((await chat.state()).doing).toBe('idle')
    await chat.say('thanks')
    await atRest(chat)
    expect(shown(llm)).toEqual(how === 'stop' ? ['user: go', 'assistant: <work>', 'user: [done]', 'assistant: at last', 'user: thanks'] : ['user: thanks'])
    expect(counts(asked)).toEqual([[1, ''], [2, 'at last'], [1, 'ok']])
  })

  it('is not asked any more about a round that somebody has left behind', async () => {
    const llm = await model(use(['work']), answer('at last'), answer('as you wish'))
    const asked: Turn[] = []
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), {
      onTurn: (turn) => {
        if (asked.push(turn) === 1) return new Promise<never>(() => {})
        if (asked.length === 2) throw new Error('out of order')
      },
    })
    const events = listen(chat)
    await chat.say('one')
    await until('it is asked about the tool', () => asked.length === 1)
    await chat.stop()
    await chat.say('two')
    expect((await atRest(chat)).error?.message).toBe('out of order')
    expect(shown(llm)).toEqual(['user: one', 'assistant: <work>', 'user: [done] + two'])
    await chat.say('three')
    await atRest(chat)
    expect(counts(asked)).toEqual([[1, ''], [1, 'at last'], [1, 'as you wish']])
    expect(events()).toEqual([
      'entry said one', 'entry tool work: done', 'entry stopped', 'entry said two', 'error out of order',
      'entry answer at last', 'answer at last', 'entry said three', 'entry answer as you wish', 'answer as you wish',
    ])
  })

  it('has no say in the next round with what it wanted to be said in the last', async () => {
    const work = vi.fn(() => 'done')
    const llm = await model(use(['work']), use(['work']))
    const { onTurn } = replies({ say: 'never said', last: true })
    const agent = { maxTurns: 1, customTools: [tool('work', work)] }
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, agent), { onTurn })
    await chat.say('one')
    expect(await atRest(chat)).toMatchObject({ error: { code: 'SESSION_MAX_TURNS' } })
    oma.openSession('a', agentFor(llm, { ...agent, maxTurns: 5 }))
    await chat.say('two')
    await atRest(chat)
    expect(work).toHaveBeenCalledTimes(2)
    expect(shown(llm)).toEqual(['user: one', 'assistant: <work>', 'user: [done] + two', 'assistant: <work>', 'user: [done]'])
    expect(await lines(chat)).not.toContain('nudge never said')
  })

  it.each(['at work', 'just started again'])('can change the agent for the call that follows, in a program that is %s', async (when) => {
    const llm = await lab.model((_messages, n, { body }) => n === 0 ? use(['work']) : answer(body.model))
    let name = 'claude-small'
    const agent = () => agentFor(llm, { model: name, customTools: [tool('work', () => 'done')] })
    let asked = 0
    const first = lab.program()
    if (when !== 'at work') {
      await first.openSession('a', agent, { onTurn: () => { asked++; return new Promise(() => {}) } }).say('go')
      await until('it is asked', () => asked === 1)
      await first.close()
    }
    const oma = when === 'at work' ? first : lab.program()
    const chat = oma.openSession('a', agent, { onTurn: () => { name = 'claude-large' } })
    if (when === 'at work') await chat.say('go')
    await atRest(chat)
    expect((await lines(chat)).at(-1)).toBe('answer claude-large')
  })

  it('is not asked at all when somebody stops the session just before', async () => {
    const llm = await model(use(['work']), answer('at last'))
    const asked: Turn[] = []
    const chat = patient().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }), { onTurn: (turn) => { asked.push(turn) } })
    // What the tools did is read from the store before the first question. That may take a while.
    const { entries } = SqliteSessionStore.prototype
    let stopping: Promise<unknown> | undefined
    const spy = vi.spyOn(SqliteSessionStore.prototype, 'entries').mockImplementation(async function (this: SqliteSessionStore, ...args) {
      stopping ??= chat.stop()
      await sleep(20)
      return entries.apply(this, args)
    })
    await chat.say('go')
    await until('it is stopped', () => stopping !== undefined)
    await stopping
    spy.mockRestore()
    expect(asked).toEqual([])
    await chat.goOn()
    await atRest(chat)
    expect(counts(asked)).toEqual([[1, ''], [2, 'at last']])
  })

  it('is not asked about an answer that was complete, but not stored yet, when somebody stopped the session', async () => {
    const llm = await model({ text: ['at last'], stop: 'max_tokens' })
    const { asked, onTurn } = replies({ say: 'never said' })
    const chat = patient().openSession('a', agentFor(llm), { onTurn })
    const window = await Screen.open(chat)
    // The cost of the answer is stored right before the answer itself. Stop it in between.
    const { commit } = SqliteSessionStore.prototype
    let stopping: Promise<unknown> | undefined
    const spy = vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.state?.spent) stopping ??= chat.stop()
      return commit.call(this, changes, options)
    })
    await chat.say('go')
    await until('it is stopped', () => stopping !== undefined)
    await stopping
    spy.mockRestore()
    expect(asked).toEqual([])
    expect(window.history().map(line)).toEqual(['said go', 'stopped', 'answer at last'])
    expect(told(window.events).slice(-2)).toEqual(['entry answer at last', 'answer at last'])
    expect(window.disagreed).toEqual([])
    await chat.goOn()
    expect((await chat.state()).doing).toBe('idle')
  })

  it('is given copies and gives copies, so what it does to them later is its own business', async () => {
    const llm = await model(use(['work', { to: ['me'] }]), use(['work', { to: ['me'] }]))
    const data = { seen: 2 }
    const chat = lab.program().openSession('a', () => {
      // After it has replied, and before the model hears of that.
      data.seen = 0
      return agentFor(llm, { customTools: [tool('work', () => 'done')] })
    }, {
      onTurn: ({ calls }) => {
        data.seen = calls.length
        for (const { input } of calls) (input as { to: string[] }).to.push('everybody')
        void (calls as unknown[]).splice(0)
        return data.seen < 2 ? undefined : { say: 'sum up', last: true, data }
      },
    })
    await chat.say('go')
    await atRest(chat)
    const inputs = llm.requests[2]!.body.messages.flatMap(({ content }: WireMessage) => content.flatMap(({ input }) => input ?? []))
    expect(inputs).toEqual([{ to: ['me'] }, { to: ['me'] }])
    const all = await whole(chat)
    expect(all.flatMap((entry) => entry.kind === 'tool' ? [entry.input] : [])).toEqual(inputs)
    expect(all.find(({ kind }) => kind === 'nudge')).toMatchObject({ data: { seen: 2 } })
  })
})

describe('what is stored of it', () => {
  it('is enough for a program without it to finish, and for one with it to know the count and the calls', async () => {
    const llm = await model(use(['work']), use(['work'], ['work']), answer('at last'))
    const held = gate()
    let calls = 0
    const agent = agentFor(llm, { customTools: [tool('work', () => (++calls === 3 ? held.passed : undefined))] })
    const without = lab.program({ stopWaitMs: 10 })
    const chat = without.openSession('a', agent)
    await chat.say('go')
    await until('the last tool runs', () => calls === 3)
    await without.close()
    held.open()

    // It has heard nothing of this round so far.
    const never: SessionOptions = { onTurn: (turn) => { asked.push(turn); return turn.turns === 3 ? new Promise(() => {}) : undefined } }
    const asked: Turn[] = []
    const withIt = lab.program()
    withIt.openSession('a', agent, never)
    await until('it is asked about the last answer', () => asked.length === 2)
    expect(counts(asked)).toEqual([[2, ''], [3, 'at last']])
    for (const turn of asked) expect(turn.calls.map(({ turn: asked }) => asked)).toEqual([1, 2, 2])
    await withIt.close()
    expect((await stored(lab.file, 'a')).history.at(-1)).toMatchObject({ kind: 'tool' })

    const last = lab.program().openSession('a', agent)
    const events = listen(last)
    await atRest(last)
    expect(events()).toEqual(['entry answer at last', 'answer at last'])
    expect(llm.requests).toHaveLength(3)
  })

  it('does not lose what it said when there is no money or no turn left for it', async () => {
    const llm = await model(use(['work']), answer('at last'))
    const agent = agentFor(llm, { maxTurns: 1, customTools: [tool('work', () => 'done')] })
    const { asked, onTurn } = replies({ say: 'sum up', last: true })
    const first = lab.program()
    const chat = first.openSession('a', agent, { onTurn, maxTokenBudget: 600 })
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    await first.close()
    const again = lab.program().openSession('a', agent, { onTurn, maxTokenBudget: 60_000 })
    expect(await atRest(again)).toMatchObject({ doing: 'failed', error: { code: 'SESSION_MAX_TURNS' } })
    expect(await lines(again)).toEqual(['said go', 'tool work: done'])
    await again.goOn()
    await atRest(again)
    expect(asked).toHaveLength(1)
    expect(await lines(again)).toEqual(['said go', 'tool work: done', 'nudge sum up', 'answer at last'])
  })

  it('goes on counting after `maxTurns`, which has a count of its own', async () => {
    const llm = await model(use(['work']), use(['work']))
    const { asked, onTurn } = replies()
    const chat = lab.program().openSession('a', agentFor(llm, { maxTurns: 1, customTools: [tool('work', () => 'done')] }), { onTurn })
    await chat.say('go')
    for (let i = 0; i < 2; i++) {
      expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'SESSION_MAX_TURNS' } })
      await chat.goOn()
    }
    expect((await atRest(chat)).doing).toBe('idle')
    expect(asked.map(({ turns }) => turns)).toEqual([1, 2, 3])
  })
})
