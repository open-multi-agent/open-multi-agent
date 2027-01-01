/**
 * Letters that are sent by a program which is killed again and again at random
 * moments, with a real SIGKILL: none is sent twice, and whoever wants it sent is
 * told when nobody knows whether it was. Every moment there is, without another
 * process, is in `session-approval-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { answer, outOfTurn, stored, until, use, type WireMessage } from './helpers/session-kit.js'
import { place, start, starts, type Program } from './helpers/session-program.js'

// OMA_SESSION_RUNS=200 npx vitest run tests/session-kills-approval.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 12)
const KILLS = 4
/** Each of them makes the model send two letters, and ask somebody about the one. */
const WORDS = ['w-0', 'w-1', 'w-2']

interface Tally {
  kills: number
  letters: number
  /** Doubts about letters that somebody agreed to, and about others. */
  unsure: number
  unsureCalls: number
  /** And how many of those had not been sent. */
  unsent: number
}

async function oneRun(name: string): Promise<Tally> {
  let [moments, kills] = [Infinity, 0]
  let strike = (): void => {}
  // By what has happened and not by the clock, or a slow machine would be killed while it still starts.
  const moment = (): void => {
    if (--moments === 0) setTimeout(() => strike(), Math.random() * 6)
  }
  const at = await place((messages) => {
    moment()
    // Those said while tools were running come in one message with their results.
    const words = (messages.at(-1) as WireMessage).content.flatMap(({ text = '' }) => WORDS.includes(text) ? text : [])
    return words.length === 0 ? answer('noted') : use(...words.flatMap((to) => [['ask for it', { to }], ['send', { to }]] as const))
  }, name)
  const sent = (id: string): number => starts(at).filter(({ callId }) => callId === id).length

  const said = new Set<string>()
  const tally: Tally = { kills: 0, letters: 0, unsure: 0, unsureCalls: 0, unsent: 0 }
  /** Somebody who wants all letters sent, and looks into the box when nobody knows. */
  const live = async (child: Program): Promise<void> => {
    for (const words of WORDS) {
      if (said.has(words)) continue
      await child.call('say', words, { id: words })
      said.add(words)
      moment()
      // Some are said before the model has answered the last ones, and some while tools are running.
      await sleep(Math.random() * 40)
    }
    await until('everything is done', async () => {
      const { items } = await child.call('asks')
      for (const { id, state } of items) {
        if (state === 'waiting') await child.call('approve', id)
        if (state !== 'unsure') continue
        const there = sent(id) > 0
        if (await child.call(there ? 'alreadyDone' : 'approve', id)) {
          tally.unsure++
          tally.unsent += there ? 0 : 1
        }
      }
      return items.length === 0 && (await child.call('state')).doing === 'idle'
    }, 20_000)
  }
  for (;;) {
    const child = await start(at, { fixture: 'session-approval-child.ts', onEvent: moment })
    strike = () => void child.kill()
    moments = kills < KILLS ? 1 + Math.floor(Math.random() * 25) : Infinity
    try {
      await live(child)
      moments = Infinity
      await child.call('close')
      await child.kill()
      break
    } catch (error) {
      if (!/is gone/.test((error as Error).message)) throw error
      await child.gone
      kills++
    }
  }

  const { history, queue, loop, asks, acts, record } = await stored(at.file, 'main')
  expect([queue, loop, asks, acts, record.crashes]).toEqual([[], undefined, [], [], 0])
  const calls = history.filter(({ kind }) => kind === 'tool')
  expect(calls).toHaveLength(2 * WORDS.length)
  for (const { detail } of calls) {
    const { callId, askId, unsure, ok } = detail as { callId: string; askId?: string; unsure?: true; ok: boolean }
    const times = sent(callId)
    if (unsure) {
      expect([ok, askId]).toEqual([false, undefined])
      expect(times).toBeLessThan(2)
      tally.unsureCalls++
      tally.unsent += 1 - times
    } else expect([ok, times]).toEqual([true, 1])
    if (askId === undefined) continue
    expect(askId).toBe(callId)
    const reports = history.filter((entry) => entry.kind === 'report' && entry.detail!['askId'] === askId).map(({ words }) => String(words))
    expect(reports.filter((words) => !words.includes('it is not known whether'))).toHaveLength(1)
  }
  expect(outOfTurn(at.model.requests)).toEqual([])
  return { ...tally, kills, letters: starts(at).length }
}

it(`killed at any moment: a letter is sent once, or somebody is told that it may have been, in ${RUNS} runs`, async () => {
  const tallies: Tally[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) tallies.push(await oneRun(`run-${next++}`))
  }))
  const total = (of: keyof Tally): number => tallies.reduce((sum, tally) => sum + tally[of], 0)
  expect(tallies).toHaveLength(RUNS)
  expect(total('kills')).toBeGreaterThan(RUNS / 2)
  if (process.env['OMA_SESSION_RUNS']) {
    console.log(`${RUNS} runs, ${total('kills')} kills: ${total('letters')} letters, and nobody knew about `
      + `${total('unsure')} that somebody had agreed to and ${total('unsureCalls')} others, of which ${total('unsent')} had not been sent`)
  }
}, 60_000 + RUNS * 5_000)
