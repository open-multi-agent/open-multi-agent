/**
 * A list of steps in a program that is killed again and again at random moments, with a
 * real SIGKILL, and stopped now and then, too. Its steps have helpers, send out others,
 * and ask somebody to agree, and half of the time the next program cannot read how far
 * they had got. Whoever wants the list done hands it in again each time. Every moment
 * there is, without another process, is in `session-list-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import type { AskState, ListResult, Step } from '../src/session/types.js'
import { answer, outOfTurn, shape, stored, until, use, type Answer, type WireMessage } from './helpers/session-kit.js'
import { place, start, starts, type Program } from './helpers/session-program.js'
import { about, step } from './helpers/session-steps-kit.js'

// OMA_SESSION_RUNS=200 npx vitest run tests/session-kills-list.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 12)
/** One less than it takes for a session to wait until somebody says to go on. */
const KILLS = 4
/** What each answer costs, in tokens. */
const COST = 100

const LIST: readonly Step[] = [
  step('read'),
  step('ask'),
  step('out', { dependsOn: ['read'] }),
  step('check', { dependsOn: ['ask'], verify: { by: ['judge'] } }),
  step('end', { dependsOn: ['out', 'check'] }),
]

/** What each conversation wants done, one thing after the other, and not again what it knows of. */
const WANTS: Readonly<Record<string, readonly (readonly [string, object])[]>> = {
  read: [['read', { what: 'contract' }], ['send', { to: 'archive' }]],
  ask: [['ask for it', { to: 'boss' }], ['send', { to: 'office' }]],
  out: [['out', { what: 'prices' }]],
  check: [['send', { to: 'court' }]],
  'read contract': [['ask for it', { to: 'lawyer' }]],
  'look at prices': [['send', { to: 'shop' }]],
}

function script(messages: readonly WireMessage[]): Partial<Exclude<Answer, string>> {
  const { step: title, prompt, role } = about(messages)
  if (role === 'verifying') return answer(JSON.stringify({ accept: true, critique: '' }))
  const what = title || shape(messages)[0]!.replace('user: ', '')
  const made = messages.flatMap(({ content }, i) => content.flatMap((block) => {
    if (block.type !== 'tool_use') return []
    const failed = messages[i + 1]?.content.some((result) => result['tool_use_id'] === block['id'] && result['is_error'] === true)
    // One that only has others do something can be stopped, and made again. A letter cannot.
    return failed && 'what' in (block['input'] as object) ? [] : JSON.stringify(block['input'])
  }))
  // One that begins from the start is told what an earlier try has done.
  const next = WANTS[what]?.find(([, input]) => !made.includes(JSON.stringify(input)) && !prompt.includes(JSON.stringify(input)))
  return next && role === 'doing' ? use(next) : answer(`did ${what}`)
}

/** What became of everything that somebody was asked about. */
async function asked(file: string): Promise<ReadonlyMap<string, AskState>> {
  const store = await SqliteSessionStore.open(file)
  try {
    const states = new Map<string, AskState>()
    for (let before: number | undefined; ;) {
      const { items, earlier } = await store.asks({ all: true, before })
      for (const { id, state } of items) states.set(id, state)
      if (earlier === undefined) return states
      before = earlier
    }
  } finally {
    await store.close()
  }
}

interface Tally { readonly kills: number; readonly stops: number; readonly letters: number; readonly unsure: number; readonly doubts: number; readonly lost: number }

async function oneRun(name: string, forgets: boolean): Promise<Tally> {
  let [moments, kills, stops, unsure, doubts, lost] = [Infinity, 0, 0, 0, 0, 0]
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

  /** Somebody who wants it done, agrees to what is asked, and looks into the box when nobody knows. */
  const live = async (child: Program): Promise<void> => {
    const call = child.call as (method: string, ...args: unknown[]) => Promise<never>
    const handIn = (): Promise<ListResult> => call('do', LIST, { id: 'one' })
    let result: ListResult | undefined
    const wait = async (): Promise<void> => {
      for (;;) {
        const given = await handIn()
        // Nobody else stops it, so nothing else keeps it from being done.
        if (given.ok) return void (result = given)
        expect((given.error as { code?: string } | undefined)?.code, `${name}: ${given.error?.message}`).toBe('SESSION_STOPPED')
      }
    }
    const handed = wait()
    handed.catch(() => {})
    if (Math.random() < 0.3) {
      await sleep(Math.random() * 60)
      await child.call('stop')
      stops++
    }
    await until('everything is done', async () => {
      const { items } = await child.call('asks')
      for (const { id, state } of items) {
        if (state === 'waiting') await child.call('approve', id)
        if (state !== 'unsure') continue
        if (await child.call(sent(id) > 0 ? 'alreadyDone' : 'approve', id)) unsure++
      }
      return result !== undefined
    }, 30_000)
    await handed
    const { ok, output, tokens, steps } = result!
    expect([ok, output, steps.map(({ state }) => state)], name).toEqual([true, 'did end', LIST.map(() => 'done')])
    expect(await handIn(), name).toEqual({ ok, output, tokens, steps, doneBefore: expect.any(Number) })
  }
  for (;;) {
    const child = await start(at, { fixture: 'session-list-child.ts', onEvent: moment, env: forgets ? { OMA_FORGET: 'yes' } : {} })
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

  let [answers, spent] = [0, 0]
  const letters = new Map<string, number>()
  const settled = await asked(at.file)
  for (const one of ['main', 'main/reader of contract', 'main/prices']) {
    const { queue, loop, asks, acts, record, history, list } = await stored(at.file, one)
    // What the lead is to know once somebody speaks to it stays there.
    expect([queue.filter(({ kind }) => kind !== 'note'), loop, asks, acts, record.crashes, record.work, list?.state], `${name}: ${one}`).toEqual([[], undefined, [], [], 0, undefined, one === 'main' ? 'done' : undefined])
    spent += record.spent.input_tokens + record.spent.output_tokens
    answers += history.filter(({ kind }) => kind === 'answer').length
    const calls = history.filter(({ kind }) => kind === 'tool').map(({ detail }) => detail as {
      callId: string; unsure?: true; stopped?: true; ok: boolean; askId?: string; tool: string; input: { to?: string }
    })
    expect(new Set(calls.map(({ callId }) => callId)).size).toBe(calls.length)
    for (const { callId, unsure: doubt, stopped, ok, askId, tool, input } of calls.filter(({ input: { to } }) => to !== undefined)) {
      letters.set(callId, (letters.get(callId) ?? 0) + 1)
      const times = sent(callId)
      // In a conversation a call has gone well once somebody is asked, and that is withdrawn when it is stopped.
      const withdrawn = askId !== undefined && settled.get(askId) === 'cancelled'
      if (ok && !withdrawn) expect(times, `${name}: ${tool} to ${input.to}`).toBe(1)
      else {
        // It was cut off, and nobody can tell, or has been stopped, or never began before its step began anew.
        expect(times, `${name}: ${tool} to ${input.to}`).toBeLessThan(2)
        if (doubt) doubts++
        if ((doubt || stopped || withdrawn) && times === 0) lost++
      }
    }
    if (one !== 'main') continue
    expect(list!.steps.flatMap(({ calls: open, crashes, talks }) => [open, crashes, talks].flat()).filter(Boolean)).toEqual([])
    // Each step has one answer, and each of them one letter at most to whom it writes to.
    expect(history.filter(({ kind }) => kind === 'answer').map(({ step: of }) => of).sort()).toEqual(LIST.map(({ title }) => title).sort())
    for (const to of ['archive', 'boss', 'office', 'court']) {
      const times = calls.filter(({ input }) => input.to === to).reduce((sum, { callId }) => sum + sent(callId), 0)
      expect(times, `${name}: letters to ${to}`).toBeLessThan(2)
    }
  }
  // Nothing was sent that no session knows of.
  expect(starts(at).filter(({ callId }) => !letters.has(callId)), name).toEqual([])
  // What was paid for is counted once, even when its answer was lost.
  expect(spent).toBeGreaterThanOrEqual(answers * COST)
  expect(spent).toBeLessThanOrEqual(at.model.requests.length * COST)
  expect(spent % COST).toBe(0)
  expect(outOfTurn(at.model.requests)).toEqual([])
  return { kills, stops, letters: starts(at).length, unsure, doubts, lost }
}

it(`killed at any moment: every step is done, and no letter is sent twice, in ${RUNS} runs`, async () => {
  const tallies: Tally[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) tallies.push(await oneRun(`run-${next}`, next++ % 2 === 1))
  }))
  const total = (of: keyof Tally): number => tallies.reduce((sum, tally) => sum + tally[of], 0)
  expect(tallies).toHaveLength(RUNS)
  expect(total('kills')).toBeGreaterThan(RUNS)
  if (process.env['OMA_SESSION_RUNS']) {
    console.log(`${RUNS} runs, ${total('kills')} kills, ${total('stops')} stops: ${total('letters')} letters, nobody knew about ${total('unsure')} that somebody `
      + `had agreed to and ${total('doubts')} others, and ${total('lost')} were not sent because of that or a stop`)
  }
}, 120_000 + RUNS * 12_000)
