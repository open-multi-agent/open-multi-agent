/**
 * Sessions in a program that is killed again and again at random moments, with a
 * real SIGKILL, or closed properly in between: nothing that was stored is lost or
 * counted twice, nothing that was done is done again, and a tool that was cut off
 * is not taken for done.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import {
  answer, outOfTurn, resultsIn, stored, textOf, use, type WireMessage,
} from './helpers/session-kit.js'
import { atRest, place, start, starts } from './helpers/session-program.js'

// OMA_SESSION_RUNS=400 npx vitest run tests/session-kills.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 20)
/** In each run, closings included. */
const KILLS = 5
const CLOSES = 0.25
/** Tool calls in each round, one after the other. */
const STEPS = 3

/** Every third waits for the work to be done, and one is only a note. */
const WORDS = Array.from({ length: 7 }, (_, i) => ({
  id: `m-${i}`, data: { i }, method: i === 3 ? 'note' : 'say', after: i % 3 === 2,
} as const))

/** The words the model has not answered yet, and how many tools it has used for them. */
function unanswered(messages: readonly WireMessage[]): { words: string[]; steps: number } {
  const answers = messages.map(({ role, content }) => role === 'assistant' && content.some(({ type }) => type === 'text'))
  const since = messages.slice(answers.lastIndexOf(true) + 1)
  return { words: since.flatMap(({ content }) => content.flatMap(({ text }) => text ?? [])), steps: resultsIn(since) }
}

/** What the kills of one run hit, and what had to be done again. */
interface Tally {
  kills: number
  /** How many of them were a `close()` instead, after which the program ends. */
  closes: number
  /** While a tool was running, or about to. */
  atTools: number
  /** While the model was asked, or about to be. */
  atModel: number
  /** Words whose sender could not know whether they had been stored. */
  saidAgain: number
  calls: number
  callsAgain: number
}

async function oneRun(name: string): Promise<Tally> {
  const tally: Tally = { kills: 0, closes: 0, atTools: 0, atModel: 0, saidAgain: 0, calls: 0, callsAgain: 0 }
  // By what has happened and not by the clock, or a slow machine would be killed
  // while it still starts, every time.
  let moments = Infinity
  let strike = (): void => {}
  const moment = (): void => {
    if (--moments === 0) setTimeout(() => strike(), Math.random() * 8)
  }

  const at = await place(async (messages) => {
    moment()
    await sleep(Math.random() * 10)
    moment()
    const { words, steps } = unanswered(messages)
    return steps < STEPS ? use(['step', { n: steps, ms: Math.random() * 10 }]) : answer(`heard ${words.join(' ')}`)
  }, name)

  const sayings = new Map<string, { times: number; stored: boolean }>(WORDS.map(({ id }) => [id, { times: 0, stored: false }]))
  for (let finished = false; !finished;) {
    const program = await start(at, { onEvent: moment })
    strike = () => {
      if (Math.random() >= CLOSES) return void program.kill()
      tally.closes++
      program.call('close').catch(() => {}).finally(() => program.kill())
    }
    moments = tally.kills < KILLS ? 1 + Math.floor(Math.random() * 14) : Infinity
    try {
      // Five kills in a row can hit the same step.
      if ((await program.call('state')).doing === 'failed') await program.call('goOn')
      for (const { id, data, method, after } of WORDS) {
        const saying = sayings.get(id)!
        if (saying.stored) continue
        saying.times++
        await program.call(method, id, { id, data, ...(after ? { after } : {}) })
        saying.stored = true
        moment()
        await sleep(Math.random() * 50)
      }
      expect(await atRest(program)).toEqual({ doing: 'idle', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
      moments = Infinity
      await program.call('close')
      finished = true
    } catch (error) {
      if (!/is gone|has been closed/.test((error as Error).message)) throw error
      await program.gone
      tally.kills++
      const { loop, queue } = await stored(at.file, 'main').catch(() => ({ loop: undefined, queue: [] }))
      if (loop?.state.phase === 'executing_tools') tally.atTools++
      else if (loop || queue.length > 0) tally.atModel++
    }
    await program.kill()
  }

  const { history, context, queue, loop, record } = await stored(at.file, 'main')
  expect(queue).toEqual([])
  expect(loop).toBeUndefined()
  expect(record.crashes).toBe(0)

  // Every word is there once, with what belongs to it, and was answered once.
  const ids = WORDS.map(({ id }) => id)
  const said = history.filter(({ kind }) => kind === 'said' || kind === 'note')
  expect(said.map(({ key }) => key).sort()).toEqual(ids)
  for (const entry of said) expect(entry).toMatchObject({ words: entry.key, data: { i: ids.indexOf(entry.key as never) } })
  const heard = history.filter(({ kind }) => kind === 'answer').flatMap(({ words }) => textOf(words).split(' ').slice(1))
  expect(heard.sort()).toEqual(ids)

  // The history is the conversation, in its order. Only notes can be in it before the model saw them.
  const notes = WORDS.filter(({ method }) => method === 'note').map(({ id }) => id as string)
  const shown = context.flatMap(({ content }) => content.flatMap((block) =>
    block.type === 'text' ? block.text : block.type === 'tool_result' ? textOf(block.content) : []))
  expect(history.filter(({ kind }) => kind !== 'note').map(({ words }) => textOf(words)))
    .toEqual(shown.filter((text) => !notes.includes(text)))

  // No call was done by halves.
  for (const { words } of history.filter(({ kind }) => kind === 'tool')) expect(textOf(words)).toMatch(/^did \d+$/)
  // A call that was done is never made again. One that was not is made again as the same call.
  const made = starts(at)
  const calls = new Map(made.map(({ callId, round }) => [callId, round]))
  expect(history.filter(({ kind }) => kind === 'tool').map(({ detail }) => detail!['callId'])).toEqual([...calls.keys()])
  const rounds = history.filter(({ detail }) => detail?.['opens']).map(({ id }) => id)
  for (const { callId, round } of made) {
    expect(round).toBe(calls.get(callId))
    expect(rounds).toContain(round)
  }
  expect(made.length - calls.size).toBeLessThanOrEqual(tally.atTools)

  expect(outOfTurn(at.model.requests)).toEqual([])
  return {
    ...tally,
    saidAgain: [...sayings.values()].filter(({ times }) => times > 1).length,
    calls: calls.size,
    callsAgain: made.length - calls.size,
  }
}

it(`killed at any moment: has every word once with an answer, and makes no finished call again, in ${RUNS} runs`, async () => {
  const tallies: Tally[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) tallies.push(await oneRun(`run-${next++}`))
  }))
  expect(tallies).toHaveLength(RUNS)
  const total = (of: keyof Tally): number => tallies.reduce((sum, tally) => sum + tally[of], 0)
  // Otherwise the kills came too early or too late to prove anything.
  expect(total('kills')).toBeGreaterThan(RUNS)
  expect(total('closes')).toBeGreaterThan(0)
  expect(total('atModel')).toBeGreaterThan(0)
  expect(total('callsAgain')).toBeGreaterThan(0)
  if (process.env['OMA_SESSION_RUNS']) {
    console.log(`${RUNS} runs, ${total('kills')} kills, ${total('closes')} of them closings (${total('atModel')} at a model call, ${total('atTools')} at a tool): `
      + `${RUNS * WORDS.length} words, ${total('saidAgain')} of them said again; `
      + `${total('calls')} tool calls, ${total('callsAgain')} of them made again`)
  }
}, 120_000 + RUNS * 12_000)
