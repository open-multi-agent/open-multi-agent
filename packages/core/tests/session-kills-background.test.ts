/**
 * A program with several sessions that have started one another, killed again and
 * again at random moments with a real SIGKILL, while people talk to them, stop one,
 * and agree to what another has asked: nothing is started twice, each end is
 * reported once, and what they have spent is not forgotten.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import type { StoredSession } from '../src/session/store.js'
import type { State } from '../src/session/types.js'
import type { TokenUsage } from '../src/types.js'
import { begins, begun, open, type Child } from './helpers/session-background-kit.js'
import { answer, outOfTurn, resultsIn, stored, textOf, until, use, type Answer, type WireMessage } from './helpers/session-kit.js'
import { place, type Place } from './helpers/session-program.js'

/** What has happened since the model last came to an end. */
const since = (messages: readonly WireMessage[]): readonly WireMessage[] =>
  messages.slice(messages.findLastIndex(({ role, content }) => role === 'assistant' && content.every(({ type }) => type === 'text')) + 1)

/** The final answers of a session, and the reports that another one has from it. */
const ended = async (at: Place, name: string): Promise<string[]> =>
  (await stored(at.file, name)).history.flatMap(({ kind, words, detail }) =>
    kind === 'answer' && !detail?.['midway'] && !detail?.['cut'] ? textOf(words) : [])
const reported = async (at: Place, above: string, name: string): Promise<string[]> =>
  (await stored(at.file, above)).history.flatMap(({ kind, words, detail }) =>
    kind === 'report' && detail?.['from'] === name && detail['ok'] ? textOf(words) : [])

// OMA_SESSION_RUNS=200 npx vitest run tests/session-kills-background.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 12)
/** In each run. */
const KILLS = 6
/** What each answer costs, in tokens. */
const COST = 100
const total = ({ input_tokens, output_tokens }: TokenUsage): number => input_tokens + output_tokens

async function oneRun(name: string): Promise<{ readonly kills: number; readonly reports: number }> {
  // By what has happened and not by the clock, or a slow machine would be killed
  // while it still starts, every time.
  let moments = Infinity
  let strike = (): void => {}
  const moment = (): void => {
    if (--moments === 0) setTimeout(() => strike(), Math.random() * 6)
  }
  const at = await place(async (messages) => {
    moment()
    await sleep(Math.random() * 8)
    moment()
    const [first, recent] = [begins(messages), since(messages)]
    const reply = (): Partial<Exclude<Answer, string>> => {
      if (first.startsWith('go')) {
        return messages.length === 1 ? use(...['a', 'b', 'c'].map((job) => ['start', { name: job, words: `job ${job}` }] as const))
          : answer(`heard ${recent.length}`)
      }
      const done = resultsIn(recent)
      if (first.startsWith('job b') && done === 1 && !JSON.stringify(messages).includes('"send"')) return use(['send', { to: 'Ann' }])
      return done < 2 ? use(['step', { n: done, ms: Math.random() * 8 }]) : answer(`${first} is done, ${messages.length}`)
    }
    return { ...reply(), usage: { input: COST - 10, output: 10 } }
  }, name)

  /** One after the other, and the rest only once somebody can: what has not been started cannot be talked to, and what has not begun gives its words back. */
  const todo: { readonly once: () => boolean; readonly does: readonly [string, ...unknown[]]; kept: boolean }[] = [
    { once: () => true, does: ['say', 'go', { id: 'go' }], kept: false },
    { once: () => at.model.asked().some(([words]) => words === 'user: job a'), does: ['say@main/a', 'more for a', { id: 'more' }], kept: false },
    { once: () => begun(at).some(({ session }) => session === 'main/c'), does: ['stop@main/c'], kept: false },
    { once: () => true, does: ['say@main/c', 'go on, c', { id: 'on' }], kept: false },
  ]
  let [kills, spentInAll] = [0, 0]
  for (let finished = false; !finished;) {
    let killed = false
    const opening: Promise<Child> = open(at, (event) => {
      moment()
      const { askId, state } = event as { readonly askId?: string; readonly state?: string }
      if (event.event === 'ask' && state === 'waiting') void opening.then((program) => program.ask('approve', askId)).catch(() => {})
    })
    const program = await opening
    strike = () => {
      killed = true
      void program.kill()
    }
    moments = kills < KILLS ? 1 + Math.floor(Math.random() * 30) : Infinity
    /** What has something left to do. Killed five times at the same step, it waits for somebody to say so. */
    const unfinished = async (): Promise<readonly string[]> => {
      const names = await program.ask('unfinished') as string[]
      for (const one of names) {
        const { doing } = await program.ask(`state@${one}`) as State
        if (doing === 'failed') await program.ask(`goOn@${one}`)
      }
      return names
    }
    try {
      for (const one of todo.filter(({ kept }) => !kept)) {
        // Asked each time, because one that has been killed says so.
        await until('somebody can', async () => Boolean(await unfinished()) && one.once())
        await program.ask(...one.does)
        one.kept = true
      }
      await until('everything is done', async () => {
        for (const { id, state } of (await program.ask('asks') as { items: { id: string; state: string }[] }).items) {
          // When the program cannot tell, somebody looks whether it was sent.
          if (state !== 'doing') await program.ask(begun(at).some(({ tool }) => tool === 'send') ? 'alreadyDone' : 'approve', id)
        }
        return (await unfinished()).length === 0
      }, 20_000)
      moments = Infinity
      spentInAll = total((await program.ask('state') as State).spentInAll)
      await program.ask('close')
      finished = true
    } catch (error) {
      if (!killed || !(error as Error).message.includes('is gone')) throw error
      kills++
    }
    await program.kill()
  }

  const main = await stored(at.file, 'main')
  let [reports, spent, answers] = [0, 0, 0]
  const count = ({ record, context }: StoredSession): void => {
    spent += total(record.spent)
    answers += context.filter(({ role }) => role === 'assistant').length
  }
  count(main)
  for (const job of ['main/a', 'main/b', 'main/c']) {
    const [ends, heard] = [await ended(at, job), await reported(at, 'main', job)]
    expect(ends.length).toBeGreaterThan(0)
    expect(heard).toEqual(ends)
    reports += heard.length
    const kept = await stored(at.file, job)
    expect(kept.history.filter(({ kind, words }) => kind === 'said' && textOf(words).startsWith('job'))).toHaveLength(1)
    expect([kept.queue, kept.loop, kept.record.parent]).toEqual([[], undefined, 'main'])
    count(kept)
  }
  expect([main.queue, main.loop]).toEqual([[], undefined])
  expect(spentInAll).toBe(spent)
  // Whatever it has an answer to, it has paid for.
  expect(spent).toBeGreaterThanOrEqual(answers * COST)
  // Somebody has agreed to it once, and the other one knew that it waited.
  expect(begun(at).filter(({ tool }) => tool === 'send')).toHaveLength(1)
  expect(main.history.filter(({ kind, detail }) => kind === 'report' && detail?.['askId'] !== undefined)).toHaveLength(1)
  // The same call, however often it was made, and no more than three of them.
  expect(new Set(begun(at).filter(({ tool }) => tool === 'start').map(({ callId }) => callId)).size).toBe(3)
  expect(outOfTurn(at.model.requests)).toEqual([])
  return { kills, reports }
}

it(`killed at any moment: every end is reported, and once, in ${RUNS} runs`, async () => {
  const runs: Awaited<ReturnType<typeof oneRun>>[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) runs.push(await oneRun(`run-${next++}`))
  }))
  const sum = (of: keyof (typeof runs)[number]): number => runs.reduce((before, run) => before + run[of], 0)
  expect(runs).toHaveLength(RUNS)
  // Otherwise the kills came too early or too late to prove anything.
  expect(sum('kills')).toBeGreaterThan(RUNS)
  if (process.env['OMA_SESSION_RUNS']) console.log(`${RUNS} runs, ${sum('kills')} kills, ${sum('reports')} reports`)
}, 120_000 + RUNS * 12_000)
