/**
 * A list of steps in a program that is killed again and again at random moments,
 * with a real SIGKILL, and goes on each time, sometimes without a word of what the
 * engine had written: no step that was done is done again, every step is done in
 * the end, and what is stored is what has happened.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { StoredStep } from '../src/session/steps.js'
import { answer, outOfTurn, startModel, use, type Model } from './helpers/session-kit.js'
import { LIST, about, callsIn, listIn, stands } from './helpers/session-steps-kit.js'

// OMA_STEPS_RUNS=200 npx vitest run tests/session-kills-steps.test.ts
const RUNS = Number(process.env['OMA_STEPS_RUNS'] ?? 12)
const AT_ONCE = 5
/** At most, in each run. */
const KILLS = 3
/**
 * When to kill it, counted in what can be seen from outside, such as a request or
 * a write. There are about 120 in a whole list, and the first step is done after
 * 70. So the first kill of most runs comes late, and the others at any time.
 */
const momentOf = (kills: number): number =>
  1 + Math.floor(Math.random() * 70) + (kills === 0 && Math.random() < 0.75 ? 50 : 0)

/** The tools each step uses, one array for each time it asks the model. */
const TOOLS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  a: [['work'], ['work'], ['work']],
  b: [['work', 'work'], ['work', 'work']],
  c: [['work'], ['work']],
  ask: [['work'], ['send'], ['work']],
  told: [['work']],
  end: [],
}

let dir: string
const children = new Set<ChildProcess>()
const models: Model[] = []

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'oma-steps-')) })
afterEach(async () => {
  for (const child of children) child.kill('SIGKILL')
  await Promise.all(models.splice(0).map((model) => model.close()))
  rmSync(dir, { recursive: true, force: true })
})

// In one process, unlike the `tsx` command: a kill has to hit the one that does the list.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const fixture = fileURLToPath(new URL('./fixtures/session-steps-child.ts', import.meta.url))

interface Call { readonly step: string; readonly n: number; readonly callId: string; readonly tool: string }

interface Tally {
  kills: number
  /** When some steps were done and others were not. */
  halfway: number
  /** While a step waited for a person. */
  asking: number
  /** Restarts that did not know what the engine had written. */
  forgot: number
  /** Steps that were in hand at a kill. */
  inHand: number
  calls: number
  callsAgain: number
}

async function oneRun(name: string): Promise<Tally> {
  const tally: Tally = { kills: 0, halfway: 0, asking: 0, forgot: 0, inHand: 0, calls: 0, callsAgain: 0 }
  const folder = join(dir, name)
  mkdirSync(folder)
  const text = (file: string): string => existsSync(join(folder, file)) ? readFileSync(join(folder, file), 'utf8') : ''
  const calls = (): Call[] => text('calls').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call)

  // By what has happened and not by the clock, or a slow machine would be killed
  // while it still starts, every time.
  let moments = Infinity
  let strike = (): void => {}
  const moment = (): void => {
    if (--moments === 0) setTimeout(() => strike(), Math.random() * 6)
  }
  const model = await startModel(async (messages) => {
    moment()
    await sleep(Math.random() * 8)
    moment()
    if (Math.random() < 0.05) return { status: 529 }
    const { step, used } = about(messages)
    const rounds = TOOLS[step]!
    const before = rounds.map((_, i) => rounds.slice(0, i).flat().length)
    const round = before.indexOf(used)
    if (round < 0) return answer(`${step} after ${used}`)
    return use(...rounds[round]!.map((tool, i) => [tool, { n: used + i + 1, ms: Math.random() * 8 }] as const))
  })
  models.push(model)

  const agreed = Math.random() < 0.3
  if (agreed) writeFileSync(join(folder, 'yes'), '')

  /** Steps that were stored as done when the program died, with what had been asked and called for them by then. */
  const settled = new Map<string, { asked: number; called: number }>()
  const asked = (id: string): number => model.requests.filter(({ body }) => about(body.messages).step === id).length
  const called = (id: string): number => calls().filter(({ step }) => step === id).length
  /** Calls whose result was stored, for a program that knew it. */
  const finished = new Set<string>()

  for (let ended = false; !ended;) {
    const stored = listIn(text('list'))
    const forget = stored.length > 0 && Math.random() < 0.4
    if (forget) tally.forgot++
    else for (const id of stored.flatMap((step) => callsIn(step).finished)) finished.add(id)
    const already = calls().length

    moments = tally.kills < KILLS ? momentOf(tally.kills) : Infinity
    const child = spawn(process.execPath, ['--import', tsx, fixture, folder, model.origin, ...(forget ? ['forget'] : [])], { stdio: 'pipe' })
    children.add(child)
    strike = () => void child.kill('SIGKILL')
    let errors = ''
    child.stderr!.on('data', (chunk) => { errors += String(chunk) })
    const states = new Map(stored.map(({ id, state }) => [id, state]))
    /** Whoever has to say yes takes their time, until nothing else is left to do. */
    const decide = (): void => {
      if (states.get('ask') !== 'asking' || states.get('c') !== 'done' || existsSync(join(folder, 'yes'))) return
      expect(states.get('told')).toBe('waiting')
      writeFileSync(join(folder, 'yes'), '')
    }
    // Nobody is told again of a question that was open when the last program died.
    decide()
    createInterface({ input: child.stdout! }).on('line', (line) => {
      const event = JSON.parse(line) as { event: string; id: string; state: StoredStep['state']; ok?: boolean; error?: string }
      moment()
      if (event.event === 'end') {
        expect(event).toEqual({ event: 'end', ok: true })
        ended = true
      }
      if (event.event !== 'step') return
      states.set(event.id, event.state)
      decide()
    })
    const [code, signal] = await once(child, 'close') as [number | null, string | null]
    children.delete(child)
    if (signal !== 'SIGKILL' && code !== 0) throw new Error(errors)

    for (const call of calls().slice(already)) expect(finished).not.toContain(call.callId)
    const now = listIn(text('list'))
    if (!ended) {
      tally.kills++
      const done = now.filter(({ state }) => state === 'done').length
      if (done > 0 && done < LIST.length) tally.halfway++
      if (now.some(({ state }) => state === 'asking')) tally.asking++
    }
    for (const { id, state, dependsOn = [] } of now) {
      // What is stored is what has happened, and none of it had to be taken back.
      if (state === 'waiting') expect([id, asked(id), called(id)]).toEqual([id, 0, 0])
      else expect(dependsOn.map((other) => now.find((step) => step.id === other)!.state)).toEqual(dependsOn.map(() => 'done'))
      if (state === 'working' || state === 'asking') tally.inHand++
      if (state === 'done') {
        expect(new Set(calls().filter(({ step }) => step === id).map(({ n }) => n)).size).toBe(TOOLS[id]!.flat().length)
        const as = { asked: asked(id), called: called(id) }
        expect([id, settled.get(id) ?? as]).toEqual([id, as])
        settled.set(id, as)
      }
    }
  }

  const end = listIn(text('list'))
  expect(stands(end)).toBe(LIST.map(({ title }) => `${title} done`).join(', '))
  expect(end.map(({ output }) => output)).toEqual(LIST.map(({ title }) => `${title} after ${TOOLS[title]!.flat().length}`))
  for (const step of end) expect(step).not.toHaveProperty('progress')
  // Each was given what those before it had come to.
  for (const { body } of model.requests) {
    const { step, prompt } = about(body.messages)
    for (const other of LIST.find(({ title }) => title === step)!.dependsOn ?? []) expect(prompt).toContain(`${other} after ${TOOLS[other]!.flat().length}`)
  }
  expect(outOfTurn(model.requests)).toEqual([])

  const made = calls()
  const ids = new Set(made.map(({ callId }) => callId))
  // An id belongs to one call for good.
  for (const id of ids) expect(new Set(made.filter(({ callId }) => callId === id).map(({ step, n }) => `${step} ${n}`)).size).toBe(1)
  const needed = Object.values(TOOLS).flat(2).length
  return { ...tally, calls: made.length, callsAgain: made.length - needed }
}

it(`killed at any moment: does every step, and none again that was done, in ${RUNS} runs`, async () => {
  const tallies: Tally[] = []
  let next = 0
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < RUNS) tallies.push(await oneRun(`run-${next++}`))
  }))
  expect(tallies).toHaveLength(RUNS)
  const total = (of: keyof Tally): number => tallies.reduce((sum, tally) => sum + tally[of], 0)
  // Otherwise the kills came too early or too late to prove anything.
  expect(tallies.filter(({ halfway }) => halfway > 0).length).toBeGreaterThanOrEqual(RUNS / 2)
  for (const of of ['asking', 'forgot', 'callsAgain'] as const) expect([of, total(of) > 0]).toEqual([of, true])
  if (process.env['OMA_STEPS_RUNS']) {
    console.log(`${RUNS} runs, ${total('kills')} kills: ${total('halfway')} of them halfway, in ${tallies.filter(({ halfway }) => halfway > 0).length} runs; `
      + `${total('asking')} while a step waited for a person; ${total('inHand')} steps in hand; ${total('forgot')} restarts without what the engine had written; `
      + `${total('calls')} tool calls, ${total('callsAgain')} of them made again`)
  }
}, 120_000 + RUNS * 12_000)
