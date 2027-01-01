/**
 * What a session tells whoever shows it: the answer while it is written, the
 * history, what the tools are doing, and what it all costs. What the program is
 * asked on the way is in `session-turns.test.ts`.
 */

import { rmSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import { SessionStoreError, type SessionChange } from '../src/session/store.js'
import type { Decision, Entry, Session, SessionAgent, SessionEvent, State, ToolContext } from '../src/session/types.js'
import type { LLMAdapter, TokenUsage } from '../src/types.js'
import { agentFor, answer, atRest, countingFetch, stored, tool, until, use } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, Screen, scripted, told, whole } from './helpers/session-screen.js'

const lab = useLab()
// A disk that one test broke is not broken for the next one.
afterEach(() => { vi.restoreAllMocks() })

const agentWith = (adapter: LLMAdapter, more: Partial<SessionAgent> = {}): SessionAgent =>
  ({ name: 'helper', model: 'scripted-1', adapter, onToolCall: () => ({ action: 'allow' }), ...more })

/** Everything it tells from now on. */
function listen(session: Session): SessionEvent[] {
  const events: SessionEvent[] = []
  session.on((event) => events.push(event))
  return events
}

const sum = (usages: readonly TokenUsage[]): TokenUsage => usages.reduce((total, { input_tokens, output_tokens }) =>
  ({ input_tokens: total.input_tokens + input_tokens, output_tokens: total.output_tokens + output_tokens }), { input_tokens: 0, output_tokens: 0 })

/** A disk that fails from a commit that fits the description on. */
function breakDisk(when: (change: SessionChange) => unknown): { mend(): void } {
  const { commit } = SqliteSessionStore.prototype
  let full = false
  const spy = vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(async function (this: SqliteSessionStore, changes, options) {
    full ||= Boolean(when(changes[0]!))
    if (full) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    return commit.call(this, changes, options)
  })
  return { mend: () => spy.mockRestore() }
}

// ---------------------------------------------------------------------------

describe('an answer while it is written', () => {
  it('is told piece by piece, without the thinking, and is in the state for a window that opens late', async () => {
    const held = gate()
    const chat = lab.program().openSession('a', agentWith(scripted(async function* () {
      yield { reasoning: 'hm' }
      yield 'Once'
      yield ' upon'
      await held.passed
      yield { reasoning: 'hm' }
      yield ' a time'
    })))
    const events = listen(chat)
    await chat.say('tell me a story')
    await until('half of it is there', () => told(events).includes('text  upon'))
    expect(await chat.state()).toMatchObject({ doing: 'working', text: 'Once upon' })
    const late = await Screen.open(chat)
    expect(late.draft).toBe('Once upon')
    held.open()
    expect(await atRest(chat)).not.toHaveProperty('text')
    expect(told(events)).toEqual([
      'entry said tell me a story', 'text Once', 'text  upon', 'text  a time',
      'usage', 'entry answer Once upon a time', 'answer Once upon a time',
    ])
    expect(late.draft).toBe('')
    expect(late.history().map(line)).toEqual(['said tell me a story', 'answer Once upon a time'])
  })

  it('comes over the network in the pieces the provider sends', async () => {
    const llm = await lab.model(() => ({ text: ['Once', ' upon', ' a time'], reasoning: ['hm', ' hm'] }))
    const chat = lab.program().openSession('a', agentFor(llm))
    const events = listen(chat)
    await chat.say('tell me a story')
    await atRest(chat)
    expect(events.flatMap((event) => event.type === 'text' ? event.piece : [])).toEqual(['Once', ' upon', ' a time'])
  })

  it('starts from nothing after what was said on the way to the tools', async () => {
    const held = gate()
    const chat = lab.program().openSession('a', agentWith(scripted(async function* (n) {
      if (n === 0) {
        yield 'Let me look.'
        return { calls: [['look']] }
      }
      yield 'It is'
      await held.passed
      yield ' here.'
    }), { customTools: [tool('look', () => 'a key')] }))
    const events = listen(chat)
    await chat.say('where is it')
    await until('the second answer begins', () => told(events).includes('text It is'))
    expect((await chat.state()).text).toBe('It is')
    held.open()
    await atRest(chat)
    expect(told(events)).toEqual([
      'entry said where is it', 'text Let me look.', 'usage', 'entry answer (midway) Let me look.', 'entry tool look: a key',
      'text It is', 'text  here.', 'usage', 'entry answer It is here.', 'answer It is here.',
    ])
  })

  it('leaves out what a summary says', async () => {
    const chat = new OpenMultiAgent().openSession(agentWith(scripted(async function* (_n, messages) {
      yield JSON.stringify(messages).includes('Summarize the following') ? 'IN SHORT' : 'word '.repeat(300)
    }), { contextStrategy: { type: 'summarize', maxTokens: 300 } }))
    const events = listen(chat)
    for (const words of ['one', 'two', 'three']) {
      await chat.say(words)
      await atRest(chat)
    }
    const costs = events.filter(({ type }) => type === 'usage').length
    expect(costs).toBeGreaterThan(3)
    expect(told(events).filter((text) => text.startsWith('answer'))).toHaveLength(3)
    // It is in the history, and no answer.
    expect(told(events).filter((text) => text.includes('IN SHORT'))).toEqual(['entry summary IN SHORT'])
  })

  it('writes nothing and tells no state, however many pieces there are', async () => {
    const commits = vi.spyOn(SqliteSessionStore.prototype, 'commit')
    const oma = lab.program()
    const count = async (pieces: number) => {
      const chat = oma.openSession(`${pieces} pieces`, agentWith(scripted(async function* () {
        for (let i = 0; i < pieces; i++) yield 'x'
      })))
      await chat.state()
      const events = listen(chat)
      commits.mockClear()
      await chat.say('go')
      await atRest(chat)
      const of = (type: SessionEvent['type']) => events.filter((event) => event.type === type).length
      expect(of('text')).toBe(pieces)
      return { commits: commits.mock.calls.length, states: of('state') }
    }
    const one = await count(1)
    expect(one.commits).toBeGreaterThan(0)
    expect(await count(10_000)).toEqual(one)
    commits.mockRestore()
  })
})

describe('what has arrived and does not count', () => {
  /** Says half an answer and then does as told, each time it is asked. */
  const half = (after: () => Promise<void>) => scripted(async function* () {
    yield 'half'
    yield ' of it'
    await after()
    yield ' and the rest'
  })
  const never = () => new Promise<void>(() => {})
  const fail = (status: number) => async () => { throw Object.assign(new Error(`status ${status}`), { status }) }
  const arrived = (events: readonly SessionEvent[]) => until('half of it is there', () => told(events).includes('text  of it'))
  /** What came after the first half of an answer, without the costs. */
  const after = (events: readonly SessionEvent[]): string[] => {
    const all = told(events).filter((text) => text !== 'usage')
    return all.slice(all.indexOf('text  of it') + 1)
  }

  it('because somebody spoke, and then it is asked again', async () => {
    const chat = lab.program().openSession('a', agentWith(half(never)))
    const events = listen(chat)
    await chat.say('go')
    await arrived(events)
    await chat.say('wait')
    await until('it is asked again', () => told(events).filter((text) => text === 'text  of it').length === 2)
    expect(after(events)).toEqual(['cut said', 'entry said wait', 'text half', 'text  of it'])
  })

  it('because somebody starts over, and then nothing is left of it', async () => {
    const chat = lab.program().openSession('a', agentWith(half(never)))
    const events = listen(chat)
    await chat.say('go')
    await arrived(events)
    await chat.startOver()
    expect(after(events)).toEqual(['cut stopped', 'entry fresh'])
    expect(await chat.state()).not.toHaveProperty('text')
  })

  it('because the call is made again, and because that was the last time', async () => {
    const chat = lab.program({ retryDelaysMs: [1, 1] }).openSession('a', agentWith(half(fail(503))))
    const events = listen(chat)
    await chat.say('go')
    expect(await atRest(chat)).not.toHaveProperty('text')
    expect(after(events)).toEqual([
      'cut retry', 'text half', 'text  of it', 'cut retry', 'text half', 'text  of it', 'cut failed', 'error status 503',
    ])
  })

  it('because the provider does not want us, which is no reason to ask again', async () => {
    const chat = lab.program().openSession('a', agentWith(half(fail(401))))
    const events = listen(chat)
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { status: 401 } })
    expect(after(events)).toEqual(['cut failed', 'error status 401'])
  })

  it.each([
    ['what it cost', (change: SessionChange) => change.state?.spent],
    ['the answer', (change: SessionChange) => change.entries?.some(({ kind }) => kind === 'answer')],
  ])('because the store takes no more, when that is %s', async (_what, when) => {
    const llm = await lab.model((_messages, n) => n === 0 ? { text: ['all', ' of it'] } : answer('once more'))
    const chat = lab.program().openSession('a', agentFor(llm))
    const events = listen(chat)
    const disk = breakDisk(when)
    await chat.say('go')
    expect(await atRest(chat)).not.toHaveProperty('text')
    expect(after(events)).toEqual(['cut failed', 'error SESSION_STORE_FULL'])
    disk.mend()
    await chat.goOn()
    await atRest(chat)
    expect((await whole(chat)).map(line)).toEqual(['said go', 'answer once more'])
  })

  it('because the store failed for somebody else, and then an answer that was complete does not count either', async () => {
    const llm = await lab.model((_messages, n) => n === 0 ? { text: ['all', ' of it'] } : answer('once more'))
    const chat = lab.program().openSession('a', agentFor(llm))
    const events = listen(chat)
    const { commit } = SqliteSessionStore.prototype
    let saying: Promise<unknown> | undefined
    // The cost is stored right before the answer. In between, these words cannot be stored.
    const spy = vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(async function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.enqueue && saying) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
      if (changes[0]!.state?.spent && !saying) saying = chat.say('and this').catch((error: unknown) => error)
      return commit.call(this, changes, options)
    })
    await chat.say('go')
    expect((await atRest(chat)).doing).toBe('failed')
    spy.mockRestore()
    expect(await saying).toMatchObject({ code: 'SESSION_STORE_FULL' })
    expect(after(events)).toEqual(['cut failed', 'error SESSION_STORE_FULL'])
    await chat.goOn()
    await atRest(chat)
    expect((await whole(chat)).map(line)).toEqual(['said go', 'answer once more'])
  })

  it('because somebody spoke, even when all of it had arrived, unless it was taken for an answer before that', async () => {
    const outcomes = new Set<string>()
    for (let ticks = 0; ticks < 40; ticks++) {
      let said = false
      // A little later each time, while the answer makes its way into the store.
      const saySomething = async (): Promise<void> => {
        for (let i = 0; i < ticks; i++) await undefined
        await chat.say('wait')
        said = true
      }
      const chat: Session = new OpenMultiAgent().openSession(agentWith(scripted(async function* (n) {
        yield n === 0 ? 'all of it' : 'ok'
        if (n === 0) void saySomething()
      })))
      const window = await Screen.open(chat)
      await chat.say('go')
      await until('it is said', () => said)
      await atRest(chat)
      const history = window.history().map(line).join(', ')
      expect(history).toBe(told(window.events).includes('cut said')
        ? 'said go, said wait, answer ok' : 'said go, answer all of it, said wait, answer ok')
      expect(window.disagreed).toEqual([])
      outcomes.add(history)
    }
    expect(outcomes.size).toBe(2)
  })

  it('because the session is closed, and then it is asked again by the next program', async () => {
    const first = lab.program()
    const chat = first.openSession('a', agentWith(half(never)))
    const events = listen(chat)
    await chat.say('go')
    await arrived(events)
    await first.close()
    expect(after(events)).toEqual(['cut closed'])

    const again = lab.program().openSession('a', agentWith(half(async () => {})))
    const window = await Screen.open(again)
    await atRest(again)
    expect(window.draft).toBe('')
    expect(window.history().map(line)).toEqual(['said go', 'answer half of it and the rest'])
  })

  it('is told after the last of its pieces, although more are always on their way', async () => {
    for (let ticks = 0; ticks < 20; ticks++) {
      const chat = new OpenMultiAgent().openSession(agentWith(scripted(async function* (n) {
        for (let i = 0; i < (n === 0 ? 200 : 1); i++) yield n === 0 ? 'x' : 'ok'
      })))
      const window = await Screen.open(chat)
      let saying: Promise<void> | undefined
      chat.on(({ type }) => {
        // So that it is cut at another point between two pieces each time.
        if (type === 'text') saying ??= (async () => { for (let i = 0; i < ticks; i++) await undefined; await chat.say('wait') })()
      })
      await chat.say('go')
      await until('both are answered', () => window.events.some(({ type }) => type === 'answer'))
      await saying
      const all = told(window.events).filter((text) => text !== 'usage')
      expect(all.slice(all.indexOf('cut said'))).toEqual(['cut said', 'entry said wait', 'text ok', 'entry answer ok', 'answer ok'])
      expect(all.filter((text) => text === 'text x').length).toBeLessThan(200)
      expect(window.disagreed).toEqual([])
    }
  })

  it('is nothing to speak of when nothing had arrived', async () => {
    const chat = lab.program().openSession('a', agentWith(scripted(async function* () {
      throw Object.assign(new Error('status 401'), { status: 401 })
    })))
    const events = listen(chat)
    await chat.say('go')
    await atRest(chat)
    expect(told(events)).toEqual(['entry said go', 'error status 401'])
  })
})

describe('an answer that somebody stops', () => {
  /** As a database on another machine would. */
  class SlowStore extends MemorySessionStore {
    delay = 0
    override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
      if (this.delay > 0) await sleep(this.delay)
      return super.commit(...args)
    }
  }

  it('stays in the history as far as it had come, and the model does not know of it', async () => {
    const llm = scripted(async function* (n, messages) {
      if (n > 0) return void (yield JSON.stringify(messages).includes('half') ? 'I had begun' : 'as you wish')
      yield 'half'
      yield ' of it'
      await new Promise(() => {})
    })
    const first = lab.program()
    const chat = first.openSession('a', agentWith(llm))
    const window = await Screen.open(chat)
    await chat.say('go')
    await until('half of it is there', () => window.draft === 'half of it')
    await chat.stop()
    expect(told(window.events).slice(-4)).toEqual(['cut stopped', 'entry answer (cut) half of it', 'entry stopped', 'usage'])
    expect((await whole(chat))[1]).toEqual({ id: expect.any(Number), at: expect.any(Number), kind: 'answer', words: 'half of it', cut: 'stopped' })
    expect(await chat.state()).not.toHaveProperty('text')
    expect(window.disagreed).toEqual([])
    await chat.say('never mind')
    await atRest(chat)
    expect(window.history().map(line)).toEqual(['said go', 'answer (cut) half of it', 'stopped', 'said never mind', 'answer as you wish'])
  })

  it('leaves no trace when nothing of it had arrived', async () => {
    const llm = await lab.model(() => 'silence')
    const chat = lab.program().openSession('a', agentFor(llm))
    const events = listen(chat)
    await chat.say('go')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.stop()
    expect(told(events).filter((text) => text !== 'usage')).toEqual(['entry said go', 'cut stopped', 'entry stopped'])
  })

  it('has every piece that was told and none that came later, and all of it does not come after the half', async () => {
    const outcomes = new Set<string>()
    for (let ticks = 0; ticks < 60; ticks++) {
      let stopped = false
      const store = new SlowStore()
      const chat: Session = new OpenMultiAgent({ store }).openSession('a', agentWith(scripted(async function* () {
        for (let i = 0; i < 8; i++) {
          yield `${i}`
          // A little later each time, and the store takes longer than all the rest.
          if (i === 2) void (async () => { for (let t = 0; t < ticks; t++) await undefined; store.delay = 2; await chat.stop(); stopped = true })()
        }
      })))
      const window = await Screen.open(chat)
      await chat.say('go')
      await until('it is stopped', () => stopped)
      const { spent } = await chat.state()
      expect(window.disagreed).toEqual([])
      const shown = window.history().map(line).slice(1)
      // Once all of it is there it counts, whether it was stored before the stop or not.
      const pieces = window.events.flatMap((event) => event.type === 'text' ? event.piece : []).join('')
      expect([[`answer (cut) ${pieces}`, 'stopped'], ['answer 01234567', 'stopped'], ['stopped', 'answer 01234567']]).toContainEqual(shown)
      // It costs something all the same.
      expect(spent.input_tokens).toBeGreaterThan(0)
      outcomes.add(shown.join())
    }
    expect([...outcomes].filter((outcome) => outcome.includes('(cut)')).length).toBeGreaterThan(2)
    expect(outcomes).toContain('stopped,answer 01234567')
  }, 20_000)

  it('is not lost when all of it was there, and the store needs longer to take it than a tool would get to stop', async () => {
    const store = new SlowStore()
    const chat: Session = new OpenMultiAgent({ store }, { stopWaitMs: 5 }).openSession('a', agentWith(scripted(async function* () {
      yield 'all of it'
      store.delay = 30
    })))
    const window = await Screen.open(chat)
    // The cost of the answer is stored right before the answer itself, and here two more things come in between.
    const commit = store.commit.bind(store)
    let stopping: Promise<unknown> | undefined
    store.commit = (changes, options) => {
      if (changes[0]!.state?.spent) stopping ??= Promise.all([chat.stop(), chat.note('by the way')])
      return commit(changes, options)
    }
    await chat.say('go')
    await until('it is stopped', () => stopping !== undefined)
    await stopping
    expect(window.history().map(line)).toEqual(['said go', 'stopped', 'note by the way', 'answer all of it'])
    expect(told(window.events).slice(-2)).toEqual(['entry answer all of it', 'answer all of it'])
    expect(window.disagreed).toEqual([])
  })

  it('is nothing at all when all of it was there, and that was blank', async () => {
    const llm = await lab.model(() => ({ reasoning: ['hm'], text: ['\n'], stop: 'max_tokens' }))
    const chat = lab.program().openSession('a', agentFor(llm))
    const window = await Screen.open(chat)
    const { commit } = SqliteSessionStore.prototype
    let stopping: Promise<unknown> | undefined
    vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.state?.spent) stopping ??= chat.stop()
      return commit.call(this, changes, options)
    })
    await chat.say('go')
    await until('it is stopped', () => stopping !== undefined)
    await stopping
    expect(window.history().map(line)).toEqual(['said go', 'stopped'])
    expect(window.draft).toBe('')
    expect(await chat.state()).not.toHaveProperty('text')
    expect(window.disagreed).toEqual([])
  })

  it('has not failed when it failed just then', async () => {
    const store = new SlowStore()
    const held = gate()
    const chat = new OpenMultiAgent({ store }).openSession('a', agentWith(scripted(async function* () {
      yield 'half'
      await held.passed
      throw Object.assign(new Error('status 401'), { status: 401 })
    })))
    const events = listen(chat)
    await chat.say('go')
    await until('half of it is there', () => told(events).includes('text half'))
    store.delay = 30
    const stopping = chat.stop()
    held.open()
    await stopping
    expect(told(events).filter((text) => text !== 'usage').slice(2)).toEqual(['cut stopped', 'entry answer (cut) half', 'entry stopped'])
    expect(await chat.state()).toMatchObject({ doing: 'stopped' })
  })
})

// ---------------------------------------------------------------------------

describe('the history', () => {
  const PICTURE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } } as const

  it('has of each entry what it takes to show it, and nothing of what only the engine has use for', async () => {
    const llm = await lab.model((_messages, n) => n === 0
      ? { ...use(['look', { at: 'the shelf' }], ['fail']), text: ['let me look'] }
      : n === 1 ? use(['hang', { for: 'ever' }]) : answer('found it'))
    const oma = lab.program()
    const hang = vi.fn((_input: unknown, { abortSignal }: ToolContext) =>
      new Promise((resolve) => { abortSignal!.addEventListener('abort', () => resolve({ data: 'left', isError: true })) }))
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [
        tool('look', () => ({ data: { found: ['a key'] }, modelOutput: 'a key' })),
        tool('fail', () => ({ data: 'no such thing', isError: true })),
        tool('hang', hang),
      ],
    }))
    const before = Date.now()
    await chat.note('it is urgent', { id: 'n-1', data: { from: 'me' } })
    await chat.say([{ type: 'text', text: 'where is this' }, PICTURE], { id: 'm-1', data: { files: [1] } })
    await until('the last tool runs', () => hang.mock.calls.length === 1)
    await chat.stop()
    await chat.say('never mind')
    await atRest(chat)
    await chat.startOver()

    const items = await whole(chat)
    const [id, at, callId] = [expect.any(Number), expect.any(Number), expect.any(String)]
    expect(items).toEqual([
      { id, at, kind: 'note', words: 'it is urgent', key: 'n-1', data: { from: 'me' } },
      { id, at, kind: 'said', words: [{ type: 'text', text: 'where is this' }, PICTURE], key: 'm-1', data: { files: [1] }, opens: true },
      { id, at, kind: 'answer', words: 'let me look', midway: true },
      { id, at, kind: 'tool', words: 'a key', data: { found: ['a key'] }, callId, tool: 'look', input: { at: 'the shelf' }, ok: true },
      { id, at, kind: 'tool', words: 'no such thing', callId, tool: 'fail', input: {}, ok: false },
      { id, at, kind: 'stopped' },
      { id, at, kind: 'tool', words: expect.stringContaining('It ended with: left'), callId, tool: 'hang', input: { for: 'ever' }, ok: false, stopped: true },
      // After a stop, these begin a round of their own.
      { id, at, kind: 'said', words: 'never mind', opens: true },
      { id, at, kind: 'answer', words: 'found it' },
      { id, at, kind: 'fresh' },
    ])
    expect(items.map((entry) => entry.id)).toEqual(items.map((entry) => entry.id).sort((a, b) => a - b))
    for (const entry of items) expect(entry.at).toBeGreaterThanOrEqual(before)
  })

  it('has for a screen what the program had to say about a call it denied, and for the model only the reason', async () => {
    const decisions: Decision[] = [
      { action: 'deny', reason: 'not on a Sunday', data: { rule: 'sundays', until: new Date(0) } },
      { action: 'deny', reason: 'just no' }, { action: 'deny', data: null }, { action: 'allow' },
    ]
    const llm = await lab.model((_messages, n) => (n === 0 ? use(...Array(4).fill(['work', {}, 'same'] as const)) : answer('ok')))
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('work', () => ({ data: { done: true }, modelOutput: 'done' }))], onToolCall: () => decisions.shift()!,
    }))
    await chat.say('go')
    await atRest(chat)
    const calls = (await whole(chat)).filter((entry) => entry.kind === 'tool')
    expect(calls.map(({ ok, words, data }) => ({ ok, words, data }))).toEqual([
      { ok: false, words: expect.stringContaining('not on a Sunday'), data: { rule: 'sundays', until: '1970-01-01T00:00:00.000Z' } },
      { ok: false, words: expect.stringContaining('just no'), data: undefined },
      { ok: false, words: expect.any(String), data: null },
      { ok: true, words: 'done', data: { done: true } },
    ])
    expect(JSON.stringify(llm.requests[1]!.body.messages)).not.toContain('sundays')
  })

  it('is read a page at a time, from the newest back, and each page in the order things happened', async () => {
    const llm = await lab.model((messages) => answer(`${messages.length}`))
    const chat = lab.program().openSession('a', agentFor(llm))
    for (let i = 0; i < 55; i++) await chat.note(`n${i}`)
    const words = (items: readonly Entry[]) => items.map((entry) => entry.kind === 'note' ? entry.words : entry.kind)
    const all = Array.from({ length: 55 }, (_, i) => `n${i}`)
    expect(words((await chat.history()).items)).toEqual(all)

    const last = await chat.history({ limit: 20 })
    expect(words(last.items)).toEqual(all.slice(35))
    const middle = await chat.history({ limit: 20, before: last.earlier })
    expect(words(middle.items)).toEqual(all.slice(15, 35))
    const first = await chat.history({ limit: 20, before: middle.earlier })
    expect(words(first.items)).toEqual(all.slice(0, 15))
    expect(first).not.toHaveProperty('earlier')

    // 100 unless told otherwise, and the pages do not move when something is added.
    for (let i = 55; i < 110; i++) await chat.note(`n${i}`)
    expect((await chat.history()).items).toHaveLength(100)
    expect(await chat.history({ limit: 20, before: last.earlier })).toEqual(middle)
  })

  it('is empty at first, does not take a page that makes no sense, and is closed with the session', async () => {
    const oma = lab.program()
    const chat = oma.openSession('a', agentWith(scripted(async function* () {})))
    expect(await chat.history()).toEqual({ items: [] })
    await expect(chat.history({ limit: 0 })).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
    await expect(chat.history({ before: -1 })).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
    expect((await chat.state()).doing).toBe('idle')
    await oma.close()
    await expect(chat.history()).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
  })
})

describe('new entries', () => {
  it('are told when they are stored, exactly as the history has them, and before what comes of them', async () => {
    const llm = await lab.model((_messages, n) => n === 0 ? { ...use(['work', { a: [1, { b: null }] }]), text: ['on it'] } : answer('done'))
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('work', () => ({ data: { at: new Date(0), left: undefined }, modelOutput: [{ type: 'text', text: 'ok' }] }))],
    }))
    const found: Promise<boolean>[] = []
    const entries: unknown[] = []
    chat.on((event) => {
      if (event.type !== 'entry') return
      entries.push(event.entry)
      found.push(chat.history().then(({ items }) => items.some(({ id }) => id === event.entry.id)))
    })
    const events = listen(chat)
    await chat.note('first', { id: 'n', data: null })
    await chat.say('go', { id: 'm', data: { x: 1 } })
    await atRest(chat)
    await chat.stop()
    await chat.startOver()
    expect(entries).toEqual(await whole(chat))
    expect(entries).toHaveLength(7)
    expect(await Promise.all(found)).toEqual(Array(7).fill(true))
    expect(told(events).slice(-5)).toEqual(['usage', 'entry answer done', 'answer done', 'entry stopped', 'entry fresh'])
  })

  /** What was told without anything in between. */
  const inGoes = (chat: Session): string[][] => {
    const goes: string[][] = [[]]
    chat.on((event) => {
      if (event.type === 'text' || event.type === 'usage') return
      goes.at(-1)!.push(event.type === 'state' ? `state ${event.state.doing}` : told([event])[0]!)
      queueMicrotask(() => { if (goes.at(-1)!.length > 0) goes.push([]) })
    })
    return goes
  }

  it('come in one go with what came of them, and the state was the new one already when the first of them came', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? { ...use(['work']), text: ['on it'] } : answer('done')))
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'ok')] }))
    const goes = inGoes(chat)
    const seen: [what: string, unread: number, calls: number, text: string | undefined][] = []
    chat.on((event) => {
      if (event.type !== 'entry') return
      // At this very moment: a listener is told before `on` returns.
      let state!: State
      chat.on((first) => { if (first.type === 'state') state ??= first.state })()
      seen.push([told([event])[0]!, state.unread.length, state.calls.length, state.text])
    })
    await chat.say('go')
    await atRest(chat)
    await chat.note('thanks')
    await chat.stop()
    await chat.startOver()
    expect(goes.filter((go) => go.some((what) => what.startsWith('entry')))).toEqual([
      ['entry said go', 'state working'],
      ['entry answer (midway) on it', 'state working'],
      ['entry tool work: ok', 'state working'],
      ['entry answer done', 'answer done', 'state idle'],
      ['entry note thanks'],
      ['entry stopped', 'state stopped'],
      ['entry fresh', 'state idle'],
    ])
    expect(seen).toEqual([
      ['entry said go', 0, 0, undefined], ['entry answer (midway) on it', 0, 1, undefined], ['entry tool work: ok', 0, 0, undefined],
      ['entry answer done', 0, 0, undefined], ['entry note thanks', 0, 0, undefined], ['entry stopped', 0, 0, undefined], ['entry fresh', 0, 0, undefined],
    ])
    expect((await chat.state()).doing).toBe('idle')
  })

  it('come in one go with an error too', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? answer('half') : { status: 401 }))
    const chat = lab.program().openSession('a', agentFor(llm), { onTurn: () => ({ stop: 'not good enough' }) })
    const goes = inGoes(chat)
    await chat.say('go')
    await atRest(chat)
    await chat.goOn()
    await atRest(chat)
    await chat.stop()
    expect(goes.slice(-7, -1)).toEqual([
      ['entry said go', 'state working'],
      ['entry answer (midway) half', 'entry halt not good enough', 'error SESSION_HALTED', 'state failed'],
      ['state working'],
      ['entry nudge Go on.'],
      [expect.stringMatching(/^error 401/), 'state failed'],
      ['entry stopped', 'state stopped'],
    ])
  })

  it('come in one go with the state also when a tool does not listen, which may take a while to come to rest', async () => {
    const held = gate()
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['deaf']) : n === 1 ? use(['deaf']) : answer('ok')))
    let calls = 0
    const chat = lab.program({ stopWaitMs: 30 }).openSession('a', agentFor(llm, {
      customTools: [tool('deaf', () => { calls++; return calls === 1 ? held.passed : new Promise(() => {}) })],
    }))
    const goes = inGoes(chat)
    await chat.say('go')
    await until('the tool runs', () => calls === 1)
    const disk = breakDisk(() => true)
    await expect(chat.note('by the way')).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    expect(goes.at(-2)).toEqual(['error SESSION_STORE_FULL', 'state failed'])
    expect(await chat.state()).toMatchObject({ doing: 'failed', error: { code: 'SESSION_STORE_FULL' }, calls: [{ tool: 'deaf' }] })
    disk.mend()
    await chat.goOn()
    expect(await chat.state()).toMatchObject({ doing: 'working', calls: [{ tool: 'deaf' }] })
    held.open()
    await until('the tool runs again', () => calls === 2)
    const stopping = chat.stop()
    await until('it says so', () => goes.at(-2)!.includes('state stopped'))
    expect(goes.at(-2)).toEqual(['entry stopped', 'state stopped'])
    expect(await chat.state()).toMatchObject({ doing: 'stopped', calls: [{ tool: 'deaf' }] })
    await stopping
    expect(goes.at(-2)).toEqual([expect.stringMatching(/^entry tool deaf: .*may still be running/), 'state stopped'])
    expect(await chat.state()).toMatchObject({ doing: 'stopped', calls: [] })
  })

  it('come with a state that has no next try any more, when somebody stops it while it waits for that', async () => {
    const chat = lab.program({ retryDelaysMs: [60_000] }).openSession('a', agentWith(scripted(async function* () {
      throw Object.assign(new Error('status 503'), { status: 503 })
    })))
    await chat.say('go')
    await until('it waits', async () => (await chat.state()).retryAt !== undefined)
    const events = listen(chat)
    await chat.stop()
    expect(events.flatMap((event) => event.type === 'state' ? [[event.state.doing, 'retryAt' in event.state]] : []))
      .toEqual([['working', true], ['stopped', false]])
  })

  it('do not come any more once the session has failed: words that it had not taken in by then wait', async () => {
    const llm = await lab.model(() => answer('ok'))
    const noting: Promise<unknown>[] = []
    const chat: Session = lab.program().openSession('a', () => {
      // Right before the words are taken in, so these have to wait until it is stored.
      if (noting.length === 0) noting.push(chat.note('by the way').catch((error: unknown) => error))
      return agentFor(llm)
    })
    const { commit } = SqliteSessionStore.prototype
    vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(async function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.entries?.every(({ kind }) => kind !== 'note')) return commit.call(this, changes, options)
      // There is room for everything but the note.
      await sleep(5)
      throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
    })
    await chat.say('go')
    await until('the agent is asked for', () => noting.length === 1)
    expect(await noting[0]).toMatchObject({ code: 'SESSION_STORE_FULL' })
    await sleep(5)
    expect(await chat.state()).toMatchObject({ doing: 'failed', unread: [{ words: 'go' }] })
    expect(await whole(chat)).toEqual([])
    await chat.goOn()
    await atRest(chat)
    expect((await whole(chat)).map(line)).toEqual(['said go', 'answer ok'])
  })

  it('and the history together miss nothing and have nothing twice, whenever a window opens', async () => {
    const steps = 20
    const llm = await lab.model((messages) =>
      messages.length < 2 * steps ? { ...use(['work', { n: messages.length }], ['work']), text: ['on', ' it'] } : { text: ['all', ' done'] })
    const opening: Promise<Screen>[] = []
    const chat: Session = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('work', async () => {
        // Some time after this, when the session may be anywhere.
        opening.push(sleep(Math.random() * 10).then(() => Screen.open(chat)))
        if (opening.length % 4 === 0) await chat.note(`window ${opening.length}`)
      })],
    }))
    await chat.say('go')
    await atRest(chat)
    const windows = await Promise.all(opening)
    const all = await whole(chat)
    // The words, the last answer, the notes, and for each step what was said and done.
    expect(all).toHaveLength(2 + steps / 2 + 3 * steps)
    const inTheMiddle = windows.filter(({ events }) => events.filter(({ type }) => type === 'entry').length > 5)
    expect(inTheMiddle.length).toBeGreaterThan(steps)
    for (const window of windows) {
      expect(window.history()).toEqual(all)
      expect(window.draft).toBe('')
      const ids = window.events.flatMap((event) => event.type === 'entry' ? event.entry.id : [])
      expect(ids).toEqual([...new Set(ids)].sort((a, b) => a - b))
    }
  })

  it('are not told again after a restart, except those that only the restart could add', async () => {
    // What a crash leaves while a stop waits for a tool.
    const call = { type: 'tool_use', id: 'x', name: 'work', input: { n: 1 } } as const
    const store = new MemorySessionStore()
    await store.commit([{
      session: 'a',
      state: { stopped: true },
      entries: [{ kind: 'said', words: 'go', detail: { opens: true } }, { kind: 'stopped' }],
      context: { from: 0, items: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }, { role: 'assistant', content: [call] }] },
      loop: {
        state: {
          taskId: 'a', assignee: 'a', phase: 'executing_tools', turns: 1, tokenUsage: { input_tokens: 1, output_tokens: 1 },
          pendingToolCalls: [{ call }], callIds: ['c-1'], stopping: true,
        },
      },
    }])
    const chat = new OpenMultiAgent({ store }).openSession('a', agentWith(scripted(async function* () {})))
    const events = listen(chat)
    await chat.state()
    const all = await whole(chat)
    expect(all.map(line)).toEqual(['said go', 'stopped', expect.stringMatching(/^tool work: .*may have been done/)])
    expect(all[2]).toMatchObject({ callId: 'c-1', input: { n: 1 }, ok: false, stopped: true })
    expect(events).toEqual([{ type: 'state', state: await chat.state() }, { type: 'entry', entry: all[2] }])
  })

  it('are told until the very end, like the result of a tool that can only be stored when the session is closed', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['work']) : answer('ok')))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('work', () => 'done')] }))
    const window = await Screen.open(chat)
    const disk = breakDisk((change) => change.entries?.some(({ kind }) => kind === 'tool'))
    await chat.say('go')
    expect((await atRest(chat)).doing).toBe('failed')
    expect(window.history().map(line)).toEqual(['said go'])
    disk.mend()
    await oma.close()
    expect(window.history().map(line)).toEqual(['said go', 'tool work: done'])
    expect(window.events.at(-1)).toMatchObject({ type: 'state', state: { calls: [] } })
    expect((await stored(lab.file, 'a')).history).toHaveLength(2)
  })

  it('and the state are copies, so neither a listener nor a tool can change what was said', async () => {
    const inputs: unknown[] = []
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['work', { to: ['me'] }]) : answer('ok')))
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('work', (input) => {
        inputs.push(structuredClone(input))
        ;(input['to'] as string[]).push('nobody')
      })],
      onToolCall: async () => { await sleep(5); return { action: 'allow' } },
    }))
    chat.on((event) => {
      const input = event.type === 'state' ? event.state.calls[0]?.input
        : event.type === 'entry' && event.entry.kind === 'tool' ? event.entry.input : undefined
      if (input) (input as { to: string[] }).to.push('everybody')
      if (event.type !== 'state') return
      (event.state.spent as { input_tokens: number }).input_tokens = 0
      for (const { words, data } of event.state.unread) {
        if (typeof words !== 'string') Object.assign(words[0]!, { text: 'nothing' })
        Object.assign(data ?? {}, { from: 'nobody' })
      }
    })
    await chat.say('go')
    await chat.say([{ type: 'text', text: 'and then' }], { after: true, data: { from: 'me' } })
    const { spent } = await atRest(chat)
    expect(inputs).toEqual([{ to: ['me'] }])
    expect(spent).toEqual({ input_tokens: 1_500, output_tokens: 300 })
    expect(llm.requests[1]!.body.messages[1].content).toEqual([expect.objectContaining({ input: { to: ['me'] } })])
    expect(llm.asked().at(-1)!.at(-1)).toBe('user: and then')
    const all = await whole(chat)
    expect(all.find(({ kind }) => kind === 'tool')).toMatchObject({ input: { to: ['me'] } })
    expect(all.at(-2)).toMatchObject({ kind: 'said', words: [{ type: 'text', text: 'and then' }], data: { from: 'me' } })
  })
})

// ---------------------------------------------------------------------------

describe('whoever listens', () => {
  const states = (events: readonly SessionEvent[]): string[] =>
    events.flatMap((event) => event.type === 'state' ? `state ${event.state.doing}` : told([event]))

  it('begins with the state, and if that is in the middle of an event, goes on with the next one', async () => {
    const chat = lab.program().openSession('a', agentWith(scripted(async function* () {
      yield 'Hel'
      yield 'lo'
    })))
    const all = listen(chat)
    await chat.state()
    const opened: { readonly within: string; readonly window: Promise<Screen>; readonly before: number }[] = []
    chat.on(({ type }) => {
      if (opened.every(({ within }) => within !== type)) opened.push({ within: type, before: all.length, window: Screen.open(chat) })
    })
    await chat.say('go')
    await atRest(chat)
    expect(opened.map(({ within }) => within)).toEqual(['state', 'entry', 'text', 'usage', 'answer'])
    for (const { window, before } of opened) {
      const { events, disagreed, ...screen } = await window
      expect(events[0]).toMatchObject({ type: 'state' })
      expect(events.slice(1)).toEqual(all.slice(before))
      expect([disagreed, screen.draft]).toEqual([[], ''])
    }
  })

  it('hears nothing more after going away, not even the rest of the event that somebody else is being told', async () => {
    const chat = new OpenMultiAgent().openSession(agentWith(scripted(async function* () { yield 'ok' })))
    await chat.state()
    let leave = (): void => {}
    chat.on(({ type }) => { if (type === 'text') leave() })
    const events: SessionEvent[] = []
    leave = chat.on((event) => events.push(event))
    await chat.say('go')
    await atRest(chat)
    expect(told(events)).toEqual(['entry said go'])
  })

  it('does no harm by failing, whether at once or later', async () => {
    const chat = lab.program().openSession('a', agentWith(scripted(async function* () { yield 'ok' })))
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    chat.on(() => { throw new Error('at once') })
    chat.on(async () => { throw new Error('later') })
    const events = listen(chat)
    await chat.say('go')
    await atRest(chat)
    await sleep(5)
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
    expect(told(events)).toEqual(['entry said go', 'text ok', 'usage', 'entry answer ok', 'answer ok'])
  })

  it('is told once that the session cannot be read, and not again because it then asked for the state', async () => {
    writeFileSync(lab.file, 'this is no database\n'.repeat(100))
    const chat = lab.program().openSession('a', agentWith(scripted(async function* () { yield 'ok' })))
    const events: SessionEvent[] = []
    chat.on((event) => {
      // The limit is there so that this ends when it does not work.
      if (events.push(event) < 1_000) chat.state().catch(() => {})
    })
    const unreadable = { code: 'SESSION_STORE_NOT_A_STORE' }
    await expect(chat.state()).rejects.toMatchObject(unreadable)
    await expect(chat.history()).rejects.toMatchObject(unreadable)
    await sleep(20)
    expect(states(events)).toEqual(['error SESSION_STORE_NOT_A_STORE'])
    rmSync(lab.file)
    await chat.say('go')
    await atRest(chat)
    expect(states(events).slice(1, 4)).toEqual(['state idle', 'state working', 'entry said go'])
  })

  it.each([
    ['said that it had died too often', { crashes: 4 }, {}, ['state failed', 'error SESSION_KEEPS_CRASHING']],
    ['found out what became of a tool', { stopped: true }, { phase: 'executing_tools', stopping: true }, ['state stopped', expect.stringMatching(/^entry tool work: /)]],
  ] as const)('begins with the state although the session has just %s, also when it is closed right away', async (_what, state, loop, expected) => {
    const call = { type: 'tool_use', id: 'x', name: 'work', input: {} } as const
    for (const close of [false, true]) {
      const store = new MemorySessionStore()
      await store.commit([{
        session: 'a',
        state,
        entries: [{ kind: 'said', words: 'go', detail: { opens: true } }],
        context: { from: 0, items: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }, { role: 'assistant', content: [call] }] },
        loop: {
          state: {
            taskId: 'a', assignee: 'a', phase: 'awaiting_model', turns: 1, tokenUsage: { input_tokens: 1, output_tokens: 1 },
            pendingToolCalls: [{ call }], callIds: ['c-1'], ...loop,
          },
        },
      }])
      const oma = new OpenMultiAgent({ store })
      const chat = oma.openSession('a', agentWith(scripted(async function* () {})))
      const events = listen(chat)
      if (!close) await chat.state()
      await oma.close()
      expect(states(events)).toEqual(expected)
    }
  })

  it('is told all that belongs together, even if somebody closes the session in the middle of it', async () => {
    const oma = lab.program()
    const chat = oma.openSession('a', agentWith(scripted(async function* () { yield 'ok' })))
    let closing: Promise<void> | undefined
    chat.on((event) => { if (event.type === 'entry' && event.entry.kind === 'answer') closing = oma.close() })
    const events = listen(chat)
    await chat.say('go')
    await until('it is closed', () => closing !== undefined)
    await closing
    expect(states(events).slice(-3)).toEqual(['entry answer ok', 'answer ok', 'state idle'])
  })
})

// ---------------------------------------------------------------------------

describe('the calls at hand', () => {
  const calls = (events: readonly SessionEvent[]): string[] => events
    .flatMap((event) => event.type === 'state' ? event.state.calls.map(({ tool: name }) => name).join(', ') : [])
    .filter((list, i, all) => list !== all[i - 1])

  it('are in the state until they have a result, whether they have begun or not', async () => {
    const [allowed, held] = [gate(), gate()]
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['a', { x: 1 }], ['b', { y: 2 }], ['c']) : answer('ok')))
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('a', () => held.passed), tool('b', () => 'done'), tool('c', () => 'done')],
      onToolCall: async ({ toolName }) => { if (toolName === 'b') await allowed.passed; return { action: 'allow' } },
    }))
    await chat.say('go')
    await until('the third one is done', async () => (await whole(chat)).some(({ kind }) => kind === 'tool'))
    const now = (await chat.state()).calls
    expect(now).toEqual([
      { callId: expect.any(String), tool: 'a', input: { x: 1 } },
      { callId: expect.any(String), tool: 'b', input: { y: 2 } },
    ])
    allowed.open()
    held.open()
    expect((await atRest(chat)).calls).toEqual([])
    const done = (await whole(chat)).flatMap((entry) => entry.kind === 'tool' ? [[entry.tool, entry.callId]] : [])
    expect(Object.fromEntries(done)).toMatchObject(Object.fromEntries(now.map(({ tool: name, callId }) => [name, callId])))
  })

  it('are told when there are others', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['a']) : n === 1 ? use(['b'], ['c'], ['no']) : answer('ok')))
    const held = { a: gate(), b: gate(), c: gate() }
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [...(['a', 'b', 'c'] as const).map((name) => tool(name, () => held[name].passed)), tool('no', () => 'done')],
      onToolCall: ({ toolName }) => toolName === 'no' ? { action: 'deny' } : { action: 'allow' },
    }))
    const events = listen(chat)
    await chat.say('go')
    for (const [name, left] of [['a', 'a'], ['b', 'b, c'], ['c', 'c']] as const) {
      await until(`there is ${left}`, () => calls(events).at(-1) === left)
      held[name].open()
    }
    await atRest(chat)
    expect(calls(events)).toEqual(['', 'a', '', 'b, c, no', 'b, c', 'c', ''])
    // And not when there are not.
    const states = events.flatMap((event) => event.type === 'state' ? JSON.stringify([event.state.doing, event.state.unread, event.state.calls]) : [])
    expect(states.filter((state, i) => state === states[i - 1])).toEqual([])
  })

  it('are the same after a restart, under the ids they had', async () => {
    const held = gate()
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['a', { x: 1 }]) : answer('ok')))
    const agent = (work: () => unknown) => agentFor(llm, { customTools: [tool('a', work)] })
    const first = lab.program({ stopWaitMs: 10 })
    const chat = first.openSession('a', agent(() => new Promise(() => {})))
    await chat.say('go')
    await until('it is there', async () => (await chat.state()).calls.length === 1)
    const { calls: before } = await chat.state()
    await first.close()
    const again = lab.program().openSession('a', agent(() => held.passed))
    expect((await again.state()).calls).toEqual(before)
    held.open()
    await atRest(again)
    expect((await whole(again))[1]).toMatchObject({ kind: 'tool', callId: before[0]!.callId })
  })

  it('are still there when the session failed before they were done', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['a', { x: 1 }], ['b']) : answer('ok')))
    let calls = 0
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('a', (_input, { abortSignal }) => new Promise((resolve) => {
        if (calls++ > 0) return resolve('done')
        abortSignal!.addEventListener('abort', () => resolve({ data: 'interrupted', isError: true }))
      })), tool('b', () => 'done')],
    }))
    await chat.say('go')
    await until('one of them is done', async () => (await whole(chat)).length === 2)
    const disk = breakDisk(() => true)
    await expect(chat.note('by the way')).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', calls: [{ tool: 'a', input: { x: 1 } }] })
    disk.mend()
    await chat.goOn()
    expect(await atRest(chat)).toMatchObject({ doing: 'idle', calls: [] })
  })
})

describe('progress', () => {
  it('is told as a tool reports it, and is not stored', async () => {
    const held = gate()
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['copy', {}, 'same'], ['copy', {}, 'same']) : answer('ok')))
    let calls = 0
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('copy', async (_input, { progress }) => {
        if (calls++ > 0) return 'nothing to copy'
        progress('1 of 3')
        progress('2 of 3')
        await held.passed
        progress('3 of 3')
      })],
    }))
    const events = listen(chat)
    await chat.say('go')
    await until('one of them is done', async () => (await whole(chat)).length === 2)
    const [now] = (await chat.state()).calls
    const states = events.filter(({ type }) => type === 'state').length
    held.open()
    await atRest(chat)
    // The provider gave both calls the same id, and still it is clear which one this is about.
    expect(events.filter(({ type }) => type === 'progress')).toEqual(
      ['1 of 3', '2 of 3', '3 of 3'].map((text) => ({ type: 'progress', callId: now!.callId, tool: 'copy', text })))
    // One for the end of the call, and one for the end of the round.
    expect(events.filter(({ type }) => type === 'state')).toHaveLength(states + 2)
    expect(JSON.stringify(await whole(chat))).not.toContain('of 3')
  })

  it('counts for nothing once the tool has returned or was told to stop', async () => {
    const contexts: ToolContext[] = []
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['quick']) : n === 1 ? use(['deaf']) : answer('ok')))
    const chat = lab.program({ stopWaitMs: 20 }).openSession('a', agentFor(llm, {
      customTools: [
        tool('quick', (_input, context) => { contexts.push(context); context.progress('in time') }),
        tool('deaf', (_input, context) => { contexts.push(context); context.progress('under way'); return new Promise(() => {}) }),
      ],
    }))
    const events = listen(chat)
    await chat.say('go')
    await until('the second one runs', () => contexts.length === 2)
    contexts[0]!.progress('too late')
    const stopping = chat.stop()
    await until('it is told to stop', () => contexts[1]!.abortSignal!.aborted)
    contexts[1]!.progress('still at it')
    await stopping
    contexts[1]!.progress('nobody listens')
    expect(told(events).filter((text) => text.startsWith('progress'))).toEqual(['progress quick: in time', 'progress deaf: under way'])
  })
})

// ---------------------------------------------------------------------------

describe('what it costs', () => {
  it('is told for each model call once that is stored: also for one that failed, was cancelled, or wrote a summary', async () => {
    const usage = { input: 400, output: 100 }
    const llm = await lab.model((messages, n) => {
      if (n === 0) return 'half'
      if (n === 2) return 'silence'
      return JSON.stringify(messages).includes('Summarize the following')
        ? answer('IN SHORT', { input: 900, output: 50 }) : answer('word '.repeat(300), usage)
    })
    const counting = countingFetch()
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, {
      fetch: counting.fetch, contextStrategy: { type: 'summarize', maxTokens: 300, summaryModel: 'claude-small' },
    }))
    const costs: (SessionEvent & { type: 'usage' })[] = []
    const totals: Promise<TokenUsage>[] = []
    chat.on((event) => {
      if (event.type !== 'usage') return
      costs.push(event)
      // What is told is in the total already.
      totals.push(chat.state().then(({ spent }) => spent))
    })
    await chat.say('one') // 0 fails, 1 answers
    await atRest(chat)
    await chat.say('two') // 2 is cancelled
    await until('the third call has begun', () => counting.responses === 3)
    await chat.stop()
    await chat.goOn() // 3 answers
    await atRest(chat)
    await chat.say('three') // 4 writes a summary, 5 answers
    await atRest(chat)

    expect(costs.map(({ session, model, estimated }) => [session, model, estimated])).toEqual([
      ['a', 'claude-test', true], ['a', 'claude-test', false], ['a', 'claude-test', true], ['a', 'claude-test', false],
      ['a', 'claude-small', false], ['a', 'claude-test', false],
    ])
    expect(costs[1]!.tokens).toEqual({ input_tokens: 400, output_tokens: 100 })
    expect(costs[4]!.tokens).toEqual({ input_tokens: 900, output_tokens: 50 })
    for (const { tokens } of costs) expect(tokens.input_tokens).toBeGreaterThan(0)
    const { spent } = await chat.state()
    expect(spent).toEqual(sum(costs.map(({ tokens }) => tokens)))
    expect(await Promise.all(totals)).toEqual(costs.map((_cost, i) => sum(costs.slice(0, i + 1).map(({ tokens }) => tokens))))

    await oma.close()
    expect((await stored(lab.file, 'a')).record.spent).toEqual(spent)
    expect((await lab.program().openSession('a', agentFor(llm)).state()).spent).toEqual(spent)
  })

  it('is told later when it could not be stored at first, and still once for each call', async () => {
    const llm = await lab.model((_messages, n) => answer('ok', { input: 100 * (n + 1), output: 1 }))
    const chat = lab.program().openSession('a', agentFor(llm))
    const costs: number[] = []
    chat.on((event) => { if (event.type === 'usage') costs.push(event.tokens.input_tokens) })
    const disk = breakDisk((change) => change.state?.spent)
    await chat.say('go')
    await atRest(chat)
    expect(costs).toEqual([])
    expect((await chat.state()).spent).toEqual({ input_tokens: 0, output_tokens: 0 })
    disk.mend()
    await chat.goOn()
    await atRest(chat)
    expect(costs).toEqual([100, 200])
    expect((await chat.state()).spent).toEqual({ input_tokens: 300, output_tokens: 2 })
  })
})
