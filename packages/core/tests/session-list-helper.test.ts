/**
 * Lists of steps whose tools have other sessions do something: helpers that they
 * wait for, and others in the background, without which the list is not done. And
 * lists in programs that end over and over, whoever may be to blame.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { InMemoryRunJournal, verifyRun, type RunEvent } from '../src/index.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { Ask, BackgroundOptions, Decision, ListResult, Session, SessionAgent, Step, StepStands, Team, TeamAgent, TeamSession, Tool } from '../src/session/types.js'
import { agentFor, answer, atRest, shape, tool, until, use, type Answer, type Model } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { Program, World } from './helpers/session-lives.js'
import { line, Screen, scripted, whole } from './helpers/session-screen.js'
import { about, step, type About } from './helpers/session-steps-kit.js'

const lab = useLab()

type Given = Answer | (() => Answer | Promise<Answer>)

/** Gives each conversation its own answers in turn, told apart by its step or by how it began. Steps say what they did after that, and others `ok`. */
const model = (scripts: Readonly<Record<string, readonly Given[]>>): Promise<Model> => lab.model((messages) => {
  const { step: title } = about(messages)
  const begins = title || shape(messages)[0]!.slice('user: '.length)
  const answers = scripts[Object.keys(scripts).find((words) => begins.startsWith(words)) ?? ''] ?? []
  const given = answers[messages.filter(({ role }) => role === 'assistant').length] ?? answer(title ? `did ${title}` : 'ok')
  return typeof given === 'function' ? given() : given
})

const reading: Tool = {
  ...tool('read', async (_input, { start }) => {
    const { ok, output, error } = await (await start('reader')).do('read the contract')
    return ok ? output : { data: error!.message, isError: true }
  }),
  repeatable: true,
}
const sending = (options: BackgroundOptions = {}): Tool => ({
  ...tool('out', async ({ name }, { start }) => {
    await start(String(name), `job ${String(name)}`, options)
    return `${String(name)} is out`
  }),
  repeatable: true,
})
const out = (...names: readonly string[]): ReturnType<typeof use> => use(...names.map((name) => ['out', { name }] as const))

const teamOf = (llm: Model, customTools: readonly Tool[], more: Partial<TeamAgent> = {}): Team =>
  ({ agents: [{ ...agentFor(llm, { name: 'p', customTools }), ...more }] })
function office() {
  const heard: Ask[] = []
  return { heard, oma: lab.program({}, { onAsk: (ask) => heard.push(ask) }) }
}
const only = async (oma: OpenMultiAgent): Promise<Ask> => {
  await until('something is asked', async () => (await oma.asks()).items.length === 1)
  return (await oma.asks()).items[0]!
}
const stands = (steps: readonly StepStands[] = []): string => steps.map(({ id, state }) => `${id} ${state}`).join(', ')
const lines = async (session: Session): Promise<string[]> => (await whole(session)).map((entry) => `${entry.step ? `${entry.step}: ` : ''}${line(entry)}`)
const times = (llm: Model, begins: string): number => llm.asked().filter(([first]) => first!.startsWith(`user: ${begins}`)).length
const cost = (calls: number) => ({ input_tokens: 500 * calls, output_tokens: 100 * calls })
const code = ({ error }: Pick<ListResult, 'error'>): unknown => (error as { code?: unknown } | undefined)?.code
function watch<T>(result: Promise<T>): { settled: boolean } {
  const seen = { settled: false }
  const over = (): void => { seen.settled = true }
  result.then(over, over)
  return seen
}

// ---------------------------------------------------------------------------

describe('a step that has a helper', () => {
  it('gets what comes of it, from one like the agent that does the step', async () => {
    const llm = await model({ A: [use(['read'])], read: [answer('30 days')] })
    const release = lab.program().openSession('release', {
      agents: [agentFor(llm, { name: 'other' }), agentFor(llm, { name: 'p', model: 'claude-reads', customTools: [reading] })],
    })
    const result = await release.do([step('A'), step('B', { dependsOn: ['A'] })])
    expect(result).toMatchObject({ ok: true, output: 'did B', tokens: cost(4) })
    expect(await lines(release)).toEqual(['steps A, B', 'A: tool read: 30 days', 'A: answer did A', 'B: answer did B', expect.stringMatching(/^note All steps are done\./)])
    expect(llm.requests.map(({ body }) => body.model)).toEqual(Array(4).fill('claude-reads'))
    expect(await release.state()).toMatchObject({ doing: 'idle', spent: cost(3), spentInAll: cost(4), unread: [] })
  })

  it('has it stopped when the list is stopped, and is told when somebody has stopped only that', async () => {
    const llm = await model({ A: [use(['read']), answer('without it, then')], read: ['silence'] })
    const oma = lab.program()
    const release = oma.openSession('release', teamOf(llm, [reading]))
    const stopped = release.do([step('A')], { id: 'one' })
    await until('the helper is asked', () => times(llm, 'read') === 1)
    const reader = await release.start('reader')
    await release.stop()
    expect([code(await stopped), (await reader.state()).doing]).toEqual(['SESSION_STOPPED', 'stopped'])

    const other = oma.openSession('other', teamOf(llm, [reading]))
    const result = other.do([step('A')])
    await until('the helper is asked', () => times(llm, 'read') === 2)
    await (await other.start('reader')).stop()
    expect(await result).toMatchObject({ ok: true, output: 'without it, then' })
    expect((await lines(other))[1]).toBe('A: tool read: Somebody stopped the session before this was done.')
  })

  it('goes on with its part of what somebody has agreed to, which is waited for when nobody wants the list any more', async () => {
    const { passed, open } = gate()
    const llm = await model({ A: [use(['send'])], write: [async () => { await passed; return answer('Dear Lin') }] })
    const sent: string[] = []
    const send = tool('send', async (_input, { start }) => {
      sent.push((await (await start('writer')).do('write to lin')).output)
      return 'sent'
    })
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, [send], { onToolCall: () => ({ action: 'suspend' }) }))
    const unwanted = new AbortController()
    const result = release.do([step('A')], { abortSignal: unwanted.signal })
    await oma.approve((await only(oma)).id)
    await until('it writes', () => times(llm, 'write') === 1)
    unwanted.abort(new Error('no more'))
    const waiting = watch(result)
    await until('the list is stopped', async () => (await release.state()).doing === 'stopped')
    await sleep(20)
    expect([waiting.settled, sent]).toEqual([false, []])
    open()
    expect(await result).toMatchObject({ ok: false, error: { message: 'no more' } })
    expect([sent, (await (await release.start('writer')).state()).doing]).toEqual([['Dear Lin'], 'idle'])
  })

  it.each(['is stopped', 'is not wanted any more'] as const)('goes on with that also after a restart, when the list %s before its tool has come to wait for it again', async (what) => {
    const [written, waits] = [gate(), gate()]
    const llm = await model({ A: [use(['send'])], write: [async () => { await written.passed; return answer('Dear Lin') }] })
    let begun = 0
    const sent: string[] = []
    const send = tool('send', async (_input, { start }) => {
      if (++begun === 2) await waits.passed
      sent.push((await (await start('writer')).do('write to lin')).output)
      return 'sent'
    }, { repeatable: true })
    const team = teamOf(llm, [send], { onToolCall: () => ({ action: 'suspend' }) })
    const first = office()
    first.oma.openSession('release', team).do([step('A')], { id: 'one' }).catch(() => {})
    await first.oma.approve((await only(first.oma)).id)
    await until('it writes', () => times(llm, 'write') === 1)
    await first.oma.close()

    const { oma } = office()
    const writer = oma.openSession('release/writer', team.agents[0]!)
    const release = oma.openSession('release', team)
    const unwanted = new AbortController()
    const result = release.do([step('A')], { id: 'one', abortSignal: unwanted.signal })
    await until('both are at it again', () => times(llm, 'write') === 2 && begun === 2)
    if (what === 'is stopped') await release.stop()
    else unwanted.abort(new Error('no more'))
    await until('the list is stopped', async () => (await release.state()).doing === 'stopped')
    await sleep(20)
    expect((await writer.state()).doing).toBe('working')
    written.open()
    waits.open()
    expect(await result).toMatchObject({ ok: false })
    await until('it is sent', () => sent.length === 1)
    expect([sent, times(llm, 'write')]).toEqual([['Dear Lin'], 2])
  })

  it('is not failed by a restart, also when it was somebody who agreed to what the helper is for', async () => {
    for (const action of ['allow', 'suspend'] as const) {
      const { passed, open } = gate()
      const llm = await model({ A: [use(['read'])], read: [async () => { await passed; return answer('30 days') }] })
      const team: Team = { agents: [agentFor(llm, { name: 'p', customTools: [reading], onToolCall: () => ({ action }) })] }
      const first = office()
      const waiting = first.oma.openSession(action, team).do([step('A')], { id: 'one' })
      if (action === 'suspend') await first.oma.approve((await only(first.oma)).id)
      await until('the helper is asked', () => times(llm, 'read') === 1)
      await Promise.all([first.oma.close(), expect(waiting).rejects.toMatchObject({ code: 'SESSION_CLOSED' })])

      const { oma } = office()
      expect(await oma.unfinished()).toEqual([action, `${action}/reader`])
      oma.openSession(`${action}/reader`, team.agents[0]!)
      const release = oma.openSession(action, team)
      const result = release.do([step('A')], { id: 'one' })
      open()
      expect(await result).toMatchObject({ ok: true, output: 'did A' })
      expect((await lines(release)).filter((text) => text.includes(': tool '))).toEqual(['A: tool read: 30 days'])
      expect((await lines(await release.start('reader'))).filter((text) => text.startsWith('said'))).toEqual(['said read the contract'])
      await oma.close()
    }
  })
})

// ---------------------------------------------------------------------------

describe('a step that sends out others', () => {
  it('is still done after the power has gone, once somebody has been told that they are', async () => {
    const world = new World()
    const back = gate()
    let asked = 0
    const agent: TeamAgent = {
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        asked++
        const { step: of, used } = about(messages as never)
        if (!of) await back.passed
        yield 'ok'
        return of && used === 0 ? { calls: [['out', { name: 'a' }]] } : {}
      }),
      customTools: [sending()],
      onToolCall: () => ({ action: 'allow' }),
    }
    const results = []
    for (let life = 1; life <= 2; life++) {
      const program = new Program(world, 'power cut')
      await program.start()
      const release = new OpenMultiAgent({ store: program }).openSession('release', { agents: [agent] })
      // So that it is the last thing that is waited for.
      release.on((event) => { if (event.type === 'step' && event.step.state === 'done') back.open() })
      results.push(await release.do([step('A')], { id: 'one' }))
      program.kill()
      world.cutPower()
    }
    expect(results).toEqual([expect.objectContaining({ ok: true }), { ...results[0], doneBefore: expect.any(Number) }])
    expect(asked).toBe(3)
  })

  it('does not wait for them, but the list does, and what they report is in the history for whoever looks', async () => {
    const [done, back] = [gate(), gate()]
    const llm = await model({
      A: [out('a', 'b')],
      'job a': [async () => { await back.passed; return answer('a is fine') }],
      'job b': [async () => { await done.passed; return { status: 400 } }],
    })
    const release = lab.program().openSession('release', teamOf(llm, [sending()]))
    const events: string[] = []
    release.on((event) => {
      if (event.type === 'state' && stands(event.state.steps) === 'A done, B done') done.open()
      if (event.type === 'entry' && event.entry.kind === 'report') back.open()
      if (event.type === 'answer') events.push(`answer ${event.output}`)
      if (event.type === 'state') events.push(`${event.state.doing} ${stands(event.state.steps)}`)
      if (event.type === 'entry' && event.entry.kind === 'report') events.push(line(event.entry))
    })
    const result = await release.do([step('A'), step('B')], { id: 'one' })
    expect(result).toMatchObject({ ok: true, output: 'did A\n\ndid B' })
    expect(result.tokens).toEqual(cost(4))
    expect(events.slice(-4)).toEqual([
      expect.stringMatching(/^report \(release\/b, not done\) .*400/), 'report (release/a, done) a is fine', 'answer did A\n\ndid B', 'idle A done, B done',
    ])
    // Nobody is there who could answer them.
    expect(await release.state()).toMatchObject({ doing: 'idle', unread: [] })
    expect(await release.do([step('A'), step('B')], { id: 'one' })).toEqual({ ...result, doneBefore: expect.any(Number) })
  })

  it('waits for what they ask a person, and is done when somebody stops them instead', async () => {
    const llm = await model({ A: [out('a')], 'job a': [use(['send']), answer('I have asked')] })
    const send = tool('send', () => 'sent')
    const { oma } = office()
    const agent = agentFor(llm, { customTools: [sending(), send], onToolCall: ({ toolName }): Decision => ({ action: toolName === 'send' ? 'suspend' : 'allow' }) })
    const release = oma.openSession('release', { agents: [{ ...agent, name: 'p' }] })
    const result = release.do([step('A')])
    const seen = watch(result)
    await only(oma)
    const a = oma.openSession('release/a', agent)
    expect((await atRest(a)).doing).toBe('waiting')
    await sleep(20)
    expect([seen.settled, (await release.state()).doing]).toEqual([false, 'working'])
    await a.stop()
    expect(await result).toMatchObject({ ok: true, output: 'did A' })
    expect((await lines(release)).filter((text) => text.startsWith('report'))).toEqual([
      expect.stringMatching(/^report \(release\/a\) A person has to agree to "send"/), 'report (release/a, done) I have asked',
    ])
  })

  it('has them stopped when nobody wants the list any more, but not when it is only stopped', async () => {
    const llm = await model({ A: [out('a')], 'job a': ['silence', 'silence'], B: ['silence'] })
    const agent = agentFor(llm, { customTools: [sending()] })
    const oma = lab.program()
    const release = oma.openSession('release', { agents: [{ ...agent, name: 'p' }] })
    const list = [step('A'), step('B', { dependsOn: ['A'] })]
    const first = release.do(list, { id: 'one' })
    await until('all are at work', () => times(llm, 'job a') === 1 && llm.requests.some(({ body }) => about(body.messages).step === 'B'))
    await release.stop()
    expect(code(await first)).toBe('SESSION_STOPPED')
    const a = oma.openSession('release/a', agent)
    expect((await a.state()).doing).toBe('working')

    const unwanted = new AbortController()
    const second = release.do(list, { id: 'one', abortSignal: unwanted.signal })
    await until('it is at work again', () => llm.requests.filter(({ body }) => about(body.messages).step === 'B').length === 2)
    unwanted.abort(new Error('the release is off'))
    expect(await second).toMatchObject({ ok: false, error: { message: 'the release is off' } })
    expect((await a.state()).doing).toBe('stopped')
  })

  it('has them heard by another program, when they are done before the list is opened again', async () => {
    const { passed, open } = gate()
    const llm = await model({ A: [out('a')], 'job a': [async () => { await passed; return answer('a is fine') }], B: ['silence', 'silence'] })
    const agent = agentFor(llm, { customTools: [sending()] })
    const team: Team = { agents: [{ ...agent, name: 'p' }] }
    const first = lab.program()
    const release = first.openSession('release', team)
    release.do([step('A')], { id: 'one' }).catch(() => {})
    await until('only a is at work', async () => stands((await release.state()).steps) === 'A done')
    await first.close()

    const oma = lab.program()
    const a = oma.openSession('release/a', agent)
    open()
    await atRest(a)
    const again = oma.openSession('release', team)
    expect(await again.do([step('A')], { id: 'one' })).toMatchObject({ ok: true, output: 'did A' })
    expect((await lines(again)).slice(-2)).toEqual(['report (release/a, done) a is fine', expect.stringMatching(/^note All steps are done\./)])
    expect(await oma.unfinished()).toEqual([])
  })
})

// ---------------------------------------------------------------------------

describe('a list in a program that ends over and over', () => {
  /** One program after the other on what the last one has left, each of which does this with the list. */
  async function* programs<T>(team: Team, begins: (release: TeamSession, oma: OpenMultiAgent) => Promise<T>, world = new World()) {
    for (let life = 1; ; life++) {
      const program = new Program(world, 'killed')
      await program.start()
      const oma = new OpenMultiAgent({ store: program, onAsk: () => {} })
      for (const name of await oma.unfinished()) if (name !== 'release') oma.openSession(name, team.agents[0]!)
      const release = oma.openSession('release', team)
      const begun = begins(release, oma)
      begun.catch(() => {})
      yield { life, oma, release, begun, program }
      program.kill()
    }
  }
  /** Ends the program when it is asked about these, which is to say that it never answers. */
  function team(ends: readonly string[], more: Partial<SessionAgent> = {}, calls: Readonly<Record<string, string>> = {}): { readonly team: Team; readonly asked: string[] } {
    const asked: string[] = []
    const adapter = scripted(async function* (_n, messages) {
      const { step: title, used } = about(messages as never) as About
      const what = title || messages[0]!.content.map((block) => block.type === 'text' ? block.text : '').join('')
      asked.push(what)
      if (ends.includes(what)) await new Promise(() => {})
      yield `did ${what}`
      return calls[what] && (used === 0 || calls[what] === 'bad') ? { calls: [[calls[what]!]] } : {}
    })
    return { asked, team: { agents: [{ name: 'p', model: 'scripted-1', adapter, onToolCall: () => ({ action: 'allow' }), ...more }] } }
  }
  const of = (asked: readonly string[], what: string): number => asked.filter((one) => one === what).length
  const error = { code: 'SESSION_KEEPS_CRASHING', message: expect.stringMatching(/"bad".*until somebody calls goOn\(\)/s) }
  const taken = { code: 'SESSION_KEEPS_CRASHING', message: expect.stringMatching(/"bad".*has been taken in, and goOn\(\) goes on with that/s) }

  it.each([['with', 'one'], ['without', undefined]])('is not begun for ever by whoever only hands in the same again %s an id, while other steps get on', async (_how, id) => {
    const { team: crashing, asked } = team(['bad'])
    // Each program does one more of these, so that there is always something that gets on.
    const list: readonly Step[] = [step('bad'), ...Array.from({ length: 9 }, (_, i) => step(`good ${i}`, i > 0 ? { dependsOn: [`good ${i - 1}`] } : {}))]
    for await (const { life, release, begun } of programs(crashing, (session) => session.do(list, { id }))) {
      if (life <= 5) {
        await until('it is at the bad one', () => of(asked, 'bad') === life)
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error })
      expect(await release.state()).toMatchObject({ doing: 'failed', error })
      if (life === 8) break
    }
    expect(of(asked, 'bad')).toBe(5)
  })

  it.each([['with', 'one'], ['without', undefined]])('only goes on when somebody says so, and then with what has been changed in it, %s an id', async (_how, id) => {
    // It is the description that it cannot bear.
    const prompts: string[] = []
    const { team: crashing, asked } = team([], {
      adapter: scripted(async function* (_n, messages) {
        const { step: title, prompt } = about(messages as never)
        asked.push(title)
        prompts.push(prompt)
        if (prompt.includes('the first way')) await new Promise(() => {})
        yield `did ${title}`
        return {}
      }),
    })
    const list = (description: string, after = 'as planned'): Step[] => [
      step('good'), step('bad', { description, dependsOn: ['good'] }), step('after', { description: after, dependsOn: ['bad'] }),
    ]
    for await (const { life, release, begun, program } of programs(crashing, (session) => session.do(list('the first way'), { id }))) {
      if (life <= 5) {
        await until('it is at the bad one', () => of(asked, 'bad') === life)
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error })
      if (life === 6) {
        // Nothing is set going, whatever is new, but that is kept for the next program as well.
        const told: string[] = []
        release.on((event) => { if (event.type === 'step') told.push(`${event.step.id} ${event.step.state}`) })
        const given = await release.do(list('another way', 'as agreed'), { id })
        expect(told).toEqual(['bad waiting'])
        expect(given).toMatchObject({ ok: false, error: taken })
        expect(stands(given.steps)).toBe('good done, bad waiting, after waiting')
        expect(await release.state()).toMatchObject({ doing: 'failed', steps: given.steps })
        expect(await lines(release)).toEqual(['steps good, bad, after', 'good: answer did good', expect.stringMatching(/^note The steps could not go on, and they stand still\./)])
        continue
      }
      // A program that is started again hands in what it always did, and that counts as well.
      expect(await release.do(list('another way', 'as agreed'), { id })).toMatchObject({ ok: false, error: taken })
      expect(of(asked, 'bad')).toBe(5)
      await release.goOn()
      expect(await release.do(list('another way', 'as agreed'), { id })).toMatchObject({ ok: true, output: 'did after' })
      expect([of(asked, 'good'), of(asked, 'bad'), prompts.at(-2), prompts.at(-1)]).toEqual([
        1, 6, expect.stringContaining('another way'), expect.stringContaining('as agreed'),
      ])
      const steps = (await whole(release)).filter((entry) => entry.kind === 'steps')
      expect(steps).toMatchObject([{ steps: [{}, { description: 'the first way' }, {}] }, { again: true, steps: [{}, { description: 'another way' }, { description: 'as agreed' }] }])
      const { list: kept } = (await program.load('release'))!
      expect([kept!.state, kept!.edited, kept!.error]).toEqual(['done', undefined, undefined])
      break
    }
  })

  it.each([
    ['', false], [', also after the lead has gone on with something else', true],
  ] as const)('is not gone on with because the goal that it is for is handed in again, by this program or the next%s', async (_when, goesOn) => {
    const { team: crashing, asked } = team(['bad'])
    const lead: SessionAgent = { name: 'boss', model: 'scripted-1', adapter: scripted(async function* (_n, messages) {
      const last = messages.at(-1)!.content.map((block) => block.type === 'text' ? block.text : '').join('')
      if (last === 'go') return { calls: [['start_steps', { steps: [{ id: 'bad', title: 'bad', description: 'do bad', assignee: 'p' }] }]] }
      yield last.includes('stand still') ? 'they stand still' : 'begun'
      return {}
    }) }
    for await (const { life, release, begun } of programs({ ...crashing, lead }, (session) => session.do('go', { id: 'goal' }))) {
      if (life <= 5) {
        await until('it is at the bad one, and the lead has nothing to do', async () => of(asked, 'bad') === life && (await lines(release)).includes('answer begun'))
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error })
      if (life === 6 && goesOn) {
        // The steps are not for this one, so that can be handed in again as well.
        const other = [1, 2].map(() => release.do('what is wrong?', { id: 'other' }))
        expect(await Promise.all(other)).toMatchObject([{ ok: true, output: 'they stand still' }, { ok: true, output: 'they stand still' }])
      }
      expect(await release.do('go', { id: 'goal' })).toMatchObject({ ok: false, error })
      await sleep(20)
      expect([of(asked, 'bad'), (await release.state()).doing]).toEqual([5, 'failed'])
      if (life === 6) continue
      await release.goOn()
      await until('it is at the bad one once more', () => of(asked, 'bad') === 6)
      break
    }
  })

  it('tells everybody of new titles as well, although it does not go on', async () => {
    const listOf = (mark: string): Step[] => ['good', 'bad'].map((id, i, ids) => ({ id, title: `${id} ${mark}`, description: 'work', assignee: 'p', ...(i > 0 ? { dependsOn: [ids[0]!] } : {}) }))
    const { team: crashing, asked } = team(['bad 1'])
    for await (const { life, release, begun } of programs(crashing, (session) => session.do(listOf('1'), { id: 'one' }))) {
      if (life <= 5) {
        await until('it is at the bad one', () => of(asked, 'bad 1') === life)
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error })
      const window = await Screen.open(release)
      expect(await release.do(listOf('2'), { id: 'one' })).toMatchObject({ ok: false, error: taken })
      const now = await release.state()
      expect(now.steps).toMatchObject([{ title: 'good 2', state: 'done' }, { title: 'bad 2', state: 'working' }])
      expect([...window.steps!.values()]).toEqual(now.steps)
      expect([window.disagreed, window.missed(now)]).toEqual([[], []])
      break
    }
  })

  it('goes on where it was when what ends the program says the same, and may end it five times more', async () => {
    // It uses a tool first, and that is stored. Then it ends the program.
    const asked: number[] = []
    const { team: crashing } = team([], {
      adapter: scripted(async function* (_n, messages) {
        const { step: title, used } = about(messages as never)
        if (title !== 'bad') return void (yield 'ok')
        asked.push(used)
        if (used > 0) await new Promise(() => {})
        yield 'let me see'
        return { calls: [['look']] }
      }),
      customTools: [tool('look', () => 'a key', { consequential: false })],
    })
    const list = (after: string): Step[] => [step('bad'), step('after', { description: after, dependsOn: ['bad'] })]
    for await (const { life, release, begun } of programs(crashing, (session) => session.do(list('as planned'), { id: 'one' }))) {
      if (life !== 6 && life < 11) {
        await until('it is at the bad one', () => asked.length === (life < 6 ? life + 1 : life + 1))
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error })
      expect(asked).toHaveLength(life === 6 ? 6 : 11)
      if (life === 11) break
      expect(await release.do(list('as agreed'), { id: 'one' })).toMatchObject({ ok: false, error: taken, steps: [{ state: 'working' }, { state: 'waiting' }] })
      await release.goOn()
      await until('it is at the bad one again', () => asked.length === 7)
    }
    // It has begun once.
    expect(asked.filter((used) => used === 0)).toHaveLength(1)
  })

  it('does not add up what ended the program before a step got on, and after that', async () => {
    const asked: number[] = []
    const { team: dying } = team([], {
      adapter: scripted(async function* (_n, messages) {
        const { used } = about(messages as never)
        asked.push(used)
        // Four times at the beginning, and four times more once it has used its tool.
        if (asked.filter((one) => one === used).length <= 4) await new Promise(() => {})
        yield 'well'
        return used === 0 ? { calls: [['look']] } : {}
      }),
      customTools: [tool('look', () => 'a key', { consequential: false })],
    })
    for await (const { life, begun } of programs(dying, (session) => session.do([step('A')], { id: 'one' }))) {
      if (life < 9) {
        await until('the model is asked', () => asked.length === life + (life > 4 ? 1 : 0))
        continue
      }
      expect(await begun).toMatchObject({ ok: true, output: 'well' })
      break
    }
    expect(asked).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1, 1])
  })

  it('does not take it for getting on when somebody has to look into something for it each time', async () => {
    let [sent, made] = [0, 0]
    const { team: crashing, asked } = team([], {
      adapter: scripted(async function* () { asked.push('A'); yield 'both'; return { calls: [['send'], ['bad']] } }),
      customTools: [
        tool('send', () => { sent++; return new Promise(() => {}) }),
        tool('bad', () => { made++; return new Promise(() => {}) }, { repeatable: true }),
      ],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    })
    for await (const { life, oma, begun } of programs(crashing, (session) => session.do([step('A')], { id: 'one' }))) {
      if (life <= 5) {
        const open = async (): Promise<Ask | undefined> => (await oma.asks()).items.find(({ state }) => state === (life === 1 ? 'waiting' : 'unsure'))
        await until('somebody is asked', open)
        await oma.approve((await open())!.id)
        await until('both are at work', () => sent === life && made === life)
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error: { code: 'SESSION_KEEPS_CRASHING' } })
      break
    }
    expect([asked.length, made]).toEqual([1, 5])
  })

  it('is not guessed at when something else is new in it, and can be another one', async () => {
    const { team: crashing, asked } = team(['bad'])
    const list = (more: Partial<Step> = {}): Step[] => [step('good', more), step('bad', { dependsOn: ['good'] })]
    for await (const { life, release, begun } of programs(crashing, (session) => session.do(list()))) {
      if (life <= 5) {
        await until('it is at the bad one', () => of(asked, 'bad') === life)
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error })
      // That one is done.
      await expect(release.do(list({ description: 'better' }))).rejects.toMatchObject({ code: 'STEPS_CHANGED' })
      await expect(release.do([...list(), step('more')])).rejects.toMatchObject({ code: 'STEPS_CHANGED' })
      release.do(list({ description: 'better' }), { id: 'two' }).catch(() => {})
      await until('it is at the bad one of the new list', () => of(asked, 'bad') === 6)
      expect(of(asked, 'good')).toBe(2)
      break
    }
  })

  it('says so as well when it is always the same tool that ends it, whatever the model wants in between', async () => {
    const { team: crashing, asked } = team([], {
      customTools: [tool('bad', () => new Promise(() => {}))],
    }, { A: 'bad' })
    for await (const { life, release, begun } of programs(crashing, (session) => session.do([step('A')], { id: 'one' }))) {
      if (life > 20) throw new Error('it goes on for ever')
      await until('it has come as far as it gets', async () => {
        const { doing, calls } = await release.state()
        return doing === 'failed' || calls.length > 0
      })
      if ((await release.state()).doing !== 'failed') continue
      expect(await begun).toMatchObject({ ok: false, error: { code: 'SESSION_KEEPS_CRASHING' } })
      break
    }
    expect(of(asked, 'A')).toBeLessThanOrEqual(6)
  })

  it('can have a step changed that always wants the tool that ends it, and begins with that from the start', async () => {
    const prompts: string[] = []
    let made = 0
    const { team: crashing } = team([], {
      adapter: scripted(async function* (_n, messages) {
        const { prompt } = about(messages as never)
        prompts.push(prompt)
        yield 'well'
        return prompt.includes('without that tool') ? {} : { calls: [['bad']] }
      }),
      customTools: [tool('bad', () => { made++; return new Promise(() => {}) })],
    })
    const list = (description: string): Step[] => [step('A', { description })]
    for await (const { life, release, begun, program } of programs(crashing, (session) => session.do(list('as you like'), { id: 'one' }))) {
      if (life <= 5) {
        await until('the tool is at work', () => made === life)
        continue
      }
      expect(await begun).toMatchObject({ ok: false, error })
      const talks = async (): Promise<number> => (await program.load('release'))!.list!.steps[0]!.talks.flat().length
      expect(await talks()).toBeGreaterThan(5)
      expect(await release.do(list('without that tool'), { id: 'one' })).toMatchObject({ ok: false, error: taken, steps: [{ state: 'waiting' }] })
      // Nothing is left of what was said before.
      expect(await talks()).toBe(0)
      await release.goOn()
      expect(await release.do(list('without that tool'), { id: 'one' })).toMatchObject({ ok: true, output: 'well' })
      break
    }
    expect(prompts.filter((prompt) => prompt.includes('without that tool'))).toHaveLength(1)
  })

  it('has done nothing wrong while all that is left of it waits for a person, or for a helper that does', async () => {
    const { team: waiting, asked } = team([], {
      customTools: [reading, tool('send', () => 'sent')],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }, { A: 'read', 'read the contract': 'send', B: 'send' })
    for await (const { life, oma, begun, program } of programs(waiting, (session) => session.do([step('A'), step('B')], { id: 'one' }))) {
      await until('both wait', async () => (await oma.asks()).items.length === 2 && (await oma.openSession('release/reader', waiting.agents[0]!).state()).doing === 'waiting')
      if (life < 8) continue
      expect((await program.load('release'))!.list!.steps.map(({ crashes }) => crashes)).toEqual([undefined, undefined])
      for (const { id } of (await oma.asks()).items) await oma.approve(id)
      expect(await begun).toMatchObject({ ok: true })
      break
    }
    expect([of(asked, 'A'), of(asked, 'B'), of(asked, 'read the contract')]).toEqual([2, 2, 3])
  })
})

// ---------------------------------------------------------------------------

describe('what a list has with its session', () => {
  it('is not what the one above hears of that had started it, when it was opened with a team later', async () => {
    const llm = await model({ begin: [use(['out', { name: 'x' }])] })
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm, { customTools: [sending()] }))
    await main.say('begin')
    await until('it has heard of the other one', async () => (await lines(main)).some((text) => text.startsWith('report')) && (await main.state()).doing === 'idle')
    const before = await lines(main)
    const below = oma.openSession('main/x', agentFor(llm))
    await below.close()
    expect(await oma.openSession('main/x', teamOf(llm, [])).do([step('A'), step('B')])).toMatchObject({ ok: true })
    await sleep(20)
    expect([await lines(main), (await main.state()).doing]).toEqual([before, 'idle'])
  })

  it('is the budget, which others may use up, and goes on by itself once that is raised', async () => {
    const llm = await model({ A: [use(['read'])], read: [answer('30 days')] })
    const oma = lab.program()
    const team = teamOf(llm, [reading])
    const release = oma.openSession('release', team, { maxTokenBudget: 1100 })
    const first = await release.do([step('A'), step('B', { dependsOn: ['A'] })], { id: 'one' })
    expect(code(first)).toBe('TOKEN_BUDGET_EXCEEDED')
    expect(llm.requests.length).toBe(2)
    oma.openSession('release', team, { maxTokenBudget: 1_000_000 })
    await until('it is done', async () => (await release.state()).doing === 'idle')
    expect(await release.do([step('A'), step('B', { dependsOn: ['A'] })], { id: 'one' })).toMatchObject({ ok: true, output: 'did B', doneBefore: expect.any(Number) })
  })

  it('is the journal, in which every step is for its own agent, also after a restart', async () => {
    const { passed, open } = gate()
    const llm = await model({ A: [use(['send']), answer('did A')], B: [use(['look']), async () => { await passed; return answer('did B') }] })
    const journal = new InMemoryRunJournal()
    const team: Team = { agents: ['p', 'q'].map((name) => agentFor(llm, {
      name,
      customTools: [tool('send', () => 'sent'), tool('look', () => 'a key')],
      onToolCall: ({ toolName }): Decision => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    })) }
    const list = [step('A'), step('B', { assignee: 'q' })]
    const first = office()
    first.oma.openSession('release', team, { journal }).do(list, { id: 'one' }).catch(() => {})
    await only(first.oma)
    await until('B is asked again', () => llm.requests.filter(({ body }) => about(body.messages).step === 'B').length === 2)
    await first.oma.close()

    const { oma } = office()
    const release = oma.openSession('release', team, { journal })
    const result = release.do(list, { id: 'one' })
    await oma.approve((await only(oma)).id)
    open()
    expect(await result).toMatchObject({ ok: true })
    await oma.close()

    expect(await verifyRun(journal)).toMatchObject({ ok: true, failures: [], inconclusive: [] })
    const events = await journal.readFrom(0)
    const ofType = <T extends RunEvent['type']>(type: T): Extract<RunEvent, { type: T }>[] =>
      events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type)
    // The next program has found all that it went on from, and the letter was sent by one call.
    expect([...ofType('user/message'), ...ofType('assistant/message')].filter(({ origin }) => origin === 'seed')).toEqual([])
    expect(ofType('tool/result').map(({ taskId, agentName, result: { content } }) => [taskId, agentName, content]).sort()).toEqual([['A', 'p', 'sent'], ['B', 'q', 'a key']])
    expect(ofType('approval/request').map(({ taskId, agentName }) => [taskId, agentName])).toEqual([['A', 'p']])
    expect(ofType('approval/decision').map(({ taskId, decision }) => [taskId, decision.decision])).toEqual([['A', 'approved']])
  })

  it('is not the form of its answers, which those that it sends out do not have to keep to', async () => {
    const llm = await model({ A: [out('a'), answer('{"rooms":12}')], 'job a': [answer('many')] })
    const agent = { ...agentFor(llm, { name: 'p', customTools: [sending()] }), outputSchema: z.object({ rooms: z.number() }) }
    const release = lab.program().openSession('release', { agents: [agent] })
    expect(await release.do([step('A')])).toMatchObject({ ok: true, steps: [{ structured: { rooms: 12 } }] })
    expect(await lines(await release.start('a', { agent }))).toEqual(['said job a', 'answer many'])
  })
})
