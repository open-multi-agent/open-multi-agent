/**
 * Sessions when something goes wrong: the network, the provider, the budget, the
 * disk, or the program ending.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { isPassing, retryDelay } from '../src/session/retry.js'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import { SessionStoreError, type SessionChange } from '../src/session/store.js'
import type { State, ToolContext } from '../src/session/types.js'
import type { TraceErrorKind } from '../src/types.js'
import {
  agentFor, answer, atRest, countingFetch, follow, lines, stored, tool, until, use, type Followed,
} from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'

const lab = useLab()

const answers = (seen: Followed): string[] => seen.told().filter((line) => line.startsWith('answer'))
/** How long it said it would wait, each time it did. */
const waits = (seen: Followed): number[] => seen.events.flatMap((event) =>
  event.type === 'state' && event.state.retryAt !== undefined ? event.state.retryAt - Date.now() : [])

describe('which failures pass', () => {
  const passes = (fields: object, sent = true, kind: TraceErrorKind = 'provider') =>
    isPassing(Object.assign(new Error('x'), fields), { kind }, sent)

  it.each([
    [{ status: 408 }, true], [{ status: 409 }, true], [{ status: 429 }, true], [{ status: 500 }, true], [{ status: 529 }, true],
    [{ status: 400 }, false], [{ status: 401 }, false], [{ status: 403 }, false], [{ status: 404 }, false], [{ status: 413 }, false],
    // As the AWS SDK reports it.
    [{ $metadata: { httpStatusCode: 400 } }, false], [{ $metadata: { httpStatusCode: 503 } }, true],
  ])('%j: %s', (fields, passing) => {
    expect(passes(fields)).toBe(passing)
  })

  it('without a status, only when a request had left, and never when it was our own code', () => {
    expect(passes({})).toBe(true)
    expect(passes({}, false)).toBe(false)
    expect(passes({ status: 503 }, true, 'callback')).toBe(false)
  })

  it('and how long to wait, which is up to the provider when it says so', () => {
    const wait = (headers: Record<string, string>, tries = 1) =>
      retryDelay(Object.assign(new Error('x'), { headers: new Headers(headers) }), tries, [1_000, 2_000])
    for (let i = 0; i < 20; i++) {
      expect(wait({})).toBeGreaterThanOrEqual(1_000)
      expect(wait({})).toBeLessThanOrEqual(1_200)
      expect(wait({}, 2)).toBeGreaterThanOrEqual(2_000)
    }
    expect(wait({ 'retry-after': '90' })).toBe(90_000)
    expect(wait({ 'retry-after-ms': '250.5', 'retry-after': '1' })).toBe(250.5)
    expect(wait({ 'retry-after': new Date(Date.now() + 5_000).toUTCString() })).toBeGreaterThan(3_000)
    expect(wait({ 'retry-after': 'soon' })).toBeLessThanOrEqual(1_200)
    expect(wait({ 'retry-after': '90' }, 3)).toBeUndefined()
    // No time at all would use up every try at once.
    const past = new Date(Date.now() - 5_000).toUTCString()
    for (const [name, none] of [['retry-after', '0'], ['retry-after-ms', '0'], ['retry-after', past]] as const) {
      expect(wait({ [name]: none }, 2)).toBeGreaterThanOrEqual(2_000)
    }
    expect(wait({ 'retry-after-ms': '0', 'retry-after': '3' })).toBe(3_000)
  })
})

describe('trying again', () => {
  it('asks again when the provider is overloaded, and there is one answer', async () => {
    const held = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n < 2) return { status: 503 }
      await held.passed
      return answer('here')
    })
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm))
    const seen = follow(chat)
    const states: State[] = []
    chat.on((event) => { if (event.type === 'state') states.push(event.state) })
    const before = Date.now()
    await chat.say('hello')
    await until('the last try', () => llm.requests.length === 3)
    expect(states.at(-1)).toEqual({ doing: 'working', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    held.open()
    expect((await atRest(chat)).doing).toBe('idle')
    expect(seen.told()).toEqual(['cut retry', 'cut retry', 'answer here'])
    expect(llm.requests).toHaveLength(3)
    const waiting = states.filter(({ retryAt }) => retryAt !== undefined)
    expect(waiting.map(({ doing }) => doing)).toEqual(['working', 'working'])
    expect(waiting[0]!.retryAt).toBeGreaterThanOrEqual(before + 10)
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history)).toEqual(['said hello', 'answer here'])
  })

  it('gives up after four more tries, loses nothing, and goes on when somebody speaks', async () => {
    const llm = await lab.model((_messages, n) => (n < 5 ? { status: 529 } : answer('back again')))
    const first = lab.program()
    const chat = first.openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('hello', { id: 'm-1' })
    const state = await atRest(chat)
    expect(state).toMatchObject({ doing: 'failed', unread: [], error: { status: 529 } })
    expect(llm.requests).toHaveLength(5)
    expect(seen.told().at(-1)).toMatch(/^error .*529/)
    await first.close()

    // It stays that way after a restart, and can still be told apart.
    const second = lab.program()
    expect(await second.unfinished()).toEqual(['a'])
    const again = second.openSession('a', agentFor(llm))
    expect(await again.state()).toMatchObject({ doing: 'failed', error: { status: 529, kind: 'provider' } })
    await sleep(30)
    expect(llm.requests).toHaveLength(5)
    await again.say('are you there')
    expect(await atRest(again)).toEqual({ doing: 'idle', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    expect(llm.asked()[5]).toEqual(['user: hello + are you there'])
  })

  it('goes on when the same words are said again after a failure, without counting them twice', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? { status: 400 } : answer('ok')))
    const chat = lab.program().openSession('a', agentFor(llm))
    await chat.say('hello', { id: 'm-1' })
    expect((await atRest(chat)).doing).toBe('failed')
    await chat.say('hello', { id: 'm-1' })
    expect((await atRest(chat)).doing).toBe('idle')
    expect(llm.asked()).toEqual([['user: hello'], ['user: hello']])
  })

  it.each([400, 401, 403, 404])('does not ask again after a %i', async (status) => {
    const llm = await lab.model((_messages, n) => (n === 0 ? { status } : answer('ok')))
    const chat = lab.program().openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('hello')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { status } })
    expect(llm.requests).toHaveLength(1)
    expect(seen.told()).toEqual([expect.stringMatching(`^error .*${status}`)])
    await chat.goOn()
    expect((await atRest(chat)).doing).toBe('idle')
    expect(llm.requests).toHaveLength(2)
  })

  it('has not failed for good when somebody speaks before that is stored', async () => {
    const [failing, held] = [gate(), gate()]
    const llm = await lab.model(async (_messages, n) => {
      if (n > 0) return answer('ok')
      await failing.passed
      return { status: 401 }
    })
    const chat = lab.program().openSession('a', agentFor(llm))
    const seen = follow(chat)
    const { commit } = SqliteSessionStore.prototype
    const spy = vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(async function (this: SqliteSessionStore, changes, options) {
      if (changes[0]!.entries?.some(({ kind }) => kind === 'note')) await held.passed
      return commit.call(this, changes, options)
    })
    await chat.say('go')
    await until('the model is asked', () => llm.requests.length === 1)
    const noting = chat.note('by the way')
    failing.open()
    await sleep(30)
    // By now it has failed, and nobody knows, because the store still has to take the note.
    const saying = chat.say('and this')
    held.open()
    await Promise.all([noting, saying])
    expect(await atRest(chat)).toMatchObject({ doing: 'idle', unread: [] })
    spy.mockRestore()
    expect(seen.told()).toEqual(['cut retry', 'answer ok'])
    expect(llm.asked().at(-1)).toEqual(['user: go + by the way + and this'])
  })

  it('does not take a missing key for a broken network', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined)
    try {
      const chat = lab.program().openSession('a', { name: 'helper', provider: 'openai', model: 'gpt-test' })
      const seen = follow(chat)
      await chat.say('hello')
      expect((await atRest(chat)).error!.message).toContain('OPENAI_API_KEY')
      expect(seen.told()).toHaveLength(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('asks again when nobody is there', async () => {
    const llm = await lab.model(() => answer('ok'))
    const chat = lab.program().openSession('a', agentFor({ origin: 'http://127.0.0.1:9' }))
    const seen = follow(chat)
    await chat.say('hello')
    expect((await atRest(chat)).doing).toBe('failed')
    expect(seen.told().slice(0, 4)).toEqual(Array(4).fill('cut retry'))
    expect(llm.requests).toHaveLength(0)
  })

  it('asks again when the answer breaks off half way, or never comes', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? 'half' : n === 1 ? 'silence' : answer('whole')))
    const oma = lab.program({ idleTimeoutMs: 150 })
    const chat = oma.openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('hello')
    expect((await atRest(chat)).doing).toBe('idle')
    expect(seen.told()).toEqual(['cut retry', 'cut retry', 'answer whole'])
    await oma.close()
    const { history, record } = await stored(lab.file, 'a')
    expect(lines(history)).toEqual(['said hello', 'answer whole'])
    // 500 + 100 for the answer. The half one had reported its input, the silent one is estimated.
    expect(record.spent.input_tokens).toBeGreaterThan(1_000)
    expect(record.spent.output_tokens).toBeGreaterThan(100)
  })

  it('says what was wrong when the provider stays silent', async () => {
    const llm = await lab.model(() => 'silence')
    const chat = lab.program({ idleTimeoutMs: 30, retryDelaysMs: [1] }).openSession('a', agentFor(llm))
    await chat.say('hello')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'LLM_IDLE_TIMEOUT' } })
    expect(llm.requests).toHaveLength(2)
  })

  it('waits as long as the provider asks for, and a little longer each time otherwise', async () => {
    const llm = await lab.model((_messages, n) =>
      (n === 0 ? { status: 429, headers: { 'retry-after': '20' } } : n < 5 ? { status: 500 } : answer('ok')))
    const chat = lab.program({ retryDelaysMs: [1_000, 2_000, 4_000, 8_000] }).openSession('a', agentFor(llm))
    const seen = follow(chat)
    await chat.say('hello')
    await until('it waits', async () => (await chat.state()).retryAt !== undefined)
    // A busy machine takes a while to get here. By itself it would wait for a second.
    expect(waits(seen)[0]).toBeGreaterThan(10_000)
    expect(waits(seen)[0]).toBeLessThanOrEqual(20_000)
    // New words start the count again, so the first wait is a short one.
    await chat.say('now')
    await until('it waits again', async () =>
      llm.requests.length === 2 && (await chat.state()).retryAt !== undefined)
    const wait = (await chat.state()).retryAt! - Date.now()
    expect(wait).toBeGreaterThan(0)
    expect(wait).toBeLessThanOrEqual(1_200)
  })

  it('can be stopped while it waits, and asks at once when somebody speaks or says to go on', async () => {
    const llm = await lab.model((_messages, n) => (n < 3 ? { status: 503 } : answer('ok')))
    const chat = lab.program({ retryDelaysMs: [60_000] }).openSession('a', agentFor(llm))
    const waiting = (requests: number) => until('it waits', async () =>
      llm.requests.length === requests && (await chat.state()).retryAt !== undefined)
    await chat.say('one')
    await waiting(1)
    expect(await chat.stop()).toEqual([])
    expect(await chat.state()).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    await chat.goOn()
    await waiting(2)
    await chat.say('two')
    await waiting(3)
    await chat.note('no hurry')
    await chat.say('later', { after: true })
    expect(llm.requests).toHaveLength(3)
    await chat.goOn()
    await atRest(chat)
    expect(llm.asked().slice(2)).toEqual([
      ['user: one + two'],
      ['user: one + two + no hurry'],
      ['user: one + two + no hurry', 'assistant: ok', 'user: later'],
    ])
  })

  it('leaves no question behind that the next one would follow as a second message in a row', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? { status: 401 } : answer('hello')))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm))
    await chat.say('hi')
    await atRest(chat)
    await chat.say('hi again')
    await atRest(chat)
    await oma.close()
    const { context } = await stored(lab.file, 'a')
    expect(context.map(({ role }) => role)).toEqual(['user', 'assistant'])
  })

  it('does not ask again for an answer that was all thinking', async () => {
    const llm = await lab.model((_messages, n) =>
      (n === 0 ? { reasoning: ['hm', ' hm'], stop: 'max_tokens' } : answer('short')))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm))
    await chat.say('hello')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'OUTPUT_TRUNCATED' } })
    expect(llm.requests).toHaveLength(1)
    await chat.goOn()
    await atRest(chat)
    expect(llm.asked()[1]).toEqual(['user: hello'])
    await oma.close()
    expect(lines((await stored(lab.file, 'a')).history)).toEqual(['said hello', 'answer short'])
  })
})

// ---------------------------------------------------------------------------

describe('the budget', () => {
  const spent = async (): Promise<number> => {
    const { record } = await stored(lab.file, 'a')
    return record.spent.input_tokens + record.spent.output_tokens
  }

  it('does not forget the calls before a failed one', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['work']) : { status: 401 }))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('work', () => 'ok')] }))
    await chat.say('go')
    expect((await atRest(chat)).doing).toBe('failed')
    await oma.close()
    expect(await spent()).toBe(600)
  })

  it('ends the work when it is used up, across restarts, and is not stuck once it is raised', async () => {
    const llm = await lab.model((messages) =>
      (messages.length < 8 ? use(['work', { step: messages.length }]) : answer('finished')))
    const work = vi.fn(() => 'ok')
    const agent = agentFor(llm, { customTools: [tool('work', work)] })
    const budget = { code: 'TOKEN_BUDGET_EXCEEDED' }

    const first = lab.program()
    const chat = first.openSession('a', agent, { maxTokenBudget: 1_500 })
    const seen = follow(chat)
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: budget })
    expect(seen.told()).toEqual(['error TOKEN_BUDGET_EXCEEDED'])
    // 600 each: the third call began below the limit, the fourth would not have.
    expect(llm.requests).toHaveLength(3)
    await chat.goOn()
    await chat.say('please', { id: 'm-2' })
    expect(await atRest(chat)).toMatchObject({ error: budget, unread: [{ id: 'm-2', words: 'please' }] })
    expect(llm.requests).toHaveLength(3)
    await first.close()
    expect(await spent()).toBe(1_800)

    const second = lab.program()
    const same = second.openSession('a', agent, { maxTokenBudget: 1_800 })
    expect(await same.state()).toMatchObject({ doing: 'failed', error: budget })
    await second.close()

    const third = lab.program()
    expect(await third.unfinished()).toEqual(['a'])
    const raised = third.openSession('a', agent, { maxTokenBudget: 100_000 })
    expect((await atRest(raised)).doing).toBe('idle')
    expect(work.mock.calls).toHaveLength(4)
    expect(llm.asked().at(-1)!.slice(-3)).toEqual(['user: [ok] + please', 'assistant: <work>', 'user: [ok]'])
  })

  it('can be raised while the session is open, and is not lifted by opening it without options', async () => {
    const llm = await lab.model(() => answer('ok'))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm), { maxTokenBudget: 500 })
    await chat.say('one')
    await atRest(chat)
    await chat.say('two')
    expect((await atRest(chat)).doing).toBe('failed')
    oma.openSession('a', agentFor(llm))
    await sleep(20)
    expect((await chat.state()).doing).toBe('failed')
    oma.openSession('a', agentFor(llm), { maxTokenBudget: 5_000 })
    await until('it is answered', () => llm.requests.length === 2)
    expect((await atRest(chat)).doing).toBe('idle')
  })

  it('counts what a cancelled call cost', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? 'silence' : answer('ok')))
    const oma = lab.program()
    const words = 'word '.repeat(4_000)
    const counting = countingFetch()
    const chat = oma.openSession('a', agentFor(llm, { fetch: counting.fetch }), { maxTokenBudget: 4_000 })
    await chat.say(words)
    await until('the model has begun', () => counting.responses === 1)
    await chat.stop()
    await chat.goOn()
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    expect(llm.requests).toHaveLength(1)
    await oma.close()
    expect(await spent()).toBeGreaterThan(4_500)
  })

  it('counts summaries, and is checked between a summary and the answer', async () => {
    const llm = await lab.model((messages) => (JSON.stringify(messages).includes('Summarize the following')
      ? answer('short', { input: 900, output: 100 })
      : answer('word '.repeat(300), { input: 400, output: 100 })))
    const chat = lab.program().openSession('a', agentFor(llm, {
      contextStrategy: { type: 'summarize', maxTokens: 300 },
    }), { maxTokenBudget: 1_800 })
    const seen = follow(chat)
    for (const words of ['one', 'two', 'three']) {
      await chat.say(words)
      await atRest(chat)
    }
    // Twice 500, then a summary for 1,000, and no answer after it.
    expect(answers(seen)).toHaveLength(2)
    expect(seen.told().at(-1)).toBe('error TOKEN_BUDGET_EXCEEDED')
    expect(llm.requests).toHaveLength(3)
  })

  it.each([0, -1, Number.NaN])('must be more than nothing, which %d is not', (maxTokenBudget) => {
    expect(() => lab.program().openSession('a', agentFor({ origin: '' }), { maxTokenBudget }))
      .toThrow(/maxTokenBudget/)
  })
})

describe('how many turns', () => {
  it('has no limit of its own, unlike a plain agent, which stops after ten', async () => {
    const llm = await lab.model((messages) => (messages.length < 29 ? use(['work', { at: messages.length }]) : answer('done')))
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [tool('work', () => 'ok')] }))
    const seen = follow(chat)
    await chat.say('go')
    expect((await atRest(chat)).doing).toBe('idle')
    expect(seen.told()).toEqual(['answer done'])
    expect(llm.requests).toHaveLength(15)
  })

  it('stops at `maxTurns` of a round, and goes on from there when told to', async () => {
    const llm = await lab.model((messages) => (messages.length < 9 ? use(['work', { at: messages.length }]) : answer('done')))
    const work = vi.fn(() => 'ok')
    const chat = lab.program().openSession('a', agentFor(llm, { maxTurns: 2, customTools: [tool('work', work)] }))
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'SESSION_MAX_TURNS' } })
    expect(llm.requests).toHaveLength(2)
    await chat.goOn()
    expect((await atRest(chat)).doing).toBe('failed')
    expect(llm.requests).toHaveLength(4)
    await chat.say('a bit more')
    expect((await atRest(chat)).doing).toBe('idle')
    expect(work).toHaveBeenCalledTimes(4)
  })
})

// ---------------------------------------------------------------------------

/** A disk that fails on command, from a commit that fits the description on. */
function breakDisk(when: (change: SessionChange) => unknown, code: 'SESSION_STORE_FULL' | 'SESSION_STORE_IO' = 'SESSION_STORE_FULL') {
  const { commit } = SqliteSessionStore.prototype
  let full = false
  const spy = vi.spyOn(SqliteSessionStore.prototype, 'commit').mockImplementation(async function (this: SqliteSessionStore, changes, options) {
    full ||= Boolean(when(changes[0]!))
    if (full) throw new SessionStoreError(code, 'no room left')
    return commit.call(this, changes, options)
  })
  return { mend: () => spy.mockRestore() }
}

describe('when nothing can be stored', () => {
  const agentWith = async (work: () => unknown) => {
    const llm = await lab.model((messages) => (messages.length < 5 ? use(['work', { at: messages.length }]) : answer('done')))
    return { llm, agent: agentFor(llm, { customTools: [tool('work', work)] }) }
  }

  it.each([
    ['what the model answered', (change: SessionChange) => change.loop?.state.pendingToolCalls, 1, 0],
    ['what a tool did', (change: SessionChange) => change.entries?.some(({ kind }) => kind === 'tool'), 1, 1],
    ['what a call cost', (change: SessionChange) => change.state?.spent, 1, 0],
    ['the words that go to the model', (change: SessionChange) => change.dequeue?.length, 0, 0],
  ] as const)('stops at once when that is %s', async (_what, when, asked, worked) => {
    const work = vi.fn(() => 'ok')
    const { llm, agent } = await agentWith(work)
    const oma = lab.program()
    const chat = oma.openSession('a', agent)
    const seen = follow(chat)
    const disk = breakDisk(when)
    await chat.say('go')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { code: 'SESSION_STORE_FULL' } })
    expect(seen.told()).toEqual(['error SESSION_STORE_FULL'])
    await expect(chat.say('hello?')).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    await expect(chat.goOn()).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    await sleep(20)
    expect([llm.requests.length, work.mock.calls.length]).toEqual([asked, worked])

    // With room again, it goes on from the last thing that was stored. What a tool
    // did is still known here, so it is not done again.
    disk.mend()
    await chat.goOn()
    expect((await atRest(chat)).doing).toBe('idle')
    expect(seen.told().at(-1)).toBe('answer done')
    expect(work).toHaveBeenCalledTimes(2)
    // Every call is paid for, also the one whose cost could not be stored at first.
    await oma.close()
    expect((await stored(lab.file, 'a')).record.spent.input_tokens).toBe(500 * llm.requests.length)
  })

  it('stops what is going on when it is the words that cannot be stored', async () => {
    const held = gate()
    const aborted = vi.fn()
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['work']) : answer('done')))
    const chat = lab.program().openSession('a', agentFor(llm, {
      customTools: [tool('work', async (_input, { abortSignal }) => {
        abortSignal!.addEventListener('abort', aborted)
        await held.passed
      })],
    }))
    const seen = follow(chat)
    await chat.say('go')
    await until('the tool runs', () => llm.requests.length === 1)
    await sleep(20)
    const disk = breakDisk(() => true)
    await expect(chat.say('and this')).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    expect(aborted).toHaveBeenCalledTimes(1)
    held.open()
    expect((await atRest(chat)).doing).toBe('failed')
    expect(seen.told()).toEqual(['error SESSION_STORE_FULL'])
    await expect(chat.stop()).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    disk.mend()
    expect(await chat.stop()).toEqual([])
    expect(await chat.state()).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
  })

  it('makes a call again that failed because the disk did, as the same call', async () => {
    const ids: string[] = []
    const work = tool('work', (_input, { callId, abortSignal }) => new Promise((resolve) => {
      ids.push(callId)
      if (ids.length > 1) return resolve('all of it')
      abortSignal!.addEventListener('abort', () => resolve({ data: 'interrupted', isError: true }))
    }), { repeatable: true })
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['work']) : answer('ok')))
    const chat = lab.program().openSession('a', agentFor(llm, { customTools: [work] }))
    await chat.say('go')
    await until('the tool runs', () => ids.length === 1)
    const disk = breakDisk(() => true)
    await expect(chat.say('and this')).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    expect((await atRest(chat)).doing).toBe('failed')
    disk.mend()
    await chat.goOn()
    expect((await atRest(chat)).doing).toBe('idle')
    expect(ids).toEqual([ids[0], ids[0]])
    expect(llm.asked()[1]!.at(-1)).toBe('user: [all of it]')
  })

  it('does not wait for a tool that is still at a call that can be made again', async () => {
    const { passed, open } = gate()
    const look = vi.fn(() => (look.mock.calls.length === 1 ? passed : Promise.resolve('found it')))
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['look']) : answer('ok')))
    const chat = lab.program({ stopWaitMs: 10 }).openSession('a', agentFor(llm, { customTools: [tool('look', look, { repeatable: true })] }))
    await chat.say('go')
    await until('the tool runs', () => look.mock.calls.length === 1)
    const disk = breakDisk(() => true)
    await expect(chat.stop()).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    disk.mend()
    await chat.goOn()
    expect((await atRest(chat)).doing).toBe('idle')
    open()
    expect(lines((await chat.history()).items)).toEqual(['said go', 'tool found it', 'answer ok'])
  })

  it.each(['goes on', 'is stopped once more'] as const)('makes no call twice that its tool is still at, when it %s after a stop that could not be stored', async (what) => {
    const { passed, open } = gate()
    const send = vi.fn(() => passed.then(() => 'sent'))
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['send']) : answer('ok')))
    const stopWaitMs = what === 'goes on' ? 10 : 1_000
    const chat = lab.program({ stopWaitMs }).openSession('a', agentFor(llm, { customTools: [tool('send', send)] }))
    await chat.say('go')
    await until('the tool runs', () => send.mock.calls.length === 1)
    const disk = breakDisk(() => true)
    await expect(chat.stop()).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    disk.mend()
    await chat.goOn()
    await sleep(20)
    expect(await chat.state()).toMatchObject({ doing: 'working', calls: [{ tool: 'send' }] })
    if (what === 'goes on') open()
    else {
      // It has been told already, so nobody waits for it once more.
      const begun = Date.now()
      await chat.stop()
      expect(Date.now() - begun).toBeLessThan(stopWaitMs)
    }
    expect((await atRest(chat)).doing).toBe(what === 'goes on' ? 'idle' : 'stopped')
    open()
    await sleep(5)
    expect(send).toHaveBeenCalledTimes(1)
    expect(lines((await chat.history()).items)).toEqual(what === 'goes on' ? ['said go', 'tool sent', 'answer ok']
      : ['said go', 'stopped', 'tool Tool "send" was stopped by the user before it was done. Part of its work may have been done. It did not stop when it was told to, so it may still be running.'])
  })

  it('still says what became of a stopped call when starting over only works the second time', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['work']) : answer('ok')))
    const work = vi.fn((_input: unknown, { abortSignal }: { abortSignal?: AbortSignal }) => new Promise((resolve) => {
      abortSignal!.addEventListener('abort', () => resolve({ data: 'aborted', isError: true }))
    }))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [tool('work', work)] }))
    await chat.say('go')
    await until('the tool runs', () => work.mock.calls.length === 1)
    const disk = breakDisk((change) => change.entries?.some(({ kind }) => kind === 'tool'))
    await expect(chat.startOver()).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    disk.mend()
    await chat.startOver()
    await oma.close()
    expect(work).toHaveBeenCalledTimes(1)
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(['said go', expect.stringContaining('tool work: Tool "work" was stopped'), 'fresh'])
  })

  it('does not blame the disk for what the caller gave it', async () => {
    const llm = await lab.model(() => 'silence')
    const chat = lab.program().openSession('a', agentFor(llm))
    await chat.say('hello')
    await expect(chat.say('hi', { data: () => {} })).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
    expect((await chat.state()).doing).toBe('working')
  })
})

describe('two programs', () => {
  it('cannot have the same file open, and the second can once the first is done', async () => {
    const llm = await lab.model(() => answer('ok'))
    const first = lab.program()
    await first.openSession('a', agentFor(llm)).say('hello')
    const inUse = { code: 'SESSION_STORE_IN_USE' }
    const second = lab.program()
    const chat = second.openSession('a', agentFor(llm))
    const seen = follow(chat)
    await expect(second.unfinished()).rejects.toMatchObject(inUse)
    await expect(chat.say('hello')).rejects.toMatchObject(inUse)
    await expect(chat.state()).rejects.toMatchObject(inUse)
    expect(seen.told()[0]).toBe('error SESSION_STORE_IN_USE')
    await atRest(first.openSession('a', agentFor(llm)))
    await first.close()
    await chat.say('now')
    await atRest(chat)
    expect(llm.asked().at(-1)).toEqual(['user: hello', 'assistant: ok', 'user: now'])
  })
})

// ---------------------------------------------------------------------------

describe('closing', () => {
  it('lets go of the file, and can be done twice', async () => {
    const llm = await lab.model(() => answer('ok'))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm))
    await chat.say('hello')
    await atRest(chat)
    await Promise.all([oma.close(), oma.close()])
    await (await SqliteSessionStore.open(lab.file)).close()
    const closed = { code: 'SESSION_CLOSED' }
    await expect(chat.say('hello?')).rejects.toMatchObject(closed)
    await expect(chat.stop()).rejects.toMatchObject(closed)
    await expect(chat.startOver()).rejects.toMatchObject(closed)
    await expect(chat.state()).rejects.toMatchObject(closed)
    await expect(oma.unfinished()).rejects.toMatchObject(closed)
    expect(() => oma.openSession('a', agentFor(llm))).toThrow(expect.objectContaining(closed))
  })

  it('closes the store it was given, and does not open a file nobody needed', async () => {
    const store = new MemorySessionStore()
    await new OpenMultiAgent({ store }).close()
    const oma = new OpenMultiAgent({ store })
    await oma.unfinished()
    await oma.close()
    await expect(store.sessions()).rejects.toMatchObject({ code: 'SESSION_STORE_CLOSED' })
    await lab.program().close()
    await expect(stored(lab.file, 'a')).rejects.toThrow('no session')
  })

  it('keeps the result of a tool that finishes in time, and makes the others again', async () => {
    const work = vi.fn((_input: unknown, { abortSignal }: { abortSignal?: AbortSignal }) => new Promise((resolve) => {
      abortSignal!.addEventListener('abort', () => resolve('saved'))
    }))
    const held = gate()
    const deaf = vi.fn(async () => { await held.passed; return 'too late' })
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['work'], ['deaf']) : answer('ok')))
    const agent = agentFor(llm, { customTools: [tool('work', work), tool('deaf', deaf, { repeatable: true })] })
    const first = lab.program({ stopWaitMs: 50 })
    const chat = first.openSession('a', agent)
    const seen = follow(chat)
    await chat.say('go')
    await until('the tools run', () => deaf.mock.calls.length === 1)
    await first.close()
    held.open()
    await sleep(20)

    const kept = await stored(lab.file, 'a')
    expect(lines(kept.history)).toEqual(['said go', 'tool work: saved'])
    expect(kept.record).toMatchObject({ closedCleanly: true, crashes: 0, stopped: false })
    expect(seen.told()).toEqual([])

    deaf.mockResolvedValue('in time')
    await atRest(lab.program().openSession('a', agent))
    expect(work).toHaveBeenCalledTimes(1)
    expect(deaf).toHaveBeenCalledTimes(2)
    expect(llm.asked()[1]!.at(-1)).toBe('user: [saved] + [in time]')
  })

  it('makes a call again that failed only because it was told to stop, as the same call', async () => {
    const ids: string[] = []
    const cutOff = vi.fn((_input: unknown, { callId, abortSignal }: ToolContext) => new Promise((resolve) => {
      ids.push(callId)
      if (ids.length > 1) return resolve('all of it')
      abortSignal!.addEventListener('abort', () => resolve({ data: 'interrupted', isError: true }))
    }))
    const held = gate()
    const broken = vi.fn(async () => ({ data: 'no such file', isError: true }))
    // Does not listen, and gets done all the same.
    const waits = vi.fn(async () => { await held.passed; return { data: 'done', isError: false } })
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['cut off'], ['broken'], ['waits']) : answer('ok')))
    const agent = agentFor(llm, {
      customTools: [tool('cut off', cutOff, { repeatable: true }), tool('broken', broken), tool('waits', waits)],
    })
    const first = lab.program()
    await first.openSession('a', agent).say('go')
    await until('the tools run', () => waits.mock.calls.length === 1)
    await sleep(10)
    const closing = first.close()
    held.open()
    await closing
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(['said go', 'tool broken: no such file', 'tool waits: done'])

    const second = lab.program()
    await atRest(second.openSession('a', agent))
    await second.close()
    expect([cutOff, broken, waits].map(({ mock }) => mock.calls.length)).toEqual([2, 1, 1])
    expect(ids[1]).toBe(ids[0])
    expect(llm.asked()[1]!.at(-1)).toBe('user: [all of it] + [no such file] + [done]')
    expect(lines((await stored(lab.file, 'a')).history))
      .toEqual(['said go', 'tool broken: no such file', 'tool waits: done', 'tool cut off: all of it', 'answer ok'])
  })

  it('does not count as a crash, however often', async () => {
    const llm = await lab.model((_messages, n) => (n < 7 ? 'silence' : answer('at last')))
    for (let i = 0; i < 7; i++) {
      const oma = lab.program()
      const chat = oma.openSession('a', agentFor(llm))
      if (i === 0) await chat.say('hello')
      await until('the model is asked', () => llm.requests.length === i + 1)
      await oma.close()
      expect((await stored(lab.file, 'a')).record.crashes).toBe(0)
    }
    const chat = lab.program().openSession('a', agentFor(llm))
    expect((await atRest(chat)).doing).toBe('idle')
  })

  it('a stopped call that never came back is not made again either', async () => {
    const held = gate()
    const deaf = vi.fn(async () => { await held.passed })
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['deaf']) : answer('ok')))
    const agent = agentFor(llm, { customTools: [tool('deaf', deaf)] })
    const first = lab.program({ stopWaitMs: 30 })
    const chat = first.openSession('a', agent)
    await chat.say('go')
    await until('the tool runs', () => deaf.mock.calls.length === 1)
    await chat.say('and this')
    const stopping = chat.stop()
    await sleep(10)
    await first.close()
    held.open()
    // Nobody got the words back, so they are still there.
    await expect(stopping).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    const again = lab.program().openSession('a', agent)
    expect(await again.state()).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [{ words: 'and this' }] })
    await again.goOn()
    await atRest(again)
    expect(deaf).toHaveBeenCalledTimes(1)
    expect(llm.asked()[1]!.at(-1)).toContain('Part of its work may have been done')
  })
})
