/**
 * Sessions that have become too long for the model, so that it writes a summary of
 * the older part: what the history says about it, and what people may do while it
 * is written. That it is never written twice is in `session-kills-summaries.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import type { SessionChange } from '../src/session/store.js'
import type { Session, SessionAgent, SessionEvent, Turn } from '../src/session/types.js'
import type { ContextStrategy, LLMMessage } from '../src/types.js'
import {
  agentFor, answer, atRest, resultsIn, stored, textOf, tool, until, use, type Answer, type WireMessage,
} from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, Screen, scripted, told, whole } from './helpers/session-screen.js'
import { history } from './helpers/session-store-kit.js'

const lab = useLab()

/** Two of these, with the words that led to them, are more than the limit below. */
const LONG = 'word '.repeat(300).trim()
const LIMIT = 400
const long = answer(LONG, { input: 400, output: 375 })
const isSummary = (messages: readonly WireMessage[]): boolean => JSON.stringify(messages).includes('Summarize the following')

/** A model whose answers are long, and its summaries whatever the test wants. */
const model = (summary: (n: number) => Answer | Promise<Answer>, other: () => Answer = () => long) => {
  let n = 0
  return lab.model((messages) => isSummary(messages) ? summary(n++) : other())
}

/** A session that has said two long things, so that it takes a summary before the third. */
async function open(
  llm: { readonly origin: string }, more: Partial<SessionAgent> = {},
): Promise<{ readonly chat: Session; readonly events: SessionEvent[]; close(): Promise<void> }> {
  const oma = lab.program({ stopWaitMs: 5_000 })
  const contextStrategy: ContextStrategy = { type: 'summarize', maxTokens: LIMIT }
  const chat = oma.openSession('a', agentFor(llm, { contextStrategy, ...more }))
  await chat.state()
  for (const words of (await whole(chat)).length === 0 ? ['one', 'two'] : []) {
    await chat.say(words)
    await atRest(chat)
  }
  const events: SessionEvent[] = []
  chat.on((event) => events.push(event))
  return { chat, events, close: () => oma.close() }
}

/** The history, one line per entry, with the long answers as `...`. */
const lines = async (chat: Session): Promise<string[]> => (await whole(chat)).map((entry) => line(entry).replace(LONG, '...'))
const SO_FAR = ['said one', 'answer ...', 'said two', 'answer ...']

describe('a summary', () => {
  it('is in the history from the moment the model goes on with it, and is told like any other entry', async () => {
    const llm = await model((n) => answer(`in short, ${n}`))
    const commits = vi.spyOn(SqliteSessionStore.prototype, 'commit')
    const { chat, events } = await open(llm)
    const early = await Screen.open(chat)
    await chat.say('three')
    await atRest(chat)

    expect(await lines(chat)).toEqual([...SO_FAR, 'said three', 'summary in short, 0', 'answer ...'])
    const entry = (await whole(chat)).find(({ kind }) => kind === 'summary')!
    expect(entry).toEqual({ id: expect.any(Number), at: expect.any(Number), kind: 'summary', words: 'in short, 0', replaced: 4 })
    expect(events.filter((event) => event.type === 'entry' && event.entry.kind === 'summary')).toEqual([{ type: 'entry', entry }])
    expect(early.history()).toEqual(await whole(chat))
    expect(early.disagreed).toEqual([])
    // Its words are no answer, whoever listens.
    expect(told(events).filter((text) => /^(text|answer|cut)/.test(text) && !text.includes('word'))).toEqual([])

    // In one write with what it leaves of the conversation.
    const changes = commits.mock.calls.flatMap(([all]) => all as readonly SessionChange[])
    const [change, ...others] = changes.filter(({ entries }) => entries?.some(({ kind }) => kind === 'summary'))
    expect(others).toEqual([])
    expect(change!.entries).toHaveLength(1)
    expect(change!.context).toEqual({
      from: 0,
      items: [{ role: 'user', content: [{ type: 'text', text: '[Conversation summary]\nin short, 0\n\n' }, { type: 'text', text: 'three' }] }],
    })

    // The next one takes the place of this one, in the conversation and not in the history.
    for (const words of ['four', 'five']) {
      await chat.say(words)
      await atRest(chat)
    }
    expect((await lines(chat)).filter((text) => text.startsWith('summary'))).toEqual(['summary in short, 0', 'summary in short, 1'])
    expect(JSON.stringify(llm.requests.at(-1)!.body.messages)).not.toContain('in short, 0')
  })

  it('is finished when somebody speaks meanwhile, and only the answer after it is not', async () => {
    const held = gate()
    let answers = 0
    const llm = await model(async () => {
      await held.passed
      return answer('in short')
    }, () => (answers++ === 2 ? 'silence' : long))
    const { chat, events } = await open(llm)
    await chat.say('three')
    await until('the summary is asked for', () => llm.requests.length === 3)
    await chat.say('four')
    expect((await chat.state()).unread).toEqual([{ words: 'four' }])
    held.open()
    await until('the answer is asked for', () => llm.requests.length === 4)
    expect(llm.asked().at(-1)).toEqual(['user: [Conversation summary]\nin short\n\n + three + four'])
    expect(told(events).filter((text) => text.startsWith('cut'))).toEqual([])

    await chat.say('five')
    await atRest(chat)
    expect(llm.requests.map(({ body }) => isSummary(body.messages))).toEqual([false, false, true, false, false])
    expect(llm.asked().at(-1)).toEqual(['user: [Conversation summary]\nin short\n\n + three + four + five'])
    expect(told(events).filter((text) => text.startsWith('cut'))).toEqual(['cut said'])
    expect(await lines(chat)).toEqual([...SO_FAR, 'said three', 'summary in short', 'said four', 'said five', 'answer ...'])
  })

  it('ends at once when somebody stops the session, and is made when it goes on', async () => {
    const llm = await model((n) => (n === 0 ? 'silence' : answer('in short')))
    const { chat, events } = await open(llm)
    await chat.say('three')
    await until('the summary is asked for', () => llm.requests.length === 3)
    const asked = Date.now()
    await chat.stop()
    // And not after the 5 seconds that it would be waited for.
    expect(Date.now() - asked).toBeLessThan(4_500)
    expect((await chat.state()).doing).toBe('stopped')
    expect(await lines(chat)).toEqual([...SO_FAR, 'said three', 'stopped'])
    // Nobody has seen anything of an answer.
    expect(told(events).filter((text) => text.startsWith('cut'))).toEqual([])

    await chat.goOn()
    await atRest(chat)
    expect(await lines(chat)).toEqual([...SO_FAR, 'said three', 'stopped', 'summary in short', 'answer ...'])
  })

  it('is kept when it is done at the moment somebody stops the session', async () => {
    const llm = await model(() => answer('in short'))
    const { chat, events } = await open(llm)
    let stopping: Promise<unknown> | undefined
    // What it cost is stored, and the rest of it is not.
    chat.on((event) => { if (event.type === 'usage') stopping ??= chat.stop() })
    await chat.say('three')
    await until('it is stopped', () => stopping !== undefined)
    await stopping
    expect(await lines(chat)).toEqual([...SO_FAR, 'said three', 'stopped', 'summary in short'])
    expect(llm.requests).toHaveLength(3)

    await chat.goOn()
    await atRest(chat)
    expect(llm.requests.map(({ body }) => isSummary(body.messages))).toEqual([false, false, true, false])
    expect(told(events).filter((text) => text.startsWith('entry summary'))).toHaveLength(1)
  })

  it('is a step that is done: failures and crashes are counted anew after it', async () => {
    // Four tries again are allowed for each call to the model.
    const failures = { summary: 3, answer: 0 }
    const llm = await model(
      () => (failures.summary-- > 0 ? { status: 503 } : (failures.answer = 3, answer('in short'))),
      () => (failures.answer-- > 0 ? { status: 503 } : long),
    )
    const { chat, close } = await open(llm)
    await chat.say('three')
    expect((await atRest(chat)).doing).toBe('idle')
    expect(llm.requests).toHaveLength(2 + 4 + 4)
    await chat.say('four')
    await atRest(chat)
    await close()

    const silent = await model(() => answer('in short, again'), () => 'silence')
    const store = await SqliteSessionStore.open(lab.file)
    await store.commit([{ session: 'a', state: { crashes: 3 } }])
    await store.close()
    const second = await open(silent)
    await second.chat.say('five')
    await until('the answer is asked for', () => silent.requests.length === 2)
    await second.close()
    const { record, history } = await stored(lab.file, 'a')
    expect(history.at(-1)!.kind).toBe('summary')
    expect(record.crashes).toBe(0)
  })

  it('is one of several when the limit has been lowered, and each of them is in the history', async () => {
    const roomy = await model(() => answer('never'))
    const first = await open(roomy, { contextStrategy: { type: 'summarize', maxTokens: 100_000 } })
    for (let i = 0; i < 20; i++) {
      await first.chat.say(`more ${i}`)
      await atRest(first.chat)
    }
    await first.close()

    const llm = await model((n) => answer(`part ${n}`))
    const { chat, close } = await open(llm, { contextStrategy: { type: 'summarize', maxTokens: 3_000 } })
    await chat.say('and now?')
    await atRest(chat)
    const entries = (await whole(chat)).slice(-5)
    await close()
    expect(entries.map((entry) => line(entry).replace(LONG, '...'))).toEqual(['said and now?', 'summary part 0', 'summary part 1', 'summary part 2', 'answer ...'])
    // Every message has gone into one of them or is still there: 22 rounds and this one.
    const { context } = await stored(lab.file, 'a')
    const replaced = entries.reduce((sum, entry) => sum + (entry.kind === 'summary' ? entry.replaced : 0), 0)
    const ownMessage = context[0]!.content.length === 1 ? 1 : 0
    expect(replaced + context.length - ownMessage).toBe(2 * 23)
  })
})

// ---------------------------------------------------------------------------

describe('around summaries', () => {
  it.each([
    ['a sliding window', { contextStrategy: { type: 'sliding-window', maxTurns: 1 } }],
    ['shortened messages', { contextStrategy: { type: 'compact', maxTokens: 200, preserveRecentTurns: 1, minTextBlockChars: 500 } }],
    ['shortened results', { contextStrategy: undefined, compressToolResults: true }],
    ['a strategy of its own', { contextStrategy: { type: 'custom', compress: (messages) => messages.slice(-1) } }],
  ] as Array<[string, Partial<SessionAgent>]>)('there is none in the history when no model wrote one: %s', async (_name, more) => {
    let down = false
    const llm = await lab.model((messages) => (down ? { status: 503 } : resultsIn(messages.slice(-1)) === 0 ? use(['work']) : long))
    const { chat, close } = await open(llm, { ...more, customTools: [tool('work', () => LONG)] })
    await chat.say('three')
    await atRest(chat)
    const kinds = (await whole(chat)).map(({ kind }) => kind)
    expect(kinds).toEqual(Array(3).fill(['said', 'tool', 'answer']).flat())
    // Nor is it progress, or a model that is down would be asked for good.
    down = true
    const before = llm.requests.length
    await chat.say('four')
    expect((await atRest(chat)).doing).toBe('failed')
    expect(llm.requests).toHaveLength(before + 5)
    await close()
    // And yet there is less for the model to read.
    const { context } = await stored(lab.file, 'a')
    expect(JSON.stringify(context).length).toBeLessThan(5 * LONG.length)
  })

  it('the program is told the same of each turn, and what it says counts the same, whatever the model is still shown', async () => {
    const STEPS = 12
    const oma = lab.program()
    const play = async (contextStrategy: ContextStrategy | undefined, step: number, last: boolean) => {
      const llm = await lab.model((messages) => {
        if (isSummary(messages)) return answer('in short')
        const done = Number(/did (\d+)/.exec(JSON.stringify(messages.at(-1)))?.[1] ?? 0)
        return done === STEPS ? answer('all done') : { ...use(['work', { n: done + 1 }]), text: [`step ${done + 1}`] }
      })
      const turns: unknown[] = []
      const chat = oma.openSession(`${contextStrategy?.type} ${step} ${last}`, agentFor(llm, {
        contextStrategy, customTools: [tool('work', ({ n }) => `did ${String(n)} ${LONG}`, { repeatable: true })],
      }), {
        onTurn: ({ session: _session, calls, ...turn }: Turn) => {
          turns.push({ ...turn, calls: calls.map(({ turn: of, input, words, ok }) => ({ of, input, words, ok })) })
          return turn.text === `step ${step}` ? { say: 'hurry up', last } : undefined
        },
      })
      await chat.say('do it')
      await atRest(chat)
      return { turns, history: (await whole(chat)).map(line) }
    }
    const shortened = await Promise.all([3, 4, 5, 6].flatMap((step) => [false, true].map(async (last) => {
      const [plain, short] = await Promise.all([undefined, { type: 'summarize', maxTokens: 1_500 } as const]
        .map((contextStrategy) => play(contextStrategy, step, last)))
      expect(plain!.turns).toHaveLength(last ? step : STEPS + 1)
      expect(short!.turns).toEqual(plain!.turns)
      expect(short!.history.filter((text) => text !== 'summary in short')).toEqual(plain!.history)
      return { last, history: short!.history.join() }
    })))
    // Both have been said right before a summary.
    for (const last of [false, true]) {
      expect(shortened.filter((run) => run.last === last && run.history.includes('nudge hurry up,summary in short'))).not.toEqual([])
    }
  }, 20_000)
})

// ---------------------------------------------------------------------------

// OMA_SESSION_RUNS=1000 npx vitest run tests/session-summaries.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 40)

const chance = (of: number): boolean => Math.random() < of
const pick = <T>(of: readonly T[]): T => of[Math.floor(Math.random() * of.length)]!
const aMoment = (ms = 4): Promise<void> => sleep(Math.random() * ms)

/** Outlives the program, and is slow at times. */
class SlowStore extends MemorySessionStore {
  override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
    if (chance(0.3)) await aMoment()
    return super.commit(...args)
  }
  override async close(): Promise<void> {}
}

/** What a provider would not take about a conversation. */
function flaws(messages: readonly LLMMessage[]): string[] {
  return messages.flatMap(({ role, content }, i) => {
    const wanted = (messages[i - 1]?.content ?? []).flatMap((block) => block.type === 'tool_use' ? block.id : [])
    const given = content.flatMap((block) => block.type === 'tool_result' ? block.tool_use_id : [])
    return [
      ...(role !== (i % 2 === 0 ? 'user' : 'assistant') ? [`message ${i} is out of turn`] : []),
      ...(String(wanted) !== String(given) ? [`message ${i} has results for ${given.join()} and not for ${wanted.join()}`] : []),
    ]
  })
}

const wordsIn = (value: unknown): string[] => [...new Set(JSON.stringify(value).match(/\bw\d+\b/g))]

/** People who talk, stop, and start over while summaries are written, in three programs, one after the other. */
async function oneRun(): Promise<{ readonly summaries: number }> {
  const store = new SlowStore()
  const problems: string[] = []
  /** The words that each summary stands for, those of the summaries before it included. */
  const covers = new Map<string, readonly string[]>()
  let [words, calm] = [0, false]
  const agent: SessionAgent = {
    name: 'helper',
    model: 'scripted-1',
    contextStrategy: { type: 'summarize', maxTokens: LIMIT },
    adapter: scripted(async function* (n, messages) {
      problems.push(...flaws(messages))
      if (chance(0.5)) await aMoment()
      if (!calm && chance(0.1)) throw Object.assign(new Error('failed'), { status: pick([503, 503, 401]) })
      const asked = JSON.stringify(messages)
      if (!asked.includes('Summarize the following')) {
        yield `answer ${n} `
        if (chance(0.5)) await aMoment()
        yield 'and so on '.repeat(200)
        return chance(calm ? 0.9 : 0.5) ? {} : { calls: [['work', { n }], ['work', { n }]] }
      }
      const [, earlier] = /Earlier summary:\\n(part \d+)/.exec(asked) ?? []
      covers.set(`part ${n}`, [...(earlier ? covers.get(earlier)! : []), ...wordsIn(messages)])
      yield `part ${n}`
      return {}
    }),
    customTools: [tool('work', async () => {
      await aMoment()
      return 'done '.repeat(300)
    })],
    onToolCall: () => ({ action: 'allow' as const }),
  }

  let chat!: Session
  for (let life = 0; life < 3; life++) {
    const oma = new OpenMultiAgent({ store }, { retryDelaysMs: [1, 2, 3], stopWaitMs: 1_000 })
    chat = oma.openSession('a', agent)
    const windows = [await Screen.open(chat)]
    const pending: Promise<unknown>[] = []
    for (let i = 0; i < 20; i++) {
      pending.push(pick([
        ...Array<() => Promise<unknown>>(7).fill(() => chat.say(`w${words++}`)),
        () => chat.say(`w${words++}`, { after: true }), () => chat.stop(), () => chat.goOn(),
        ...(chance(0.2) ? [() => chat.startOver()] : []),
        () => Screen.open(chat).then((window) => windows.push(window)),
      ])())
      await aMoment(24)
    }
    await Promise.all(pending)
    if (life === 2) {
      calm = true
      await until('everything is answered', async () => {
        const { doing, unread } = await chat.state()
        if (doing === 'failed' || doing === 'stopped') await chat.goOn()
        return doing === 'idle' && unread.length === 0
      })
    }
    const shown = await whole(chat)
    if (life === 2) for (const window of windows) expect(window.history()).toEqual(shown)
    for (const window of windows) problems.push(...window.disagreed)
    await oma.close()
  }

  const all = await history(store, 'a')
  const summaries = all.flatMap((entry) => entry.kind === 'summary' ? textOf(entry.words) : [])
  if (new Set(summaries).size !== summaries.length) problems.push(`a summary is there twice: ${summaries.join()}`)

  // What was said since it last started over is in the last summary since then, or still in the conversation.
  const since = all.slice(all.findLastIndex(({ kind }) => kind === 'fresh') + 1)
  const last = since.findLast(({ kind }) => kind === 'summary')
  const { context = [] } = await store.load('a') ?? {}
  const opening = (context[0]?.content[0] as { readonly text?: string } | undefined)?.text ?? ''
  if (opening !== (last ? `[Conversation summary]\n${textOf(last.words)}\n\n` : opening) || (!last && opening.startsWith('[Conv'))) {
    problems.push(`the conversation begins with "${opening.slice(0, 40)}", and the last summary is "${textOf(last?.words ?? 'none')}"`)
  }
  const known = new Set([...(last ? covers.get(textOf(last.words))! : []), ...wordsIn(context)])
  const said = since.flatMap((entry) => entry.kind === 'said' ? wordsIn(entry.words) : [])
  const lost = said.filter((word) => !known.has(word))
  if (lost.length > 0) problems.push(`the model knows nothing of ${lost.join()}`)
  // And nothing of what came before that.
  const before = all.slice(0, all.length - since.length).flatMap((entry) => entry.kind === 'said' ? wordsIn(entry.words) : [])
  const kept = before.filter((word) => known.has(word))
  if (kept.length > 0) problems.push(`the model still knows of ${kept.join()}`)
  expect(problems).toEqual([])
  return { summaries: summaries.length }
}

it(`no word is lost in summaries, whatever people do while they are written, in ${RUNS} runs`, async () => {
  let [next, summaries] = [0, 0]
  await Promise.all(Array.from({ length: 10 }, async () => {
    while (next++ < RUNS) summaries += (await oneRun()).summaries
  }))
  if (process.env['OMA_SESSION_RUNS']) console.log(`${RUNS} runs, ${summaries} summaries`)
  // Otherwise nothing was proved.
  expect(summaries).toBeGreaterThan(RUNS / 4)
}, 30_000 + RUNS * 300)
