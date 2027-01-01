/**
 * The journal of a session in a program that is killed again and again at random
 * moments, with a real SIGKILL: after each of them it explains all that the model
 * was told, and it lacks nothing that it points to.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { JsonlRunJournal, verifyRun } from '../src/index.js'
import { answer, outOfTurn, until, use, type WireMessage } from './helpers/session-kit.js'
import { place, start, type Program } from './helpers/session-program.js'

// OMA_SESSION_RUNS=200 npx vitest run tests/session-kills-journal.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 12)
const KILLS = 4
const WORDS = ['w-0', 'w-1', 'w-2', 'w-3']

async function oneRun(name: string): Promise<{ kills: number; attempts: number; requests: number; seeds: number }> {
  let [moments, kills] = [Infinity, 0]
  let strike = (): void => {}
  // By what has happened and not by the clock, or a slow machine would be killed while it still starts.
  const moment = (): void => {
    if (--moments === 0) setTimeout(() => strike(), Math.random() * 6)
  }
  const at = await place((messages) => {
    moment()
    if (JSON.stringify(messages).includes('Summarize the following')) return answer('in short')
    const words = (messages.at(-1) as WireMessage).content.flatMap(({ text = '' }) => WORDS.includes(text) ? text : [])
    return words.length === 0 ? answer('noted '.repeat(20)) : use(['ask for it', { words }], ['work', { words }])
  }, name)
  const check = async () => {
    const journal = new JsonlRunJournal(`${at.file}.jsonl`)
    const { ok, failures, inconclusive, stats } = await verifyRun(journal)
    expect({ ok, failures, inconclusive }).toEqual({ ok: true, failures: [], inconclusive: [] })
    const events = await journal.readFrom(0)
    return {
      attempts: events.at(-1)?.attempt ?? 0,
      requests: stats.requests,
      seeds: events.filter((event) => 'origin' in event && event.origin === 'seed').length,
    }
  }

  const said = new Set<string>()
  const live = async (child: Program): Promise<void> => {
    for (const words of WORDS) {
      if (said.has(words)) continue
      await child.call('say', words, { id: words })
      said.add(words)
      moment()
      await sleep(Math.random() * 40)
      if (words === 'w-1' && Math.random() < 0.3) await child.call('startOver')
    }
    await until('everything is done', async () => {
      const { items } = await child.call('asks')
      for (const { id, state } of items) if (state !== 'doing') await child.call('approve', id)
      return items.length === 0 && (await child.call('state')).doing === 'idle'
    }, 20_000)
  }
  for (;;) {
    const child = await start(at, { fixture: 'session-journal-child.ts', onEvent: moment })
    strike = () => void child.kill()
    moments = kills < KILLS ? 1 + Math.floor(Math.random() * 10) : Infinity
    try {
      await live(child)
      moments = Infinity
      await child.call('close')
      await child.kill()
      expect(child.events.filter(({ event }) => event === 'unrecorded')).toEqual([])
      break
    } catch (error) {
      if (!/is gone/.test((error as Error).message)) throw error
      await child.gone
      kills++
      await check()
    }
  }
  expect(outOfTurn(at.model.requests)).toEqual([])
  return { kills, ...await check() }
}

it(`killed at any moment: the journal explains all that the model was told, in ${RUNS} runs`, async () => {
  const runs: Awaited<ReturnType<typeof oneRun>>[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) runs.push(await oneRun(`run-${next++}`))
  }))
  const total = (of: keyof (typeof runs)[number]): number => runs.reduce((sum, run) => sum + run[of], 0)
  expect(runs).toHaveLength(RUNS)
  expect(total('kills')).toBeGreaterThan(RUNS)
  if (process.env['OMA_SESSION_RUNS']) {
    console.log(`${RUNS} runs, ${total('kills')} kills, ${total('attempts')} attempts: ${total('requests')} requests, and ${total('seeds')} messages entered once more`)
  }
}, 60_000 + RUNS * 5_000)
