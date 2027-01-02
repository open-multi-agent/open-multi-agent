/**
 * Conversations of hundreds of rounds in a program that is killed again and again,
 * with a real SIGKILL, often while a summary is written or stored: no summary that
 * was stored is made again, and nothing is missing from what they say.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import type { StoredEntry } from '../src/session/store.js'
import { answer, outOfTurn, stored, textOf, use, type WireMessage } from './helpers/session-kit.js'
import { atRest, place, start } from './helpers/session-program.js'

// OMA_SESSION_RUNS=20 npx vitest run tests/session-kills-summaries.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 2)
/** In each run. */
const ROUNDS = 200
const KILLS = 10
/** One less than it takes for a session to wait until somebody says to go on. */
const KILLS_IN_A_ROUND = 4

/** Tokens. A round has up to 700, so there is a summary every few rounds. */
const LIMIT = 2_000
process.env['OMA_SUMMARIZE_AT'] = String(LIMIT)

const filler = 'and so on '.repeat(60)
/** Tool calls in a round, one after the other. */
const stepsIn = (round: number): number => round % 3

/** The rounds that are named in a text, each once. */
const roundsIn = (text: string): number[] => [...new Set([...text.matchAll(/\bround (\d+)\b/g)].map(([, round]) => Number(round)))]

/** What the model says next, which it can tell from the last message alone. */
function next(messages: readonly WireMessage[]): ReturnType<typeof use> {
  const last = messages.at(-1)!.content
  const done = last.flatMap(({ type, content }) => type === 'tool_result' ? Number(/^did (\d+)/.exec(textOf(content))![1]) : []).at(-1)
  const [round, steps] = done === undefined ? [roundsIn(JSON.stringify(last)).at(-1)!, 0] : [Math.floor(done / 10), done % 10]
  return steps < stepsIn(round) ? use(['step', { n: round * 10 + steps + 1, filler }]) : answer(`done with round ${round}, ${filler}`)
}

const line = ({ kind, words, detail }: StoredEntry): string =>
  kind === 'summary' ? textOf(words) : `${kind} ${detail?.['tool'] === undefined ? textOf(words).split(',')[0]! : textOf(words)}`

async function oneRun(name: string) {
  // By what has happened and not by the clock, or a slow machine would be killed
  // while it still starts, every time.
  let strike: (() => void) | undefined
  let inThisRound = 0
  const inAMoment = (ms: number): void => {
    const now = strike
    if (now && inThisRound < KILLS_IN_A_ROUND) setTimeout(now, Math.random() * ms)
  }
  /** Requests for summaries by their number, and how many kills they can be put down to. */
  const asked: string[] = []
  const problems: string[] = []
  let [kills, atSummaries] = [0, 0]

  const at = await place(async (messages) => {
    const text = JSON.stringify(messages)
    if (!text.includes('Summarize the following')) {
      if (Math.random() < 0.02) inAMoment(10)
      return next(messages)
    }
    asked.push(text)
    const number = asked.length
    if (Math.random() < 0.2 && strike) {
      atSummaries++
      // While it is written, or stored, or right after that.
      inAMoment(Math.random() < 0.5 ? 2 : 12)
      await sleep(Math.random() * 4)
    }
    // It says how far it goes, and has to go on where the last one ended.
    const until = Number(/Earlier summary:\\n.*?up to (\d+)/.exec(text)?.[1] ?? 0)
    const rounds = roundsIn(text).sort((a, b) => a - b)
    if (rounds.length === 0 || rounds[0]! > until + 1 || rounds.some((round, i) => i > 0 && round !== rounds[i - 1]! + 1)) {
      problems.push(`summary ${number} goes up to ${until} and then has ${rounds.join()}`)
    }
    return answer(`summary ${number} up to ${Math.max(until, ...rounds)}`)
  }, name)

  for (let round = 1; round <= ROUNDS;) {
    const program = await start(at)
    strike = kills < KILLS ? () => {
      strike = undefined
      kills++
      inThisRound++
      void program.kill()
    } : undefined
    try {
      for (; round <= ROUNDS; round++) {
        await program.call('say', `round ${round}, ${filler}`, { id: `m-${round}` })
        expect((await atRest(program)).doing).toBe('idle')
        inThisRound = 0
      }
      strike = undefined
      await program.call('close')
    } catch (error) {
      if (!(error as Error).message.includes('is gone')) throw error
      await program.gone
    }
    await program.kill()
  }

  const { history, context, loop, queue, record } = await stored(at.file, 'main')
  expect([loop, queue, record.crashes]).toEqual([undefined, [], 0])
  expect(outOfTurn(at.model.requests)).toEqual([])
  expect(problems).toEqual([])
  for (const { body } of at.model.requests) expect(JSON.stringify(body.messages).length / 4).toBeLessThan(1.3 * LIMIT)

  // Without the summaries it is the history of any other session.
  const summaries = history.filter(({ kind }) => kind === 'summary')
  expect(history.filter(({ kind }) => kind !== 'summary').map(line)).toEqual(Array.from({ length: ROUNDS }, (_, i) => [
    `said round ${i + 1}`,
    ...Array.from({ length: stepsIn(i + 1) }, (_, step) => `tool did ${(i + 1) * 10 + step + 1}`),
    `answer done with round ${i + 1}`,
  ]).flat())
  // Each comes right before a call to the model, so never after the answer of a round.
  history.forEach(({ kind }, i) => { if (kind === 'summary') expect(['said', 'tool', 'summary']).toContain(history[i - 1]!.kind) })

  // None is there twice. Those that are not there were cut off, and only they were asked for again.
  const numbers = summaries.map(({ words }) => Number(/^summary (\d+)/.exec(textOf(words))![1]))
  expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b))
  const again = asked.length - numbers.length
  expect(again).toBeLessThanOrEqual(kills)
  const kept = numbers.map((number) => asked[number - 1]!)
  expect(new Set(kept).size).toBe(kept.length)

  // The last one and the conversation after it have every round.
  const [opening, ...rest] = context.map(({ content }) => JSON.stringify(content))
  const until = Number(/^summary \d+ up to (\d+)$/.exec(textOf(summaries.at(-1)!.words))![1])
  expect(opening).toContain(textOf(summaries.at(-1)!.words))
  const shown = roundsIn([opening, ...rest].join())
  expect(Math.min(...shown)).toBeLessThanOrEqual(until + 1)
  expect(Math.max(...shown)).toBe(ROUNDS)
  return { kills, atSummaries, again, summaries: numbers.length }
}

it(`killed at any moment: ${ROUNDS} rounds have all their summaries once, in ${RUNS} runs`, async () => {
  const runs: Awaited<ReturnType<typeof oneRun>>[] = []
  let next = 0
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < RUNS) runs.push(await oneRun(`run-${next++}`))
  }))
  const total = (of: keyof (typeof runs)[number]): number => runs.reduce((sum, run) => sum + run[of], 0)
  // Otherwise the kills came too early or too late to prove anything.
  expect(total('kills')).toBeGreaterThan(RUNS * KILLS / 2)
  expect(total('atSummaries')).toBeGreaterThan(0)
  if (process.env['OMA_SESSION_RUNS']) {
    console.log(`${RUNS} runs of ${ROUNDS} rounds, ${total('kills')} kills, ${total('atSummaries')} of them at a summary: `
      + `${total('summaries')} summaries, and ${total('again')} that were cut off`)
  }
}, 120_000 + RUNS * 30_000)
