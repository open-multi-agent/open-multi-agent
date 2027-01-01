/**
 * A program that is killed while `onTurn` is asked, or right after it has
 * replied, with a real SIGKILL: it is asked again exactly when its reply was not
 * stored, and what it said holds.
 */

import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { asEntry } from '../src/session/entries.js'
import type { AfterTurn, Entry, Session, State, Turn } from '../src/session/types.js'
import { answer, outOfTurn, shape, stored, until, use, type Answer, type WireMessage } from './helpers/session-kit.js'
import { atRest, place, start, type Place, type Program } from './helpers/session-program.js'
import { line } from './helpers/session-screen.js'

// ---------------------------------------------------------------------------
// The other program
// ---------------------------------------------------------------------------

interface Child extends Program {
  /** With `die`, it is killed after the reply is stored and before the model is asked again. */
  reply(after?: AfterTurn, options?: { readonly die?: boolean }): Promise<void>
  history(): Promise<string[]>
}

const open = async (at: Place, onEvent?: (event: Program['events'][number]) => void): Promise<Child> => {
  const program = await start(at, { fixture: 'session-turns-child.ts', onEvent })
  const call = program.call as (method: string, ...args: unknown[]) => Promise<never>
  return {
    ...program,
    reply: (after, options) => call('reply', after ?? null, options),
    history: async () => ((await call('history')) as Awaited<ReturnType<Session['history']>>).items.map(line),
  }
}

/** What the program noted down about itself. */
const notes = ({ log }: Place) => readFileSync(log, 'utf8').split('\n').filter(Boolean)
  .map((text) => JSON.parse(text) as { readonly started?: true; readonly asked?: Turn; readonly work?: number; readonly callId?: string })
const asked = (at: Place): Turn[] => notes(at).flatMap((note) => note.asked ?? [])
const worked = (at: Place): number[] => notes(at).flatMap((note) => note.work ?? [])

/** Until the program of this moment has been asked as many times. */
const isAsked = (program: Program, times = 1): Promise<void> =>
  until('it is asked', () => program.events.filter(({ event }) => event === 'asked').length >= times)
const isAnswered = (program: Program): Promise<void> =>
  until('the answer', () => program.events.some(({ event }) => event === 'answer'))

/** Gives these answers in turn, counting those that the conversation has. */
const answers = (list: readonly Answer[]) => (messages: readonly WireMessage[]): Answer =>
  list[messages.filter(({ role }) => role === 'assistant').length] ?? answer('ok')

describe('killed while the program is asked', () => {
  it('about tools that are done: it is asked the same again, and neither they nor the model call are made again', async () => {
    const at = await place(answers([
      use(['work', { n: 1 }]), { ...use(['work', { n: 2 }], ['nothing']), text: ['on it'] }, answer('finished'),
    ]))
    const first = await open(at)
    await first.call('say', 'go')
    await isAsked(first)
    await first.reply()
    await isAsked(first, 2)
    await first.kill()

    const second = await open(at)
    await isAsked(second)
    expect(at.model.requests).toHaveLength(2)
    await second.reply()
    await isAsked(second, 2)
    await second.reply()
    await isAnswered(second)
    const [before, turn, again, last] = asked(at)
    expect(before).toMatchObject({ turns: 1, text: '', calls: [{ turn: 1, tool: 'work', input: { n: 1 }, ok: true, words: 'did 1' }] })
    expect(turn).toMatchObject({ turns: 2, text: 'on it', truncated: false })
    expect(turn!.calls.map(({ turn: of, tool, ok }) => [of, tool, ok]).sort()).toEqual([[1, 'work', true], [2, 'nothing', false], [2, 'work', true]])
    // Read back from the file, and the same to the last letter.
    expect(again).toEqual(turn)
    expect(last).toEqual({ session: 'main', turns: 3, text: 'finished', truncated: false, calls: turn!.calls })
    expect(asked(at)).toHaveLength(4)
    expect(worked(at)).toEqual([1, 2])
    expect(at.model.requests).toHaveLength(3)
  }, 30_000)

  it('about an answer that may be the last: it is asked the same again, and the answer is not lost meanwhile', async () => {
    const at = await place(answers([{ text: ['one, two'], stop: 'max_tokens' }]))
    const first = await open(at)
    await first.call('say', 'count')
    await isAsked(first)
    await first.kill()

    const second = await open(at)
    await isAsked(second)
    expect(await second.call('state')).toMatchObject({ doing: 'working', text: 'one, two' })
    expect(await second.history()).toEqual(['said count'])
    await second.reply()
    await isAnswered(second)
    expect(await second.history()).toEqual(['said count', 'answer one, two'])
    expect(asked(at)).toEqual(Array(2).fill({ session: 'main', turns: 1, text: 'one, two', calls: [], truncated: true }))
    expect(at.model.requests).toHaveLength(1)
    // And what had been told before is not told again.
    expect(first.events.filter(({ event }) => event === 'entry')).toHaveLength(1)
    expect(second.events.filter(({ event }) => event === 'entry')).toHaveLength(1)
  }, 30_000)

  it('five times in a row, which is as good as five times at any other step', async () => {
    const at = await place(answers([use(['work', { n: 1 }]), answer('finished')]))
    for (let i = 0; i < 5; i++) {
      const program = await open(at)
      if (i === 0) await program.call('say', 'go')
      await isAsked(program)
      await program.kill()
    }
    const last = await open(at)
    expect(await last.call('state')).toMatchObject({ doing: 'failed', error: { code: 'SESSION_KEEPS_CRASHING' } })
    expect(asked(at)).toHaveLength(5)
    await last.call('goOn')
    await isAsked(last)
    await last.reply()
    await isAsked(last, 2)
    await last.reply()
    await isAnswered(last)
    expect(at.model.requests).toHaveLength(2)
    expect((await last.history()).at(-1)).toBe('answer finished')
  }, 60_000)
})

describe('killed when the program has replied', () => {
  it.each([
    ['tools that are done', use(['work', { n: 1 }]), ['user: go', 'assistant: <work>', 'user: [did 1] + sum up'],
      ['said go', 'tool work: did 1', 'nudge sum up']],
    ['an answer that was not enough', answer('half'), ['user: go', 'assistant: half', 'user: sum up'],
      ['said go', 'answer (midway) half', 'nudge sum up']],
  ] as const)('to %s: it is not asked again, and the model hears it once, as the last word of the round', async (_what, first, request, history) => {
    const at = await place(async (messages, n) => {
      if (messages.length === 1) return first
      return n < 3 ? 'silence' : { ...use(['work', { n: 2 }]), text: ['that is all'] }
    })
    // Killed before it replies, but not often enough to give up.
    for (let i = 0; i < 3; i++) {
      const program = await open(at)
      if (i === 0) await program.call('say', 'go')
      await isAsked(program)
      await program.kill()
    }
    // Killed after that, and before the model is asked.
    const one = await open(at)
    await isAsked(one)
    await one.reply({ say: 'sum up', last: true }, { die: true }).catch(() => {})
    await one.gone
    expect(at.model.requests).toHaveLength(1)
    // Killed twice while it is, which is another step, so the count has begun again.
    for (const requests of [2, 3]) {
      const program = await open(at)
      await until('the model is asked', () => at.model.requests.length === requests)
      await program.kill()
    }
    const last = await open(at)
    await isAnswered(last)
    expect(asked(at)).toHaveLength(4)
    expect(worked(at)).not.toContain(2)
    expect(at.model.asked().slice(1)).toEqual([request, request, request])
    expect(await last.history()).toEqual([...history, 'answer that is all'])
    expect(await atRest(last)).toMatchObject({ doing: 'idle' })
  }, 60_000)

  it('that it has to stop: it is still stopped, for that reason, and goes on when somebody says so', async () => {
    const at = await place(answers([answer('half')]))
    const first = await open(at)
    await first.call('say', 'go')
    await isAsked(first)
    await first.reply({ stop: 'Somebody has to look at this.', data: { code: 7 } })
    await until('it says so', () => first.events.some(({ event }) => event === 'error'))
    await first.kill()

    const second = await open(at)
    const halted = { doing: 'failed', error: { code: 'SESSION_HALTED', message: 'Somebody has to look at this.' } }
    expect(await second.call('state')).toMatchObject(halted)
    await sleep(50)
    expect([asked(at).length, at.model.requests.length]).toEqual([1, 1])
    await second.call('goOn')
    await isAsked(second)
    await second.reply()
    await isAnswered(second)
    expect(asked(at).map(({ turns }) => turns)).toEqual([1, 1])
    expect(at.model.asked().at(-1)).toEqual(['user: go', 'assistant: half', 'user: Go on.'])
    expect(await second.history()).toEqual(['said go', 'answer (midway) half', 'halt Somebody has to look at this.', 'nudge Go on.', 'answer ok'])
  }, 30_000)
})

// ---------------------------------------------------------------------------

// OMA_SESSION_RUNS=400 npx vitest run tests/session-turns-crash.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 12)
/** In each run. */
const KILLS = 6

/** What the model says, each time the same: one round that the program hurries, questions, and ends, and one that it stops twice. */
const ANSWERS: readonly Answer[] = [
  use(['work', { n: 1, ms: 3 }]),
  { ...use(['work', { n: 2, ms: 3 }], ['work', { n: 3 }]), text: ['looking'] },
  answer('half'),
  use(['work', { n: 4 }]),
  { ...use(['work', { n: 5 }]), text: ['fine'] },
  use(['work', { n: 6 }]),
  answer('not yet'),
  answer('bye'),
]
const replyTo = ({ turns, text, calls }: Turn): AfterTurn => {
  const latest = calls.filter(({ turn }) => turn === turns).map(({ input }) => (input as { readonly n: number }).n)
  return text === 'looking' ? { say: 'hurry up', data: { calls: calls.length } }
    : text === 'half' ? { say: 'and the rest?' }
      : latest.includes(4) ? { say: 'that will do', last: true }
        : latest.includes(6) ? { stop: 'ask me first' }
          : text === 'not yet' ? { stop: 'ask me again' }
            : undefined
}

// What comes of that when nobody kills anything.
const NOT_RUN = 'Tool "work" was not run, because no more tools were allowed in this round. Nothing was done.'
const ASKED = ['1  [1]', '2 looking [1,2,3]', '3 half [1,2,3]', '4  [1,2,3,4]', '1  [6]', '1 not yet []', '1 bye []']
const HISTORY = [
  'said one', 'tool work: did 1',
  'answer (midway) looking', 'tool work: did 2', 'tool work: did 3', 'nudge hurry up',
  'answer (midway) half', 'nudge and the rest?', 'tool work: did 4', 'nudge that will do', 'answer fine',
  'said two', 'tool work: did 6', 'halt ask me first', 'answer (midway) not yet', 'halt ask me again', 'nudge Go on.', 'answer bye',
]
const CONTEXT = [
  'user: one', 'assistant: <work>', 'user: [did 1]',
  'assistant: looking + <work> + <work>', 'user: [did 2] + [did 3] + hurry up',
  'assistant: half', 'user: and the rest?', 'assistant: <work>', 'user: [did 4] + that will do', 'assistant: fine + <work>',
  `user: [${NOT_RUN}] + two`, 'assistant: <work>', 'user: [did 6]', 'assistant: not yet', 'user: Go on.', 'assistant: bye',
]

/** Two tools that run at the same time may be done in either order. */
const inOrder = (lines: readonly string[]): string[] => {
  const second = lines.indexOf('tool work: did 3')
  return lines[second + 1] === 'tool work: did 2' ? [...lines.slice(0, second), lines[second + 1]!, lines[second]!, ...lines.slice(second + 2)] : [...lines]
}

async function oneRun(name: string): Promise<{ readonly kills: number; readonly askedAgain: number }> {
  // By what has happened and not by the clock, or a slow machine would be killed
  // while it still starts, every time.
  let moments = Infinity
  let strike = (): void => {}
  const moment = (): void => {
    if (--moments === 0) setTimeout(() => strike(), Math.random() * 6)
  }
  const at = await place(async (messages) => {
    moment()
    await sleep(Math.random() * 6)
    moment()
    return answers(ANSWERS)(messages)
  }, name)

  const told: number[] = []
  const unsaid = ['one', 'two']
  let kills = 0
  for (let finished = false; !finished;) {
    let killed = false
    const opening: Promise<Child> = open(at, (event) => {
      moment()
      const { entry, turn } = event as { readonly entry?: Entry; readonly turn?: Turn }
      if (entry) told.push(entry.id)
      if (turn) void opening.then(async (program) => { await sleep(Math.random() * 6); await program.reply(replyTo(turn)) }).catch(() => {})
    })
    const program = await opening
    strike = () => {
      killed = true
      void program.kill()
    }
    moments = kills < KILLS ? 1 + Math.floor(Math.random() * 20) : Infinity
    try {
      for (let id = unsaid[0]; id !== undefined; id = unsaid[0]) {
        await program.call('say', id, { id, after: id === 'two' })
        unsaid.shift()
      }
      // It has been stopped as planned, or it has been killed five times at the same step.
      for (let state: State; (state = await atRest(program)).doing !== 'idle';) {
        expect(state.error).toMatchObject({ code: expect.stringMatching('SESSION_(HALTED|KEEPS_CRASHING)') })
        await program.call('goOn')
      }
      moments = Infinity
      await program.call('close')
      finished = true
    } catch (error) {
      if (!killed || !(error as Error).message.includes('is gone')) throw error
      kills++
    }
    await program.kill()
  }

  const { history, context, loop, queue, record } = await stored(at.file, 'main')
  expect(inOrder(history.map((entry) => line(asEntry(entry))))).toEqual(HISTORY)
  expect(history.filter(({ kind }) => kind === 'nudge')[0]!.data).toEqual({ calls: 3 })
  expect(shape(context as unknown as WireMessage[])).toEqual(CONTEXT)
  expect([loop, queue, record.crashes]).toEqual([undefined, [], 0])
  expect(outOfTurn(at.model.requests)).toEqual([])
  expect(worked(at)).not.toContain(5)
  // What was told is there, and was told once.
  expect(new Set(told).size).toBe(told.length)
  const ids = history.map(({ id }) => id)
  for (const id of told) expect(ids).toContain(id)

  // Asked again only by a program that was started since, and then the same.
  const questions: string[] = []
  let [askedAgain, startedSince] = [0, false]
  for (const { asked: turn, started } of notes(at)) {
    if (started) startedSince = true
    if (!turn) continue
    const calls = turn.calls.map(({ input }) => (input as { readonly n: number }).n).sort()
    const question = `${turn.turns} ${turn.text} [${calls.join()}]`
    if (startedSince && question === questions.at(-1)) askedAgain++
    else questions.push(question)
    startedSince = false
  }
  expect(questions).toEqual(ASKED)
  return { kills, askedAgain }
}

it(`killed at any moment: it comes out as if nobody had killed anything, in ${RUNS} runs`, async () => {
  const runs: Awaited<ReturnType<typeof oneRun>>[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) runs.push(await oneRun(`run-${next++}`))
  }))
  const total = (of: keyof (typeof runs)[number]): number => runs.reduce((sum, run) => sum + run[of], 0)
  expect(runs).toHaveLength(RUNS)
  // Otherwise the kills came too early or too late to prove anything.
  expect(total('kills')).toBeGreaterThan(RUNS)
  expect(total('askedAgain')).toBeGreaterThan(0)
  if (process.env['OMA_SESSION_RUNS']) console.log(`${RUNS} runs, ${total('kills')} kills, ${total('askedAgain')} of them while the program was asked`)
}, 60_000 + RUNS * 5_000)
