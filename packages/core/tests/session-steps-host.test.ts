/**
 * What whoever keeps a list of steps can have a say in while it is done: what an agent
 * is told when it begins, which calls of its tools are made, what becomes of them, and
 * how the conversations are kept. What a session makes of that is in `session-list.test.ts`.
 */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { putTogether, runSteps, takeApart } from '../src/session/step-engine.js'
import type { RunStepsOptions, Step, StepAgent, StepCall, StepsChange } from '../src/session/steps.js'
import { answer, agentFor, shape, tool, until, use, type Answer, type Model } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { Shelf, about, contextOf, stands, step } from './helpers/session-steps-kit.js'

const lab = useLab()

/** Does a list by agent `p`, and by `q` if there is need for another one. */
async function run(llm: Model, steps: readonly Step[], more: Partial<RunStepsOptions> = {}, agent: Partial<StepAgent> = {}) {
  const shelf = new Shelf()
  const agents = [agentFor(llm, { name: 'p', ...agent as object }), agentFor(llm, { name: 'q' })]
  const result = await runSteps({ steps, agents, save: shelf.save, limits: { retryDelaysMs: [] }, ...more })
  return { result, shelf, states: stands(result.steps) }
}

describe('an agent that begins with a step', () => {
  it('is told what there is to add, at the end of its first message, each time it knows nothing of the time before', async () => {
    const script: Answer[] = [
      use(['work']), { status: 503 },
      // Tried again from the start, and then there is an answer, which is not accepted at first.
      answer('first'), answer('{"accept": false, "critique": "shorter"}'), answer('better'), answer('{"accept": true, "critique": ""}'),
    ]
    const llm = await lab.model((_messages, n) => script[n]!)
    const begun: string[] = []
    const { states } = await run(llm, [step('a', { retries: 1, verify: { by: ['q'] } })], {
      beforeStep: async ({ step: id }) => {
        begun.push(id)
        return begun.length > 1 ? `This is time ${begun.length}.` : undefined
      },
    }, { customTools: [tool('work', () => 'done')] })
    expect(states).toBe('a done')
    // Not when a judge begins, and not when it goes on, as it does when its answer is not accepted.
    expect(begun).toEqual(['a', 'a'])
    const first = llm.requests.map(({ body }) => shape(body.messages)[0]!)
    expect(first.map((text) => /This is time \d\.$/.exec(text)?.[0])).toEqual([
      undefined, undefined, 'This is time 2.', undefined, 'This is time 2.', undefined,
    ])
  })

  it('does not begin while a person is waited for, and another step has its place', async () => {
    const llm = await lab.model((messages) => answer(`${about(messages).step} is done`))
    const yes = gate()
    const seen: string[] = []
    const { states } = await run(llm, [step('a'), step('b')], {
      limits: { atOnce: 1 },
      beforeStep: async ({ step: id, waitFor }) => {
        if (id === 'a') await waitFor(yes.passed)
        return undefined
      },
      onStep: ({ id, state }) => {
        seen.push(`${id} ${state}`)
        if (`${id} ${state}` === 'b done') yes.open()
      },
    })
    expect(states).toBe('a done, b done')
    expect(seen).toEqual(['a waiting', 'b waiting', 'a working', 'a asking', 'b working', 'b done', 'a working', 'a done'])
  })

  it('does not begin at all when that fails, and the list ends with the error', async () => {
    const llm = await lab.model(() => answer('ok'))
    const { result } = await run(llm, [step('a')], { beforeStep: async () => { throw new Error('the archive is closed') } })
    expect(result).toMatchObject({ ok: false, error: { message: 'the archive is closed' }, steps: [{ state: 'working' }] })
    expect(llm.requests).toEqual([])
  })
})

describe('a tool call', () => {
  const twice = (): Promise<Model> => lab.model((messages) => about(messages).used > 0 ? answer('ok') : use(['work', { n: 1 }], ['work', { n: 2 }]))

  it('is decided about by whoever keeps the list, in place of the agent, and who wants it is known', async () => {
    const llm = await twice()
    const asked: unknown[] = []
    const made: unknown[] = []
    await run(llm, [step('a')], {
      onToolCall: ({ step: id, agent, callId, abortSignal }, { input, toolName }) => {
        asked.push([id, agent, toolName, input['n'], typeof callId, abortSignal.aborted])
        return input['n'] === 1 ? { action: 'allow' } : { action: 'deny', reason: 'once is enough' }
      },
    }, { customTools: [tool('work', ({ n }) => void made.push(n))], onToolCall: () => { throw new Error('nobody asks the agent') } })
    expect(asked).toEqual([['a', 'p', 'work', 1, 'string', false], ['a', 'p', 'work', 2, 'string', false]])
    expect(made).toEqual([1])
    expect(llm.asked()[1]!.at(-1)).toMatch(/\[done\] \+ \[.*once is enough/)
  })

  it('tells whoever decides that nobody waits any more', async () => {
    const llm = await twice()
    const stop = new AbortController()
    let reason: unknown
    const { result } = await run(llm, [step('a')], {
      abortSignal: stop.signal,
      onToolCall: async ({ abortSignal }) => {
        stop.abort(new Error('enough'))
        await until('it hears of that', () => abortSignal.aborted)
        reason = abortSignal.reason
        return { action: 'allow' }
      },
    }, { customTools: [tool('work', () => 'never')] })
    expect([result.error, reason]).toMatchObject([{ message: 'enough' }, { message: 'enough' }])
  })

  it('can be settled without being made, and then the model is given that as it is', async () => {
    const llm = await twice()
    const made: unknown[] = []
    const work = { ...tool('work', ({ n }) => { made.push(n); return 'x'.repeat(50) }), outputSchema: z.string().max(10), maxOutputChars: 20 }
    await run(llm, [step('a')], {
      aroundTool: async ({ input }, go) => (input as { n: number }).n === 1
        ? { settled: { data: null, modelOutput: [{ type: 'text', text: 'y'.repeat(50) }] } } : go(),
    }, { customTools: [work] })
    expect(made).toEqual([2])
    const [first, second] = llm.asked()[1]!.at(-1)!.replace('user: ', '').split(' + ')
    expect(first).toBe(`[${'y'.repeat(50)}]`)
    expect(second).not.toContain('x'.repeat(50))
  })

  it('has somebody else say the last word before it begins, with nothing in between', async () => {
    const llm = await twice()
    const seen: string[] = []
    await run(llm, [step('a')], {
      aroundTool: ({ callId, input }, go) => go({ session: 'release' }, (act) => {
        const { n } = input as { n: number }
        seen.push(`begins ${n}`)
        if (n === 2) return Promise.resolve({ data: `no time for ${callId.length > 0 ? n : ''}`, isError: true })
        const result = act()
        seen.push('has begun')
        return result
      }),
    }, { customTools: [tool('work', (_input, context) => {
      seen.push(`made for ${contextOf(context).step} in ${(context as unknown as { session: string }).session}`)
    })] })
    expect(seen).toEqual(['begins 1', 'made for a in release', 'has begun', 'begins 2'])
    expect(llm.asked()[1]!.at(-1)).toBe('user: [done] + [no time for 2]')
  })
})

describe('what is stored of a step', () => {
  it('comes with the calls that its agent waits for, whatever becomes of them', async () => {
    const llm = await lab.model((messages) => about(messages).used > 0 ? answer('ok')
      : use(['work', { n: 1 }], ['work', { n: 'x' }], ['denied'], ['nothing']))
    const saved: (readonly StepCall[])[] = []
    const shelf = new Shelf()
    await run(llm, [step('a')], {
      save: (change: StepsChange) => {
        if (change.calls) saved.push(change.calls)
        shelf.save(change)
      },
      onToolCall: (_call, { toolName }) => toolName === 'denied' ? { action: 'deny', reason: 'not today' } : { action: 'allow' },
    }, { customTools: [{ ...tool('work', () => 'did it'), inputSchema: z.object({ n: z.number() }) }, tool('denied', () => 'never')] })
    const words = (calls: readonly StepCall[]): string[] => calls.map(({ tool: name, result }) => `${name}${result ? ` ${result.ok} ${String(result.words)}` : ''}`)
    // First what is going to be made, before any of it is, and then what came of it.
    expect(words(saved[0]!)).toEqual(['work', 'work', 'denied', 'nothing'])
    expect(words(saved.at(-2)!)).toEqual([
      'work true did it', expect.stringMatching(/^work false .*Invalid input/s), expect.stringMatching(/^denied false .*not today/), expect.stringMatching(/^nothing false /),
    ])
    expect(saved[0]!.map(({ step: id, agent, input }) => [id, agent, input])).toEqual([['a', 'p', { n: 1 }], ['a', 'p', { n: 'x' }], ['a', 'p', {}], ['a', 'p', {}]])
    const ids = saved[0]!.map(({ callId }) => callId)
    expect(new Set(ids).size).toBe(4)
    expect(saved.at(-2)!.map(({ callId }) => callId)).toEqual(ids)
  })

  it('can be kept apart from its conversations, and is the same when they are put together', async () => {
    const script: Answer[] = [use(['work']), answer('first'), answer('{"accept": false, "critique": "no"}'), use(['work']), 'silence']
    const llm = await lab.model((_messages, n) => script[n]!)
    const shelf = new Shelf()
    const stop = new AbortController()
    const doing = run(llm, [step('a', { verify: { by: ['q'] } })], { save: shelf.save, abortSignal: stop.signal }, { customTools: [tool('work', () => 'done')] })
    await until('it is at the last one', () => llm.requests.length === 5)
    stop.abort()
    await doing
    const { progress } = shelf.of('a')!
    const { rest, talks } = takeApart(progress)
    // One had an answer that was not accepted, one is over, and one is in the middle of improving that answer.
    expect(talks.map((talk) => talk.length)).toEqual([4, 0, 7])
    expect(JSON.stringify(rest)).not.toContain('do a')
    expect(putTogether(rest, talks)).toEqual(progress)
    expect([takeApart(undefined), putTogether(undefined, [])]).toEqual([{ talks: [] }, undefined])
  })
})

it('does not say that a step waits when the list has ended meanwhile, for another reason', async () => {
  const { passed, open } = gate()
  const llm = await lab.model(async () => {
    await passed
    return { status: 503 }
  })
  const told: string[] = []
  const { result, states } = await run(llm, [step('a'), step('b')], {
    limits: { retryDelaysMs: [20] },
    beforeModelCall: async ({ step: id }) => {
      if (id === 'a') return
      await until('the other one is asked', () => llm.requests.length === 1)
      setTimeout(open, 20)
      throw new Error('there is no money left')
    },
    onWait: (id) => { told.push(id) },
  })
  expect([states, result.error?.message, told]).toEqual(['a working, b working', 'there is no money left', []])
})

it('tells when a step waits before its model is asked again, and when that is over', async () => {
  const llm = await lab.model((_messages, n) => n < 2 ? { status: 503 } : answer('ok'))
  const told: string[] = []
  const from = Date.now()
  await run(llm, [step('a')], {
    limits: { retryDelaysMs: [20, 40] },
    onWait: (id, at) => {
      told.push(`${id} ${at === undefined ? 'goes on' : at >= from && at < from + 5_000 ? 'waits' : at}`)
      throw new Error('whoever listens does not stop it')
    },
  })
  expect(told).toEqual(['a waits', 'a goes on', 'a waits', 'a goes on'])
})
