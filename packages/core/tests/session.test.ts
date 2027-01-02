/**
 * A session and the person it talks to: saying, putting in, noting, stopping,
 * going on, starting over. The provider is a server on this machine. What goes
 * wrong is in `session-failures.test.ts`, and kills are in `session-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import {
  agentFor, answer, atRest, countingFetch, follow, lines, shape, startModel, stored, tool, until, use, type WireMessage,
} from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'

const lab = useLab()
const model = (...script: Parameters<typeof startModel>) => lab.model(...script)
const program = () => lab.program()

const last = (messages: readonly WireMessage[]): string => shape(messages).at(-1)!

const PICTURE = {
  type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
} as const

// ---------------------------------------------------------------------------

describe('saying something', () => {
  it('stores it, answers it, and has both in the history', async () => {
    const llm = await model(() => answer('hi there'))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('hello')
    expect(await atRest(chat)).toEqual({ doing: 'idle', calls: [], spent: { input_tokens: 500, output_tokens: 100 }, spentInAll: { input_tokens: 500, output_tokens: 100 }, unread: [] })
    expect(seen.told()).toEqual(['answer hi there'])
    expect(seen.did()).toEqual(['idle', 'working', 'idle'])

    await oma.close()
    const { history, context, loop, record } = await stored(lab.file, 'a')
    expect(lines(history)).toEqual(['said hello', 'answer hi there'])
    expect(context).toHaveLength(2)
    expect(loop).toBeUndefined()
    expect(record).toMatchObject({ closedCleanly: true, spent: { input_tokens: 500, output_tokens: 100 } })
  })

  it('returns when it is stored, without waiting for the answer', async () => {
    const held = gate()
    const llm = await model(async () => { await held.passed; return answer('at last') })
    const chat = program().openSession('a', agentFor(llm))
    await chat.say('hello')
    expect((await chat.state()).doing).toBe('working')
    held.open()
    await atRest(chat)
    expect(llm.requests).toHaveLength(1)
  })

  it('keeps pictures and data as they were given, whatever the caller does with them later', async () => {
    const llm = await model(() => answer('a cat'))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    const words = [{ type: 'text', text: 'what is this' }, { ...PICTURE }]
    const data = { files: ['cat.png'] }
    const saying = chat.say(words as never, { id: 'm-1', data })
    words.pop()
    data.files.push('dog.png')
    await saying
    await atRest(chat)
    expect(last(llm.requests[0]!.body.messages)).toBe('user: what is this + image')
    await oma.close()
    const [said] = (await stored(lab.file, 'a')).history
    expect(said).toMatchObject({
      key: 'm-1', words: [{ type: 'text', text: 'what is this' }, PICTURE], data: { files: ['cat.png'] },
    })
  })

  it('counts the same id once, however often and whenever it comes', async () => {
    const llm = await model((messages) => answer(`re: ${last(messages)}`))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    await Promise.all([1, 2, 3].map(() => chat.say('one', { id: 'm-1' })))
    await atRest(chat)
    await chat.say('one', { id: 'm-1' })
    await chat.say('two', { id: 'm-2' })
    await atRest(chat)
    await chat.say('one', { id: 'm-1' })
    expect((await chat.state()).doing).toBe('idle')
    expect(llm.requests).toHaveLength(2)
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(['said one', 'answer re: user: one', 'said two', 'answer re: user: two'])
  })

  it('refuses what it cannot keep or the provider would not take, and goes on as if nothing had been said', async () => {
    const llm = await model(() => answer('fine'))
    const chat = program().openSession('a', agentFor(llm))
    const seen = follow(chat)
    await expect(chat.say('  \n')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await expect(chat.say([])).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await expect(chat.say('hi', { data: { at: new Date() } })).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
    expect(await chat.state()).toEqual({ doing: 'idle', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    await chat.say('hi')
    await atRest(chat)
    expect(seen.told()).toEqual(['answer fine'])
    expect(llm.asked()).toEqual([['user: hi']])
  })

  it('leaves out an answer without a word, so that no two messages of the user\'s follow each other', async () => {
    const llm = await model((_messages, n) => (n === 0 ? {} : answer('yes?')))
    const chat = program().openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('no need to answer')
    await atRest(chat)
    await chat.say('now there is')
    await atRest(chat)
    expect(seen.told()).toEqual(['answer ', 'answer yes?'])
    expect(llm.asked()[1]).toEqual(['user: no need to answer + now there is'])
  })

  it('has what the model said on the way to its tools in the history too', async () => {
    const llm = await model((_messages, n) => (n === 0 ? { ...use(['look']), text: ['let me look'] } : answer('found it')))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('look', () => 'a key')] }))
    const seen = follow(chat)
    await chat.say('where is it')
    await atRest(chat)
    expect(seen.told()).toEqual(['answer found it'])
    await oma.close()
    const { history } = await stored(lab.file, 'a')
    expect(lines(history)).toEqual(['said where is it', 'answer let me look', 'tool look: a key', 'answer found it'])
    // And what was said on the way can be told from the answer.
    expect(history.filter(({ kind }) => kind === 'answer').map(({ detail }) => detail!['midway'])).toEqual([true, undefined])
  })

  it('is not disturbed by a listener that throws, and stops telling one that left', async () => {
    const llm = await model(() => answer('ok'))
    const chat = program().openSession('a', agentFor(llm))
    chat.on(() => { throw new Error('from the screen') })
    const gone = vi.fn()
    chat.on(gone)()
    const seen = follow(chat)
    await chat.say('hello')
    await atRest(chat)
    expect(seen.told()).toEqual(['answer ok'])
    expect(gone).not.toHaveBeenCalled()
  })
})

describe('the same name', () => {
  it('is the same session while it is open, with the newest agent', async () => {
    const llm = await model((_messages, _n, { body }) => answer(body.model))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('one')
    const again = oma.openSession('a', agentFor(llm, { model: 'claude-other' }))
    expect(again).toBe(chat)
    await atRest(chat)
    await again.say('two')
    await atRest(chat)
    expect(llm.requests).toHaveLength(2)
    expect(seen.told().at(-1)).toBe('answer claude-other')
  })

  it('goes on after a restart with what was left, and whoever listens from the start hears it', async () => {
    const llm = await model((_messages, n) => (n === 0 ? 'silence' : answer('welcome back')))
    const first = program()
    const chat = first.openSession('a', agentFor(llm))
    await chat.say('hello')
    await until('the model is asked', () => llm.requests.length === 1)
    await first.close()

    const second = program()
    expect(await second.unfinished()).toEqual(['a'])
    const seen = follow(second.openSession('a', agentFor(llm)))
    await until('the answer', () => seen.told().length > 0)
    expect(seen.told()).toEqual(['answer welcome back'])
    expect(await second.unfinished()).toEqual([])
  })
})

// ---------------------------------------------------------------------------

describe('words put in on the way', () => {
  it('while the model is asked: it is asked again with both, as one message and not two in a row', async () => {
    const llm = await model((_messages, n) => (n === 0 ? 'silence' : answer('the blue one then')))
    const oma = program()
    const counting = countingFetch()
    const chat = oma.openSession('a', agentFor(llm, { fetch: counting.fetch }))
    const seen = follow(chat)
    await chat.say('take the red one')
    await until('the model has begun', () => counting.responses === 1)
    await chat.say('no, blue')
    await atRest(chat)
    expect(llm.asked()).toEqual([['user: take the red one'], ['user: take the red one + no, blue']])
    expect(seen.told()).toEqual(['cut said', 'answer the blue one then'])
    await oma.close()
    const { history, record } = await stored(lab.file, 'a')
    expect(lines(history)).toEqual(['said take the red one', 'said no, blue', 'answer the blue one then'])
    // The call that was cut had been accepted, so it costs something too.
    expect(record.spent.input_tokens).toBeGreaterThan(500)
  })

  it('while a tool runs: it ends first, and its result and the words go as one message and not two in a row', async () => {
    const held = gate()
    const work = vi.fn(async () => { await held.passed; return 'built' })
    const llm = await model((_messages, n) => (n === 0 ? use(['build']) : answer('painted')))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('build', work)] }))
    const seen = follow(chat)
    await chat.say('build it')
    await until('the tool runs', () => work.mock.calls.length === 1)
    await chat.say('and paint it')
    expect((await chat.state()).unread).toEqual([{ words: 'and paint it' }])
    held.open()
    await atRest(chat)
    expect(work).toHaveBeenCalledTimes(1)
    expect(llm.asked()[1]).toEqual(['user: build it', 'assistant: <build>', 'user: [built] + and paint it'])
    expect(seen.told()).toEqual(['answer painted'])
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(['said build it', 'tool build: built', 'said and paint it', 'answer painted'])
  })

  it('three in a row: all of them, in their order, and one answer', async () => {
    const llm = await model((messages) => (shape(messages).join().includes('four') ? answer('all of it') : 'silence'))
    const chat = program().openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('one')
    await until('the model is asked', () => llm.requests.length === 1)
    await Promise.all([chat.say('two'), chat.say('three'), chat.say('four')])
    await atRest(chat)
    expect(llm.asked().at(-1)).toEqual(['user: one + two + three + four'])
    expect(seen.told().filter((line) => line.startsWith('answer'))).toEqual(['answer all of it'])
  })

  it('just as the answer arrives: that one counts, and they get their own', async () => {
    const llm = await model((messages) => answer(`re: ${last(messages)}`))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    const seen = follow(chat)
    // The cost of the answer is stored right before the answer itself. Say it in between.
    const commit = SqliteSessionStore.prototype.commit
    let saying: Promise<void> | undefined
    vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.state?.spent && !saying) saying = chat.say('two')
      return commit.call(this, changes, options)
    })
    await chat.say('one')
    await until('both are answered', () => seen.told().length === 2)
    vi.restoreAllMocks()
    await saying
    expect(seen.told()).toEqual(['answer re: user: one', 'answer re: user: two'])
    expect(llm.asked()[1]).toEqual(['user: one', 'assistant: re: user: one', 'user: two'])
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(['said one', 'answer re: user: one', 'said two', 'answer re: user: two'])
  })

  it('with `after`: they wait for the answer, then get their own', async () => {
    const held = gate()
    const llm = await model(async (messages, n) => {
      if (n === 0) await held.passed
      return answer(`re: ${last(messages)}`)
    })
    const chat = program().openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('one')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.say('the report is in', { id: 'r-1', data: { run: 7 }, after: true })
    expect((await chat.state()).unread).toEqual([{ id: 'r-1', words: 'the report is in', data: { run: 7 } }])
    held.open()
    await until('both are answered', () => seen.told().length === 2)
    expect(seen.told()).toEqual(['answer re: user: one', 'answer re: user: the report is in'])
  })

  it('with `after`, while nothing is going on: right away', async () => {
    const llm = await model(() => answer('thanks'))
    const chat = program().openSession('a', agentFor(llm))
    await chat.say('the report is in', { after: true })
    await atRest(chat)
    expect(llm.requests).toHaveLength(1)
  })
})

describe('a note', () => {
  it('does not set anything going, is in the history at once, and goes along with the next words', async () => {
    const llm = await model(() => answer('noted'))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    await chat.note('the template changed', { id: 'n-1', data: { version: 2 } })
    await chat.note('the template changed', { id: 'n-1' })
    expect(await chat.state()).toEqual({ doing: 'idle', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history)).toEqual(['note the template changed'])

    const again = program()
    expect(await again.unfinished()).toEqual([])
    const later = again.openSession('a', agentFor(llm))
    await later.say('write the quote')
    await atRest(later)
    expect(llm.asked()).toEqual([['user: the template changed + write the quote']])
    await again.close()
    const { history, queue } = await stored(lab.file, 'a')
    expect(lines(history)).toEqual(['note the template changed', 'said write the quote', 'answer noted'])
    expect(history[0]).toMatchObject({ key: 'n-1', data: { version: 2 } })
    expect(queue).toEqual([])
  })

  it('does not interrupt, and is there at the next model call of the same round', async () => {
    const held = gate()
    const llm = await model(async (_messages, n) => {
      if (n > 0) return answer('ok')
      await held.passed
      return use(['work'])
    })
    const chat = program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }))
    const seen = follow(chat)
    await chat.say('go')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.note('by the way')
    held.open()
    await atRest(chat)
    expect(seen.told()).toEqual(['answer ok'])
    expect(llm.asked()[1]!.at(-1)).toBe('user: [done] + by the way')
  })
})

// ---------------------------------------------------------------------------

describe('stopping', () => {
  it('ends a model call, and the next words go on from there', async () => {
    const llm = await model((_messages, n) => (n === 0 ? 'silence' : answer('two')))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('write a long report')
    await until('the model is asked', () => llm.requests.length === 1)
    expect(await chat.stop()).toEqual([])
    expect((await chat.state()).doing).toBe('stopped')
    expect(seen.told()).toEqual(['cut stopped'])
    await chat.say('just tell me what 1 + 1 is')
    await atRest(chat)
    expect(llm.asked()[1]).toEqual(['user: write a long report + just tell me what 1 + 1 is'])
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(['said write a long report', 'stopped', 'said just tell me what 1 + 1 is', 'answer two'])
  })

  it('hands back what the model has not seen, as it was, and the same id can be used again', async () => {
    const held = gate()
    const work = vi.fn(async () => { await held.passed })
    const llm = await model((_messages, n) => (n === 0 ? use(['work']) : answer('ok')))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('work', work)] }))
    await chat.say('go', { id: 'm-1' })
    await until('the tool runs', () => work.mock.calls.length === 1)
    await chat.say([{ type: 'text', text: 'like this' }, PICTURE], { id: 'm-2', data: { files: [1] } })
    await chat.say('without an id')
    await chat.note('a note')
    await chat.say('when you are done', { id: 'r-1', after: true })
    held.open()
    expect(await chat.stop()).toEqual([
      { id: 'm-2', words: [{ type: 'text', text: 'like this' }, PICTURE], data: { files: [1] } },
      { words: 'without an id' },
    ])
    // What waits for the work to be done is neither lost nor handed back, and does not wake it.
    expect(await chat.state()).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [{ id: 'r-1', words: 'when you are done' }] })
    expect(llm.requests).toHaveLength(1)

    await chat.say('like that', { id: 'm-2' })
    await until('everything is answered', () => llm.requests.length === 3)
    await atRest(chat)
    expect(last(llm.requests[1]!.body.messages)).toBe('user: [done] + a note + like that')
    expect(last(llm.requests[2]!.body.messages)).toBe('user: when you are done')
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history)).toEqual([
      'said go', 'note a note', 'stopped', 'tool work: done', 'said like that', 'answer ok',
      'said when you are done', 'answer ok',
    ])
  })

  it('tells a running tool, waits for it, and does not make that call again with the next words', async () => {
    const aborted = vi.fn()
    const work = vi.fn((_input: unknown, { abortSignal }: { abortSignal?: AbortSignal }) => new Promise((resolve) => {
      abortSignal!.addEventListener('abort', () => {
        aborted()
        setTimeout(() => resolve({ data: 'left at page 3', isError: true }), 30)
      })
    }))
    const llm = await model((_messages, n) => (n === 0 ? use(['work']) : answer('two')))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('work', work)] }))
    await chat.say('do the work')
    await until('the tool runs', () => work.mock.calls.length === 1)
    await chat.stop()
    expect(aborted).toHaveBeenCalledTimes(1)
    await chat.say('never mind, what is 1 + 1')
    await atRest(chat)
    expect(work).toHaveBeenCalledTimes(1)
    const told = 'Tool "work" was stopped by the user before it was done. Part of its work may have been done. It ended with: left at page 3'
    expect(llm.asked()[1]).toEqual(['user: do the work', 'assistant: <work>', `user: [${told}] + never mind, what is 1 + 1`])
    await oma.close()
    const { history } = await stored(lab.file, 'a')
    expect(lines(history)).toEqual(
      ['said do the work', 'stopped', `tool work: ${told}`, 'said never mind, what is 1 + 1', 'answer two'])
    expect(history[2]!.detail).toMatchObject({ tool: 'work', input: {}, ok: false, stopped: true })
  })

  it('keeps what a tool did when it finished all the same', async () => {
    const held = gate()
    const work = vi.fn(async () => { await held.passed; return 'sent' })
    const gated = vi.fn()
    const llm = await model((_messages, n) => (n === 0 ? use(['send'], ['ask first']) : answer('ok')))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [tool('send', work), tool('ask first', gated)],
      onToolCall: ({ toolName }) => (toolName === 'send' ? { action: 'allow' } : new Promise(() => {})),
    }))
    await chat.say('send it')
    await until('the tool runs', () => work.mock.calls.length === 1)
    const stopping = chat.stop()
    await sleep(20)
    held.open()
    await stopping
    await chat.goOn()
    await atRest(chat)
    expect(work).toHaveBeenCalledTimes(1)
    expect(gated).not.toHaveBeenCalled()
    expect(last(llm.requests[1]!.body.messages))
      .toBe('user: [sent] + [Tool "ask first" was stopped by the user before it began. Nothing was done.]')
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history).slice(0, 3)).toEqual(['said send it', 'stopped', 'tool send: sent'])
  })

  it('returns once the work at hand is at rest, and new words said meanwhile neither hold it up nor undo it', async () => {
    const [tools, second] = [gate(), gate()]
    const work = vi.fn(async () => { await tools.passed })
    const llm = await model(async (_messages, n) => {
      if (n === 0) return use(['work'])
      await second.passed
      return answer('on it')
    })
    const chat = program().openSession('a', agentFor(llm, { customTools: [tool('work', work)] }))
    const seen = follow(chat)
    await chat.say('go')
    await until('the tool runs', () => work.mock.calls.length === 1)
    const stopping = chat.stop()
    await sleep(10)
    await chat.say('something new')
    expect(llm.requests).toHaveLength(1)
    tools.open()
    expect(await stopping).toEqual([])
    expect(seen.told()).toEqual([])
    second.open()
    await atRest(chat)
    expect(seen.told()).toEqual(['answer on it'])
    expect(work).toHaveBeenCalledTimes(1)
    expect(llm.requests).toHaveLength(2)
  })

  it('does not wait for ever for a tool that does not listen, and does not want its result any more', async () => {
    const held = gate()
    const deaf = vi.fn(async () => { await held.passed; return 'too late' })
    const llm = await model((_messages, n) => (n === 0 ? use(['deaf'], ['quick']) : answer('ok')))
    const oma = lab.program({ stopWaitMs: 50 })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('deaf', deaf), tool('quick', () => 'done')] }))
    const seen = follow(chat)
    await chat.say('go')
    await until('the tool runs', () => deaf.mock.calls.length === 1)
    await chat.say('and this', { id: 'm-2' })
    expect(await chat.stop()).toEqual([{ id: 'm-2', words: 'and this' }])
    expect(await chat.state()).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })

    await chat.say('something else')
    await atRest(chat)
    held.open()
    await sleep(20)
    await chat.say('thanks')
    await atRest(chat)
    expect(deaf).toHaveBeenCalledTimes(1)
    const told = 'Tool "deaf" was stopped by the user before it was done. Part of its work may have been done. '
      + 'It did not stop when it was told to, so it may still be running.'
    expect(llm.asked().at(-1)).toEqual([
      'user: go', 'assistant: <deaf> + <quick>', `user: [${told}] + [done] + something else`, 'assistant: ok', 'user: thanks',
    ])
    expect(seen.told()).toEqual(['answer ok', 'answer ok'])
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history)).toEqual([
      'said go', 'tool quick: done', 'stopped', `tool deaf: ${told}`, 'said something else', 'answer ok', 'said thanks', 'answer ok',
    ])
  })

  it('hands back only what was there when it was called, and not what is said again meanwhile', async () => {
    const held = gate()
    const work = vi.fn(async () => { await held.passed })
    const llm = await model((_messages, n) => (n === 0 ? use(['work']) : answer('ok')))
    const chat = program().openSession('a', agentFor(llm, { customTools: [tool('work', work)] }))
    await chat.say('go')
    await until('the tool runs', () => work.mock.calls.length === 1)
    await chat.say('one', { id: 'm-1' })
    await chat.say('two', { id: 'm-2' })
    const stopping = chat.stop()
    await sleep(10)
    // Still there, because nobody has them yet.
    expect((await chat.state()).unread.map(({ id }) => id)).toEqual(['m-1', 'm-2'])
    await chat.say('three', { id: 'm-3' })
    await chat.say('two', { id: 'm-2' })
    held.open()
    expect(await stopping).toEqual([{ id: 'm-1', words: 'one' }])
    await atRest(chat)
    expect(last(llm.requests[1]!.body.messages)).toBe('user: [done] + two + three')
    expect(llm.requests).toHaveLength(2)
  })

  it('keeps its order with words said at the same moment', async () => {
    const llm = await model((messages) => answer(`re: ${last(messages)}`))
    const chat = program().openSession('a', agentFor(llm))
    const seen = follow(chat)
    const [, unread] = await Promise.all([chat.say('before'), chat.stop(), chat.say('after')])
    await atRest(chat)
    // `before` may have reached the model already. What was handed back did not.
    const given = unread.map(({ words }) => words)
    expect(llm.asked().at(-1)).toEqual([given.length ? 'user: after' : 'user: before + after'])
    expect(seen.told().filter((line) => line.startsWith('answer'))).toHaveLength(1)
  })

  it.each(['stop', 'startOver'] as const)('right after a restart, before the work has been taken up again: %s', async (how) => {
    const held = gate()
    const work = vi.fn(async () => { await held.passed })
    const llm = await model((_messages, n) => (n === 0 ? use(['work']) : answer('ok')))
    const agent = agentFor(llm, { customTools: [tool('work', work)] })
    const first = lab.program({ stopWaitMs: 10 })
    await first.openSession('a', agent).say('go')
    await until('the tool runs', () => work.mock.calls.length === 1)
    await first.close()
    held.open()
    const second = program()
    const chat = second.openSession('a', agent)
    await chat[how]()
    expect((await chat.state()).doing).toBe(how === 'stop' ? 'stopped' : 'idle')
    await second.close()
    // Whether it was done is not known any more, and it has to say so right away.
    const call = expect.stringContaining('Part of its work may have been done')
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(how === 'stop' ? ['said go', 'stopped', call] : ['said go', call, 'fresh'])

    const again = program().openSession('a', agent)
    await again.say('and now')
    await atRest(again)
    expect(work).toHaveBeenCalledTimes(1)
    expect(llm.asked()[1]).toEqual(how === 'stop' ? ['user: go', 'assistant: <work>', call] : ['user: and now'])
  })

  it('lasts, also when there was nothing to stop', async () => {
    const llm = await model(() => answer('hello again'))
    const first = program()
    await first.openSession('a', agentFor(llm)).stop()
    await first.close()
    const second = program()
    const chat = second.openSession('a', agentFor(llm))
    await chat.say('later', { after: true })
    await chat.note('a note')
    expect(await chat.state()).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [{ words: 'later' }] })
    expect(await second.unfinished()).toEqual([])
    await chat.say('hello')
    await until('both are answered', () => llm.requests.length === 2)
    expect(llm.asked()[0]).toEqual(['user: a note + hello'])
  })

  it('does not leave words stuck that were being answered: the same id again sets them going, once', async () => {
    const llm = await model((_messages, n) => (n === 0 ? 'silence' : answer('the report')))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('write the report', { id: 'r-1' })
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.stop()
    await chat.say('write the report', { id: 'r-1' })
    await atRest(chat)
    expect(seen.told()).toEqual(['cut stopped', 'answer the report'])
    expect(llm.asked()[1]).toEqual(['user: write the report'])
    // Answered now, so the same words again do not wake it.
    await chat.stop()
    await chat.say('write the report', { id: 'r-1' })
    expect((await chat.state()).doing).toBe('stopped')
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history).filter((line) => line.startsWith('said'))).toHaveLength(1)
  })
})

describe('a store that takes its time', () => {
  /** As a database on another machine would. */
  class SlowStore extends MemorySessionStore {
    delay = 0
    override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
      if (this.delay > 0) await sleep(this.delay)
      return super.commit(...args)
    }
  }

  const slowly = async (...script: Parameters<typeof startModel>) => {
    const llm = await model(...script)
    const store = new SlowStore()
    const oma = new OpenMultiAgent({ store }, { retryDelaysMs: [60_000] })
    return { llm, store, oma, chat: oma.openSession('a', agentFor(llm)) }
  }

  it('words that are being stored while the model call fails are not kept waiting for the next try', async () => {
    const held = gate()
    const { llm, store, oma, chat } = await slowly(async (_messages, n) => {
      if (n > 0) return answer('ok')
      await held.passed
      return { status: 503 }
    })
    await chat.say('one')
    await until('the model is asked', () => llm.requests.length === 1)
    store.delay = 100
    const saying = chat.say('two')
    held.open()
    await saying
    store.delay = 0
    await until('it is asked again', () => llm.requests.length === 2, 2_000)
    expect((await atRest(chat)).doing).toBe('idle')
    expect(llm.asked()[1]).toEqual(['user: one + two'])
    await oma.close()
  })

  it('words that are being handed back do not reach the model', async () => {
    const { llm, store, oma, chat } = await slowly((messages) => answer(`re: ${last(messages)}`))
    await chat.say('one')
    await atRest(chat)
    store.delay = 30
    const saying = chat.say('two')
    const stopping = chat.stop()
    await saying
    expect(await stopping).toEqual([{ words: 'two' }])
    expect(await chat.state()).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    store.delay = 0
    await chat.say('three')
    await atRest(chat)
    expect(llm.asked()[1]).toEqual(['user: one', 'assistant: re: user: one', 'user: three'])
    await oma.close()
  })
})

describe('going on and starting over', () => {
  it('does not go on when it is stopped at the same moment', async () => {
    const llm = await model((_messages, n) => (n === 0 ? 'silence' : answer('done')))
    const chat = program().openSession('a', agentFor(llm))
    await chat.say('go')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.stop()
    await Promise.all([chat.goOn(), chat.stop()])
    expect((await chat.state()).doing).toBe('stopped')
    await sleep(20)
    expect(llm.requests).toHaveLength(1)
  })

  it('goes on after a stop with what it was doing', async () => {
    const llm = await model((_messages, n) => (n === 0 ? 'silence' : answer('done')))
    const first = program()
    const chat = first.openSession('a', agentFor(llm))
    await chat.say('go')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.stop()
    await first.close()
    const again = program().openSession('a', agentFor(llm))
    expect((await again.state()).doing).toBe('stopped')
    await again.goOn()
    await atRest(again)
    expect(llm.asked()).toEqual([['user: go'], ['user: go']])
  })

  it('has nothing to go on with when everything is answered', async () => {
    const llm = await model(() => answer('ok'))
    const chat = program().openSession('a', agentFor(llm))
    await chat.goOn()
    await chat.say('go')
    await atRest(chat)
    await chat.stop()
    await chat.goOn()
    expect((await chat.state()).doing).toBe('idle')
    expect(llm.requests).toHaveLength(1)
  })

  it('starts over: the model knows nothing, the history everything, and unread words come first', async () => {
    const work = vi.fn((_input: unknown, { abortSignal }: { abortSignal?: AbortSignal }) => new Promise((resolve) => {
      abortSignal!.addEventListener('abort', () => resolve({ data: 'aborted', isError: true }))
    }))
    const llm = await model((messages, n) => (n === 1 ? use(['work']) : answer(`re: ${last(messages)}`)))
    const oma = program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('work', work)] }))
    await chat.say('one')
    await atRest(chat)
    await chat.say('two')
    await until('the tool runs', () => work.mock.calls.length === 1)
    await chat.say('three')
    await chat.startOver()
    await atRest(chat)
    expect(llm.asked().at(-1)).toEqual(['user: three'])
    expect(work).toHaveBeenCalledTimes(1)
    await oma.close()
    const { history, context } = await stored(lab.file, 'a')
    expect(lines(history)).toEqual([
      'said one', 'answer re: user: one', 'said two',
      expect.stringContaining('tool work: Tool "work" was stopped'), 'fresh', 'said three', 'answer re: user: three',
    ])
    expect(context).toHaveLength(2)
  })

  it('starts over from a stop or a failure too, and a stop that comes after it holds', async () => {
    const llm = await model((_messages, n) => (n === 0 ? { status: 401 } : n === 1 ? 'silence' : answer('ok')))
    const chat = program().openSession('a', agentFor(llm))
    await chat.say('one')
    expect((await atRest(chat)).doing).toBe('failed')
    await chat.startOver()
    expect(await chat.state()).toEqual({ doing: 'idle', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    await chat.say('two')
    await until('the model is asked', () => llm.requests.length === 2)
    await Promise.all([chat.startOver(), chat.stop()])
    expect((await chat.state()).doing).toBe('stopped')
    await chat.say('three')
    await atRest(chat)
    expect(llm.asked().at(-1)).toEqual(['user: three'])
  })

  it('starts over from a stop that is still going on, and goes on with what nobody has answered yet', async () => {
    const llm = await model((_messages, n) => (n === 0 ? 'silence' : answer('ok')))
    const chat = program().openSession('a', agentFor(llm))
    await chat.say('one')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.say('two', { after: true })
    await Promise.all([chat.stop(), chat.startOver()])
    expect((await atRest(chat)).doing).toBe('idle')
    expect(llm.asked().at(-1)).toEqual(['user: two'])
  })
})
