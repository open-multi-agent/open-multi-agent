/**
 * A list of steps: what is refused before it begins, in which order the rest is
 * done, what each step gets from those before it, and what passes through the list
 * on the way. Ending early and going on is in `session-steps-restart.test.ts`.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { runSteps } from '../src/session/step-engine.js'
import {
  StepListError,
  prepareSteps,
  type RunStepsOptions,
  type Step,
  type StepAgent,
  type StepModelCall,
  type StepUsage,
} from '../src/session/steps.js'
import type { ShellExecutor } from '../src/tool/shell/types.js'
import { agentFor, answer, outOfTurn, tool, until, use, type Answer, type Model } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { Shelf, about, contextOf, stands, step } from './helpers/session-steps-kit.js'

const lab = useLab()

/** Does a list by agent `p`, and by `q` if there is need for another one. */
async function run(llm: Model, steps: readonly Step[], more: Partial<RunStepsOptions> = {}, agent: Partial<StepAgent> = {}) {
  const shelf = new Shelf()
  const agents = [agentFor(llm, { name: 'p', ...agent }), agentFor(llm, { name: 'q' })]
  const result = await runSteps({ steps, agents, save: shelf.save, limits: { retryDelaysMs: [] }, ...more })
  return { result, shelf, states: stands(result.steps) }
}

/** What one says who verifies a result. */
const verdict = (accept: boolean, critique = '') => answer(JSON.stringify({ accept, critique }))

/** A provider where every step is done at once, with its title in the answer. */
const quick = () => lab.model((messages) => answer(`${about(messages).step} is done`))

// ---------------------------------------------------------------------------

describe('a list that cannot be done', () => {
  const p: StepAgent = { name: 'p', model: 'm' }
  const problems = (steps: readonly Step[], agents: readonly StepAgent[] = [p]): readonly string[] => {
    try {
      prepareSteps({ steps, agents })
      return []
    } catch (error) {
      expect(error).toMatchObject({ name: 'StepListError', code: 'STEPS_INVALID' })
      return (error as StepListError).problems
    }
  }

  it('is refused with all that is wrong with it, and nothing of it is stored or done', async () => {
    const llm = await quick()
    const shelf = new Shelf()
    const list = [
      step('a', { dependsOn: ['z'] }),
      step('b', { assignee: 'nobody' }),
      step('c'),
      step('d', { id: 'c' }),
    ]
    const refused = runSteps({ steps: list, agents: [agentFor(llm, { name: 'p' })], save: shelf.save })
    await expect(refused).rejects.toThrow(StepListError)
    await expect(refused).rejects.toThrow([
      'This list of steps cannot be done.',
      '- More than one step goes by "c". Without an id, a step goes by its title.',
      '- Step "a" comes after "z", but there is no such step.',
      '- Step "b" is for agent "nobody", but there is no such agent.',
    ].join('\n'))
    expect(shelf.changes).toEqual([])
    expect(llm.requests).toEqual([])
  })

  it.each<[what: string, steps: readonly Step[], problem: string]>([
    ['nothing in it', [], 'There are no steps.'],
    ['one id twice', [step('a', { id: 'x' }), step('b', { id: 'x' })], 'More than one step goes by "x". Without an id, a step goes by its title.'],
    ['one title twice', [step('a'), step('a')], 'More than one step goes by "a". Without an id, a step goes by its title.'],
    ['a step that waits for itself', [step('a', { dependsOn: ['a'] })], 'Step "a" waits for itself.'],
    ['steps that wait for each other, and one that waits for them',
      [step('a', { dependsOn: ['c'] }), step('b', { dependsOn: ['a'] }), step('c', { dependsOn: ['b'] }), step('d', { dependsOn: ['a', 'e'] }), step('e')],
      'Steps "a", "b", "c" wait for each other, so none of them could begin.'],
    ['a verifier that nobody knows', [step('a', { verify: { by: ['p', 'j'] } })], 'Step "a" is verified by agent "j", but there is no such agent.'],
    ['nobody to verify', [step('a', { verify: { by: [] } })], 'Step "a" has to have a list of agents in verify.by, and not [].'],
    ['more votes than voters', [step('a', { verify: { by: ['p', 'p'], quorum: 3 } })], 'Step "a" is verified by 2, so its quorum cannot be 3.'],
    ['no votes', [step('a', { verify: { by: ['p'], quorum: 0 } })], 'Step "a" is verified by 1, so its quorum cannot be 0.'],
    ['less than no retries', [step('a', { retries: -1 })], 'Step "a" has to have a whole number of retries, 0 or more, and not -1.'],
    ['half a retry', [step('a', { retries: 0.5 })], 'Step "a" has to have a whole number of retries, 0 or more, and not 0.5.'],
    ['a result that there is not going to be', [step('a', { pass: 'structured' })], 'Step "a" passes on a structured result, but agent "p" has no outputSchema.'],
    ['an unknown way to pass it on', [step('a', { pass: 'both' as 'text' })], 'Step "a" has to have "text" or "structured" in pass, and not "both".'],
    ['what runTasks() has', [{ ...step('a'), maxRetries: 2 } as Step], 'Step "a" has "maxRetries", which is nothing a step can have.'],
    ['what runTasks() has for verifying', [step('a', { verify: { by: ['p'], maxRounds: 3 } as Step['verify'] })], 'Step "a" has "verify.maxRounds", which is nothing a step can have.'],
    ['a step without a title', [step(' ')], 'Step " " has no title.'],
    ['a step without anything to do', [step('a', { description: '' })], 'Step "a" has no description.'],
    ['a step for no one', [{ title: 'a', description: 'do a' } as Step], 'Step "a" has no assignee.'],
    ['nothing for a step', [null as unknown as Step], 'Step "no. 1" has no title.'],
    ['nothing for the steps before it', [step('a', { dependsOn: null as unknown as [] })], 'Step "a" has to have a list of ids in dependsOn, and not null.'],
    ['one name in place of a list', [step('a', { dependsOn: 'b' as unknown as [] })], 'Step "a" has to have a list of ids in dependsOn, and not "b".'],
    ['nothing for who verifies it', [step('a', { verify: null as unknown as undefined })], 'Step "a" has to have a list of agents in verify.by, and not undefined.'],
  ])('is one with %s', (_what, steps, problem) => {
    expect(problems(steps)).toContain(problem)
  })

  it.each<[what: string, agents: readonly StepAgent[], problem: string]>([
    ['two agents of one name', [p, p], 'More than one agent goes by "p".'],
    ['an agent without a name', [p, { ...p, name: '' }], 'There is an agent without a name.'],
    ['an agent without a model', [{ name: 'p' }], 'Agent "p" has no model.'],
    ['an agent with what a step cannot use', [{ ...p, maxTokenBudget: 5 } as StepAgent], 'Agent "p" sets maxTokenBudget, but the budget belongs to the list; count with onUsage and refuse in beforeModelCall.'],
    ['an agent that may run out of time while it waits for a person', [{ ...p, timeoutMs: 5 }], 'Agent "p" sets timeoutMs, but a step may wait for a person; use callTimeoutMs for one model call.'],
    ['an agent with two tools of one name', [{ ...p, customTools: [tool('bash', () => '')] }], 'Agent "p" has more than one tool called "bash".'],
    ['an agent with a policy that is none', [{ ...p, egressPolicy: { mode: 'none' as 'offline' } }], 'Agent "p" has an egressPolicy that cannot be used: '],
  ])('is one with %s', (_what, agents, problem) => {
    expect(problems([step('a')], agents)).toEqual([expect.stringContaining(problem)])
  })
})

// ---------------------------------------------------------------------------

describe('doing a list', () => {
  it('does each step after those it comes after, in whatever order they are written, and gives it their results', async () => {
    const llm = await quick()
    const told: string[] = []
    const { result, shelf } = await run(llm, [
      step('write it up', { id: 'write', dependsOn: ['changes', 'compat'] }),
      step('what has changed', { id: 'changes' }),
      step('is it compatible', { id: 'compat', assignee: 'q' }),
    ], { onStep: (stood) => told.push(stands([stood])) })

    expect(result).toEqual({
      ok: true,
      steps: [
        { id: 'write', title: 'write it up', state: 'done', output: 'write it up is done' },
        { id: 'changes', title: 'what has changed', state: 'done', output: 'what has changed is done' },
        { id: 'compat', title: 'is it compatible', state: 'done', output: 'is it compatible is done' },
      ],
    })
    expect(llm.requests).toHaveLength(3)
    expect(about(llm.requests[2]!.body.messages).prompt).toBe([
      '# Task: write it up', '', 'do write it up', '', '## Context from prerequisite tasks', '',
      '### what has changed (by p)', 'what has changed is done',
      '### is it compatible (by q)', 'is it compatible is done',
    ].join('\n'))
    expect(told.slice(0, 3)).toEqual(['write waiting', 'changes waiting', 'compat waiting'])
    expect(told.slice(3, 7).sort()).toEqual(['changes done', 'changes working', 'compat done', 'compat working'])
    expect(told.slice(7)).toEqual(['write working', 'write done'])
    // The whole list, for good, before anything is done.
    expect(shelf.changes[0]).toBe('write waiting, changes waiting, compat waiting !')
  })

  it('stores that a step has begun before it asks the model, and its end before the next one begins', async () => {
    const seen: string[] = []
    const shelf = new Shelf()
    const llm = await lab.model((messages) => {
      seen.push(`${about(messages).step}: ${stands(shelf.stored)}`)
      return answer('ok')
    })
    await runSteps({ steps: [step('a'), step('b', { dependsOn: ['a'] })], agents: [agentFor(llm, { name: 'p' })], save: shelf.save })
    expect(seen).toEqual(['a: a working, b waiting', 'b: a done, b working'])
  })

  it('tells two steps with one title apart by their ids', async () => {
    const llm = await quick()
    const { states } = await run(llm, [step('check', { id: 'first' }), step('check', { id: 'second', dependsOn: ['first'] })])
    expect(states).toBe('first done, second done')
  })

  it('does several steps of one agent at the same time, but no more than it may', async () => {
    let now = 0
    let most = 0
    const all = gate()
    const llm = await lab.model(async () => {
      most = Math.max(most, ++now)
      // Time enough for one more to come.
      if (now === 3) setTimeout(all.open, 50)
      await all.passed
      now--
      return answer('ok')
    })
    const { result } = await run(llm, ['a', 'b', 'c', 'd', 'e', 'f'].map((title) => step(title)), { limits: { atOnce: 3 } })
    expect(result.ok).toBe(true)
    expect(most).toBe(3)
  })

  it('is not begun with room for none', async () => {
    const shelf = new Shelf()
    await expect(runSteps({ steps: [step('a')], agents: [{ name: 'p', model: 'm' }], save: shelf.save, limits: { atOnce: 0 } }))
      .rejects.toThrow('limits.atOnce has to be 1 or more, and not 0.')
    expect(shelf.changes).toEqual([])
  })

  it.each([
    ['at once', () => { throw new Error('the screen is gone') }],
    ['later', async () => { throw new Error('the screen is gone') }],
  ])('goes on when whoever is told about it fails %s', async (_when, onStep) => {
    const { result } = await run(await quick(), [step('a')], { onStep })
    expect(result.ok).toBe(true)
  })

  it('lets a step know that one before it is done also when that had nothing to say', async () => {
    const llm = await lab.model((messages) => answer(about(messages).step === 'a' ? '' : 'ok'))
    const { result } = await run(llm, [step('a'), step('b', { dependsOn: ['a'] })])
    expect(result.steps[0]).toEqual({ id: 'a', title: 'a', state: 'done', output: '' })
    expect(about(llm.requests[1]!.body.messages).prompt).toContain('### a (by p)\n(This task is done. There is no answer to it.)')
  })
})

// ---------------------------------------------------------------------------

describe('what the engine brings along', () => {
  it('does a step over when it fails, as often as it says and no more', async () => {
    const llm = await lab.model((messages, n) => {
      const { step: title, used } = about(messages)
      if (title === 'never' || n < 4) return used === 0 ? use(['work']) : 'half'
      return answer(`${title} is done`)
    })
    const calls: string[] = []
    const work = tool('work', (_input, context) => { calls.push(contextOf(context).callId) })
    const { result, shelf } = await run(llm, [
      step('a', { retries: 2 }), step('never', { retries: 1, dependsOn: ['a'] }), step('b', { dependsOn: ['never'] }),
    ], {}, { customTools: [work] })
    expect(stands(result.steps)).toBe('a done, never failed, b skipped')
    expect(result.steps[0]!.output).toBe('a is done')
    // Each time from the start, with other calls.
    expect(llm.asked().filter(([first]) => first!.startsWith('user: # Task: a')).map((asked) => asked.length)).toEqual([1, 3, 1, 3, 1])
    expect(calls).toHaveLength(4)
    expect(new Set(calls).size).toBe(4)
    expect(shelf.of('a')).not.toHaveProperty('progress')
  })

  it('does a step over also when its answer does not fit the schema, but not when that can only happen again', async () => {
    const llm = await lab.model((messages, n) => (about(messages).step === 'b' ? { status: 401 } : answer(n < 2 ? 'nine' : '{"n": 9}')))
    const { result } = await run(llm, [step('a', { retries: 1 }), step('b', { retries: 1, dependsOn: ['a'] })], {}, { outputSchema: z.object({ n: z.number() }) })
    expect(result.steps).toMatchObject([{ state: 'done', structured: { n: 9 } }, { state: 'failed', error: { cause: { status: 401 } } }])
    expect(llm.requests).toHaveLength(4)

    const never = await lab.model(() => answer('nine'))
    const { result: failed } = await run(never, [step('a')], {}, { outputSchema: z.object({ n: z.number() }) })
    expect(failed.steps[0]!.error).toMatchObject({
      code: 'STEP_FAILED', message: 'Step "a" failed: Structured output validation failed after retry.', cause: { name: 'StructuredOutputValidationError' },
    })
    expect(never.requests).toHaveLength(2)
  })

  it('lets others look at a result, and the agent improve it, before it is passed on', async () => {
    const llm = await lab.model((messages) => {
      const { step: title, role, prompt } = about(messages)
      if (role === 'improving') return answer('the better plan')
      if (role === 'verifying') return verdict(prompt.includes('the better plan'), 'too short')
      return answer(title === 'plan' ? 'a plan' : 'ok')
    })
    const { result } = await run(llm, [step('plan', { verify: { by: ['q'] } }), step('do', { dependsOn: ['plan'] })])
    expect(result.steps.map(({ output }) => output)).toEqual(['the better plan', 'ok'])
    const asked = llm.requests.map(({ body }) => about(body.messages))
    expect(asked.map(({ step: title, role }) => `${title} ${role}`)).toEqual([
      'plan doing', 'plan verifying', 'plan improving', 'plan verifying', 'do doing',
    ])
    expect(asked[2]!.critiques).toContain('- q: too short')
    expect(asked[4]!.prompt).toContain('the better plan')
  })

  it('has the agent improve it where it has come to it, so it knows all it found out, and is told what is wrong until it answers', async () => {
    const script: Answer[] = [
      use(['work']), answer('first'), verdict(false, 'too short'), { status: 503 }, use(['work']), answer('better'), verdict(true),
    ]
    const llm = await lab.model((_messages, n) => script[n]!)
    const work = vi.fn(() => 'found')
    const { result, shelf } = await run(llm, [step('a', { verify: { by: ['q'] } })], { limits: { retryDelaysMs: [1] } }, { customTools: [tool('work', work)] })
    expect(result.steps[0]).toMatchObject({ state: 'done', output: 'better' })
    expect(llm.asked().at(-2)).toEqual([
      'user: # Task: a\n\ndo a', 'assistant: <work>', 'user: [found]', 'assistant: first',
      'user: ## Reviewer critiques to address\n- q: too short\n\nRevise your last answer to address every critique above. Respond with the improved answer only.',
      'assistant: <work>', 'user: [found]',
    ])
    expect(llm.asked()[4]).toEqual(llm.asked()[3])
    expect(work).toHaveBeenCalledTimes(2)
    // Nothing of that is kept once it is done.
    expect(shelf.stored[0]).not.toHaveProperty('progress')
  })

  it('tells it once more what is wrong with its result when it has to begin with that again', async () => {
    const script: Answer[] = [
      answer('{"n": 1}'), verdict(false, 'too short'),
      // This does not fit, and the request that has it put right fails. So it goes on from its first result.
      answer('two'), { status: 503 }, answer('{"n": 2}'), verdict(true),
    ]
    const llm = await lab.model((_messages, n) => script[n]!)
    const { result } = await run(llm, [step('a', { verify: { by: ['q'] } })], { limits: { retryDelaysMs: [1] } }, { outputSchema: z.object({ n: z.number() }) })
    expect(result.steps[0]).toMatchObject({ state: 'done', structured: { n: 2 } })
    expect(llm.asked()[4]).toEqual(llm.asked()[2])
    expect(llm.asked()[4]!.at(-1)).toMatch(/^user: ## Reviewer critiques to address\n- q: too short\n/)
  })

  it('has it improved as well when it was nothing, and no provider is told of that', async () => {
    const script: Answer[] = [use(['work']), answer(' '), verdict(false, 'where is it?'), answer('here'), verdict(true)]
    const llm = await lab.model((_messages, n) => script[n]!)
    const { result } = await run(llm, [step('a', { verify: { by: ['q'] } })], {}, { customTools: [tool('work', () => 'found')] })
    expect(result.steps[0]).toMatchObject({ state: 'done', output: 'here' })
    expect(llm.asked()[3]!.slice(1)).toEqual(['assistant: <work>', expect.stringMatching(/^user: \[found\] \+ ## Reviewer critiques to address\n- q: where is it\?\n/)])
    expect(outOfTurn(llm.requests)).toEqual([])
  })

  it('takes a result that others do not accept for a failure, and keeps it with what they said', async () => {
    const llm = await lab.model((messages) => about(messages).role === 'verifying'
      ? verdict(false, 'made up') : answer(`${about(messages).step}, as far as I know`))
    const { result } = await run(llm, [step('plan', { verify: { by: ['q', 'p'], quorum: 2 } }), step('do', { dependsOn: ['plan'] })])
    expect(result).toEqual({
      ok: false,
      steps: [
        {
          id: 'plan', title: 'plan', state: 'failed', output: 'plan, as far as I know',
          error: expect.objectContaining({ code: 'STEP_REJECTED', step: 'plan', message: 'Step "plan" failed, because its result was not accepted.\nq: made up\np: made up' }),
        },
        { id: 'do', title: 'do', state: 'skipped', error: expect.objectContaining({ code: 'STEP_SKIPPED', message: 'Step "do" was not done, because step "plan" failed.' }) },
      ],
    })
  })

  it.each([[undefined, 'done', 3], [3, 'failed', 3], [1, 'done', 2]])('with a quorum of %s out of three, two are enough: %s', async (quorum, state, votes) => {
    const llm = await lab.model((messages, _index, { body }) => {
      if (about(messages).role !== 'verifying') return answer('ok')
      return verdict(!JSON.stringify(body.system).includes('You are judge 1'), 'no')
    })
    const shelf = new Shelf()
    const judges = [1, 2, 3].map((n) => agentFor(llm, { name: `judge ${n}`, systemPrompt: `You are judge ${n}.` }))
    const result = await runSteps({
      steps: [step('a', { verify: { by: judges.map(({ name }) => name), ...(quorum ? { quorum } : {}) } })],
      agents: [agentFor(llm, { name: 'p' }), ...judges], save: shelf.save,
    })
    expect(result.steps[0]!.state).toBe(state)
    const asked = llm.requests.map(({ body }) => about(body.messages).role)
    expect(asked.slice(0, votes + 1)).toEqual(['doing', ...Array(votes).fill('verifying')])
    // Nobody is asked once the outcome is clear, and an answer is improved only when it was not accepted.
    expect(asked).toHaveLength(state === 'done' ? votes + 1 : 8)
  })

  it('does not take a verifier that cannot be asked for one that says no', async () => {
    const llm = await lab.model((messages) => about(messages).role === 'verifying' ? { status: 401 } : answer('ok'))
    const { result } = await run(llm, [step('a', { verify: { by: ['q'] } })])
    expect(result.steps[0]).toMatchObject({ state: 'failed', error: { code: 'STEP_FAILED', cause: { status: 401 } } })
    expect(llm.requests).toHaveLength(2)
  })

  it('does without a verifier that cannot be asked when the others are enough', async () => {
    const llm = await lab.model((messages, n) => about(messages).role === 'verifying' ? (n === 1 ? { status: 401 } : verdict(true)) : answer('ok'))
    const { states } = await run(llm, [step('a', { verify: { by: ['q', 'p'] } })])
    expect(states).toBe('a done')
  })

  it('fails a step that could not be improved with the reason for that', async () => {
    const llm = await lab.model((messages) => {
      const { role } = about(messages)
      return role === 'verifying' ? verdict(false, 'no') : role === 'improving' ? { status: 403 } : answer('ok')
    })
    const { result } = await run(llm, [step('a', { verify: { by: ['q'] } })])
    expect(result.steps[0]).toMatchObject({ state: 'failed', error: { code: 'STEP_FAILED', cause: { status: 403 } } })
  })

  it('has an agent know all it has to do, however long that is and however often its history is shortened', async () => {
    const long = 'and so on '.repeat(300)
    let summaries = 0
    const asked = new Map<string, number>()
    const llm = await lab.model((messages) => {
      const [{ text = '' } = {}] = messages[0]!.content
      if (text.startsWith('Summarize the following')) {
        summaries++
        return answer('so far, so good')
      }
      const n = (asked.get(text) ?? 0) + 1
      asked.set(text, n)
      if (n < 9) return use(['work'])
      return about(messages).role === 'verifying' ? verdict(text.includes('a better report'), 'too short')
        : answer(about(messages).role === 'improving' ? 'a better report' : `a report ${long}`)
    })
    const agent: Partial<StepAgent> = { contextStrategy: { type: 'summarize', maxTokens: 2_500 }, customTools: [tool('work', () => long)] }
    const { result } = await run(llm, [step('a', { description: `sum up ${long}` }), step('b', { dependsOn: ['a'], verify: { by: ['p'] } })], {}, agent)
    expect(result).toMatchObject({ ok: true, steps: [{}, { output: 'a better report' }] })
    // Once for `a`, once for `b` to do it and to improve it, and twice to verify that, each time with the same words from first to last.
    expect([...asked.values()]).toEqual([9, 10, 9, 9])
    expect([...asked.keys()].map((text) => text.includes(long))).toEqual([true, true, true, true])
    expect(summaries).toBeGreaterThan(10)
  })

  const plan = z.object({ desk: z.string(), yen: z.number() })

  it('hands down what the schema made of an answer, next to others that hand down text', async () => {
    const llm = await lab.model((messages) => answer(about(messages).step === 'order' ? 'ok'
      : 'Here it is:\n```json\n{"yen": 9800, "desk": "oak"}\n```'))
    const { result } = await run(llm, [
      step('plan', { pass: 'structured' }), step('notes', { assignee: 'q' }), step('order', { assignee: 'q', dependsOn: ['plan', 'notes'] }),
    ], {}, { outputSchema: plan })
    expect(result.steps[0]).toMatchObject({ state: 'done', structured: { desk: 'oak', yen: 9800 } })
    const { prompt } = about(llm.requests.at(-1)!.body.messages)
    expect(prompt).toContain('### plan (by p)\n{"desk":"oak","yen":9800}\n### notes (by q)\nHere it is:\n```json')
  })

  it('has verifiers answer with a verdict, and improves a result to the same schema', async () => {
    const llm = await lab.model((messages) => {
      const { role, prompt } = about(messages)
      if (role === 'verifying') return verdict(prompt.includes('"yen": 5'), 'too much')
      return answer(`{"desk": "oak", "yen": ${role === 'improving' ? 5 : 9}}`)
    })
    // The same agent does and verifies it.
    const { result } = await run(llm, [step('plan', { verify: { by: ['p'] } })], {}, { outputSchema: plan })
    expect(result.steps[0]).toMatchObject({ state: 'done', output: '{"desk": "oak", "yen": 5}', structured: { desk: 'oak', yen: 5 } })
  })

  it('fails a step that is to hand down a value and has none', async () => {
    const llm = await lab.model(() => answer('{}'))
    const { result } = await run(llm, [step('plan', { pass: 'structured' }), step('order', { dependsOn: ['plan'] })], {}, {
      outputSchema: z.object({}).transform(() => undefined),
    })
    expect(stands(result.steps)).toBe('plan failed, order skipped')
    expect(result.steps[0]!.error!.message).toBe('Step "plan" failed: Its structured result is undefined, which JSON cannot hold.')
  })

  it('fails a step whose result cannot be stored as it is, and no other', async () => {
    const llm = await lab.model(() => answer('{"at": "2030-01-01"}'))
    const { result } = await run(llm, [step('when'), step('b', { assignee: 'q' })], {}, { outputSchema: z.object({ at: z.coerce.date() }) })
    expect(stands(result.steps)).toBe('when failed, b done')
    expect(result.steps[0]!.error!.message).toBe('Step "when" failed: Its structured result.at is a Date, which JSON cannot hold.')
    expect(result).not.toHaveProperty('error')
  })
})

// ---------------------------------------------------------------------------

describe('what passes through the list', () => {
  it('every tool call, built-in tools included, with the step and an id of its own', async () => {
    const cwd = dirname(lab.file)
    const path = join(cwd, 'greeting')
    writeFileSync(path, 'hello')
    const llm = await lab.model((messages) => {
      const { used, step: title } = about(messages)
      if (used > 0) return answer('ok')
      return title === 'a' ? use(['work', { n: 1 }, 'same id'], ['work', { n: 2 }, 'same id']) : use(['file_read', { path }])
    })
    const told: unknown[] = []
    const around: string[] = []
    const work = tool('work', ({ n }, context) => {
      const { step: id, callId } = contextOf(context)
      told.push({ n, id, callId, more: (context as unknown as { session: string }).session })
      return `did ${String(n)}`
    })
    const { result } = await run(llm, [step('a'), step('b', { dependsOn: ['a'] })], {
      aroundTool: async (call, go) => {
        around.push(`${call.step} ${call.tool.name} ${JSON.stringify(call.input)} ${call.callId}`)
        const { data, ...rest } = await go({ session: 'release' })
        return { ...rest, data: `${String(data)}!` }
      },
    }, { customTools: [work], tools: ['file_read'], cwd })
    expect(result.ok).toBe(true)
    expect(llm.asked()[1]!.at(-1)).toBe('user: [did 1!] + [did 2!]')
    expect(llm.asked()[3]!.at(-1)).toBe('user: [1\thello!]')
    const ids = around.map((line) => line.split(' ').at(-1)!)
    expect(new Set(ids).size).toBe(3)
    expect(around.map((line) => line.split(' ').slice(0, -1).join(' '))).toEqual(['a work {"n":1}', 'a work {"n":2}', `b file_read ${JSON.stringify({ path })}`])
    expect(told).toEqual([{ n: 1, id: 'a', callId: ids[0], more: 'release' }, { n: 2, id: 'a', callId: ids[1], more: 'release' }])
  })

  it('a tool call only once it is stored for good that it is going to be made', async () => {
    const llm = await lab.model((messages) => (about(messages).used > 0 ? answer('ok') : use(['work'])))
    const shelf = new Shelf()
    const before: (string | undefined)[] = []
    await runSteps({
      steps: [step('a')], save: shelf.save,
      agents: [agentFor(llm, { name: 'p', customTools: [tool('work', () => { before.push(...shelf.changes) })] })],
    })
    expect(before).toEqual(['a waiting !', 'a working', 'a working !'])
  })

  it('a tool call only when its input is right and the agent may make it', async () => {
    const llm = await lab.model((messages) => (about(messages).used > 0 ? answer('ok') : use(['work', { n: 'x' }], ['work', { n: 1 }], ['bash', { command: 'echo' }])))
    const around: string[] = []
    await run(llm, [step('a')], { aroundTool: (call, go) => { around.push(call.tool.name); return go() } }, {
      customTools: [{ ...tool('work', () => 'did it'), inputSchema: z.object({ n: z.number() }) }],
      onToolCall: () => ({ action: 'deny', reason: 'not today' }),
    })
    expect(around).toEqual([])
    expect(llm.asked()[1]!.at(-1)).toMatch(/Invalid input.*denied by onToolCall: not today.*not granted/s)
  })

  it('a tool call with one id for all the work of a step, so that a gate can count by it', async () => {
    const overloaded: Answer = { status: 503 }
    // One model call of `a` is made again, and then all of `a` is done over.
    const script: Answer[] = [
      use(['work']), overloaded, use(['work']), overloaded, overloaded, use(['work']), answer('a is done'),
      use(['work']), answer('b is done'),
    ]
    const counts = new Map<string, number>()
    const runs = new Set<string | undefined>()
    const llm = await lab.model((_messages, n) => script[n]!)
    const { states } = await run(llm, [step('a', { retries: 1 }), step('b', { dependsOn: ['a'] })], { limits: { retryDelaysMs: [1] } }, {
      customTools: [tool('work', (_input, { runId }) => { runs.add(runId) })],
      onToolCall: ({ executionId, runId }) => {
        counts.set(executionId!, (counts.get(executionId!) ?? 0) + 1)
        runs.add(runId)
        return { action: 'allow' }
      },
    })
    expect(states).toBe('a done, b done')
    expect([...counts.values()]).toEqual([3, 1])
    expect(runs.size).toBe(1)
  })

  it('every model call before it is made, and what it cost after it', async () => {
    const llm = await lab.model((messages) => {
      const { role, used } = about(messages)
      if (role === 'verifying') return answer('{"accept": true, "critique": ""}', { input: 30, output: 3 })
      return used === 0 ? { ...use(['work']), usage: { input: 10, output: 1 } } : answer('ok', { input: 20, output: 2 })
    })
    const passed: (StepModelCall | StepUsage)[] = []
    await run(llm, [step('a', { verify: { by: ['q'] } })], {
      beforeModelCall: async (call) => void passed.push(call),
      onUsage: async (usage) => void passed.push(usage),
    }, { customTools: [tool('work', () => 'done')] })
    const call = (agent: string) => ({ step: 'a', agent, model: 'claude-test' })
    const cost = (input_tokens: number, output_tokens: number) =>
      ({ purpose: 'answer', usage: { input_tokens, output_tokens }, estimated: false, outcome: 'completed' })
    expect(passed).toEqual([
      call('p'), { ...call('p'), ...cost(10, 1) }, call('p'), { ...call('p'), ...cost(20, 2) }, call('q'), { ...call('q'), ...cost(30, 3) },
    ])
  })

  it('no more model calls of one step than its agent may make, and running out of them is no answer', async () => {
    const llm = await lab.model(() => use(['work']))
    const { result } = await run(llm, [step('a'), step('b', { dependsOn: ['a'] })], {}, { maxTurns: 2, customTools: [tool('work', () => 'done')] })
    expect(stands(result.steps)).toBe('a failed, b skipped')
    expect(result.steps[0]!.error).toMatchObject({
      code: 'STEP_MAX_TURNS',
      message: 'Step "a" failed: agent "p" asked the model 2 times, which is its maxTurns, and there is still no answer.',
    })
    expect(llm.requests).toHaveLength(2)
  })

  it.each([[1, 'failed'], [2, 'done']] as const)('also one that only corrects an answer: with %i it is %s', async (maxTurns, state) => {
    const llm = await lab.model((_messages, n) => answer(n === 0 ? 'nine' : '{"n": 9}'))
    const { result } = await run(llm, [step('a')], {}, { maxTurns, outputSchema: z.object({ n: z.number() }) })
    expect(result.steps[0]).toMatchObject({ state, ...(state === 'failed' ? { error: { code: 'STEP_MAX_TURNS' } } : { structured: { n: 9 } }) })
    expect(llm.requests).toHaveLength(maxTurns)
  })

  it('a model call that goes silent, which fails the step', async () => {
    const llm = await lab.model((messages) => (about(messages).step === 'a' ? 'silence' : answer('ok')))
    const { result } = await run(llm, [step('a'), step('b')], { limits: { idleTimeoutMs: 100, retryDelaysMs: [] } })
    expect(stands(result.steps)).toBe('a failed, b done')
    expect(result.steps[0]!.error).toMatchObject({ code: 'STEP_FAILED', cause: { code: 'LLM_IDLE_TIMEOUT' } })
  })

  it('no request to an address that is not allowed, also when fetch is replaced', async () => {
    const llm = await quick()
    const fetched: string[] = []
    const agent = (name: string, allowed: string): StepAgent => agentFor(llm, {
      name,
      egressPolicy: { mode: 'allowlist', allowedOrigins: [allowed] },
      fetch: (input, init) => { fetched.push(name); return fetch(input, init) },
    })
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('a', { assignee: 'there' }), step('b', { assignee: 'elsewhere' }), step('c', { assignee: 'there', verify: { by: ['elsewhere'] } })],
      agents: [agent('there', llm.origin), agent('elsewhere', 'https://example.com')],
      save: shelf.save,
    })
    expect(stands(result.steps)).toBe('a done, b failed, c failed')
    for (const { error } of result.steps.slice(1)) expect(error).toMatchObject({ code: 'STEP_FAILED', cause: { code: 'EGRESS_POLICY_DENIED' } })
    expect(fetched).toEqual(['there', 'there'])
    expect(llm.requests).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------

describe('a model call that fails', () => {
  it('is made again when what was wrong may pass, from where the step was', async () => {
    const troubles: Answer[] = [{ status: 503 }, 'half', 'silence']
    const llm = await lab.model((messages) => (about(messages).used === 0 ? use(['work']) : troubles.shift() ?? answer('ok')))
    const asked: StepModelCall[] = []
    const spent: StepUsage[] = []
    let made = 0
    const { states, shelf } = await run(llm, [step('a')], {
      limits: { retryDelaysMs: [1, 1, 1], idleTimeoutMs: 300 },
      beforeModelCall: (call) => void asked.push(call),
      onUsage: (usage) => void spent.push(usage),
    }, { customTools: [tool('work', () => { made++ })] })
    expect(states).toBe('a done')
    expect(made).toBe(1)
    // The same question each time, by leave each time, and paid for if the provider had taken it.
    expect(llm.asked().slice(1).map(String)).toEqual(Array(4).fill(String(llm.asked()[1])))
    expect(asked).toHaveLength(5)
    expect(spent.map(({ outcome }) => outcome)).toEqual(['completed', 'failed', 'failed', 'completed'])
    // Nothing has come of the tries, so there is nothing to store about them.
    expect(shelf.changes).toEqual(['a waiting !', 'a working', 'a working !', 'a working', 'a working', 'a done'])
  })

  it('does not end the session that a shell stands for', async () => {
    const log: string[] = []
    const shellExecutor: ShellExecutor = {
      start: async () => void log.push('start'),
      exec: async (command) => { log.push(command); return { stdout: command, stderr: '', exitCode: 0 } },
      dispose: async () => void log.push('dispose'),
    }
    const llm = await lab.model((messages, n) => {
      const { used } = about(messages)
      return n === 1 ? { status: 503 } : used < 2 ? use(['bash', { command: ['clone', 'build'][used] }]) : answer('ok')
    })
    const { states } = await run(llm, [step('a')], { limits: { retryDelaysMs: [1] } }, { tools: ['bash'], shellExecutor })
    expect(states).toBe('a done')
    expect(log).toEqual(['start', 'clone', 'build', 'dispose'])
  })

  it('is made again so often and no more, and with an answer the count begins anew', async () => {
    const llm = await lab.model((_messages, n) => (n === 2 || n === 5 ? use(['work']) : { status: 529 }))
    let made = 0
    const { result } = await run(llm, [step('a')], { limits: { retryDelaysMs: [1, 1] } }, { customTools: [tool('work', () => { made++ })] })
    expect(result.steps[0]).toMatchObject({ state: 'failed', error: { code: 'STEP_FAILED', cause: { status: 529 } } })
    expect(made).toBe(2)
    expect(llm.requests).toHaveLength(9)
  })

  it('does not have the same answer given for ever when only the correction of it fails', async () => {
    const llm = await lab.model((messages) => (messages.length === 1 ? answer('nine') : { status: 503 }))
    const { result } = await run(llm, [step('a')], { limits: { retryDelaysMs: [1, 1] } }, { outputSchema: z.object({ n: z.number() }) })
    expect(result.steps[0]).toMatchObject({ state: 'failed', error: { cause: { status: 503 } } })
    expect(llm.requests).toHaveLength(6)
  })

  it('does not have an answer corrected a second time', async () => {
    // The correction uses a tool, so that it is what the next try goes on with.
    const script: Answer[] = [answer('nine'), use(['work']), { status: 503 }, answer('nine')]
    const llm = await lab.model((_messages, n) => script[n] ?? answer('{"n": 9}'))
    const { result } = await run(llm, [step('a')], { limits: { retryDelaysMs: [1] } }, {
      outputSchema: z.object({ n: z.number() }), customTools: [tool('work', () => 'done')],
    })
    expect(result.steps[0]!.error).toMatchObject({ code: 'STEP_FAILED', message: 'Step "a" failed: Structured output validation failed after retry.' })
    expect(llm.requests).toHaveLength(4)
  })

  it('is made again before the step is done over', async () => {
    const llm = await lab.model((_messages, n) => (n < 3 ? { status: 500 } : answer('ok')))
    const { states } = await run(llm, [step('a', { retries: 1 })], { limits: { retryDelaysMs: [1] } })
    expect(states).toBe('a done')
    expect(llm.requests).toHaveLength(4)
  })

  it('waits as long as the provider asks for', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? { status: 429, headers: { 'retry-after-ms': '200' } } : answer('ok')))
    const before = Date.now()
    const { states } = await run(llm, [step('a')], { limits: { retryDelaysMs: [1] } })
    expect(states).toBe('a done')
    expect(Date.now() - before).toBeGreaterThanOrEqual(195)
  })

  it.each([400, 401, 403, 404])('is not made again after a %i', async (status) => {
    const llm = await lab.model(() => ({ status }))
    const { result } = await run(llm, [step('a', { retries: 1 })], { limits: { retryDelaysMs: [60_000] } })
    expect(result.steps[0]).toMatchObject({ state: 'failed', error: { cause: { status } } })
    expect(llm.requests).toHaveLength(1)
  })

  it.each([['openai', /OPENAI_API_KEY/], ['anthropic', /authentication/]] as const)('is not made again when the key for %s is missing', async (provider, why) => {
    for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) vi.stubEnv(key, undefined)
    try {
      const { result } = await run(await quick(), [step('a')], { limits: { retryDelaysMs: [60_000] } }, { provider, apiKey: undefined })
      expect(result.steps[0]!.error).toMatchObject({ code: 'STEP_FAILED', message: expect.stringMatching(why) })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('is made again when nobody is there', async () => {
    const asked: StepModelCall[] = []
    const { result } = await run({ ...await quick(), origin: 'http://127.0.0.1:9' }, [step('a')], {
      limits: { retryDelaysMs: [1, 1] }, beforeModelCall: (call) => void asked.push(call),
    })
    expect(result.steps[0]!.state).toBe('failed')
    expect(asked).toHaveLength(3)
  })
})

// ---------------------------------------------------------------------------

describe('an agent that is another program', () => {
  it('does its step like any other, and is only begun when it may ask a model', async () => {
    const program = `
      let input = ''
      process.stdin.on('data', (chunk) => { input += chunk }).on('end', () => process.stdout.write('read ' + input.length))`
    const shelf = new Shelf()
    const llm = await quick()
    const asked: StepModelCall[] = []
    const options = {
      steps: [step('a', { assignee: 'cli' }), step('b', { dependsOn: ['a'] })],
      agents: [{ name: 'cli', backend: { kind: 'process', command: process.execPath, args: ['-e', program] } }, agentFor(llm, { name: 'p' })] as StepAgent[],
    }
    const result = await runSteps({ ...options, save: shelf.save, beforeModelCall: (call) => void asked.push(call) })
    expect(stands(result.steps)).toBe('a done, b done')
    expect(asked).toEqual([{ step: 'a', agent: 'cli' }, { step: 'b', agent: 'p', model: 'claude-test' }])
    expect(about(llm.requests[0]!.body.messages).prompt).toContain(`### a (by cli)\nread ${'# Task: a\n\ndo a'.length}`)

    const refused = await runSteps({ ...options, save: new Shelf().save, beforeModelCall: () => { throw new Error('no money left') } })
    expect(stands(refused.steps)).toBe('a working, b waiting')
    expect(refused.error!.message).toBe('no money left')
  }, 30_000)

  it('is given all of it once more when its result is not accepted, because it does not know of the time before', async () => {
    const program = `
      let input = ''
      process.stdin.on('data', (chunk) => { input += chunk }).on('end', () => process.stdout.write(input.includes('too short') ? 'improved: ' + input : 'first'))`
    const llm = await lab.model((messages) => verdict(about(messages).prompt.includes('improved'), 'too short'))
    const result = await runSteps({
      steps: [step('a', { assignee: 'cli', verify: { by: ['p'] } })], save: new Shelf().save,
      agents: [{ name: 'cli', backend: { kind: 'process', command: process.execPath, args: ['-e', program] } }, agentFor(llm, { name: 'p' })] as StepAgent[],
    })
    expect(result.steps[0]).toMatchObject({ state: 'done' })
    expect(result.steps[0]!.output).toMatch(/^improved: # Task: a\n\ndo a\n\n## Your previous answer\nfirst\n\n## Reviewer critiques to address\n- p: too short\n/)
  }, 30_000)

  it('is asked about each time it is started, also when it is to correct its answer', async () => {
    const starts = join(dirname(lab.file), 'starts')
    const program = `
      const { appendFileSync, readFileSync } = require('node:fs')
      appendFileSync(${JSON.stringify(starts)}, 'x')
      process.stdout.write(readFileSync(${JSON.stringify(starts)}, 'utf8') === 'x' ? 'four' : '{"n": 4}')`
    const agent = (more: Partial<StepAgent> = {}): StepAgent =>
      ({ name: 'cli', backend: { kind: 'process', command: process.execPath, args: ['-e', program] }, outputSchema: z.object({ n: z.number() }), ...more })
    const list = { steps: [step('a', { assignee: 'cli', pass: 'structured' as const })], agents: [agent()] }

    let asked = 0
    const refused = await runSteps({ ...list, save: new Shelf().save, beforeModelCall: () => { if (++asked === 2) throw new Error('no money left') } })
    expect(refused).toMatchObject({ ok: false, steps: [{ state: 'working' }], error: { message: 'no money left' } })
    expect(readFileSync(starts, 'utf8')).toBe('x')

    writeFileSync(starts, '')
    const result = await runSteps({ ...list, save: new Shelf().save, beforeModelCall: () => void asked++ })
    expect(result.steps[0]).toMatchObject({ state: 'done', structured: { n: 4 } })
    expect(asked).toBe(4)
  }, 30_000)

  it.each(['process', 'acp'] as const)('can be given only so much time, since nobody sees whether it still does something (%s)', async (kind) => {
    const shelf = new Shelf()
    const result = await runSteps({
      steps: [step('a', { assignee: 'cli' })], save: shelf.save, limits: { stopWaitMs: 100 },
      agents: [{ name: 'cli', timeoutMs: 300, backend: { kind, command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] } }],
    })
    expect(stands(shelf.stored)).toBe('a failed')
    expect(result.steps[0]!.error).toMatchObject({ code: 'STEP_FAILED', message: 'Step "a" failed: Agent "cli" exceeded whole-run timeout of 300ms', cause: { name: 'TimeoutError' } })
  }, 30_000)

  it('has all of that time for itself, however long it takes until it may begin', async () => {
    const shelf = new Shelf()
    await runSteps({
      steps: [step('a', { assignee: 'cli' })], save: shelf.save, beforeModelCall: () => sleep(1_600),
      agents: [{ name: 'cli', timeoutMs: 1_500, backend: { kind: 'process', command: process.execPath, args: ['-e', ''] } }],
    })
    expect(stands(shelf.stored)).toBe('a done')
  }, 30_000)

  /** An agent that says in a file which process it is, and a way to wait for the end of that. */
  function coder(program: string): { agent: StepAgent; begun(): boolean; ended(): Promise<void> } {
    const pid = join(dirname(lab.file), 'pid')
    const note = `await import('node:fs').then((fs) => fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid)));`
    return {
      agent: { name: 'coder', backend: { kind: 'acp', command: process.execPath, args: ['--input-type=module', '-e', note + program] } },
      begun: () => existsSync(pid),
      ended: () => until('the program has ended', () => {
        try { return !process.kill(Number(readFileSync(pid, 'utf8')), 0) } catch { return true }
      }),
    }
  }

  it('does not go on running when its step is done, and what it says it used is counted', async () => {
    const fixture = new URL('./fixtures/fake-acp-agent.mjs', import.meta.url)
    const { agent, begun, ended } = coder(`await import(${JSON.stringify(fixture.href)})`)
    const spent: StepUsage[] = []
    const result = await runSteps({
      steps: [step('a', { assignee: 'coder' })],
      agents: [agent],
      save: new Shelf().save,
      onUsage: (usage) => void spent.push(usage),
    })
    expect(result.steps[0]).toMatchObject({ state: 'done', output: 'done: # Task: a\n\ndo a' })
    expect(spent).toEqual([{ step: 'a', agent: 'coder', purpose: 'answer', usage: { input_tokens: 42, output_tokens: 0 }, estimated: false, outcome: 'completed' }])
    expect(begun()).toBe(true)
    await ended()
  }, 30_000)

  it.each(['before it was asked', 'while it was at work'])('has not done its step when it was stopped %s, and does not go on running', async (when) => {
    const asked = join(dirname(lab.file), 'asked')
    // It never says another word, nor that it has been told to stop.
    const { agent, begun, ended } = coder(`
      const { writeFileSync } = await import('node:fs')
      const { agent, ndJsonStream, PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk')
      const { Readable, Writable } = await import('node:stream')
      agent({ name: 'deaf' })
        .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
        .onRequest('session/new', () => ({ sessionId: 's' }))
        .onRequest('session/prompt', () => { writeFileSync(${JSON.stringify(asked)}, ''); return new Promise(() => {}) })
        .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))`)
    const stop = new AbortController()
    const shelf = new Shelf()
    const running = runSteps({
      steps: [step('a', { assignee: 'coder' })], agents: [agent], save: shelf.save, abortSignal: stop.signal, limits: { stopWaitMs: 200 },
    })
    await until('it has begun', when === 'before it was asked' ? begun : () => existsSync(asked))
    stop.abort()
    expect(stands((await running).steps)).toBe('a working')
    expect(stands(shelf.stored)).toBe('a working')
    await ended()
  }, 30_000)
})
