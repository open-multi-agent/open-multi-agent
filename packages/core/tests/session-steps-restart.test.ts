/**
 * A list of steps that ends early and goes on later: after a stop, a failure, a
 * store that cannot be written, or a program that died between any two writes.
 * Killing a real program at random is in `session-kills-steps.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { TokenBudgetExceededError } from '../src/errors.js'
import { askAgent } from '../src/session/step-agent.js'
import { runSteps } from '../src/session/step-engine.js'
import {
  StepListError,
  type RunStepsOptions,
  type StepAgent,
  type StepUsage,
  type StoredStep,
} from '../src/session/steps.js'
import type { Tool } from '../src/session/types.js'
import { TaskQueue } from '../src/task/queue.js'
import type { LLMAdapter } from '../src/types.js'
import { agentFor, answer, tool, until, use, type WireMessage } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { Shelf, about, callsIn, contextOf, progressOf, stands, step } from './helpers/session-steps-kit.js'

const lab = useLab()

const limits = { retryDelaysMs: [], stopWaitMs: 2_000 }

/** Notes down each time it starts, and takes as long as `doing` does. */
function noting(doing: (n: number, signal: AbortSignal) => unknown = () => undefined) {
  const calls: { step: string; callId: string; n: number }[] = []
  const work: Tool = tool('work', async ({ n }, context) => {
    const { step: id, callId, abortSignal } = contextOf(context)
    calls.push({ step: id, callId, n: Number(n) })
    return await doing(Number(n), abortSignal!) ?? `did ${String(n)}`
  })
  return { calls, work, made: () => calls.map(({ step: id, n }) => `${id} ${n}`) }
}

/** How many tools a step uses, one after the other, before it answers. */
const worker = (rounds: Record<string, number>) => (messages: readonly WireMessage[]) => {
  const { step: title, used } = about(messages)
  return used < (rounds[title] ?? 0) ? use(['work', { n: used + 1 }]) : answer(`${title} is done after ${used}`)
}

// ---------------------------------------------------------------------------

describe('a program that dies between two writes', () => {
  const steps = [
    step('a', { id: 'first' }),
    step('b', { assignee: 's', retries: 1, pass: 'structured' }),
    step('c', { dependsOn: ['first', 'b'], verify: { by: ['q'] } }),
    step('d', { dependsOn: ['c'] }),
  ]
  /**
   * Each run of an agent that a step takes, with the tools it uses each time the
   * model is asked. What `c` comes to is not accepted at first, so it takes four:
   * done, verified, improved, and verified again.
   */
  const RUNS: Readonly<Record<string, readonly (readonly number[])[]>> = {
    first: [[1, 1, 0]],
    b: [[2, 0]],
    c: [[1, 0], [1, 0], [1, 0], [1, 0]],
    d: [[0]],
  }
  const sum = (numbers: readonly number[]): number => numbers.reduce((total, n) => total + n, 0)

  it('has lost nothing that was done, wherever it was, and does not need what the engine wrote', async () => {
    /** What happened, in its order: `ask first`, `call b`. */
    let log: string[] = []
    /** What the agents of each step were given to begin with, every time. */
    const given = new Map<string, Set<string>>()
    const llm = await lab.model((messages) => {
      const { step: title, role, used, turns, prompt } = about(messages)
      const id = title === 'a' ? 'first' : title
      log.push(`ask ${id}`)
      given.set(`${id} ${role}`, (given.get(`${id} ${role}`) ?? new Set()).add(prompt))
      const better = prompt.includes('c, but better')
      const tools = RUNS[id]![role === 'doing' ? 0 : role === 'improving' ? 2 : better ? 3 : 1]!
      const next = tools[turns]!
      if (next > 0) return use(...Array.from({ length: next }, (_, i) => ['work', { n: used + i + 1 }] as const))
      if (role === 'verifying') return answer(JSON.stringify({ accept: better, critique: 'too thin' }))
      return answer(role === 'improving' ? 'c, but better' : id === 'b' ? 'So: {"found": 2}' : `${title} after ${used}`)
    })
    const { work, calls } = noting()
    const noted: Tool = { ...work, execute: (input, context) => { log.push(`call ${contextOf(context).step}`); return work.execute(input, context) } }
    const agents: StepAgent[] = [
      agentFor(llm, { name: 'p', customTools: [noted] }), agentFor(llm, { name: 'q', customTools: [noted] }),
      { ...agentFor(llm, { name: 's', customTools: [noted] }), outputSchema: z.object({ found: z.number() }) },
    ]

    const shelf = new Shelf()
    const moments: { stored: StoredStep[]; done: number }[] = []
    const whole = await runSteps({
      steps, agents, limits,
      save: (change) => { shelf.save(change); moments.push({ stored: shelf.stored, done: log.length }) },
    })
    expect(whole).toMatchObject({ ok: true, steps: [{}, {}, { output: 'c, but better' }, {}] })
    expect(moments.length).toBeGreaterThan(30)
    for (const [id, runs] of Object.entries(RUNS)) {
      expect([id, log.filter((line) => line === `ask ${id}`).length]).toEqual([id, runs.flat().length])
      expect([id, calls.filter((call) => call.step === id).length]).toEqual([id, sum(runs.flat())])
    }
    const atFirst = log

    for (const { stored, done } of moments) {
      // A step that had begun says so. The others had not even asked the model.
      const before = atFirst.slice(0, done)
      for (const { id, state } of stored) if (state === 'waiting') expect(before.filter((line) => line.endsWith(id))).toEqual([])

      for (const left of [stored, new Shelf(stored).bare]) {
        log = []
        calls.length = 0
        const next = new Shelf(left)
        const result = await runSteps({ agents, limits, stored: left, save: next.save })
        expect(result).toEqual(whole)
        expect(next.bare).toEqual(shelf.bare)
        for (const kept of left) {
          const { id } = kept
          const { done: runs, run } = progressOf(kept)
          const { open, finished } = callsIn(kept)
          const rest = kept.state === 'done' ? [] : RUNS[id]!.slice(runs).flat()
          // No model is asked again for an answer that was stored, whoever gave it.
          expect([id, log.filter((line) => line === `ask ${id}`).length]).toEqual([id, rest.length - (run?.answers ?? 0)])
          // Tool calls that were cut off are made again under their ids, and those that were done are not.
          const again = calls.filter((call) => call.step === id).map(({ callId }) => callId)
          expect(again.slice(0, open.length).sort()).toEqual(open.sort())
          expect([id, again.length]).toEqual([id, sum(rest) - finished.length - about((run?.loop.conversationMessages ?? []) as never).used])
        }
      }
    }
    // Whoever did it, and after whatever, each was given the same to begin with. And whoever improves an answer does so where it gave it.
    expect([...given].map(([who, prompts]) => [who, prompts.size])).toEqual([
      ['first doing', 1], ['b doing', 1], ['c doing', 1], ['c verifying', 2], ['c improving', 1], ['d doing', 1],
    ])
    expect([...given.get('c doing')!][0]).toContain('### a (by p)\na after 2\n### b (by s)\n{"found":2}')
  }, 60_000)

  it('has an answer as it was understood, and not as a provider had to write it', async () => {
    // One that holds a model to a schema has no optional fields, and gives null for them.
    let asked = 0
    const strict: LLMAdapter = {
      name: 'strict',
      supportsNativeStructuredOutput: () => true,
      chat: async () => {
        asked++
        return { id: 'r', model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"desk":"oak","note":null}' }], usage: { input_tokens: 1, output_tokens: 1 } }
      },
      async *stream(...call) { yield { type: 'done', data: await strict.chat(...call) } },
    }
    const llm = await lab.model((_messages, n) => (n === 0 ? 'silence' : answer('{"accept": true, "critique": ""}')))
    const agents: StepAgent[] = [
      { name: 'p', model: 'm', adapter: strict, outputSchemaMode: 'auto', outputSchema: z.object({ desk: z.string(), note: z.string().optional() }) },
      agentFor(llm, { name: 'q' }),
    ]
    const shelf = new Shelf()
    const stop = new AbortController()
    const running = runSteps({ steps: [step('a', { verify: { by: ['q'] } })], agents, save: shelf.save, abortSignal: stop.signal })
    await until('it is being verified', () => llm.requests.length === 1)
    stop.abort()
    await running
    const result = await runSteps({ agents, stored: shelf.stored, save: shelf.save })
    expect(result.steps[0]).toMatchObject({ state: 'done', structured: { desk: 'oak' } })
    expect(asked).toBe(1)
  })

  it('had never told the engine more than it had stored', async () => {
    const shelf = new Shelf()
    const heard: string[] = []
    const queues = vi.spyOn(TaskQueue, 'fromSnapshot')
    const hear = (to: 'complete' | 'fail') => {
      const real = TaskQueue.prototype[to]
      return vi.spyOn(TaskQueue.prototype, to).mockImplementation(function (this: TaskQueue, id, said?) {
        heard.push(`${to} ${id}: ${shelf.of(id)!.state}`)
        return real.call(this, id, said!)
      })
    }
    const spies = [queues, hear('complete'), hear('fail')]
    try {
      const llm = await lab.model((messages) => (about(messages).step === 'c' ? { status: 403 } : answer('ok')))
      const agents = ['p', 'q', 's'].map((name) => agentFor(llm, { name }))
      await runSteps({ steps: steps.map(({ pass: _, ...rest }) => rest), agents, save: shelf.save, limits })
      expect(heard.sort()).toEqual(['complete b: done', 'complete first: done', 'fail c: failed'])
      // And in the end both think the same.
      const queue = queues.mock.results[0]!.value as TaskQueue
      expect(queue.list().map(({ id, status }) => `${id} ${status}`)).toEqual(['first completed', 'b completed', 'c failed', 'd failed'])
      expect(stands(shelf.stored)).toBe('first done, b done, c failed, d skipped')
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------

describe('a list that is stopped', () => {
  it('cancels the model call, says what it cost, and asks again when it goes on', async () => {
    const stop = new AbortController()
    const llm = await lab.model((messages, n) => (n === 1 ? 'silence' : worker({ a: 1 })(messages)))
    const { work, made } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const spent: StepUsage[] = []
    const shelf = new Shelf()
    const running = runSteps({
      steps: [step('a'), step('b', { dependsOn: ['a'] })], agents, save: shelf.save, abortSignal: stop.signal,
      onUsage: (usage) => void spent.push(usage),
    })
    await until('the model is asked again', () => llm.requests.length === 2)
    await sleep(20)
    stop.abort(new Error('enough for today'))
    const result = await running
    expect(result).toEqual({
      ok: false,
      steps: [{ id: 'a', title: 'a', state: 'working' }, { id: 'b', title: 'b', state: 'waiting' }],
      error: new Error('enough for today'),
    })
    expect(spent.map(({ outcome, estimated }) => [outcome, estimated])).toEqual([['completed', false], ['cancelled', true]])
    expect(stands(shelf.stored)).toBe('a working, b waiting')

    const next = await runSteps({ agents, stored: shelf.stored, save: shelf.save })
    expect(stands(next.steps)).toBe('a done, b done')
    expect(made()).toEqual(['a 1'])
    expect(llm.asked()[2]).toEqual(llm.asked()[1])
  })

  it('makes a tool call again that was cut off, under the same id, but not one that was finished all the same', async () => {
    const stop = new AbortController()
    const llm = await lab.model((messages) => about(messages).used > 0 ? answer('ok') : use(['work', { n: 1 }], ['work', { n: 2 }]))
    const { work, calls } = noting(async (n, signal) => {
      if (calls.length > 2) return
      await new Promise((resolve) => { signal.addEventListener('abort', resolve) })
      if (n === 1) throw new Error('interrupted')
    })
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const running = runSteps({ steps: [step('a')], agents, save: shelf.save, abortSignal: stop.signal })
    await until('both tools run', () => calls.length === 2)
    stop.abort()
    expect(stands((await running).steps)).toBe('a working')
    const result = await runSteps({ agents, stored: shelf.stored, save: shelf.save })
    expect(result.ok).toBe(true)
    expect(calls.map(({ n }) => n)).toEqual([1, 2, 1])
    expect(calls[2]!.callId).toBe(calls[0]!.callId)
    expect(llm.requests).toHaveLength(2)
  })

  it('makes it again with the input it had, whatever the tool has done to that', async () => {
    const stop = new AbortController()
    const llm = await lab.model((messages) => about(messages).used > 0 ? answer('ok') : use(['send', { files: ['x', 'y'] }], ['work', { n: 1 }]))
    const given: string[] = []
    const send = tool('send', async (input, { abortSignal }) => {
      const files = input['files'] as string[]
      given.push(files.join())
      files.shift()
      if (given.length === 1) await new Promise((_, reject) => { abortSignal!.addEventListener('abort', () => reject(new Error('interrupted'))) })
    })
    const agents = [agentFor(llm, { name: 'p', customTools: [send, noting().work] })]
    const shelf = new Shelf()
    await runSteps({
      steps: [step('a')], agents, abortSignal: stop.signal,
      // Once the other tool is done, all of it is stored again.
      save: (change) => { shelf.save(change); if (callsIn(change.steps[0]!).finished.length > 0) stop.abort() },
    })
    expect((await runSteps({ agents, stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    expect(given).toEqual(['x,y', 'x,y'])
  })

  it('does not wait forever for a tool that does not listen, and takes nothing from it later', async () => {
    const stop = new AbortController()
    const held = gate()
    const llm = await lab.model(worker({ a: 1 }))
    const { work, calls } = noting(() => held.passed)
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const running = runSteps({ steps: [step('a'), step('b')], agents, save: shelf.save, abortSignal: stop.signal, limits: { stopWaitMs: 50 } })
    await until('the tool runs, and b is done', () => calls.length === 1 && shelf.of('b')?.state === 'done')
    stop.abort()
    const result = await running
    expect(stands(result.steps)).toBe('a working, b done')
    const { length } = shelf.changes
    held.open()
    await sleep(30)
    expect(shelf.changes).toHaveLength(length)
    expect(llm.requests).toHaveLength(2)
    // The same call, whatever became of it.
    await runSteps({ agents, stored: shelf.stored, save: shelf.save })
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
  })

  it('waits for a tool as long as it takes when there is no limit to that', async () => {
    const stop = new AbortController()
    const llm = await lab.model(worker({ a: 1 }))
    const { work, calls } = noting(() => sleep(50))
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const running = runSteps({
      steps: [step('a')], agents, save: shelf.save, abortSignal: stop.signal, limits: { atOnce: undefined, stopWaitMs: Infinity },
    })
    await until('the tool runs', () => calls.length === 1)
    stop.abort()
    expect(stands((await running).steps)).toBe('a working')
    // What it did was not lost.
    expect((await runSteps({ agents, stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('returns when the write under way is done, and not in the middle of it', async () => {
    const stop = new AbortController()
    const llm = await lab.model(worker({ a: 1 }))
    const { work, made } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    await runSteps({
      steps: [step('a')], agents, abortSignal: stop.signal, limits: { stopWaitMs: 5 },
      save: async (change) => {
        if (made().length > 0) {
          stop.abort()
          await sleep(50)
        }
        shelf.save(change)
      },
    })
    const { stored } = shelf
    await sleep(60)
    expect(shelf.stored).toEqual(stored)
    expect(callsIn(stored[0]!).finished).toHaveLength(1)
  })

  it('was not stopped when nothing was left to do', async () => {
    const llm = await lab.model((messages) => (about(messages).step === 'a' ? { status: 401 } : answer('ok')))
    const stop = new AbortController()
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('a'), step('b', { dependsOn: ['a'] })], agents: [agentFor(llm, { name: 'p' })], abortSignal: stop.signal,
      save: (change) => { shelf.save(change); if (shelf.of('b')!.state === 'skipped') stop.abort() },
    })
    expect(stands(result.steps)).toBe('a failed, b skipped')
    expect(result).not.toHaveProperty('error')
  })

  it('begins nothing when it was stopped before', async () => {
    const llm = await lab.model(() => answer('ok'))
    const shelf = new Shelf()
    const result = await runSteps({ steps: [step('a')], agents: [agentFor(llm, { name: 'p' })], save: shelf.save, abortSignal: AbortSignal.abort('not now') })
    expect(result).toEqual({ ok: false, steps: [{ id: 'a', title: 'a', state: 'waiting' }], error: new Error('not now') })
    expect(shelf.changes).toEqual([])
    expect(llm.requests).toEqual([])
  })
})

// ---------------------------------------------------------------------------

describe('a step that fails', () => {
  it('takes those after it along and nobody else, and is done over when somebody says so', async () => {
    let broken = true
    const llm = await lab.model((messages) =>
      broken && about(messages).step === 'b' ? { status: 401 } : worker({ a: 1, e: 1 })(messages))
    const { work, made } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const steps = [
      step('d', { dependsOn: ['a', 'c'] }), step('c', { dependsOn: ['b'] }), step('b', { dependsOn: ['a'] }), step('a'), step('e'),
    ]
    const first = await runSteps({ steps, agents, save: shelf.save, limits })
    expect(stands(first.steps)).toBe('d skipped, c skipped, b failed, a done, e done')
    expect(first).not.toHaveProperty('error')
    expect(first.steps[2]!.error).toMatchObject({
      name: 'StepError', code: 'STEP_FAILED', step: 'b', message: expect.stringMatching(/^Step "b" failed: .*status 401/), cause: { status: 401 },
    })
    expect(first.steps[0]!.error).toMatchObject({ code: 'STEP_SKIPPED', step: 'd', message: 'Step "d" was not done, because step "b" failed.' })
    // All that one failure means, in one write.
    expect(shelf.changes).toContain('b failed, d skipped, c skipped')

    // After a restart that is still how it stands, and it takes more than that to try again.
    const { length } = shelf.changes
    const second = await runSteps({ agents, stored: shelf.stored, save: shelf.save, limits })
    expect(second.steps.map(({ error }) => error?.message)).toEqual(first.steps.map(({ error }) => error?.message))
    expect(second.steps[2]!.error).toMatchObject({ code: 'STEP_FAILED', step: 'b', cause: { status: 401 } })
    expect(shelf.changes).toHaveLength(length)
    expect(llm.requests).toHaveLength(5)

    // Nor does it when there are others to go on with.
    const crashed = new Shelf(shelf.stored.map((kept) => (kept.id === 'e' ? { ...kept, state: 'working' } : kept)))
    expect(stands((await runSteps({ agents, stored: crashed.stored, save: crashed.save, limits })).steps)).toBe('d skipped, c skipped, b failed, a done, e done')
    expect(llm.requests).toHaveLength(7)

    broken = false
    const third = await runSteps({ agents, stored: shelf.stored, save: shelf.save, limits, again: true })
    expect(stands(third.steps)).toBe('d done, c done, b done, a done, e done')
    expect(shelf.changes[length]).toBe('d waiting, c waiting, b waiting')
    expect(made()).toEqual(['a 1', 'e 1', 'e 1'])
    expect(llm.requests.slice(7).map(({ body }) => about(body.messages).step)).toEqual(['b', 'c', 'd'])
  })
})

// ---------------------------------------------------------------------------

describe('a step that is done over', () => {
  it('goes on from where it was after a restart, like any other', async () => {
    // It has an answer once the tool has been used a second time, which takes a new beginning.
    const llm = await lab.model((messages, n) => (about(messages).used === 0 ? use(['work']) : n === 1 ? 'half' : answer('ok')))
    const { work, calls } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const stop = new AbortController()
    await runSteps({
      steps: [step('a', { retries: 1 })], agents, limits, abortSignal: stop.signal,
      save: (change) => { shelf.save(change); if (callsIn(change.steps[0]!).finished.length > 0 && calls.length === 2) stop.abort() },
    })
    expect(stands(shelf.stored)).toBe('a working')
    expect((await runSteps({ agents, limits, stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    expect(calls).toHaveLength(2)
    expect(llm.requests).toHaveLength(4)
  })
})

// ---------------------------------------------------------------------------

describe('a step that waits to ask its model again', () => {
  const patient = { retryDelaysMs: [60_000] }

  it('can be stopped, and asks at once when it goes on', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? { status: 503 } : answer('ok')))
    const agents = [agentFor(llm, { name: 'p' })]
    const shelf = new Shelf()
    const stop = new AbortController()
    const running = runSteps({ steps: [step('a')], agents, save: shelf.save, abortSignal: stop.signal, limits: patient })
    await until('it has asked', () => llm.requests.length === 1)
    await sleep(20)
    expect(stands(shelf.stored)).toBe('a working')
    stop.abort()
    expect(stands((await running).steps)).toBe('a working')
    expect((await runSteps({ agents, stored: shelf.stored, save: shelf.save, limits: patient })).ok).toBe(true)
    expect(llm.requests).toHaveLength(2)
  })

  it('does not hold up the end of a list that may ask no more', async () => {
    const llm = await lab.model(() => ({ status: 503 }))
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('a'), step('broke')], agents: [agentFor(llm, { name: 'p' })], save: shelf.save, limits: patient,
      beforeModelCall: async ({ step: id }) => {
        if (id !== 'broke') return
        await until('the other one has asked', () => llm.requests.length === 1)
        await sleep(20)
        throw new Error('no money left')
      },
    })
    expect(result.error!.message).toBe('no money left')
    expect(stands(result.steps)).toBe('a working, broke working')
    expect(llm.requests).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------

describe('a list that cannot be stored', () => {
  it('does not wait forever for a tool that does not listen', async () => {
    const llm = await lab.model(worker({ deaf: 1, b: 1 }))
    const { work, calls } = noting((_n, _signal) => calls.length === 1 ? new Promise(() => {}) : undefined)
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const full = new Error('no room left')
    const result = await runSteps({
      steps: [step('deaf'), step('b')], agents, limits: { stopWaitMs: 50 },
      save: () => { if (calls.length === 2) throw full },
      beforeModelCall: async ({ step: id }) => { if (id === 'b') await until('the other tool runs', () => calls.length === 1) },
    })
    expect(result.error).toBe(full)
    expect(stands(result.steps)).toBe('deaf working, b working')
  })

  it('ends there, whichever write it is, and goes on from what was stored', async () => {
    // Two tools at once, so that the next write is due already when one fails.
    const llm = await lab.model((messages) => about(messages).used > 0 ? answer('ok') : use(['work', { n: 1 }], ['work', { n: 2 }]))
    const { work, calls } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const list: Pick<RunStepsOptions, 'steps' | 'agents' | 'limits'> = {
      steps: [step('a', { retries: 3 }), step('b', { dependsOn: ['a'], retries: 3 })], agents, limits,
    }
    const plain = new Shelf()
    await runSteps({ ...list, save: plain.save })
    expect(plain.changes.length).toBeGreaterThan(12)

    for (let bad = 0; bad < plain.changes.length; bad++) {
      const shelf = new Shelf()
      const full = new Error('no room left')
      let asked = NaN
      let called = NaN
      let writes = 0
      const result = await runSteps({
        ...list,
        save: async (change) => {
          if (writes++ < bad) return shelf.save(change)
          asked = llm.requests.length
          called = calls.length
          throw full
        },
      })
      expect(result).toMatchObject({ ok: false, steps: [{ id: 'a' }, { id: 'b' }] })
      expect(result.error).toBe(full)
      // It is not tried once more, and nothing else is either.
      expect([writes, llm.requests.length, calls.length]).toEqual([bad + 1, asked, called])
      expect(stands(result.steps)).toBe(bad === 0 ? 'a waiting, b waiting' : stands(shelf.stored))

      const next = await runSteps({ ...list, stored: shelf.stored, save: shelf.save })
      expect(next.ok).toBe(true)
      expect(shelf.bare).toEqual(plain.bare)
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------

describe('a list that may ask no more', () => {
  it('lets the tools finish that run, stores what they did, and asks nothing else of anybody', async () => {
    const held = gate()
    const llm = await lab.model(worker({ a: 1, b: 1 }))
    const { work, made } = noting(() => held.passed)
    const agents = [agentFor(llm, { name: 'p', customTools: [work] }), agentFor(llm, { name: 'q' })]
    const shelf = new Shelf()
    const empty = new TokenBudgetExceededError('p', 11, 10)
    let calls = 0
    const running = runSteps({
      steps: [step('a'), step('c', { assignee: 'q' }), step('b'), step('d', { dependsOn: ['c'] })], agents, save: shelf.save, limits: { atOnce: 3 },
      beforeModelCall: () => { if (++calls > 3) { setTimeout(held.open, 20); throw empty } },
    })
    const result = await running
    expect(result.error).toBe(empty)
    // `d` had just begun when it was told that it may not.
    expect(stands(result.steps)).toBe('a working, c done, b working, d working')
    expect(shelf.of('d')).not.toHaveProperty('progress')
    expect(calls).toBe(4)
    expect(llm.requests).toHaveLength(3)

    const next = await runSteps({ agents, stored: shelf.stored, save: shelf.save })
    expect(next.ok).toBe(true)
    expect(made().sort()).toEqual(['a 1', 'b 1'])
  })

  it('does not wait for a person either, and the question stays open', async () => {
    const llm = await lab.model(worker({ early: 1, late: 1 }))
    const { work, calls } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const asked: string[] = []
    let refused = false
    const result = await runSteps({
      steps: [step('broke'), step('early'), step('late')], agents, limits, save: shelf.save,
      aroundTool: async ({ step: id, callId, waitFor }) => {
        asked.push(`${id} ${callId}`)
        if (id === 'late') await until('nothing may be asked any more', () => refused)
        return waitFor(new Promise(() => {}))
      },
      beforeModelCall: async ({ step: id }) => {
        if (id !== 'broke') return
        await until('the others are at their tools', () => asked.length === 2 && shelf.of('early')!.state === 'asking')
        refused = true
        throw new Error('no money left')
      },
    })
    expect(result.error!.message).toBe('no money left')
    expect(stands(shelf.stored)).toBe('broke working, early asking, late asking')
    expect(calls).toEqual([])

    // Nor is anything begun for a step that is just being taken up again, and still has its question.
    const { length } = shelf.changes
    const once = await runSteps({
      agents, limits: { ...limits, atOnce: 1 }, stored: shelf.stored, save: shelf.save,
      aroundTool: () => { throw new Error('too late') },
      beforeModelCall: () => { throw new Error('still none') },
    })
    expect(once.error!.message).toBe('still none')
    expect(stands(shelf.stored)).toBe('broke working, early asking, late asking')
    expect(shelf.changes).toHaveLength(length)

    const next = await runSteps({
      agents, limits, stored: shelf.stored, save: shelf.save,
      aroundTool: ({ step: id, callId }, go) => { asked.push(`${id} ${callId}`); return go() },
    })
    expect(next.ok).toBe(true)
    expect(asked.slice(2).sort()).toEqual(asked.slice(0, 2).sort())
  })

  it('is not asked for more, whatever it was that it was refused with', async () => {
    const llm = await lab.model(() => answer('ok'))
    const result = await runSteps({
      steps: [step('a'), step('b', { dependsOn: ['a'] }), step('c')], agents: [agentFor(llm, { name: 'p' })], save: new Shelf().save,
      beforeModelCall: () => { throw Object.create(null) }, limits: { atOnce: 1 },
    })
    expect(result.error).toBeInstanceOf(Error)
    // The place that `a` has left is no use to `c` any more.
    expect(stands(result.steps)).toBe('a working, b waiting, c waiting')
    expect(llm.requests).toEqual([])
  })

  it.each(['may ask no more', 'was stopped'])('does not wait to hear whether it may ask when it %s', async (why) => {
    const llm = await lab.model(() => answer('ok'))
    const stop = new AbortController()
    let asked = 0
    const result = await runSteps({
      steps: [step('a'), step('b')], agents: [agentFor(llm, { name: 'p' })], save: new Shelf().save,
      abortSignal: stop.signal, limits: { stopWaitMs: 60_000 },
      beforeModelCall: async () => {
        if (++asked === 1) return new Promise(() => {})
        if (why === 'was stopped') return stop.abort(new Error(why))
        throw new Error(why)
      },
    })
    expect(result.error!.message).toBe(why)
    expect(stands(result.steps)).toBe('a working, b working')
    expect(llm.requests).toEqual([])
  })

  it('begins no tool for a step that is just being taken up again', async () => {
    const llm = await lab.model(worker({ a: 1 }))
    const { work, calls } = noting((_n, signal) => calls.length > 1 ? undefined
      : new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('interrupted'))) }))
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const stop = new AbortController()
    const running = runSteps({
      steps: [step('a'), step('broke'), step('slow')], agents, save: shelf.save, limits: { atOnce: 1 }, abortSignal: stop.signal,
    })
    await until('the tool runs', () => calls.length === 1)
    stop.abort()
    await running

    // While `slow` is being stored, which the other one has to wait for, `broke` is told that it may not ask.
    const [a, broke, slow] = shelf.stored
    let refused = false
    const result = await runSteps({
      agents, stored: [broke!, slow!, a!],
      save: async (change) => {
        if (change.steps[0]!.id === 'slow') await until('nothing may be asked any more', () => refused)
        shelf.save(change)
      },
      beforeModelCall: () => { refused = true; throw new Error('no money left') },
    })
    expect(result.error!.message).toBe('no money left')
    expect(stands(result.steps)).toBe('broke working, slow working, a working')
    expect(calls).toHaveLength(1)
    // Nor when that happens a little later, while its agent gets ready.
    let used = 0
    const late = await askAgent({ step: 'a', agent: agents[0]!, prompt: 'do a', ids: {}, progress: progressOf(a!).run!, keep: async () => {} }, {
      signal: new AbortController().signal, ending: AbortSignal.abort(),
      limits: { atOnce: 1, idleTimeoutMs: 1_000, stopWaitMs: 100, retryDelaysMs: [] },
      mayAsk: async () => false, spent: async () => {}, use: async () => { used++; return { data: 'too late' } },
    })
    expect([late.success, used]).toEqual([false, 0])
    expect((await runSteps({ agents, stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    expect(calls).toHaveLength(2)
  })

  it('lets a tool finish that runs beside one that waits for a person', async () => {
    const held = gate()
    const llm = await lab.model((messages) => about(messages).step === 'broke' || about(messages).used > 0 ? answer('ok')
      : use(['work', { n: 1 }], ['work', { n: 2 }]))
    const { work, made } = noting(async (n, signal) => {
      if (n === 1) return
      await held.passed
      throw new Error(signal.aborted ? 'cut off' : 'no such file')
    })
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('a'), step('broke')], agents, limits, save: shelf.save,
      aroundTool: ({ input, waitFor }, go) => (input as { n: number }).n === 1 ? waitFor(new Promise(() => {})) : go(),
      beforeModelCall: async ({ step: id }) => {
        if (id !== 'broke') return
        await until('one tool runs, and the other waits', () => made().length === 1 && shelf.of('a')!.state === 'asking')
        setTimeout(held.open, 20)
        throw new Error('no money left')
      },
    })
    expect(result.error!.message).toBe('no money left')
    expect(stands(shelf.stored)).toBe('a asking, broke working')
    expect((await runSteps({ agents, limits, stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    // It failed by itself, which is a result like any other.
    expect(made()).toEqual(['a 2', 'a 1'])
    expect(llm.asked().at(-2)!.concat(llm.asked().at(-1)!).join()).toMatch(/\[did 1\] \+ \[.*no such file\]/)
  })

  it.each(['this call', 'the next one'])('lets a tool finish that runs because nobody has answered in time, in %s', async (which) => {
    const llm = await lab.model((messages) => about(messages).step === 'a' && which === 'the next one' ? worker({ a: 2 })(messages) : worker({ a: 1 })(messages))
    const held = gate()
    const seen: unknown[] = []
    const shelf = new Shelf()
    const { work, made } = noting(async (_n, signal) => {
      seen.push(shelf.of('a')!.state)
      await held.passed
      seen.push(signal.aborted)
    })
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const result = await runSteps({
      steps: [step('a'), step('broke')], agents, limits, save: shelf.save,
      aroundTool: async ({ input, waitFor }, go) => {
        if ((input as { n: number }).n === 2) return go()
        await Promise.race([waitFor(new Promise(() => {})), sleep(10)])
        return which === 'this call' ? go() : { data: 'nobody was there' }
      },
      beforeModelCall: async ({ step: id }) => {
        if (id !== 'broke') return
        await until('the tool runs', () => made().length === 1)
        setTimeout(held.open, 20)
        throw new Error('no money left')
      },
    })
    expect(result.error!.message).toBe('no money left')
    expect(stands(shelf.stored)).toBe('a working, broke working')
    expect(seen).toEqual(['working', false])
    expect((await runSteps({ agents, limits, stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    expect(made()).toHaveLength(1)
  })

  it('ends when what a call cost cannot be taken down', async () => {
    const llm = await lab.model(worker({ a: 1 }))
    const { work, made } = noting()
    const full = new Error('no room left')
    const result = await runSteps({
      steps: [step('a')], agents: [agentFor(llm, { name: 'p', customTools: [work] })], save: new Shelf().save,
      onUsage: async () => { throw full },
    })
    expect(result.error).toBe(full)
    expect(stands(result.steps)).toBe('a working')
    expect(made()).toEqual([])
    expect(llm.requests).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------

describe('a step that waits for a person', () => {
  const steps = [step('ask'), step('told', { dependsOn: ['ask'] }), step('other'), step('later', { dependsOn: ['other'] })]
  /** Needs a yes for `work`, which is given by whoever settles the promise. */
  const asking = (answerTo: (callId: string) => Promise<unknown>): RunStepsOptions['aroundTool'] => async (call, go) => {
    const said = await call.waitFor(answerTo(call.callId))
    return said === 'no' ? { data: 'they said no', isError: true } : go()
  }

  it('waits by itself: the others go on, those after it do not, and a yes has it done once', async () => {
    const yes = gate()
    const llm = await lab.model(worker({ ask: 1 }))
    const { work, made } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const told: string[] = []
    // There is one place, and it does not keep it.
    const running = runSteps({
      steps, agents, save: shelf.save, limits: { atOnce: 1 }, aroundTool: asking(() => yes.passed), onStep: (stood) => told.push(stands([stood])),
    })
    await until('the others are done', () => stands(shelf.stored) === 'ask asking, told waiting, other done, later done')
    await sleep(20)
    expect(made()).toEqual([])
    expect(llm.requests.map(({ body }) => about(body.messages).step)).not.toContain('told')
    yes.open()
    expect(stands((await running).steps)).toBe('ask done, told done, other done, later done')
    expect(made()).toEqual(['ask 1'])
    expect(told.filter((line) => line.startsWith('ask'))).toEqual(['ask waiting', 'ask working', 'ask asking', 'ask working', 'ask done'])
  })

  it('takes its place again before its model is asked, however many were answered together', async () => {
    const yes = gate()
    let now = 0
    let most = 0
    const llm = await lab.model(async (messages) => {
      most = Math.max(most, ++now)
      await sleep(10)
      now--
      return worker({ a: 1, b: 1, c: 1 })(messages)
    })
    const shelf = new Shelf()
    const running = runSteps({
      steps: [step('a'), step('b'), step('c')], agents: [agentFor(llm, { name: 'p', customTools: [noting().work] })],
      save: shelf.save, limits: { atOnce: 1 }, aroundTool: asking(() => yes.passed),
    })
    await until('all of them wait', () => stands(shelf.stored) === 'a asking, b asking, c asking')
    yes.open()
    expect((await running).ok).toBe(true)
    expect(most).toBe(1)
  })

  it('goes on before others begin that have waited longer for a place', async () => {
    const yes = gate()
    const llm = await lab.model(worker({ ask: 1 }))
    const shelf = new Shelf()
    const result = await runSteps({
      steps: ['ask', 'a', 'b', 'c'].map((title) => step(title)), agents: [agentFor(llm, { name: 'p', customTools: [noting().work] })],
      save: shelf.save, limits: { atOnce: 1 }, aroundTool: asking(() => yes.passed),
      // While `a` has the place that `ask` gave up, somebody says yes.
      beforeModelCall: async ({ step: id }) => {
        if (id !== 'a') return
        yes.open()
        await until('the tool is done', () => callsIn(shelf.of('ask')!).open.length === 0)
      },
    })
    expect(result.ok).toBe(true)
    expect(llm.requests.map(({ body }) => about(body.messages).step)).toEqual(['ask', 'a', 'ask', 'b', 'c'])
  })

  it.each(['together with the stop', 'long after it'])('has nothing begun by a yes that comes %s', async (when) => {
    const yes = gate()
    const stop = new AbortController()
    const llm = await lab.model(worker({ ask: 1 }))
    const { work, made } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const shelf = new Shelf()
    const ran: Promise<unknown>[] = []
    const running = runSteps({
      steps: [step('ask')], agents, save: shelf.save, limits: { stopWaitMs: 10 }, abortSignal: stop.signal,
      // One of them waits as it should, and the other by itself, so that nobody can tell it.
      aroundTool: async ({ waitFor }, go) => {
        await (when === 'long after it' ? yes.passed : waitFor(yes.passed))
        ran.push(go().catch((error: Error) => error.name))
        return { data: 'never mind' }
      },
    })
    await until('it waits', () => shelf.changes.length === (when === 'long after it' ? 3 : 4))
    if (when === 'together with the stop') yes.open()
    stop.abort()
    await running
    yes.open()
    await sleep(20)
    expect(made()).toEqual([])
    expect(await Promise.all(ran)).toEqual(when === 'long after it' ? ['AbortError'] : [])
    expect((await runSteps({ agents, stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    expect(made()).toEqual(['ask 1'])
  })

  it('stays done when a tool has asked and not waited for the answer', async () => {
    const yes = gate()
    const llm = await lab.model(worker({ ask: 1 }))
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('ask'), step('told', { dependsOn: ['ask'] })], agents: [agentFor(llm, { name: 'p', customTools: [noting().work] })], save: shelf.save,
      aroundTool: async ({ waitFor }, go) => { void waitFor(yes.passed); return go() },
      onStep: ({ id, state }) => { if (id === 'ask' && state === 'done') yes.open() },
    })
    await sleep(20)
    expect(result.ok).toBe(true)
    expect(stands(shelf.stored)).toBe('ask done, told done')
    expect(shelf.changes.at(-1)).toBe('told done')
  })

  it('takes no answer, and begins no tool, for a call that is over', async () => {
    const yes = gate()
    const llm = await lab.model(worker({ ask: 1 }))
    const { work, made } = noting()
    const shelf = new Shelf()
    const said: string[] = []
    const result = await runSteps({
      steps: [step('ask')], agents: [agentFor(llm, { name: 'p', customTools: [work] })], save: shelf.save,
      // Nobody answers in time, so the model is told that. Then somebody says yes after all.
      aroundTool: async ({ waitFor }, go) => {
        const note = (error: Error): void => void said.push(error.message)
        void waitFor(yes.passed).then(() => go()).catch(note)
        void yes.passed.then(() => go()).catch(note)
        void yes.passed.then(() => waitFor(yes.passed)).catch(note)
        return { data: 'nobody was there' }
      },
    })
    await until('the question is withdrawn', () => said.length === 1)
    yes.open()
    await sleep(20)
    expect(result.ok).toBe(true)
    expect(said).toEqual(Array(3).fill('This call of tool "work" is over.'))
    expect(made()).toEqual([])
    expect(shelf.changes.at(-1)).toBe('ask done')
  })

  it('can be stopped when a tool has asked and does not wait for the answer', async () => {
    const stop = new AbortController()
    const llm = await lab.model(worker({ ask: 1 }))
    const { work, calls } = noting(() => sleep(20))
    const shelf = new Shelf()
    const running = runSteps({
      steps: [step('ask')], agents: [agentFor(llm, { name: 'p', customTools: [work] })], save: shelf.save, abortSignal: stop.signal,
      aroundTool: async ({ waitFor }, go) => { void waitFor(new Promise(() => {})); return go() },
    })
    await until('the tool runs', () => calls.length === 1)
    stop.abort()
    expect(stands((await running).steps)).toBe('ask working')
    // Time for somebody to complain about a promise that failed and had no listener.
    await sleep(20)
  })

  it('does not take the program down when nobody waits for a tool that fails', async () => {
    const llm = await lab.model(worker({ a: 1 }))
    const { work, made } = noting(async () => { throw new Error('no such file') })
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('a')], agents: [agentFor(llm, { name: 'p', customTools: [work] })], save: shelf.save,
      aroundTool: async (_call, go) => { void go(); return { data: 'on its way' } },
    })
    await sleep(20)
    expect(result.ok).toBe(true)
    expect(made()).toEqual(['a 1'])
  })

  it('hears a no as what came of the tool', async () => {
    const llm = await lab.model(worker({ ask: 1 }))
    const { work, made } = noting()
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('ask')], agents: [agentFor(llm, { name: 'p', customTools: [work] })], save: shelf.save, aroundTool: asking(async () => 'no'),
    })
    expect(result.ok).toBe(true)
    expect(made()).toEqual([])
    expect(llm.asked()[1]!.at(-1)).toBe('user: [they said no]')
  })

  it('goes on when nobody can be asked, and the model is told why', async () => {
    const llm = await lab.model(worker({ ask: 1 }))
    const { work } = noting()
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('ask')], agents: [agentFor(llm, { name: 'p', customTools: [work] })], save: shelf.save,
      aroundTool: asking(() => Promise.reject(new Error('the inbox is full'))),
    })
    expect(result.ok).toBe(true)
    expect(llm.asked()[1]!.at(-1)).toContain('the inbox is full')
  })

  it.each(['the program died', 'the list was stopped'])('asks about the same call when %s meanwhile, and not again once it has an answer', async (what) => {
    const llm = await lab.model(worker({ ask: 1 }))
    const { work, calls, made } = noting()
    const agents = [agentFor(llm, { name: 'p', customTools: [work] })]
    const list = { agents, limits }
    const shelf = new Shelf()
    const stop = new AbortController()
    const asked: string[] = []
    const never = asking((callId) => { asked.push(callId); return new Promise(() => {}) })
    const settled = 'ask asking, told waiting, other done, later done'

    const first = runSteps({ ...list, steps, save: shelf.save, aroundTool: never, abortSignal: stop.signal })
    await until('it waits', () => stands(shelf.stored) === settled)
    const left = shelf.stored
    stop.abort()
    expect(stands((await first).steps)).toBe(settled)
    // A question stays open when nobody has answered it.
    expect(stands(shelf.stored)).toBe(settled)

    const second = new Shelf(what === 'the program died' ? left : shelf.stored)
    const stopAgain = new AbortController()
    const again = runSteps({ ...list, stored: second.stored, save: second.save, aroundTool: never, abortSignal: stopAgain.signal })
    await until('it asks again', () => asked.length === 2)
    await sleep(20)
    expect(asked[1]).toBe(asked[0])
    stopAgain.abort()
    await again
    // It was open all the time.
    expect(second.changes).toEqual([])
    expect(stands(second.stored)).toBe(settled)

    // Answered while nobody was there.
    const result = await runSteps({ ...list, stored: second.stored, save: second.save, aroundTool: (_call, go) => go() })
    expect(result.ok).toBe(true)
    expect(made()).toEqual(['ask 1'])
    expect(calls[0]!.callId).toBe(asked[0])
    expect(llm.requests).toHaveLength(5)
  })
})

// ---------------------------------------------------------------------------

describe('a list that is handed in again', () => {
  const agentsFor = (llm: { origin: string }): StepAgent[] => [agentFor(llm, { name: 'p' })]
  const steps = [step('see what changed', { id: 'changes' }), step('write a plan', { dependsOn: ['changes'] })]

  it('is the same one when its ids are, and is done as it was stored', async () => {
    const llm = await lab.model((messages, n) => (n === 1 ? { status: 401 } : answer(`${about(messages).step} is done`)))
    const shelf = new Shelf()
    await runSteps({ steps, agents: agentsFor(llm), save: shelf.save })
    const result = await runSteps({
      steps: [step('write a plan', { description: 'something else', dependsOn: ['changes'] }), step('a better title', { id: 'changes' })],
      agents: agentsFor(llm), stored: shelf.stored, save: shelf.save, again: true,
    })
    expect(result).toMatchObject({ ok: true, steps: [{ id: 'changes', title: 'see what changed' }, { id: 'write a plan' }] })
    expect(llm.requests).toHaveLength(3)
    expect(about(llm.requests[2]!.body.messages).prompt).toContain('# Task: write a plan\n\ndo write a plan\n')
  })

  it('is refused when its ids are not, with the steps it is about', async () => {
    const llm = await lab.model(() => answer('ok'))
    const shelf = new Shelf()
    await runSteps({ steps, agents: agentsFor(llm), save: shelf.save, abortSignal: undefined })
    const { length } = shelf.changes
    const other = [steps[0]!, step('write the plan', { dependsOn: ['changes'] })]
    const refused = runSteps({ steps: other, agents: agentsFor(llm), stored: shelf.stored, save: shelf.save })
    await expect(refused).rejects.toMatchObject({
      name: 'StepListError',
      code: 'STEPS_CHANGED',
      problems: [
        'Stored, but not in this list: "write a plan".',
        'In this list, but not stored: "write the plan".',
        'A step without an id goes by its title, so with another title it is another step.',
      ],
    })
    for (const list of [steps.slice(0, 1), [...steps, step('one more')]]) {
      await expect(runSteps({ steps: list, agents: agentsFor(llm), stored: shelf.stored, save: shelf.save })).rejects.toThrow(StepListError)
    }
    expect(shelf.changes).toHaveLength(length)
    expect(llm.requests).toHaveLength(2)
  })

  it('needs the agents of the steps that are left, but not of those that are done', async () => {
    const llm = await lab.model(() => answer('ok'))
    const all = [agentFor(llm, { name: 'p' }), agentFor(llm, { name: 'q' })]
    const shelf = new Shelf()
    const stop = new AbortController()
    await runSteps({
      steps: [step('a', { assignee: 'q' }), step('b', { dependsOn: ['a'] })], agents: all, save: shelf.save, abortSignal: stop.signal,
      onStep: ({ state }) => { if (state === 'done') stop.abort() },
    })
    expect(stands(shelf.stored)).toBe('a done, b waiting')
    await expect(runSteps({ agents: all.slice(1), stored: shelf.stored, save: shelf.save })).rejects.toMatchObject({
      code: 'STEPS_INVALID', problems: ['Step "b" is for agent "p", but there is no such agent.'],
    })
    expect((await runSteps({ agents: all.slice(0, 1), stored: shelf.stored, save: shelf.save })).ok).toBe(true)
  })

  it('needs the agent of a step that failed only when that is to be done again', async () => {
    const llm = await lab.model(() => ({ status: 401 }))
    const shelf = new Shelf()
    const first = await runSteps({ steps: [step('a')], agents: [agentFor(llm, { name: 'p' })], save: shelf.save })
    const others = { agents: [agentFor(llm, { name: 'q' })], stored: shelf.stored, save: shelf.save }
    expect(stands((await runSteps(others)).steps)).toBe(stands(first.steps))
    await expect(runSteps({ ...others, again: true })).rejects.toMatchObject({
      code: 'STEPS_INVALID', problems: ['Step "a" is for agent "p", but there is no such agent.'],
    })
  })

  it('has nothing to do when everything is done', async () => {
    const llm = await lab.model(() => answer('ok'))
    const shelf = new Shelf()
    const first = await runSteps({ steps, agents: agentsFor(llm), save: shelf.save })
    const { length } = shelf.changes
    expect(await runSteps({ steps, agents: agentsFor(llm), stored: shelf.stored, save: shelf.save, again: true })).toEqual(first)
    expect(shelf.changes).toHaveLength(length)
    expect(llm.requests).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------

describe('an agent that may ask its model only so often', () => {
  it('has as many left as before the restart', async () => {
    const llm = await lab.model(() => use(['work']))
    const { work, calls } = noting()
    const agents = [agentFor(llm, { name: 'p', maxTurns: 3, customTools: [work] })]
    const shelf = new Shelf()
    const stop = new AbortController()
    await runSteps({
      steps: [step('a')], agents, abortSignal: stop.signal,
      save: (change) => { shelf.save(change); if (calls.length === 2) stop.abort() },
    })
    expect(llm.requests).toHaveLength(2)
    const result = await runSteps({ agents, stored: shelf.stored, save: shelf.save })
    expect(result.steps[0]).toMatchObject({ state: 'failed', error: { code: 'STEP_MAX_TURNS' } })
    expect(llm.requests).toHaveLength(3)
  })
})

// ---------------------------------------------------------------------------

describe('an agent that has changed since', () => {
  // Newer Claude models sign their thinking for the prompt and the tools it was written under.
  const thinks = (messages: readonly WireMessage[]) => messages.flatMap(({ content }) => content.filter(({ type }) => type === 'thinking'))

  it.each([['the same', 1], ['another', 0]] as const)('goes on with what it thought when its prompt is %s', async (prompt, thoughts) => {
    const llm = await lab.model((messages) => ({ ...worker({ a: 1 })(messages), reasoning: ['hm'] }))
    const agents = (systemPrompt: string): StepAgent[] =>
      [agentFor(llm, { name: 'p', model: 'claude-opus-5-5', systemPrompt, customTools: [tool('work', () => 'done')] })]
    const shelf = new Shelf()
    const stop = new AbortController()
    await runSteps({
      steps: [step('a')], agents: agents('the same'), abortSignal: stop.signal,
      save: (change) => {
        shelf.save(change)
        if (callsIn(change.steps[0]!).finished.length > 0) stop.abort()
      },
    })
    expect(llm.requests).toHaveLength(1)
    expect((await runSteps({ agents: agents(prompt), stored: shelf.stored, save: shelf.save })).ok).toBe(true)
    expect(llm.requests).toHaveLength(2)
    expect(thinks(llm.requests[1]!.body.messages)).toHaveLength(thoughts)
  })
})
