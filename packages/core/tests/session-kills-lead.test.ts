/**
 * A goal that the lead of a team divides into steps, twice, in a program that is killed
 * again and again at random moments, with a real SIGKILL, and stopped now and then, too.
 * Whoever wants the goal hands it in again each time. Every moment there is, without
 * another process, is in `session-lead-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import type { Result } from '../src/session/types.js'
import { answer, outOfTurn, shape, stored, textOf, until, use, type Answer, type WireMessage } from './helpers/session-kit.js'
import { place, start, starts, type Program } from './helpers/session-program.js'
import { about, step } from './helpers/session-steps-kit.js'

// OMA_SESSION_RUNS=200 npx vitest run tests/session-kills-lead.test.ts
const RUNS = Number(process.env['OMA_SESSION_RUNS'] ?? 8)
/** One less than it takes for a session to wait until somebody says to go on. */
const KILLS = 4
/** What each answer costs, in tokens. */
const COST = 100

const FIRST = [step('read'), step('ask'), step('out', { dependsOn: ['read'] })]
const SECOND = [step('end')]

/** What each conversation wants done, one thing after the other, and not again what it knows of. */
const WANTS: Readonly<Record<string, readonly (readonly [string, object])[]>> = {
  read: [['read', { what: 'contract' }], ['send', { to: 'archive' }]],
  ask: [['ask for it', { to: 'boss' }]],
  out: [['out', { what: 'prices' }]],
  end: [['send', { to: 'court' }]],
}

function script(messages: readonly WireMessage[]): Partial<Exclude<Answer, string>> {
  const { step: title, prompt } = about(messages)
  const what = title || shape(messages)[0]!.replace('user: ', '')
  if (what.includes('the goal')) return lead(messages)
  const made = messages.flatMap(({ content }, i) => content.flatMap((block) => {
    if (block.type !== 'tool_use') return []
    const failed = messages[i + 1]?.content.some((result) => result['tool_use_id'] === block['id'] && result['is_error'] === true)
    // One that only has others do something can be stopped, and made again. A letter cannot.
    return failed && 'what' in (block['input'] as object) ? [] : JSON.stringify(block['input'])
  }))
  // One that begins from the start is told what an earlier try has done.
  const next = WANTS[what]?.find(([, input]) => !made.includes(JSON.stringify(input)) && !prompt.includes(JSON.stringify(input)))
  return next ? use(next) : answer(`did ${what}`)
}

/** It starts the second list when it has been told what came of the first. */
function lead(messages: readonly WireMessage[]): Partial<Exclude<Answer, string>> {
  const users = messages.flatMap(({ role, content }) => role === 'user' ? content : [])
  const told = users.map(({ text }) => text ?? '').join('\n')
  const begun = messages.flatMap(({ content }) => content.flatMap(({ type, name, id, input }) => {
    const came = type === 'tool_use' && name === 'start_steps' ? users.find((block) => block['tool_use_id'] === id) : undefined
    // That there is one under way says that it had begun.
    return came && (came['is_error'] !== true || textOf(came.content).includes('one at a time')) ? (input as { steps: unknown[] }).steps.length : []
  }))
  if (told.includes('did end')) return answer('all of it is done')
  const next = told.includes('did out') ? SECOND : FIRST
  return begun.includes(next.length) ? answer('on it') : use(['start_steps', { steps: next }, `toolu_${messages.length}`])
}

interface Tally { readonly kills: number; readonly stops: number; readonly letters: number }

async function oneRun(name: string): Promise<Tally> {
  let [moments, kills, stops] = [Infinity, 0, 0]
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

  /** Somebody who wants the goal, agrees to what is asked, and looks into the box when nobody knows. */
  const live = async (child: Program): Promise<void> => {
    const call = child.call as (method: string, ...args: unknown[]) => Promise<never>
    const handIn = (): Promise<Result> => call('do', 'the goal', { id: 'one' })
    let result: Result | undefined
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
        if (state === 'unsure') await child.call(sent(id) > 0 ? 'alreadyDone' : 'approve', id)
      }
      return result !== undefined
    }, 30_000)
    await handed
    expect(result, name).toMatchObject({ ok: true, output: 'all of it is done' })
    expect(await handIn(), name).toEqual({ ...result!, doneBefore: expect.any(Number) })
  }
  for (;;) {
    const child = await start(at, { fixture: 'session-list-child.ts', onEvent: moment })
    strike = () => void child.kill()
    moments = kills < KILLS ? 1 + Math.floor(Math.random() * 40) : Infinity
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

  let spent = 0
  for (const one of ['main', 'main/reader of contract', 'main/prices']) {
    const { queue, loop, asks, acts, record, history, list } = await stored(at.file, one)
    // What the lead is to know once somebody speaks to it stays there.
    expect([queue.filter(({ kind }) => kind !== 'note'), loop, asks, acts, record.crashes, record.work, list?.state], `${name}: ${one}`)
      .toEqual([[], undefined, [], [], 0, undefined, one === 'main' ? 'done' : undefined])
    spent += record.spent.input_tokens + record.spent.output_tokens
    if (one !== 'main') continue
    // The goal was said once, each of its two lists was begun once, and the lead was told once what came of each.
    expect(history.filter(({ kind }) => kind === 'said').map(({ words }) => words), name).toEqual(['the goal'])
    const lists = history.flatMap(({ kind, detail }) => kind === 'steps' && !detail?.['again'] ? [detail!['callId']] : [])
    expect(new Set(lists).size, name).toBe(2)
    expect(lists, name).toHaveLength(2)
    expect(history.flatMap(({ kind, detail }) => kind === 'report' && detail?.['steps'] !== undefined ? [detail['steps']] : []), name).toEqual(lists)
    const answers = history.flatMap(({ kind, step: of }) => kind === 'answer' && of !== undefined ? [of] : [])
    expect(answers.sort(), name).toEqual(['ask', 'end', 'out', 'read'])
    for (const { detail } of history.filter(({ kind }) => kind === 'tool')) {
      const { callId, ok, askId, input } = detail as { callId: string; ok: boolean; askId?: string; input: { to?: string } }
      if (ok && input.to !== undefined && askId === undefined) expect(sent(callId), `${name}: to ${input.to}`).toBe(1)
    }
    for (const to of ['archive', 'boss', 'court']) {
      const ids = new Set(history.flatMap(({ kind, detail }) => kind === 'tool' && (detail!['input'] as { to?: string }).to === to ? [detail!['callId'] as string] : []))
      expect([...ids].reduce((sum, id) => sum + sent(id), 0), `${name}: letters to ${to}`).toBeLessThan(2)
    }
  }
  // What was paid for is counted once, even when its answer was lost.
  expect(spent).toBeLessThanOrEqual(at.model.requests.length * COST)
  expect(spent % COST).toBe(0)
  expect(outOfTurn(at.model.requests)).toEqual([])
  return { kills, stops, letters: starts(at).length }
}

it(`killed at any moment: the goal is done, each list of it is begun once, and no letter is sent twice, in ${RUNS} runs`, async () => {
  const tallies: Tally[] = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < RUNS) tallies.push(await oneRun(`run-${next++}`))
  }))
  const total = (of: keyof Tally): number => tallies.reduce((sum, tally) => sum + tally[of], 0)
  expect(tallies).toHaveLength(RUNS)
  expect(total('kills')).toBeGreaterThan(RUNS)
  if (process.env['OMA_SESSION_RUNS']) {
    console.log(`${RUNS} runs, ${total('kills')} kills, ${total('stops')} stops: ${total('letters')} letters`)
  }
}, 120_000 + RUNS * 12_000)
