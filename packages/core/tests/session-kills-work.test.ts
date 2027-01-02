/**
 * Pieces of work in a program that is killed again and again at random moments, with a
 * real SIGKILL. They need helpers, others in the background, and somebody who agrees.
 * Whoever wants them done hands them in again each time, and gets the same in the end.
 * Every moment there is, without another process, is in `session-helper-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import type { StoredSession } from '../src/session/store.js'
import type { Result } from '../src/session/types.js'
import { answer, outOfTurn, shape, stored, textOf, until, use, type Answer, type WireMessage } from './helpers/session-kit.js'
import { place, start, starts, type Program } from './helpers/session-program.js'

// OMA_SESSION_RUNS=200 npx vitest run tests/session-kills-work.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 12)
/** One less than it takes for a session to wait until somebody says to go on. */
const KILLS = 4
const WORK = ['0', '1']
/** What each answer costs, in tokens. */
const COST = 100

/** What the model says, by what it was asked first, or since it was last asked to plan something. */
function script(messages: readonly WireMessage[]): Partial<Exclude<Answer, string>> {
  const said = shape(messages)
  const of = (words: string): string => new RegExp(`${words} (\\d)`).exec(said[0]!)![1]!
  const used = messages.some(({ content }) => content.some(({ type }) => type === 'tool_result'))
  if (said[0]!.startsWith('user: read')) {
    const n = of('read contract')
    if (!used) return use(['ask for it', { to: `lawyer ${n}` }], ['send', { to: `archive ${n}` }])
    return answer(/"ask for it".*(it was done|It returned)/s.test(said.join()) ? `contract ${n} says 30 days` : 'the lawyer is asked')
  }
  if (said[0]!.startsWith('user: look')) {
    const n = of('look at prices')
    return used ? answer(`prices ${n} are fine`) : use(['send', { to: `shop ${n}` }])
  }
  // Whatever it plans, it does it one after the other, but hears of each at any time.
  const all = said.join('\n')
  const n = [...WORK].sort((a, b) => all.lastIndexOf(`plan ${b}`) - all.lastIndexOf(`plan ${a}`))[0]!
  if (/plan \d$/.test(said.at(-1)!) && !all.includes(`contract ${n} says`)) {
    return use(['read', { what: `contract ${n}` }], ['out', { what: `prices ${n}` }], ['ask for it', { to: `boss ${n}` }])
  }
  const knows = WORK.filter((one) => all.includes(`contract ${one} says`) && all.includes(`prices ${one} are fine`)
    && new RegExp(`boss ${one}[^]*?(it was done|It returned)`).test(all))
  return answer(`planned ${knows.join()}.`)
}

interface Tally { readonly kills: number; readonly letters: number; readonly unsure: number; readonly unsureCalls: number }

async function oneRun(name: string): Promise<Tally> {
  let [moments, kills, unsure, unsureCalls] = [Infinity, 0, 0, 0]
  let strike = (): void => {}
  // By what has happened and not by the clock, or a slow machine would be killed while it still starts.
  const moment = (): void => {
    if (--moments === 0) setTimeout(() => strike(), Math.random() * 6)
  }
  const at = await place(async (messages) => {
    moment()
    await sleep(Math.random() * 4)
    return { ...script(messages), usage: { input: COST - 10, output: 10 } }
  }, name)
  const sent = (id: string): number => starts(at).filter(({ callId }) => callId === id).length

  const results = new Map<string, Result>()
  const same = (id: string, { ok, output, tokens }: Result): void => {
    const before = results.get(id)
    if (before) expect({ ok, output, tokens }).toEqual({ ok: before.ok, output: before.output, tokens: before.tokens })
    expect([ok, output.includes(id)], `${name}: ${id} came to ${output}`).toEqual([true, true])
    results.set(id, { ok, output, tokens })
  }
  /** Somebody who wants both planned, agrees to what is asked, and looks into the box when nobody knows. */
  const live = async (child: Program): Promise<void> => {
    const call = child.call as (method: string, ...args: unknown[]) => Promise<never>
    let waiting = WORK.length
    const handed = Promise.all(WORK.map(async (id) => {
      same(id, await call('do', `plan ${id}`, { id }))
      waiting--
    }))
    handed.catch(() => {})
    await until('everything is done', async () => {
      const { items } = await child.call('asks')
      for (const { id, state } of items) {
        if (state === 'waiting') await child.call('approve', id)
        if (state !== 'unsure') continue
        if (await child.call(sent(id) > 0 ? 'alreadyDone' : 'approve', id)) unsure++
      }
      return waiting === 0
    }, 30_000)
    await handed
    for (const id of WORK) same(id, await call('do', `plan ${id}`, { id }))
  }
  for (;;) {
    const child = await start(at, { fixture: 'session-work-child.ts', onEvent: moment })
    strike = () => void child.kill()
    moments = kills < KILLS ? 1 + Math.floor(Math.random() * 45) : Infinity
    try {
      await live(child)
      // One that lives to see the end can still be the one that is killed.
      if (kills < KILLS) {
        await child.kill()
        kills++
        continue
      }
      expect(await (child.call as (method: string) => Promise<unknown>)('unfinished')).toEqual([])
      await child.call('close')
      await child.kill()
      break
    } catch (error) {
      if (!/is gone/.test((error as Error).message)) throw error
      await child.gone
      kills++
    }
  }

  const sessions: Record<string, Awaited<ReturnType<typeof stored>>> = {}
  for (const one of ['main', ...WORK.flatMap((n) => [`main/reader of contract ${n}`, `main/prices ${n}`])]) sessions[one] = await stored(at.file, one)
  const calls: string[] = []
  let [answers, spent] = [0, 0]
  for (const [one, { queue, loop, asks, acts, record, history }] of Object.entries(sessions)) {
    expect([queue, loop, asks, acts, record.crashes, record.work], `${name}: ${one}`).toEqual([[], undefined, [], [], 0, undefined])
    answers += history.filter(({ kind }) => kind === 'answer').length
    spent += record.spent.input_tokens + record.spent.output_tokens
    for (const { detail } of history.filter(({ kind }) => kind === 'tool')) {
      const { callId, askId, unsure: doubt, ok, tool } = detail as { callId: string; askId?: string; unsure?: true; ok: boolean; tool: string }
      if (tool !== 'send' && tool !== 'ask for it') {
        expect(ok, `${name}: ${tool}`).toBe(true)
        continue
      }
      calls.push(callId)
      if (doubt) {
        expect([ok, askId, sent(callId) < 2], `${name}: ${tool}`).toEqual([false, undefined, true])
        unsureCalls++
      } else expect([ok, sent(callId)], `${name}: ${tool}`).toEqual([true, 1])
    }
  }
  // Nothing was sent that no session knows of.
  expect(starts(at).filter(({ callId }) => !calls.includes(callId))).toEqual([])
  const words = (one: string, kind: string): string[] =>
    sessions[one]!.history.flatMap((entry: StoredSession['queue'][number] | { kind: string; words?: unknown; detail?: unknown }) => entry.kind === kind ? textOf(entry.words) : [])
  expect(words('main', 'said')).toEqual(WORK.map((n) => `plan ${n}`))
  for (const n of WORK) {
    expect(words(`main/reader of contract ${n}`, 'said')).toEqual([`read contract ${n}`])
    expect(words(`main/prices ${n}`, 'said')).toEqual([`look at prices ${n}`])
  }
  // Helpers report to nobody, and each of the others once.
  const reports = sessions['main']!.history.flatMap(({ kind, detail }) => kind === 'report' ? detail?.['from'] as string ?? [] : [])
  expect(reports.sort()).toEqual(WORK.map((n) => `main/prices ${n}`))
  // What was paid for is counted once, even when its answer was lost.
  expect(spent).toBeGreaterThanOrEqual(answers * COST)
  expect(spent).toBeLessThanOrEqual(at.model.requests.length * COST)
  expect(spent % COST).toBe(0)
  expect(outOfTurn(at.model.requests)).toEqual([])
  return { kills, letters: starts(at).length, unsure, unsureCalls }
}

it(`killed at any moment: each piece of work is done, and comes to the same for whoever asks again, in ${RUNS} runs`, async () => {
  const tallies: Tally[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) tallies.push(await oneRun(`run-${next++}`))
  }))
  const total = (of: keyof Tally): number => tallies.reduce((sum, tally) => sum + tally[of], 0)
  expect(tallies).toHaveLength(RUNS)
  expect(total('kills')).toBeGreaterThan(RUNS)
  if (process.env['OMA_SESSION_RUNS']) {
    console.log(`${RUNS} runs, ${total('kills')} kills: ${total('letters')} letters, and nobody knew about `
      + `${total('unsure')} that somebody had agreed to and ${total('unsureCalls')} others`)
  }
}, 120_000 + RUNS * 12_000)
