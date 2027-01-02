/**
 * Lists of steps that a session does: what comes of them, what there is to see on
 * the way, and which list is which when one is handed in again. How steps are done
 * is in `session-steps.test.ts`, and what people have to agree to on the way in
 * `session-list-asks.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { StepListError } from '../src/session/steps.js'
import type { SessionChange } from '../src/session/store.js'
import type { ListResult, Session, SessionEvent, Step, StepStands, Team, TeamSession, ToolContext } from '../src/session/types.js'
import { agentFor, answer, atRest, follow, shape, tool, until, use, type Answer, type Model, type WireMessage } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, Screen, told, whole } from './helpers/session-screen.js'
import { about, step, type About } from './helpers/session-steps-kit.js'

const lab = useLab()

/** Answers each request by what it is about. */
const model = (script: (about: About, messages: readonly WireMessage[]) => Answer | Promise<Answer> = ({ step }) => answer(`did ${step}`)): Promise<Model> =>
  lab.model((messages) => script(about(messages), messages))
const teamOf = (llm: Model, more: Parameters<typeof agentFor>[1] = {}, team: Partial<Team> = {}): Team =>
  ({ agents: [agentFor(llm, { name: 'p', ...more })], ...team })

const cost = (calls: number) => ({ input_tokens: 500 * calls, output_tokens: 100 * calls })
const stands = (steps: readonly StepStands[] = []): string => steps.map(({ id, state }) => `${id} ${state}`).join(', ')
const now = async (session: Session): Promise<string> => stands((await session.state()).steps)
const lines = async (session: Session): Promise<string[]> => (await whole(session)).map((entry) => `${entry.step ? `${entry.step}: ` : ''}${line(entry)}`)
const code = ({ error }: Pick<ListResult, 'error'>): unknown => (error as { code?: unknown } | undefined)?.code
/** The titles of the steps that the model was asked about, without repeats in a row. */
const askedAbout = (llm: Model): string[] => llm.requests.map(({ body }) => about(body.messages).step).filter((title, i, all) => title !== all[i - 1])

// ---------------------------------------------------------------------------

describe('a list of steps', () => {
  it('is done in its order, and comes to the results that no other step has used', async () => {
    const llm = await model()
    const release = lab.program().openSession('release', teamOf(llm))
    const steps: readonly Step[] = [
      { id: 'changes', title: 'Find the changes', assignee: 'p', description: 'look' },
      { id: 'plan', title: 'Write the plan', assignee: 'p', description: 'write', dependsOn: ['changes'] },
      { id: 'notes', title: 'Write the notes', assignee: 'p', description: 'write', dependsOn: ['changes'] },
    ]
    const result = await release.do(steps)
    expect(result).toEqual({
      ok: true, output: 'did Write the plan\n\ndid Write the notes', tokens: cost(3),
      steps: [
        { id: 'changes', title: 'Find the changes', state: 'done', output: 'did Find the changes' },
        { id: 'plan', title: 'Write the plan', state: 'done', output: 'did Write the plan' },
        { id: 'notes', title: 'Write the notes', state: 'done', output: 'did Write the notes' },
      ],
    })
    expect(await release.state()).toMatchObject({ doing: 'idle', steps: result.steps, spent: cost(3) })
    const history = await whole(release)
    expect(history[0]).toEqual({ id: expect.any(Number), at: expect.any(Number), kind: 'steps', steps })
    expect((await lines(release)).sort()).toEqual([
      'changes: answer did Find the changes', expect.stringMatching(/^note All steps are done\./), 'notes: answer did Write the notes', 'plan: answer did Write the plan', 'steps changes, plan, notes',
    ])
  })

  it('comes to the very words of its only result, and can be done without a name', async () => {
    const llm = await model()
    expect(await lab.program().openSession(teamOf(llm)).do([step('A'), step('B', { dependsOn: ['A'] })])).toMatchObject({ ok: true, output: 'did B' })
  })

  it('tells of each step as soon as that is stored: what is new in the history, the step, and then the state', async () => {
    const llm = await model(({ step, used }) => step === 'A' && used === 0 ? use(['work']) : answer(`did ${step}`))
    const work = tool('work', (_input, { progress }) => { progress('half') })
    const release = lab.program().openSession('release', teamOf(llm, { customTools: [work] }))
    const seen: string[] = []
    release.on((event: SessionEvent) => {
      seen.push(...told([event]))
      if (event.type === 'state') seen.push(`${event.state.doing}: ${stands(event.state.steps)}${event.state.calls.map((call) => ` (${call.step} ${call.tool})`).join()}`)
      if (event.type === 'progress' || event.type === 'usage') expect(event.step).toMatch(/A|B/)
    })
    await release.do([step('A'), step('B', { dependsOn: ['A'] })])
    expect(seen).toEqual([
      'idle: ',
      'entry steps A, B', 'step A waiting', 'step B waiting', 'working: A waiting, B waiting',
      'step A working', 'working: A working, B waiting',
      'usage', 'working: A working, B waiting (A work)', 'progress work: half', 'entry tool work: done', 'working: A working, B waiting',
      'usage', 'entry answer did A', 'step A done', 'working: A done, B waiting',
      'step B working', 'working: A done, B working',
      'usage', 'entry answer did B', expect.stringMatching(/^entry note All steps are done\./), 'step B done', 'answer did B', 'idle: A done, B done',
    ])
  })

  it('tells a tool which step it is for, and has every call in the history, also those that were not made', async () => {
    const llm = await model(({ used }) => used === 0
      ? use(['work', { n: 1 }], ['work', { n: 'one' }], ['denied', { n: 2 }], ['bash', { command: 'ls' }], ['nothing'])
      : answer('ok'))
    const contexts: ToolContext[] = []
    const work = tool('work', (_input, context) => {
      contexts.push(context)
      return { data: { rows: 3 }, modelOutput: 'three rows' }
    }, { inputSchema: z.object({ n: z.number() }) })
    const release = lab.program().openSession('release', teamOf(llm, {
      customTools: [work, tool('denied', () => 'never')],
      onToolCall: ({ toolName }) => toolName === 'denied' ? { action: 'deny', reason: 'not today', data: { rule: 7 } } : { action: 'allow' },
    }))
    await release.do([step('A')])
    const history = await whole(release)
    const calls = history.flatMap((entry) => entry.kind === 'tool' ? entry : [])
    expect(calls.map(({ step: of, tool: name, ok, words, data }) => [of, name, ok, words, data]).sort()).toEqual([
      ['A', 'bash', false, expect.stringContaining('not granted'), undefined],
      ['A', 'denied', false, expect.stringContaining('not today'), { rule: 7 }],
      ['A', 'nothing', false, expect.any(String), undefined],
      ['A', 'work', false, expect.stringContaining('Invalid input'), undefined],
      ['A', 'work', true, 'three rows', { rows: 3 }],
    ])
    expect(contexts).toEqual([expect.objectContaining({
      session: 'release', step: 'A', round: history[0]!.id, callId: calls.find(({ ok }) => ok)!.callId,
    })])
    expect(new Set(calls.map(({ callId }) => callId)).size).toBe(5)
  })

  it('does as many steps at once as the team says', async () => {
    for (const maxAtOnce of [undefined, 2]) {
      let [running, most] = [0, 0]
      const llm = await model(async ({ step }) => {
        most = Math.max(most, ++running)
        await sleep(20)
        running--
        return answer(`did ${step}`)
      })
      const team = lab.program().openSession(teamOf(llm, {}, { ...(maxAtOnce ? { maxAtOnce } : {}) }))
      await team.do(['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((title) => step(title)))
      expect(most).toBe(maxAtOnce ?? 5)
    }
  })

  it('says when it tries again after a failure that may pass', async () => {
    const llm = await lab.model((messages, n) => n === 0 ? { status: 503 } : answer(`did ${about(messages).step}`))
    const release = lab.program({ retryDelaysMs: [50] }).openSession('release', teamOf(llm))
    const seen = follow(release)
    await release.do([step('A')])
    const waits = seen.events.flatMap((event) => event.type === 'step' && event.step.retryAt !== undefined ? event.step : [])
    expect(waits).toEqual([{ id: 'A', title: 'A', state: 'working', retryAt: expect.any(Number) }])
    expect(seen.events.some((event) => event.type === 'state' && event.state.steps?.[0]?.retryAt === waits[0]!.retryAt)).toBe(true)
    expect((await release.state()).steps?.[0]).not.toHaveProperty('retryAt')
  })

  it('says so as well when a step is going to be done over, and has nothing of that in the history once it is done', async () => {
    // What does not fit, and does not when it is put right either, is not asked for again, but the step is done over.
    const llm = await lab.model((_messages, n) => answer(n < 2 ? 'nine' : '{"n": 9}'))
    const release = lab.program({ retryDelaysMs: [80] }).openSession('release', teamOf(llm, { outputSchema: z.object({ n: z.number() }) }))
    const window = await Screen.open(release)
    let wait: number | undefined
    release.on((event) => { if (event.type === 'step' && event.step.retryAt !== undefined) wait = event.step.retryAt - Date.now() })
    expect(await release.do([step('A', { retries: 1 })])).toMatchObject({ ok: true })
    expect(wait).toBeGreaterThan(20)
    expect(wait).toBeLessThanOrEqual(80)
    const told = window.events.flatMap((event) => event.type === 'step' ? `${event.step.state}${event.step.retryAt === undefined ? '' : ' again soon'}` : [])
    expect(told).toEqual(['waiting', 'working', 'working again soon', 'working', 'done'])
    expect([window.disagreed, await lines(release)]).toEqual([[], ['steps A', 'A: answer {"n": 9}', expect.stringMatching(/^note /)]])
  })

  it('copies what a step has come to once for all who look at it, and none of them can change what is kept', async () => {
    const llm = await model(({ step: of }) => answer(`{"rows": ["${of}"]}`))
    const first = lab.program()
    const team = teamOf(llm, { outputSchema: z.object({ rows: z.array(z.string()) }) })
    const release = first.openSession('release', team)
    const seen: { rows: string[] }[] = []
    release.on((event) => {
      if (event.type !== 'step' || event.step.id !== 'A' || event.step.state !== 'done') return
      seen.push(event.step.structured as { rows: string[] })
      seen[0]!.rows.push('made up')
    })
    await release.do([step('A', { pass: 'structured' }), step('B', { dependsOn: ['A'] })])
    // It can be big, and is looked at with each change.
    expect((await release.state()).steps![0]!.structured).toBe(seen[0])
    expect(about(llm.requests[1]!.body.messages).prompt).toContain('{"rows":["A"]}')
    await first.close()
    expect((await lab.program().openSession('release', team).state()).steps).toMatchObject([{ structured: { rows: ['A'] } }, { structured: { rows: ['B'] } }])
  })

  it('has nobody who listens when no agent of the team could', async () => {
    const llm = await model()
    const outside: Team = { agents: [{ name: 'x', backend: { kind: 'claude-code' } }] }
    const oma = lab.program()
    const release = oma.openSession('release', outside)
    for (const words of [() => release.say('hello'), () => release.note('hello'), () => release.do('hello', { id: 'w' }), () => release.do([{ type: 'text', text: 'hello' }])]) {
      await expect(words()).rejects.toMatchObject({ code: 'SESSION_NOBODY_LISTENS' })
    }
    expect(await whole(release)).toEqual([])
    // That id is still to be had.
    await release.close()
    const led = oma.openSession('release', teamOf(llm))
    expect(await led.do([step('A')], { id: 'w' })).toMatchObject({ ok: true })
  })

  it('is refused as a whole when something is wrong with it, and nothing of it is stored', async () => {
    const llm = await model()
    const release = lab.program().openSession('release', teamOf(llm))
    const wrong = release.do([step('A', { dependsOn: ['Z'] }), step('B', { assignee: 'nobody' })], { id: 'w' })
    await expect(wrong).rejects.toThrow(StepListError)
    await expect(wrong).rejects.toMatchObject({ code: 'STEPS_INVALID', problems: [expect.stringContaining('"Z"'), expect.stringContaining('"nobody"')] })
    await expect(release.do([])).rejects.toMatchObject({ code: 'STEPS_INVALID' })
    await expect(release.do([step('A'), step('B', { assignee: 'nobody' })], { id: 'w' })).rejects.toMatchObject({
      code: 'STEPS_INVALID', problems: ['Step "B" is for agent "nobody", but there is no such agent.'],
    })
    expect(await whole(release)).toEqual([])
    expect(await release.state()).not.toHaveProperty('steps')
    expect(llm.requests).toEqual([])
    expect(await release.do([step('A')], { id: 'w' })).toMatchObject({ ok: true })
  })

  it('is for a team that can do something', async () => {
    const llm = await model()
    const oma = lab.program()
    const p = agentFor(llm, { name: 'p' })
    for (const [team, why] of [[{ agents: [] }, /no agent/], [{ agents: [p, p] }, /"p"/], [{ agents: [p], maxAtOnce: 0 }, /maxAtOnce has to be 1 or more, and not 0/]] as const) {
      expect(() => oma.openSession('release', team)).toThrow(expect.objectContaining({ code: 'SESSION_AGENT_UNSUPPORTED', message: expect.stringMatching(why) }))
    }
  })

  it('has one budget with everything else, and goes on when that is raised', async () => {
    const llm = await model()
    const oma = lab.program()
    const release = oma.openSession('release', teamOf(llm), { maxTokenBudget: 600 })
    const list = [step('A'), step('B', { dependsOn: ['A'] })]
    const result = await release.do(list)
    expect(result).toMatchObject({ ok: false, output: '', tokens: cost(1), error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    expect(stands(result.steps)).toBe('A done, B working')
    expect(await release.state()).toMatchObject({ doing: 'failed', error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    oma.openSession('release', teamOf(llm), { maxTokenBudget: 60_000 })
    expect(await release.do(list)).toMatchObject({ ok: true, output: 'did B', tokens: cost(2) })
  })

  it('goes on by itself when it is opened with a higher one the next time', async () => {
    const llm = await model()
    const first = lab.program()
    const list = [step('A'), step('B', { dependsOn: ['A'] })]
    expect(code(await first.openSession('release', teamOf(llm), { maxTokenBudget: 600 }).do(list))).toBe('TOKEN_BUDGET_EXCEEDED')
    await first.close()
    const release = lab.program().openSession('release', teamOf(llm), { maxTokenBudget: 60_000 })
    const told = new Set<string>()
    release.on((event) => { if (event.type === 'state') told.add(event.state.doing) })
    await until('it is done', async () => (await release.state()).doing === 'idle')
    expect(stands((await release.state()).steps!)).toBe('A done, B done')
    expect(llm.requests).toHaveLength(2)
    // Nobody hears that it has failed.
    expect([...told]).toEqual(['working', 'idle'])
  })
})

// ---------------------------------------------------------------------------

describe('a list that is not done', () => {
  it('says which steps failed and why, and goes on with those and what comes after them', async () => {
    let well = false
    const llm = await model(({ step }) => step === 'B' && !well ? { status: 401 } : answer(`did ${step}`))
    const oma = lab.program()
    const release = oma.openSession('release', teamOf(llm))
    const seen = follow(release)
    const list = [step('A'), step('B', { dependsOn: ['A'] }), step('C', { dependsOn: ['B'] }), step('D')]
    const result = await release.do(list)
    expect(stands(result.steps)).toBe('A done, B failed, C skipped, D done')
    expect(result).toMatchObject({ ok: false, output: 'did D', tokens: cost(2) })
    expect(code(result)).toBe('SESSION_STEPS_FAILED')
    expect(result.error!.message).toMatch(/^Not all of the steps are done\.\nStep "B" failed: 401 .*status 401.*\nNot begun because of that: "C"\.$/)
    expect(result.steps[1]!.error).toMatchObject({ code: 'STEP_FAILED', step: 'B', cause: { status: 401 } })
    expect(await release.state()).toMatchObject({ doing: 'failed', error: { code: 'SESSION_STEPS_FAILED' } })
    expect(await oma.unfinished()).toEqual(['release'])

    well = true
    await release.goOn()
    expect((await atRest(release)).doing).toBe('idle')
    expect(askedAbout(llm).filter((title) => title === 'A' || title === 'D')).toHaveLength(2)
    expect(seen.told()).toEqual(['error SESSION_STEPS_FAILED', 'answer did C\n\ndid D'])
    expect(await oma.unfinished()).toEqual([])
    // Nobody waited for that, and still it is there.
    expect(await release.do(list)).toMatchObject({ ok: true, output: 'did C\n\ndid D', doneBefore: expect.any(Number) })
  })

  it('has in the history which step has failed each time, and why, whatever list comes after it', async () => {
    let troubles = 2
    const llm = await model(({ step: of }) => of === 'B' && troubles-- > 0 ? { status: 401 } : answer(`did ${of}`))
    const release = lab.program().openSession('release', teamOf(llm))
    const window = await Screen.open(release)
    const list = [step('A'), step('B', { dependsOn: ['A'] }), step('C', { dependsOn: ['B'] })]
    const { steps } = await release.do(list)
    const why = steps[1]!.error!.message
    expect(why).toMatch(/^Step "B" failed: 401/)
    // It is told like everything else: first what is new in the history, and then how the steps stand.
    const told = window.events.slice(window.events.findLastIndex(({ type }) => type === 'usage') + 1)
    expect(told.map((event) => event.type === 'entry' ? event.entry.kind : event.type === 'step' ? `${event.step.id} ${event.step.state}` : event.type))
      .toEqual(['answer', 'A done', 'state', 'B working', 'state', 'failed', 'note', 'B failed', 'C skipped', 'error', 'state'])
    expect((await release.do(list)).ok).toBe(false)
    expect((await release.do(list)).ok).toBe(true)
    expect(await release.do([step('Z')])).toMatchObject({ ok: true })
    const failed = { id: expect.any(Number), at: expect.any(Number), step: 'B', kind: 'failed', words: why, code: 'STEP_FAILED' }
    const history = (await whole(release)).filter(({ kind }) => kind !== 'note')
    expect(history.filter(({ kind }) => kind === 'failed')).toEqual([failed, failed])
    expect(history.map(({ kind, step: of }) => `${of ?? ''} ${kind}`.trim())).toEqual(['steps', 'A answer', 'B failed', 'B failed', 'B answer', 'C answer', 'steps', 'Z answer'])
    expect([window.disagreed, window.history()]).toEqual([[], await whole(release)])
  })

  it('has there what others did not accept, and what they said, and both in the very write that has the step failed', async () => {
    const llm = await model(({ step: of, role }) => answer(role === 'verifying' ? '{"accept": false, "critique": "made up"}' : `did ${of}`))
    const written: (readonly SessionChange[])[] = []
    const store = new class extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        written.push(args[0])
        return super.commit(...args)
      }
    }()
    const release = lab.program({}, { store }).openSession('release', { agents: ['p', 'q'].map((name) => agentFor(llm, { name })) })
    const { steps } = await release.do([step('A', { verify: { by: ['q'] } })])
    const [failed] = (await whole(release)).filter(({ kind }) => kind === 'failed')
    expect(failed).toMatchObject({ step: 'A', code: 'STEP_REJECTED', words: steps[0]!.error!.message, output: 'did A' })
    expect(failed).toMatchObject({ words: expect.stringContaining('made up') })
    const changes = written.flat().filter(({ entries = [] }) => entries.some(({ kind }) => kind === 'failed'))
    expect(changes.map(({ steps: stored = [] }) => stored.map(({ step: { id, state } }) => `${id} ${state}`))).toEqual([['A failed']])
  })

  it('comes to nothing of what others have not accepted, which is only to be seen with the step', async () => {
    const llm = await model(({ step: of, role }) => answer(role === 'verifying' ? '{"accept": false, "critique": "made up"}' : `did ${of}`))
    const release = lab.program().openSession('release', { agents: ['p', 'q'].map((name) => agentFor(llm, { name })) })
    const result = await release.do([step('A', { verify: { by: ['q'] } }), step('B')])
    expect(result).toMatchObject({ ok: false, output: 'did B', steps: [{ state: 'failed', output: 'did A' }, { state: 'done', output: 'did B' }] })
  })

  it('is stopped as a whole, and a tool that had begun is not called again', async () => {
    const began: string[] = []
    const llm = await model(({ step, used }, messages) => used === 0 ? use(['work'], ['later']) : answer(`${step}: ${shape(messages).at(-1)!}`))
    const release = lab.program().openSession('release', teamOf(llm, {
      customTools: [
        tool('work', async (_input, { step: of, abortSignal }) => {
          began.push(of!)
          await until('it is told to stop', () => abortSignal!.aborted)
          throw new Error('half of it')
        }, { repeatable: true }),
        tool('later', () => 'done'),
      ],
    }))
    const list = [step('A'), step('B', { dependsOn: ['A'] })]
    const first = release.do(list)
    await until('the tool is at work', () => began.length === 1)
    expect(await release.stop()).toEqual([])
    const result = await first
    expect([code(result), stands(result.steps)]).toEqual(['SESSION_STOPPED', 'A working, B waiting'])
    expect((await release.state()).doing).toBe('stopped')
    expect(await lines(release)).toEqual([
      'steps A, B', 'A: tool later: done', 'stopped',
      'A: tool work: Tool "work" was stopped by the user before it was done. Part of its work may have been done. It ended with: Tool "work" threw an error: half of it',
    ])
    const stopped = (await whole(release)).at(-1)
    expect(stopped).toMatchObject({ kind: 'tool', step: 'A', ok: false, stopped: true })

    const rest = release.do(list)
    await until('the next one is at work', () => began.length === 2)
    // The first step has gone on without it.
    expect(began).toEqual(['A', 'B'])
    expect((await release.state()).steps![0]!.output).toContain('was stopped by the user')
    await release.stop()
    await rest
    expect((await lines(release)).filter((text) => text.startsWith('A: tool work'))).toHaveLength(1)
  })

  it('stays stopped when the session is opened again, and goes on when somebody says so', async () => {
    const { passed, open } = gate()
    const llm = await model(async ({ step }) => {
      if (step === 'B') await passed
      return answer(`did ${step}`)
    })
    const first = lab.program()
    const release = first.openSession('release', teamOf(llm))
    const result = release.do([step('A'), step('B', { dependsOn: ['A'] })], { id: 'r' })
    await until('the second step is under way', () => llm.requests.length === 2)
    await release.stop()
    expect(code(await result)).toBe('SESSION_STOPPED')
    await first.close()
    open()

    const oma = lab.program()
    expect(await oma.unfinished()).toEqual([])
    const again = oma.openSession('release', teamOf(llm))
    await sleep(20)
    expect([(await again.state()).doing, await now(again)]).toEqual(['stopped', 'A done, B working'])
    await again.goOn()
    expect((await atRest(again)).doing).toBe('idle')
    expect(await again.do([step('A'), step('B', { dependsOn: ['A'] })], { id: 'r' })).toMatchObject({ ok: true, output: 'did B', doneBefore: expect.any(Number) })
  })

  it('is forgotten when the session is started over', async () => {
    const llm = await model(({ step }) => step === 'A' && llm.requests.length === 1 ? 'silence' : answer(`did ${step}`))
    const release = lab.program().openSession('release', teamOf(llm))
    const result = release.do([step('A')])
    await until('the model is asked', () => llm.requests.length === 1)
    await release.startOver()
    expect(await result).toMatchObject({ ok: false, error: { code: 'SESSION_STARTED_OVER' } })
    const state = await release.state()
    expect([state.doing, state.steps]).toEqual(['idle', undefined])
    expect(await release.do([step('Z')])).toMatchObject({ ok: true, output: 'did Z' })
  })

  it('is stopped when nobody wants it any more', async () => {
    const llm = await model(({ step }) => step === 'A' && llm.requests.length === 1 ? 'silence' : answer(`did ${step}`))
    const release = lab.program().openSession('release', teamOf(llm))
    const unwanted = new AbortController()
    const result = release.do([step('A')], { abortSignal: unwanted.signal })
    await until('the model is asked', () => llm.requests.length === 1)
    const why = new Error('next week')
    unwanted.abort(why)
    expect((await result).error).toBe(why)
    expect((await release.state()).doing).toBe('stopped')
    expect(await release.do([step('A')])).toMatchObject({ ok: true })
    const never = await release.do([step('Q')], { abortSignal: AbortSignal.abort(why) })
    expect(never).toMatchObject({ ok: false, error: why, steps: [{ id: 'Q', state: 'waiting' }] })
    expect(await now(release)).toBe('A done')
  })

  it('goes on for somebody else who waits for it, when one of them does not want it any more', async () => {
    const { passed, open } = gate()
    const llm = await model(async ({ step }) => { if (step === 'B') await passed; return answer(`did ${step}`) })
    const release = lab.program().openSession('release', teamOf(llm))
    const list = [step('A'), step('B', { dependsOn: ['A'] })]
    const unwanted = new AbortController()
    const results = [release.do(list, { abortSignal: unwanted.signal }), release.do(list)]
    await until('the first step is done', async () => await now(release) === 'A done, B working')
    unwanted.abort(new Error('no more'))
    const first = await results[0]!
    expect([first, stands(first.steps)]).toMatchObject([{ ok: false, error: { message: 'no more' }, tokens: cost(1) }, 'A done, B working'])
    open()
    expect(await results[1]).toMatchObject({ ok: true, output: 'did B' })
  })

  it('goes on in another program, and whoever waits there gets it', async () => {
    const { passed, open } = gate()
    const llm = await model(async ({ step }) => {
      if (step === 'B' && llm.requests.length === 2) await passed
      return answer(`did ${step}`)
    })
    const first = lab.program()
    const closed = expect(first.openSession('release', teamOf(llm)).do([step('A'), step('B', { dependsOn: ['A'] })])).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    await until('the second step is under way', () => llm.requests.length === 2)
    await first.close()
    await closed
    open()
    const again = lab.program().openSession('release', teamOf(llm))
    expect(await again.do([step('A'), step('B', { dependsOn: ['A'] })])).toMatchObject({ ok: true, output: 'did B' })
    expect(askedAbout(llm)).toEqual(['A', 'B'])
  })

  it('belongs to a team, and a conversation can be given one', async () => {
    const llm = await lab.model((messages) => messages.length > 0 ? 'silence' : 'silence')
    const first = lab.program()
    const talk = first.openSession('talk', agentFor(llm))
    await talk.say('hello')
    void first.openSession('release', teamOf(llm)).do([step('A')]).catch(() => {})
    await until('both are under way', () => llm.requests.length === 2)
    expect(() => first.openSession('talk', teamOf(llm))).toThrow(expect.objectContaining({ code: 'SESSION_AGENT_UNSUPPORTED' }))
    await first.close()
    const oma = lab.program()
    expect(await oma.openSession('talk', teamOf(llm)).state()).toMatchObject({ doing: 'working' })
    await expect(oma.openSession('release', agentFor(llm)).state()).rejects.toMatchObject({ code: 'SESSION_AGENT_UNSUPPORTED', message: expect.stringContaining('opened with its team') })
  })

  it('is still to be seen once it is done, when the session is opened with one agent', async () => {
    const llm = await model()
    const first = lab.program()
    const { steps } = await first.openSession('release', teamOf(llm)).do([step('A'), step('B')])
    await first.close()
    const talk = lab.program().openSession('release', agentFor(llm))
    expect((await talk.state()).steps).toEqual(steps)
  })

  it('is not for a conversation with one agent, which says what to do instead', async () => {
    const llm = await lab.model(() => answer('hello'))
    const talk = lab.program().openSession('talk', agentFor(llm))
    // The types say so already, but not to everybody.
    const hand = (given: unknown): Promise<unknown> => talk.do(given as string)
    for (const given of [[step('A')], [{ title: 'A' }], [step('A'), { type: 'text', text: 'hello' }]]) {
      await expect(hand(given)).rejects.toMatchObject({ code: 'SESSION_AGENT_UNSUPPORTED', message: expect.stringMatching(/one agent, and cannot do a list of steps\. Open a session with a team/) })
    }
    await expect(hand([{ text: 'hello' }])).rejects.toThrow('must be a content block')
    expect([await whole(talk), llm.requests.length]).toEqual([[], 0])
    expect(await hand([{ type: 'text', text: 'hello' }])).toMatchObject({ ok: true, output: 'hello' })
  })
})

// ---------------------------------------------------------------------------

describe('a list that is handed in once more', () => {
  const A = step('A')
  const B = step('B', { dependsOn: ['A'] })
  const C = step('C', { dependsOn: ['B'] })
  const LIST = [A, B, C]
  const changed = (of: Step): Step => ({ ...of, description: `${of.description}, better` })

  /** A session whose list is in this state: under way in B, stopped there, failed there, or done. */
  async function listThat(is: 'working' | 'stopped' | 'failed' | 'done', id?: string) {
    const { passed, open } = gate()
    let calm = is === 'done'
    const llm = await model(async ({ step }) => {
      if (calm || step !== 'B') return answer(`did ${step}`)
      if (is === 'failed') return { status: 401 }
      await passed
      return answer(`did ${step}`)
    })
    // Some tests have several of these.
    const release: TeamSession = lab.program({}, { store: undefined }).openSession('release', teamOf(llm))
    const first = release.do(LIST, { ...(id ? { id } : {}) })
    if (is === 'working' || is === 'stopped') await until('B is under way', () => llm.requests.length === 2)
    if (is === 'stopped') await release.stop()
    if (is !== 'working') await first
    calm = true
    const before = llm.requests.length
    return { llm, release, first, open, since: () => llm.requests.slice(before).map(({ body }) => about(body.messages)) }
  }
  const refusedWith = (code: string, hint: RegExp) => ({ code, message: expect.stringMatching(hint) })

  describe('without an id', () => {
    it('is the same one when it says the same: waits along, goes on, or has the last result', async () => {
      const working = await listThat('working')
      const along = working.release.do(LIST)
      working.open()
      expect(await along).toEqual(await working.first)
      expect((await along).doneBefore).toBeUndefined()

      const stopped = await listThat('stopped')
      stopped.open()
      expect(await stopped.release.do(LIST)).toMatchObject({ ok: true, output: 'did C' })
      const failed = await listThat('failed')
      expect(await failed.release.do(LIST)).toMatchObject({ ok: true, output: 'did C' })
      expect(failed.since().map(({ step }) => step)).toEqual(['B', 'C'])

      const before = Date.now()
      const done = await listThat('done')
      const again = await done.release.do(LIST)
      expect(again).toEqual({ ...await done.first, doneBefore: expect.any(Number) })
      expect(again.doneBefore).toBeGreaterThanOrEqual(before)
      expect(done.since()).toEqual([])
    })

    it('is the same one when only titles or retries are others, and when the steps are given in another order', async () => {
      const list = [{ ...A, id: 'A', title: 'First', retries: 3 }, { ...C, id: 'C', title: 'Third' }, { ...B, id: 'B', title: 'Second' }]
      const failed = await listThat('failed')
      const result = await failed.release.do(list)
      expect(result).toMatchObject({ ok: true, steps: [{ id: 'A', title: 'First' }, { id: 'B', title: 'Second' }, { id: 'C', title: 'Third' }] })
      const done = await listThat('done')
      expect(await done.release.do(list)).toMatchObject({ ok: true, doneBefore: expect.any(Number) })
      expect(done.since()).toEqual([])
    })

    it('is the same one when its verifiers are given in another order, or the quorum is written down that they had anyway, and no other way', async () => {
      const llm = await model(({ role }) => answer(role === 'verifying' ? '{"accept": true, "critique": ""}' : 'ok'))
      const agents = ['p', 'q', 'r', 's'].map((name) => agentFor(llm, { name }))
      const release = lab.program().openSession('release', { agents })
      const by = (names: string, quorum?: number): Step[] => [step('A', { verify: { by: names.split(' '), ...(quorum ? { quorum } : {}) } })]
      const done = await release.do(by('q r s'))
      expect(done).toMatchObject({ ok: true, output: 'ok' })
      for (const same of [by('s q r'), by('q r s', 2)]) expect(await release.do(same)).toEqual({ ...done, doneBefore: expect.any(Number) })
      for (const other of [by('q r s', 3), by('q r'), [step('A')]]) await expect(release.do(other)).rejects.toMatchObject({ code: 'STEPS_CHANGED' })
      expect(llm.requests).toHaveLength(3)
    })

    it.each(['stopped', 'failed'] as const)('goes on with what is new in steps that have not been begun, or are done over, when it is %s', async (is) => {
      const { release, since, open } = await listThat(is)
      open()
      const better = is === 'failed' ? [A, changed(B), changed(C)] : [A, B, changed(C)]
      expect(await release.do(better)).toMatchObject({ ok: true })
      expect(since().map(({ step, prompt }) => [step, prompt.includes('better')])).toEqual([['B', is === 'failed'], ['C', true]])
      // The history has what was handed in each time.
      expect((await whole(release)).flatMap((entry) => entry.kind === 'steps' ? [entry.steps.map(({ description }) => description)] : []))
        .toEqual([LIST, better].map((list) => list.map(({ description }) => description)))
      // And that is what the last result belongs to.
      await expect(release.do(LIST)).rejects.toMatchObject({ code: 'STEPS_CHANGED' })
    })

    it.each([
      ['working', [A, B, changed(C)], /"C"/], ['stopped', [A, changed(B), C], /"B"/], ['stopped', [changed(A), B, C], /"A"/],
      ['failed', [changed(A), B, C], /"A"/], ['done', [A, B, changed(C)], /"C"/],
    ] as const)('is none to go on with when it is %s and something else has changed', async (is, list, which) => {
      const { release, since, first, open } = await listThat(is)
      const refused = release.do(list)
      await expect(refused).rejects.toMatchObject(refusedWith('STEPS_CHANGED', which))
      await expect(refused).rejects.toMatchObject(refusedWith('STEPS_CHANGED', /an id that no other list had/))
      // With one that is done there is nothing to go on with.
      await expect(refused).rejects.toMatchObject(refusedWith('STEPS_CHANGED', is === 'done' ? /^(?!.*goOn\(\)).*All of them are done/s : /goOn\(\)/))
      expect(since()).toEqual([])
      open()
      await first
    })

    it('is another list when it has other steps, and that is only for after the last one is done', async () => {
      for (const is of ['working', 'stopped', 'failed'] as const) {
        const { release, first, open } = await listThat(is)
        const refused = release.do([A, B])
        await expect(refused).rejects.toMatchObject(refusedWith('STEPS_CHANGED', /Stored, but not in this list: "C"[^]*goOn\(\)/))
        open()
        await first
      }
      const { release, since } = await listThat('done')
      expect(await release.do([A, B, C, step('D')])).toMatchObject({ ok: true, output: 'did C\n\ndid D' })
      expect(since()).toHaveLength(4)
      expect(await now(release)).toBe('A done, B done, C done, D done')
    })
  })

  describe('with an id', () => {
    it('is the same one whatever it says, and what is new counts for steps that are still to be begun', async () => {
      const working = await listThat('working', 'w')
      const along = working.release.do(LIST.map(changed), { id: 'w' })
      working.open()
      expect(await along).toEqual(await working.first)
      expect(working.since().some(({ prompt }) => prompt.includes('better'))).toBe(false)

      const stopped = await listThat('stopped', 'w')
      stopped.open()
      expect(await stopped.release.do(LIST.map(changed), { id: 'w' })).toMatchObject({ ok: true })
      expect(stopped.since().map(({ step, prompt }) => [step, prompt.includes('better')])).toEqual([['B', false], ['C', true]])
      const failed = await listThat('failed', 'w')
      expect(await failed.release.do(LIST.map(changed), { id: 'w' })).toMatchObject({ ok: true })
      expect(failed.since().map(({ step, prompt }) => [step, prompt.includes('better')])).toEqual([['B', true], ['C', true]])

      const done = await listThat('done', 'w')
      expect(await done.release.do([step('Q')], { id: 'w' })).toEqual({ ...await done.first, doneBefore: expect.any(Number) })
      expect(done.since()).toEqual([])
    })

    it('is not guessed at when it has other steps and is not done', async () => {
      for (const is of ['working', 'stopped', 'failed'] as const) {
        const { release, first, open } = await listThat(is, 'w')
        await expect(release.do([...LIST, step('D')], { id: 'w' })).rejects.toMatchObject(refusedWith('STEPS_CHANGED', /In this list, but not stored: "D"/))
        open()
        await first
      }
    })

    it('is another list when that is another one, which takes the place of one at rest', async () => {
      const working = await listThat('working', 'w')
      await expect(working.release.do(LIST, { id: 'x' })).rejects.toMatchObject(refusedWith('STEPS_UNDER_WAY', /one at a time[^]*Stop that one/))
      working.open()
      await working.first
      for (const is of ['stopped', 'failed', 'done'] as const) {
        const { release, since, open } = await listThat(is, 'w')
        open()
        expect(await release.do(LIST, { id: 'x' })).toMatchObject({ ok: true })
        expect(since()).toHaveLength(3)
        // The first one is known for good when it was done, and begins anew when it was given up.
        const first = await release.do(LIST, { id: 'w' })
        expect(first.doneBefore !== undefined).toBe(is === 'done')
        expect(since()).toHaveLength(is === 'done' ? 3 : 6)
        expect((await release.do(LIST, { id: 'x' })).doneBefore).toBeDefined()
      }
    })

    it('cannot be one that belongs to something else', async () => {
      const llm = await model()
      const first = lab.program()
      const talk = first.openSession('release', agentFor(llm))
      await talk.say('hello', { id: 'x' })
      await atRest(talk)
      await first.close()
      const release = lab.program().openSession('release', teamOf(llm))
      await expect(release.do(LIST, { id: 'x' })).rejects.toMatchObject({ code: 'SESSION_ID_TAKEN' })
      expect(await release.do(LIST, { id: 'y' })).toMatchObject({ ok: true })
    })
  })
})
