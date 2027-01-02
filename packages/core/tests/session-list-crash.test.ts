/**
 * Lists of steps in programs that end at every moment there is. It is played here,
 * in this process, so that none is left out. A real SIGKILL at random moments is in
 * `session-kills-list.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { StoredSession } from '../src/session/store.js'
import type { Entry, ListResult, Step, Team, Tool } from '../src/session/types.js'
import { tool } from './helpers/session-kit.js'
import { everyLife, Program, unlessEnded, type End, type Life, type World } from './helpers/session-lives.js'
import { flaws, scripted, whole } from './helpers/session-screen.js'
import { about, step } from './helpers/session-steps-kit.js'

/** A program of another engine, which cannot read how far a step had got. */
class OtherProgram extends Program {
  override async load(session: string): Promise<StoredSession | undefined> {
    const stored = await super.load(session)
    if (!stored?.list) return stored
    return {
      ...stored,
      list: { ...stored.list, steps: stored.list.steps.map(({ step: { progress: _progress, ...one }, ...record }) => ({ ...record, step: one })) },
    }
  }
}

const LIST: readonly Step[] = [step('ask'), step('send', { dependsOn: ['ask'] }), step('look'), step('end', { dependsOn: ['send', 'look'] })]

/** What the tools that send letters say about themselves. */
type Labels = (world: World) => Partial<Tool>

/** The first two steps send a letter each, the first one only when somebody agrees. A model that is told that its letter is out does not send another. */
function teamOf(program: Program, labels: Labels): Team {
  const { world } = program
  const more = labels(world)
  const sends = async (_input: unknown, { callId }: { callId: string }): Promise<string> => {
    await program.moment()
    world.did.push(callId)
    await program.moment()
    return 'sent'
  }
  return {
    agents: [{
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        await program.moment()
        const problems = flaws(messages)
        if (problems.length > 0) throw new Error(problems.join())
        const { step: title, used, prompt } = about(messages as never)
        const out = / with \{"to":"\w+"\}\. (It was done|.*Whether it had done all)/.test(prompt)
        yield `did ${title}`
        if (used > 0 || title === 'end' || (out && title !== 'look')) return {}
        await program.moment()
        return { calls: title === 'look' ? [['look']] : title === 'ask' ? [['ask for it', { to: 'lin' }], ['look']] : [['send', { to: 'wu' }]] }
      }),
      customTools: [
        tool('ask for it', sends, more), tool('send', sends, more),
        tool('look', async () => { await program.moment(); return 'a key' }, { consequential: false }),
      ],
      onToolCall: ({ toolName }) => ({ action: toolName === 'ask for it' ? 'suspend' : 'allow' }),
    }],
  }
}

interface Ending {
  readonly result: ListResult
  readonly again: ListResult
  readonly history: readonly Entry[]
  /** How often somebody had to find out whether a letter had been sent. */
  readonly looked: number
  /** An earlier program has come back with it. */
  readonly told: boolean
}

/** Somebody who wants the list done, agrees to what it asks, and looks into the letter box when nobody knows. */
function live(program: Program, labels: Labels): Promise<Ending | undefined> {
  const { world } = program
  const told = world.did.includes('released')
  let looked = 0
  return unlessEnded(program, (async (): Promise<Ending> => {
    await program.start()
    const oma: OpenMultiAgent = program.oma = new OpenMultiAgent({
      store: program,
      onAsk: ({ id, state }) => void (async () => {
        if (state === 'unsure') looked++
        if (state === 'waiting' || state === 'unsure') await (world.times(id) > 0 ? oma.alreadyDone(id) : oma.approve(id))
      })().catch(() => {}),
    })
    const release = oma.openSession('release', teamOf(program, labels))
    const result = release.do(LIST, { id: 'r-1' })
    // Those from before are not told again.
    for (const { id, state } of (await oma.asks()).items) {
      if (state === 'unsure') looked++
      if (state !== 'doing') await (world.times(id) > 0 ? oma.alreadyDone(id) : oma.approve(id))
    }
    await result
    await program.moment()
    world.did.push('released')
    await program.moment()
    return { result: await result, again: await release.do(LIST, { id: 'r-1' }), history: await whole(release), looked, told }
  })())
}

describe('at every moment there is, and then again at some', () => {
  beforeEach(() => {
    // So that nothing gets to the disk because time passes, which is the worst that can happen.
    vi.useFakeTimers({ toFake: ['setTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** What holds whatever the tools say about themselves. */
  async function fits({ world, ending: { result, again, history, told }, program, ends }: Life<Ending>): Promise<{ at: string; calls: readonly (Entry & { kind: 'tool' })[] }> {
    const at = `ended at ${ends.join(', ')}`
    expect(result, at).toMatchObject({ ok: true, output: 'did end' })
    // Whoever has been told that it is done can rely on that.
    if (told) expect(result.doneBefore, at).toEqual(expect.any(Number))
    expect(again, at).toEqual({ ...result, doneBefore: expect.any(Number) })
    const { asks, acts, list } = (await program.load('release'))!
    expect([asks, acts, list!.state], at).toEqual([[], [], 'done'])
    expect(list!.steps.flatMap(({ calls, crashes, talks }) => [calls, crashes, talks].flat()).filter(Boolean), at).toEqual([])

    expect(history.filter(({ kind }) => kind === 'steps'), at).toHaveLength(1)
    expect(history.filter(({ kind }) => kind === 'answer').map(({ step: of }) => of).sort(), at).toEqual(['ask', 'end', 'look', 'send'])
    const calls = history.flatMap((entry) => entry.kind === 'tool' ? entry : [])
    expect(new Set(calls.map(({ callId }) => callId)).size, at).toBe(calls.length)
    // Every letter belongs to a call that the history has.
    expect(world.did.filter((id) => id !== 'released' && !calls.some(({ callId }) => callId === id)), at).toEqual([])
    return { at, calls }
  }

  it.each<[End, string]>([['killed', 'the same engine'], ['power cut', 'the same engine'], ['closed', 'the same engine'], ['killed', 'another one']])('%s, and gone on with by %s: a letter is sent once, and if it may not have been, somebody is told', async (how, engine) => {
    let [looked, unsure] = [0, 0]
    const moments = await everyLife(how, (program) => {
      if (engine === 'another one') Object.setPrototypeOf(program, OtherProgram.prototype)
      return live(program, () => ({}))
    }, async (life) => {
      const { at, calls } = await fits(life)
      const letters = (name: string): number => calls.filter((call) => call.tool === name).reduce((sum, { callId }) => sum + life.world.times(callId), 0)
      const doubt = calls.some((call) => call.tool === 'send' && call.unsure)
      expect(letters('ask for it'), at).toBe(1)
      expect(letters('send'), at).toBeLessThanOrEqual(1)
      if (!doubt) expect(letters('send'), at).toBe(1)
      looked += life.ending.looked
      unsure += doubt ? 1 : 0
    })
    expect(moments).toBeGreaterThan(60)
    // Once at each of these moments, and then as often as chance has it.
    if (how !== 'closed') expect(Math.min(looked, unsure)).toBeGreaterThan(1)
    else expect([looked, unsure]).toEqual([0, 0])
  }, 90_000)

  it.each<End>(['killed', 'power cut'])('%s: a letter is sent once, and nobody has to look for it, when the tool can', async (how) => {
    await everyLife(how, (program) => live(program, (world) => ({
      lookBack: async (_given, { callId }) => world.times(callId) > 0 ? { done: true, result: { data: 'sent' } } : { done: false },
    })), async (life) => {
      const { at, calls } = await fits(life)
      expect(calls.filter((call) => call.tool !== 'look').map(({ callId, unsure }) => [life.world.times(callId), unsure]), at).toEqual([[1, undefined], [1, undefined]])
      expect(life.ending.looked, at).toBe(0)
    })
  }, 90_000)
})
