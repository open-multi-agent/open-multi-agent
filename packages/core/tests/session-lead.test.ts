/**
 * The session of a team that somebody leads: who answers, who does the steps, and
 * what becomes of both when somebody speaks, stops them, or hands in the same again.
 * The steps themselves are in `session-list.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { InMemoryRunJournal } from '../src/journal/journal.js'
import { verifyRun } from '../src/journal/verify.js'
import { leadOf, reportOf, type StepsOfSession } from '../src/session/lead.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { together } from '../src/session/mirror.js'
import type { StepStands } from '../src/session/steps.js'
import type { Ask, Session, SessionAgent, SessionEvent, Team, TeamSession } from '../src/session/types.js'
import { agentFor, answer, atRest, tool, until, use, type Answer, type Model, type WireMessage } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { Screen, whole } from './helpers/session-screen.js'
import { about } from './helpers/session-steps-kit.js'

const lab = useLab()

const lastText = (messages: readonly WireMessage[]): string => messages.at(-1)!.content.map(({ text, content }) => text ?? String(content)).join(' | ')
const isLead = (request: { body: { system?: unknown } }): boolean => JSON.stringify(request.body.system ?? '').includes('You lead a team')

type Step = { id: string; title?: string; description?: string; assignee?: string; dependsOn?: string[] }
const list = (...steps: Step[]) => ({ steps: steps.map(({ id, ...more }) => ({ id, title: `T-${id}`, description: `do ${id}`, assignee: 'scout', ...more })) })
const start = (...steps: Step[]): Answer => use(['start_steps', list(...steps)])
const A_AND_B = [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]

/** `leads` is asked with the last thing that the lead was told, and how often it has been asked. Each step makes what its description says. */
function model(leads: (last: string, n: number) => Answer | Promise<Answer>, steps: (last: string) => Answer | Promise<Answer> = (last) => answer(`made ${/do (\w+)/.exec(last)?.[1]}`)): Promise<Model> {
  let n = 0
  return lab.model((messages, _n, request) => isLead(request) ? leads(lastText(messages), ++n) : steps(messages.map((one) => lastText([one])).join(' | ')))
}
const leadsAsked = (llm: Model): number => llm.requests.filter(isLead).length
const askedFor = (llm: Model, id: string, words = `do ${id}`): number => llm.requests.filter(({ body: { messages } }) =>
  about(messages).step === `T-${id}` && new RegExp(`${words}\\b`).test(about(messages).prompt)).length

const team = (llm: Pick<Model, 'origin'>, more: Partial<Team> = {}, scout: Partial<SessionAgent> = {}): Team =>
  ({ agents: [agentFor(llm, { name: 'scout', description: 'Looks things up.', ...scout }), agentFor(llm, { name: 'judge', systemPrompt: 'You compare.\nSecret.' })], ...more })

const answers = async (chat: Session): Promise<unknown[]> => (await whole(chat)).flatMap((one) => one.kind === 'answer' && !one.step ? [one.words] : [])
const kinds = async (chat: Session): Promise<string[]> => (await whole(chat)).filter(({ step }) => !step).map(({ kind }) => kind)
const reports = async (chat: Session) => (await whole(chat)).flatMap((one) => one.kind === 'report' ? [one] : [])
const states = async (chat: Session): Promise<string> => ((await chat.state()).steps ?? []).map(({ id, state }) => `${id} ${state}`).join(', ')
const given = async (chat: Session, name = 'start_steps'): Promise<string[]> => (await whole(chat)).flatMap((one) => one.kind === 'tool' && one.tool === name ? [String(one.words)] : [])
const over = (last: string): boolean => last.includes('All steps are done.') || last.includes('The steps have ended')

describe('the lead of a team', () => {
  it('answers by itself what needs nobody else', async () => {
    const llm = await model(() => answer('four'))
    const chat = lab.program().openSession('a', team(llm))
    expect(await chat.do('2 + 2?')).toMatchObject({ ok: true, output: 'four' })
    expect([await kinds(chat), await chat.state()]).toMatchObject([['said', 'answer'], { doing: 'idle' }])
  })

  it('has others do steps, and answers from what came of them', async () => {
    const llm = await model((last) => last === 'go' ? start(...A_AND_B) : answer(over(last) ? `so ${/made b/.exec(last)?.[0]}` : 'begun'))
    const chat = lab.program().openSession('a', team(llm))
    const events: SessionEvent[] = []
    chat.on((event) => events.push(event))
    const result = await chat.do('go', { id: 'g' })
    expect(result).toMatchObject({ ok: true, output: 'so made b', tokens: { input_tokens: 2_500, output_tokens: 500 } })
    const history = await whole(chat)
    expect(history.map(({ kind }) => kind)).toEqual(['said', 'steps', 'tool', 'answer', 'answer', 'answer', 'report', 'answer'])
    const call = history.find((one) => one.kind === 'tool')!
    const [report] = await reports(chat)
    // All three are about the same list.
    expect([history.find(({ kind }) => kind === 'steps'), report]).toMatchObject([{ callId: (call as { callId: string }).callId }, { steps: (call as { callId: string }).callId, ok: true, opens: true }])
    expect(events.flatMap((event) => event.type === 'answer' ? [event.output] : [])).toEqual(['begun', 'so made b'])
    expect((await chat.state()).doing).toBe('idle')
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: true, output: 'so made b', doneBefore: expect.any(Number) })
    expect(llm.requests).toHaveLength(5)
  })

  it('can go on with more steps before it answers', async () => {
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : over(last) ? last.includes('made a') ? start({ id: 'b' }) : answer('both') : answer('begun'))
    const chat = lab.program().openSession('a', team(llm))
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'both' })
    expect((await reports(chat)).map(({ words }) => words)).toEqual([expect.stringContaining('made a'), expect.stringContaining('made b')])
  })

  it('can be talked to while the steps go on, and knows where they are', async () => {
    const hold = gate()
    const llm = await model((last) => last === 'go' ? start(...A_AND_B) : last === 'how far?' ? use(['check_steps', {}]) : last.startsWith('- T-a') ? answer(last) : answer(over(last) ? 'end' : 'begun'),
      async (last) => { await hold.passed; return answer(last.includes('do b') ? 'made b' : 'made a') })
    const chat = lab.program().openSession('a', team(llm))
    const goal = chat.do('go')
    await until('a is at work', async () => await states(chat) === 'a working, b waiting' && (await answers(chat)).includes('begun'))
    await chat.say('how far?')
    await until('it says so', async () => (await answers(chat)).length === 2)
    expect((await answers(chat)).at(-1)).toBe('- T-a (a): working\n- T-b (b): not begun')
    expect((await chat.state()).doing).toBe('working')
    hold.open()
    expect(await goal).toMatchObject({ ok: true, output: 'end' })
    expect([askedFor(llm, 'a'), (await reports(chat)).length]).toEqual([1, 1])
  })

  it('is told what is wrong with a list, and puts it right', async () => {
    const llm = await model((last) => last === 'go' ? start({ id: 'a', assignee: 'nobody' })
      : last.includes('assignee') ? start({ id: 'a', dependsOn: ['x'] }) : last.startsWith('This list of steps cannot') ? start({ id: 'a' }) : answer(over(last) ? 'end' : 'begun'))
    const chat = lab.program().openSession('a', team(llm))
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'end' })
    expect((await whole(chat)).flatMap((one) => one.kind === 'tool' ? [one.ok] : [])).toEqual([false, false, true])
    expect(await kinds(chat)).toEqual(['said', 'tool', 'tool', 'steps', 'tool', 'answer', 'report', 'answer'])
  })

  it('sees which step has failed and why, and can have only that one done again', async () => {
    let bad = true
    const llm = await model((last) => last === 'go' || (over(last) && bad && !(bad = false)) ? start({ id: 'x' }, { id: 'y' }, { id: 'z', dependsOn: ['y'] }) : answer(over(last) ? 'end' : 'begun'),
      (last) => bad && last.includes('do y') ? { status: 400, body: { error: { message: 'no good' } } } as unknown as Answer : answer(`made ${/do (\w+)/.exec(last)![1]}`))
    const oma = lab.program()
    const chat = oma.openSession('a', team(llm))
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'end' })
    const [first, second] = await reports(chat)
    expect(first).toMatchObject({ ok: false, words: expect.stringMatching(/T-x \(x\): done\nmade x[^]*T-y \(y\): failed[^]*400[^]*T-z \(z\): not done, because a step it needs failed/) })
    expect(second).toMatchObject({ ok: true, steps: first!.steps })
    // It is not to wait for them, or it would hear of nothing.
    expect((await given(chat))[0]).toMatch(/ steps? (has|have) begun\. A new message will tell you when all is done, once you have ended your turn\. Waiting, sleeping, or checking does not bring it any sooner\./)
    expect((await given(chat))[1]).toMatch(/^2 steps have begun\. .*not done again: "x"/)
    expect(askedFor(llm, 'x')).toBe(1)
  })

  it('has seen to what has failed when it has answered, so nothing is left to do', async () => {
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : answer(over(last) ? 'it failed' : 'begun'), () => ({ status: 400 } as unknown as Answer))
    const oma = lab.program()
    const chat = oma.openSession('a', team(llm))
    const errors: unknown[] = []
    chat.on((event) => { if (event.type === 'error') errors.push(event.error) })
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'it failed' })
    expect([(await chat.state()).doing, errors, await oma.unfinished()]).toEqual(['idle', [], []])
    await chat.stop()
    await chat.goOn()
    expect([await states(chat), askedFor(llm, 'a')]).toEqual(['a failed', 1])
  })

  it('shows its plan first when somebody wants to see it, and what was shown is done', async () => {
    const llm = await model((last) => last === 'go' ? start(...A_AND_B) : answer(over(last) ? 'end' : 'ok'))
    const asks: Ask[] = []
    const oma = lab.program({}, { onAsk: (ask) => void asks.push(ask) })
    const lead = agentFor(llm, { name: 'boss', systemPrompt: 'You lead a team.', onToolCall: ({ toolName }) => ({ action: toolName === 'start_steps' ? 'suspend' : 'allow' }) })
    const chat = oma.openSession('a', team(llm, { lead }))
    const goal = chat.do('go')
    await until('it is asked', () => asks.length > 0)
    await atRest(chat)
    expect([asks[0]!.tool, asks[0]!.plan, askedFor(llm, 'a')]).toEqual(['start_steps', list(...A_AND_B), 0])
    await oma.approve(asks[0]!.id)
    expect(await goal).toMatchObject({ ok: true, output: 'end' })
    expect((await reports(chat)).filter(({ steps }) => steps).map(({ steps }) => steps)).toEqual([asks[0]!.id])
  })

  it('keeps one journal with the steps, in which nothing is wrong', async () => {
    const llm = await model((last) => last === 'go' ? start(...A_AND_B) : answer(over(last) ? 'end' : 'begun'))
    const journal = new InMemoryRunJournal()
    await lab.program().openSession('a', team(llm), { journal }).do('go')
    await until('all is written', async () => (await journal.readFrom(0)).filter(({ type }) => type === 'llm/request').length === 5)
    expect(await verifyRun(journal)).toMatchObject({ ok: true })
  })
})

describe('steps that were stopped', () => {
  const script = (last: string): Answer => last === 'go' ? start(...A_AND_B) : answer(over(last) ? 'end' : last.includes('stand still') ? 'they stand still' : 'begun')
  const held = async (leads: (last: string, n: number) => Answer = script) => {
    const hold = gate()
    let first = true
    const llm = await model(leads, async (last) => {
      if (last.includes('do b') && first) { first = false; await hold.passed }
      return answer(`made ${/do (\w+)/.exec(last)![1]}`)
    })
    const chat = lab.program().openSession('a', team(llm))
    const goal = chat.do('go', { id: 'g' })
    await until('b is at work', async () => await states(chat) === 'a done, b working' && (await answers(chat)).includes('begun'))
    await chat.stop()
    expect([await goal, (await chat.state()).doing]).toMatchObject([{ ok: false, error: { code: 'SESSION_STOPPED' } }, 'stopped'])
    return { chat, llm, hold }
  }

  it('stand still when somebody speaks to the lead, which is told that, and go on with goOn()', async () => {
    const { chat, llm } = await held()
    await chat.say('hello')
    await until('it has answered', async () => (await answers(chat)).includes('they stand still'))
    await sleep(20)
    expect([await states(chat), (await chat.state()).doing, askedFor(llm, 'b')]).toEqual(['a done, b working', 'stopped', 1])
    await chat.say('and now?')
    await until('it has answered', async () => (await answers(chat)).length === 3)
    // It was told once.
    expect((await kinds(chat)).filter((kind) => kind === 'note')).toHaveLength(1)
    await chat.goOn()
    await until('the end', async () => (await answers(chat)).includes('end'))
    expect([askedFor(llm, 'a'), (await reports(chat)).length]).toEqual([1, 1])
  })

  it('belong to the same piece of work, whatever was said since: its words are not said again', async () => {
    const { chat } = await held()
    await chat.say('hello')
    await until('it has answered', async () => (await answers(chat)).includes('they stand still'))
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: true, output: 'end' })
    expect((await kinds(chat)).filter((kind) => kind === 'said' || kind === 'steps')).toEqual(['said', 'steps', 'said'])
  })

  it('are gone on with when the lead starts the same ones, as far as they are not done', async () => {
    const { chat, llm } = await held((last) => last.endsWith('| again') ? start({ id: 'a', description: 'do a2' }, { id: 'b', description: 'do b2', dependsOn: ['a'] }) : script(last))
    await chat.say('again')
    await until('the end', async () => (await answers(chat)).includes('end'))
    expect((await given(chat))[1]).toMatch(/^One step has begun\. .*not done again: "a"\. What you have changed in "a" makes no difference\./)
    expect([askedFor(llm, 'a', 'do a2?'), askedFor(llm, 'b', 'do b2')]).toEqual([1, 1])
    expect((await whole(chat)).flatMap((one) => one.kind === 'steps' ? [one.again] : [])).toEqual([undefined, true])
  })

  it('make room for others, and what had waited for them waits for these', async () => {
    const { chat, llm } = await held((last) => last.includes('instead') ? start({ id: 'c' }) : script(last))
    await chat.say('do this instead')
    await until('c is on the list', async () => (await states(chat)).startsWith('c'))
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: true, output: 'end' })
    expect([await states(chat), askedFor(llm, 'b'), (await reports(chat)).length]).toEqual(['c done', 1, 1])
  })

  it('make room for those of another piece of work, and then the first one is not at hand any more', async () => {
    const { chat } = await held((last) => last.includes('other') ? start({ id: 'c' }) : script(last))
    expect(await chat.do('other', { id: 'h' })).toMatchObject({ ok: true, output: 'end' })
    await sleep(20)
    expect([(await chat.state()).doing, (await kinds(chat)).filter((kind) => kind === 'nudge')]).toEqual(['idle', []])
  })

  it('make room while a tool of theirs does not listen, and what became of that is not taken for something of the others', async () => {
    const { passed, open } = gate()
    let working = false
    const work = tool('work', async () => { working = true; await passed })
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : last.includes('instead') ? start({ id: 'a', description: 'do a2' }) : answer(over(last) ? 'end' : 'begun'),
      (last) => last.includes('do a2') ? answer('made a2') : use(['work']))
    const chat = lab.program({ stopWaitMs: 10_000 }).openSession('a', team(llm, {}, { customTools: [work] }))
    const goal = chat.do('go')
    await until('the tool is at work, and the lead has answered', async () => working && (await answers(chat)).includes('begun'))
    const stopped = chat.stop()
    await until('it is stopped', async () => (await chat.state()).doing === 'stopped')
    await chat.say('do this instead')
    open()
    await stopped
    expect(await goal).toMatchObject({ ok: false, error: { code: 'SESSION_STOPPED' } })
    await until('the end', async () => (await answers(chat)).includes('end'))
    const history = await whole(chat)
    const begun = history.flatMap(({ kind }, i) => kind === 'steps' ? [i] : [])
    const at = history.findIndex((one) => one.kind === 'tool' && one.tool === 'work')
    expect([begun.length, at > begun[0]! && at < begun[1]!]).toEqual([2, true])
    expect(history.flatMap((one) => one.kind === 'answer' && one.step ? [one.words] : [])).toEqual(['made a2'])
  })

  it('do what another plan says that somebody agrees to while they still come to rest', async () => {
    const { passed, open } = gate()
    let working = false
    const work = tool('work', async () => { working = true; await passed })
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : last.endsWith('or rather') ? start({ id: 'a', description: 'do a2' }) : answer(over(last) ? 'end' : 'ok'),
      (last) => last.includes('do a2') ? answer('made a2') : working ? answer('made a') : use(['work']))
    const asks: Ask[] = []
    const oma = lab.program({ stopWaitMs: 10_000 }, { onAsk: (ask) => { if (ask.state === 'waiting') asks.push(ask) } })
    const lead = agentFor(llm, { name: 'boss', systemPrompt: 'You lead a team.', onToolCall: ({ toolName }) => ({ action: toolName === 'start_steps' ? 'suspend' : 'allow' }) })
    const chat = oma.openSession('a', team(llm, { lead }, { customTools: [work] }))
    await chat.say('go')
    await until('the first plan is there', () => asks.length === 1)
    await oma.approve(asks[0]!.id)
    await until('the tool is at work', () => working)
    await chat.say('or rather')
    await until('the other one is there', () => asks.length === 2)
    const stopped = chat.stop()
    await until('it is stopped', async () => (await chat.state()).doing === 'stopped')
    await oma.approve(asks[1]!.id)
    await until('it is taken up', async () => await states(chat) === 'a waiting')
    open()
    await stopped
    await until('it is done', async () => await states(chat) === 'a done')
    expect((await chat.state()).steps).toMatchObject([{ output: 'made a2' }])
    // Nobody has gone on with what it was to do before, and what its tool came to belongs to that.
    expect([askedFor(llm, 'a'), askedFor(llm, 'a', 'do a2')]).toEqual([1, 1])
    expect((await whole(chat)).filter(({ step }) => step)).toMatchObject([{ kind: 'tool', stopped: true, words: expect.stringMatching(/was stopped.*done$/s) }, { kind: 'answer', words: 'made a2' }])
  })

  it.each<readonly [string, 'at once' | 'after a restart']>([
    ['has stopped them', 'at once'], ['has stopped them', 'after a restart'],
    ['does not want their goal any more', 'at once'], ['does not want their goal any more', 'after a restart'],
  ])('stand still when somebody %s, and then hands in another goal and the same again, %s', async (why, when) => {
    const think = gate()
    const llm = await model(async (last) => {
      if (/(one|three)$/.test(last)) return start({ id: last === 'one' ? 'a' : 'c' })
      if (last.endsWith('two')) await think.passed
      return answer(over(last) ? 'end' : last.includes('stand still') ? 'they stand still' : 'begun')
    }, (last) => last.includes('do a') ? 'silence' : answer('made c'))
    const first = lab.program()
    let chat = first.openSession('a', team(llm))
    const wanted = new AbortController()
    const one = chat.do('one', { id: 'one', abortSignal: wanted.signal })
    await until('a is at work', async () => askedFor(llm, 'a') === 1 && (await answers(chat)).includes('begun'))
    if (why === 'has stopped them') await chat.stop()
    else wanted.abort(new Error('not wanted'))
    expect(await one).toMatchObject({ ok: false })
    let two = chat.do('two', { id: 'two' })
    await until('the lead is asked about the other one', () => leadsAsked(llm) === 3)
    if (when === 'after a restart') {
      two.catch(() => {})
      await first.close()
      chat = lab.program().openSession('a', team(llm))
    }
    two = chat.do('two', { id: 'two' })
    await until('the lead is asked', () => leadsAsked(llm) === (when === 'at once' ? 3 : 4))
    await sleep(20)
    think.open()
    expect(await two).toMatchObject({ ok: true, output: 'they stand still' })
    // Not only has nobody done anything for it: it is not under way, so there is room for others.
    expect([await states(chat), (await chat.state()).doing, askedFor(llm, 'a')]).toEqual(['a working', 'stopped', 1])
    expect(await chat.do('three')).toMatchObject({ ok: true, output: 'end' })
    expect([await states(chat), (await chat.state()).doing, askedFor(llm, 'a')]).toEqual(['c done', 'idle', 1])
  })

  it('stand still when the lead was at another goal and only that is handed in again, and it is told that they do', async () => {
    const llm = await model((last) => last === 'one' ? start({ id: 'a' }) : last === 'two' ? 'silence' : answer(last.includes('stand still') ? 'they stand still' : 'begun'), () => 'silence')
    const chat = lab.program().openSession('a', team(llm))
    const one = chat.do('one', { id: 'one' })
    await until('a is at work', async () => askedFor(llm, 'a') === 1 && (await answers(chat)).includes('begun'))
    const two = chat.do('two', { id: 'two' })
    await until('the lead is asked about the other one', () => leadsAsked(llm) === 3)
    await chat.stop()
    expect(await Promise.all([one, two])).toMatchObject([{ ok: false }, { ok: false }])
    expect(await chat.do('two', { id: 'two' })).toMatchObject({ ok: true, output: 'they stand still' })
    await sleep(20)
    expect([await states(chat), (await chat.state()).doing, askedFor(llm, 'a')]).toEqual(['a working', 'stopped', 1])
    // The one that they are for sets them going.
    chat.do('one', { id: 'one' }).catch(() => {})
    await until('a is at work again', () => askedFor(llm, 'a') === 2)
  })

  it('stand still when somebody only says the same again that they began with, and the lead is told that', async () => {
    const llm = await model((last, n) => last === 'go' ? start({ id: 'a' }) : n === 2 ? 'silence' : answer(last.includes('stand still') ? 'they stand still' : 'what?'), () => 'silence')
    const chat = lab.program().openSession('a', team(llm))
    await chat.say('go', { id: 'w' })
    await until('a is at work, and the lead is still at it', () => askedFor(llm, 'a') === 1 && leadsAsked(llm) === 2)
    await chat.stop()
    await chat.say('go', { id: 'w' })
    await until('it has answered', async () => (await answers(chat)).length === 1)
    await sleep(20)
    expect([await kinds(chat), await answers(chat)]).toEqual([['said', 'steps', 'tool', 'stopped', 'note', 'answer'], ['they stand still']])
    expect([await states(chat), (await chat.state()).doing, askedFor(llm, 'a')]).toEqual(['a working', 'stopped', 1])
  })

  it('are told of once, however often the lead fails then and the same is said again', async () => {
    let fails = 3
    const { chat, llm } = await held((last) => last.endsWith('hello') && fails-- > 0 ? { status: 401 } as unknown as Answer : script(last))
    for (let i = 0; i < 3; i++) {
      await chat.say('hello', { id: 'h' })
      await until('it has failed', () => fails === 2 - i)
      await atRest(chat)
    }
    await chat.say('hello', { id: 'h' })
    await until('it has answered', async () => (await answers(chat)).includes('they stand still'))
    expect((await kinds(chat)).filter((kind) => kind === 'note')).toHaveLength(1)
    expect(lastText(llm.requests.at(-1)!.body.messages).match(/stand still/g)).toHaveLength(1)
  })

  it('are gone when somebody starts over', async () => {
    const { chat, llm } = await held((last) => last === 'new' ? answer('fresh') : script(last))
    await chat.startOver()
    expect((await chat.state()).steps).toBeUndefined()
    expect(await chat.do('new')).toMatchObject({ ok: true, output: 'fresh' })
    expect([(await kinds(chat)).filter((kind) => kind === 'note' || kind === 'report'), askedFor(llm, 'b')]).toEqual([[], 1])
  })

  it('end with the work that they were for when nobody wants that any more, and other work goes on', async () => {
    const hold = gate()
    const llm = await model((last) => last === 'go' ? start(...A_AND_B) : last === 'else' ? answer('something else') : answer('begun'), async (last) => {
      if (last.includes('do b')) await hold.passed
      return answer('made it')
    })
    const chat = lab.program().openSession('a', team(llm))
    const wanted = new AbortController()
    const goal = chat.do('go', { abortSignal: wanted.signal })
    await until('b is at work', async () => await states(chat) === 'a done, b working' && (await answers(chat)).includes('begun'))
    await chat.say('later', { after: true }).then(() => until('it has answered', async () => (await answers(chat)).length === 2))
    const other = chat.do('else')
    wanted.abort(new Error('not wanted'))
    expect([await goal, await other]).toMatchObject([{ ok: false, error: { message: 'not wanted' } }, { ok: true }])
    await sleep(20)
    expect([(await reports(chat)).length, askedFor(llm, 'b')]).toEqual([0, 1])
  })
})

describe('the lead and the steps apart', () => {
  it('tells of steps that are tried again because their goal is handed in again while the lead is at something else', async () => {
    const [work, hello] = [gate(), gate()]
    let fails = true
    const llm = await model(async (last) => {
      if (last.endsWith('hello')) await hello.passed
      return last === 'go' ? start({ id: 'a' }, { id: 'b' }) : answer(over(last) ? 'end' : 'ok')
    }, async (last) => {
      if (last.includes('do b')) await work.passed
      return last.includes('do a') && fails ? { status: 401 } : answer('made it')
    })
    const chat = lab.program().openSession('a', team(llm))
    const window = await Screen.open(chat)
    const goal = chat.do('go', { id: 'g' })
    await until('a has failed, and b is at work', async () => await states(chat) === 'a failed, b working' && (await answers(chat)).includes('ok'))
    await chat.stop()
    expect(await goal).toMatchObject({ ok: false })
    await chat.say('hello')
    await until('the lead is asked', () => leadsAsked(llm) === 3)
    fails = false
    const again = chat.do('go', { id: 'g' })
    work.open()
    await until('both are done', async () => await states(chat) === 'a done, b done')
    hello.open()
    expect(await again).toMatchObject({ ok: true, output: 'end' })
    expect(window.events.flatMap((event) => event.type === 'step' && event.step.id === 'a' ? event.step.state : [])).toEqual(['waiting', 'working', 'failed', 'waiting', 'working', 'done'])
    expect([window.disagreed, window.missed(await chat.state())]).toEqual([[], []])
  })

  it('fails, and the steps go on', async () => {
    const hold = gate()
    let bad = true
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : bad ? { status: 400 } as unknown as Answer : answer(over(last) ? 'end' : 'ok'), async () => { await hold.passed; return answer('made a') })
    const chat = lab.program().openSession('a', team(llm))
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('400') } })
    hold.open()
    await until('a is done', async () => await states(chat) === 'a done')
    expect([(await chat.state()).doing, leadsAsked(llm)]).toEqual(['failed', 2])
    bad = false
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: true, output: 'end' })
    expect(askedFor(llm, 'a')).toBe(1)
  })

  it('cannot start others while some are under way, and does not do again what was done', async () => {
    const llm = await model((last, n) => n === 1 ? use(['start_steps', list({ id: 'a' })], ['start_steps', list({ id: 'b' })])
      : over(last) && n < 5 ? start({ id: 'a' }, ...(n === 3 ? [] : [{ id: 'c' }])) : last.startsWith('Nothing was done now') ? start({ id: 'a' }, { id: 'c', dependsOn: ['a'] }) : answer(over(last) ? 'end' : 'ok'))
    const chat = lab.program().openSession('a', team(llm))
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'end' })
    const [, second, third, fourth] = await given(chat)
    expect(second).toMatch(/^Another list of steps is being done\./)
    expect(third).toMatch(/^Nothing was done now, because all of this had been done before, at \d{4}-.*with another id\.\n\n## T-a \(a\): done\nmade a$/s)
    expect(fourth).toMatch(/^One step has begun\. .*not done again: "a"/)
    expect([askedFor(llm, 'a'), askedFor(llm, 'b'), askedFor(llm, 'c')]).toEqual([1, 0, 1])
  })

  it('is not woken by a list of the program, but knows of it', async () => {
    const llm = await model((last) => answer(last.includes('made a') ? 'I know' : 'no idea'))
    const chat: TeamSession = lab.program().openSession('a', team(llm))
    expect(await chat.do(list({ id: 'a' }).steps, { id: 'l' })).toMatchObject({ ok: true, output: 'made a' })
    await atRest(chat)
    expect([leadsAsked(llm), (await whole(chat)).find(({ kind }) => kind === 'note')]).toMatchObject([0, { ok: true, steps: 'l' }])
    expect(await chat.do('what came of it?')).toMatchObject({ output: 'I know' })
  })

  it('has one budget with the steps, and the work that waits hears when it is used up', async () => {
    const llm = await model((last) => last === 'go' ? start(...A_AND_B) : answer(over(last) ? 'end' : 'begun'))
    const oma = lab.program()
    const chat = oma.openSession('a', team(llm), { maxTokenBudget: 1_500 })
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: false, error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    await atRest(chat)
    expect((await chat.state()).doing).toBe('failed')
    oma.openSession('a', team(llm), { maxTokenBudget: 10_000 })
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: true, output: 'end' })
    expect((await reports(chat)).length).toBe(1)
  })

  it.each(['while it is open', 'when it is opened again'])('goes on alone when only the lead had run out of budget, and that is raised %s', async (when) => {
    const work = tool('work', (_input, { abortSignal }) => until('it is told to stop', () => abortSignal!.aborted))
    const llm = await model((last) => last === 'one' ? start({ id: 'a' }) : last.endsWith('two') ? use(['check_steps', {}]) : answer(last.includes('stand still') ? 'they stand still' : 'begun'), () => use(['work']))
    const agents = team(llm, {}, { customTools: [work] })
    const first = lab.program()
    let chat = first.openSession('a', agents, { maxTokenBudget: 2_100 })
    const one = chat.do('one')
    await until('a is at work', async () => (await chat.state()).calls.some(({ step }) => step === 'a') && (await answers(chat)).includes('begun'))
    await chat.stop()
    expect(await one).toMatchObject({ ok: false, error: { code: 'SESSION_STOPPED' } })
    expect(await chat.do('two')).toMatchObject({ ok: false, error: { code: 'TOKEN_BUDGET_EXCEEDED' } })
    if (when === 'while it is open') first.openSession('a', agents, { maxTokenBudget: 10_000 })
    else {
      await first.close()
      chat = lab.program().openSession('a', agents, { maxTokenBudget: 10_000 })
    }
    await until('it has answered', async () => (await answers(chat)).includes('they stand still'))
    await sleep(20)
    expect([await states(chat), (await chat.state()).doing, askedFor(llm, 'a')]).toEqual(['a working', 'stopped', 1])
  })

  it.each(['while it is open', 'when it is opened again'])('stays as it is when only the steps had run out of budget, and that is raised %s', async (when) => {
    const { passed, open } = gate()
    let bad = true
    const llm = await model((last) => last === 'go' ? start(...A_AND_B) : bad ? { status: 400 } as unknown as Answer : answer(over(last) ? 'end' : 'ok'),
      async () => { await passed; return answer('made it') })
    const first = lab.program()
    let chat = first.openSession('a', team(llm), { maxTokenBudget: 1_000 })
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('400') } })
    open()
    await until('a is done', async () => await states(chat) === 'a done, b working')
    // There is nothing left for the other one. Nobody is told, because the session has failed already.
    await sleep(20)
    if (when === 'while it is open') first.openSession('a', team(llm), { maxTokenBudget: 10_000 })
    else {
      await first.close()
      chat = lab.program().openSession('a', team(llm), { maxTokenBudget: 10_000 })
    }
    await until('b is done', async () => await states(chat) === 'a done, b done')
    await sleep(20)
    expect([await chat.state(), leadsAsked(llm)]).toMatchObject([{ doing: 'failed', error: { message: expect.stringContaining('400') } }, 2])
    bad = false
    expect(await chat.do('go', { id: 'g' })).toMatchObject({ ok: true, output: 'end' })
  })

  it('cannot go on without somebody who is to do a step, and does when the goal is handed in again with everybody there', async () => {
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }, { id: 'b', assignee: 'judge', dependsOn: ['a'] }) : answer(over(last) ? 'end' : 'begun'),
      () => askedFor(llm, 'a') === 1 ? 'silence' : answer('made it'))
    const everybody = team(llm)
    const first = lab.program()
    first.openSession('a', everybody).do('go', { id: 'g' }).catch(() => {})
    await until('a is at work', () => askedFor(llm, 'a') === 1)
    await first.close()
    const second = lab.program()
    expect(await second.openSession('a', { agents: everybody.agents.slice(0, 1) }).do('go', { id: 'g' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('judge') } })
    await second.close()
    expect(await lab.program().openSession('a', everybody).do('go', { id: 'g' })).toMatchObject({ ok: true, output: 'end' })
    expect([askedFor(llm, 'a'), askedFor(llm, 'b')]).toEqual([2, 1])
  })

  it('does not hear of what the steps have sent out until somebody speaks', async () => {
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : answer(over(last) ? 'end' : 'begun'),
      (last) => last.includes('do a') && !last.includes('sent') ? use(['send', {}]) : answer(last.includes('look') ? 'seen' : 'made a'))
    const send = tool('send', async (_input, { start: begin }) => { await begin('eye', 'look'); return 'sent' }, { repeatable: true })
    const chat = lab.program().openSession('a', team(llm, {}, { customTools: [send] }))
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'end' })
    expect([leadsAsked(llm), (await reports(chat)).map(({ from, steps }) => from ?? typeof steps)]).toEqual([3, ['a/eye', 'string']])
  })
})

describe('a list and what was said about the last one', () => {
  const fails = { status: 400 } as unknown as Answer
  const isOver = (last: string): boolean => last.includes('Nothing that you were waiting for')

  it('is waited for to its own end, although the lead has gone on with it before it was told that it had failed', async () => {
    const [first, look, second] = [gate(), gate(), gate()]
    let tries = 0
    const llm = await model(async (last) => {
      if (last === 'go') return start({ id: 'a' })
      if (last === 'how far?') { await look.passed; return use(['check_steps', {}]) }
      return last.startsWith('- T-a') ? start({ id: 'a' }) : answer(last.includes('All steps are done.') ? 'end' : over(last) ? 'it failed' : 'begun')
    }, async () => {
      if (tries++ === 0) { await first.passed; return fails }
      await second.passed
      return answer('made a')
    })
    const chat = lab.program().openSession('a', team(llm))
    const goal = chat.do('go')
    await until('the lead has answered', async () => (await answers(chat)).includes('begun'))
    await chat.say('how far?')
    await until('it is asked', () => leadsAsked(llm) === 3)
    first.open()
    await until('a has failed', async () => await states(chat) === 'a failed')
    look.open()
    await until('it has answered, and a is at work again', async () => await states(chat) === 'a working' && (await chat.state()).calls.length === 0 && leadsAsked(llm) === 5)
    second.open()
    expect(await goal).toMatchObject({ ok: true, output: 'end' })
    expect((await reports(chat)).map(({ ok }) => ok)).toEqual([true])
  })

  it('takes nothing with it, when nobody wants it any more, of what came of another one', async () => {
    const [b, leads, never] = [gate(), gate(), gate()]
    const llm = await model(async (last) => {
      if (last === 'B') return start({ id: 'b' })
      if (last === 'A') { await leads.passed; return start({ id: 'x' }) }
      if (leadsAsked(llm) === 4) { await never.passed; return answer('begun') }
      return answer(last.includes('made b') ? 'from what b made' : isOver(last) ? 'from nothing' : 'begun')
    }, async (last) => { await (last.includes('do b') ? b : never).passed; return answer('made b') })
    const chat = lab.program().openSession('a', team(llm))
    const other = chat.do('B')
    await until('the lead has answered', async () => (await answers(chat)).includes('begun'))
    const wanted = new AbortController()
    const goal = chat.do('A', { abortSignal: wanted.signal })
    await until('it is asked about A', () => leadsAsked(llm) === 3)
    b.open()
    await until('b is done', async () => await states(chat) === 'b done')
    leads.open()
    await until('x is at work in the same round', async () => await states(chat) === 'x working' && leadsAsked(llm) === 4)
    wanted.abort(new Error('not wanted'))
    expect([await goal, await other]).toMatchObject([{ ok: false }, { ok: true, output: 'from what b made' }])
    never.open()
  })

  it('is dropped for good, with what a step has asked, when its goal is not wanted any more and other work waits for somebody', async () => {
    const asks = new Map<string, Ask>()
    const begun: string[] = []
    const gated = [tool('mail', () => 'sent'), tool('work', (_input, { abortSignal }) => {
      begun.push('work')
      return until('it is told to stop', () => abortSignal!.aborted)
    })]
    const onToolCall: SessionAgent['onToolCall'] = ({ toolName }) => ({ action: toolName === 'mail' ? 'suspend' : 'allow' })
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }, { id: 'b' }) : last === 'else' ? use(['mail', { to: 'boss' }]) : last === 'next' ? start({ id: 'z' }) : answer(over(last) ? 'end' : 'ok'),
      (last) => last.includes('do a') ? use(['mail']) : last.includes('do b') ? use(['work']) : answer('made z'))
    const oma = lab.program({}, { onAsk: (ask) => void asks.set(ask.id, ask) })
    const lead = agentFor(llm, { name: 'boss', systemPrompt: 'You lead a team.', customTools: [gated[0]!], onToolCall })
    const chat = oma.openSession('a', team(llm, { lead }, { customTools: gated, onToolCall }))
    const wanted = new AbortController()
    const goal = chat.do('go', { abortSignal: wanted.signal })
    await until('a has asked and b is at work', async () => asks.size === 1 && begun.length === 1 && (await answers(chat)).includes('ok'))
    const other = chat.do('else')
    await until('the other one has asked', async () => asks.size === 2 && (await answers(chat)).length === 2)
    wanted.abort(new Error('not wanted'))
    expect(await goal).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    const [its, others] = [...asks.values()]
    expect([its!.state, others!.state, (await chat.state()).steps]).toEqual(['cancelled', 'waiting', undefined])
    await chat.goOn()
    expect(await chat.do('next')).toMatchObject({ ok: true, output: 'end' })
    await oma.approve(others!.id)
    expect(await other).toMatchObject({ ok: true })
    expect(begun).toEqual(['work'])
  })

  it('leaves alone the next one, which was handed in while it was still coming to rest', async () => {
    const [rest, later] = [gate(), gate()]
    let working = false
    const deaf = tool('work', async () => { working = true; await rest.passed })
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : last === 'else' ? use(['mail']) : answer('ok'), async (last) => {
      if (last.includes('do y')) { await later.passed; return answer('made y') }
      return last.includes('do a') ? use(['work']) : 'silence'
    })
    const lead = agentFor(llm, {
      name: 'boss', systemPrompt: 'You lead a team.', customTools: [tool('mail', () => 'sent')], onToolCall: ({ toolName }) => ({ action: toolName === 'mail' ? 'suspend' : 'allow' }),
    })
    const oma = lab.program({ stopWaitMs: 10_000 }, { onAsk: () => {} })
    const chat = oma.openSession('a', team(llm, { lead }, { customTools: [deaf] }))
    const wanted = new AbortController()
    const goal = chat.do('go', { abortSignal: wanted.signal })
    await until('a is at work', () => working)
    // So the session goes on, and the list is dropped for good.
    void chat.do('else').catch(() => {})
    await until('the other one has asked', async () => (await oma.asks()).items.length === 1)
    const window = await Screen.open(chat)
    wanted.abort(new Error('not wanted'))
    await until('the list is gone', async () => !(await chat.state()).steps)
    const next = chat.do(['z', 'y'].map((id) => ({ id, title: `T-${id}`, description: `do ${id}`, assignee: 'scout' })))
    await until('the next one is there', async () => await states(chat) === 'z waiting, y waiting')
    rest.open()
    expect(await goal).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    later.open()
    await until('one of them is done', async () => await states(chat) === 'z working, y done')
    await chat.stop()
    expect(await next).toMatchObject({ ok: false, output: 'made y', error: { code: 'SESSION_STOPPED' }, steps: [{ id: 'z', state: 'working' }, { id: 'y', state: 'done' }] })
    // And each of them is told of once.
    expect(window.events.flatMap((event) => event.type === 'step' && event.step.id === 'z' ? event.step.state : [])).toEqual(['waiting', 'working'])
    expect(window.disagreed).toEqual([])
  })

  it('is not told of any more once it is dropped, also when a step was just waiting to be tried again', async () => {
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : last === 'else' ? use(['mail']) : answer('ok'), () => ({ status: 503 }))
    const lead = agentFor(llm, {
      name: 'boss', systemPrompt: 'You lead a team.', customTools: [tool('mail', () => 'sent')], onToolCall: ({ toolName }) => ({ action: toolName === 'mail' ? 'suspend' : 'allow' }),
    })
    const oma = lab.program({ retryDelaysMs: [60_000] }, { onAsk: () => {} })
    const chat = oma.openSession('a', team(llm, { lead }))
    const window = await Screen.open(chat)
    const wanted = new AbortController()
    const goal = chat.do('go', { abortSignal: wanted.signal })
    void chat.do('else').catch(() => {})
    await until('a waits, and the other one has asked', async () => window.steps?.get('a')?.retryAt !== undefined && (await oma.asks()).items.length === 1)
    wanted.abort(new Error('not wanted'))
    expect(await goal).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    const state = await chat.state()
    expect([state.steps, window.steps, window.missed(state)]).toEqual([undefined, undefined, []])
    expect(window.events.flatMap((event) => event.type === 'step' ? [event.step?.state] : [])).toEqual(['waiting', 'working', 'working'])
  })

  it('is not over because somebody was told that it stands still', async () => {
    const hold = gate()
    const asks: Ask[] = []
    const llm = await model((last) => last === 'go' ? use(['mail', {}], ['start_steps', list({ id: 'b' })]) : answer(over(last) ? 'end' : last.includes('stand still') ? 'I hear you' : 'begun'),
      async () => { await hold.passed; return answer('made b') })
    const oma = lab.program({}, { onAsk: (ask) => void asks.push(ask) })
    const lead = agentFor(llm, {
      name: 'boss', systemPrompt: 'You lead a team.', customTools: [tool('mail', () => 'sent')],
      onToolCall: ({ toolName }) => ({ action: toolName === 'mail' ? 'suspend' : 'allow' }),
    })
    const chat = oma.openSession('a', team(llm, { lead }))
    const goal = chat.do('go', { id: 'g' })
    await until('the lead has answered', async () => (await answers(chat)).includes('begun') && asks.length > 0)
    await chat.stop()
    expect(await goal).toMatchObject({ ok: false })
    await oma.approve(asks[0]!.id)
    await until('it is sent', () => asks.at(-1)!.state === 'done')
    await chat.say('hello')
    await until('it has answered', async () => (await answers(chat)).includes('I hear you'))
    const again = chat.do('go', { id: 'g' })
    await until('b is at work', async () => askedFor(llm, 'b') === 2)
    hold.open()
    expect(await again).toMatchObject({ ok: true, output: 'end' })
    expect(await again).not.toHaveProperty('doneBefore')
  })

  it.each(['the lead', 'the program'])('makes another piece of work wait until there is room, when it is one of %s', async (whose) => {
    const hold = gate()
    const llm = await model((last) => last === 'one' ? start({ id: 'a' }) : last === 'two' || last.includes('you can start others now. Go on with this: "two"') ? start({ id: 'b' })
      : answer(last.includes('made b') ? 'two is done' : over(last) ? 'one is done' : last.includes('at a time') ? 'later' : 'begun'),
    async (last) => { if (last.includes('do a')) await hold.passed; return answer(`made ${/do (\w+)/.exec(last)![1]}`) })
    const chat = lab.program().openSession('a', team(llm))
    const one = whose === 'the lead' ? chat.do('one') : (chat as TeamSession).do(list({ id: 'a' }).steps)
    await until('a is at work', async () => await states(chat) === 'a working')
    const two = chat.do('two', { id: 'two' })
    await until('the lead has said so', async () => (await answers(chat)).includes('later'))
    expect((await given(chat)).at(-1)).toMatch(/There is one at a time\. A new message tells you when that one is over, .* end your turn\.$/)
    hold.open()
    expect(await one).toMatchObject({ ok: true, output: whose === 'the lead' ? 'one is done' : 'made a' })
    expect(await two).toMatchObject({ ok: true, output: 'two is done' })
    expect([askedFor(llm, 'a'), askedFor(llm, 'b')]).toEqual([1, 1])
  })

  it('makes room for one piece of work after the other, and tells none of them so before it is', async () => {
    const hold = gate()
    const told: string[] = []
    const llm = await model((last) => {
      const goal = /(?:^|Go on with this: ")(one|two|three|four)"?$/.exec(last)?.[1]
      if (last.includes('Go on with this')) told.push(goal!)
      const made = /made (one|two|three|four)/.exec(last)?.[1]
      return goal ? start({ id: goal }) : answer(made ? `${made} is done` : last.includes('at a time') ? 'later' : 'begun')
    }, async (last) => { await hold.passed; return answer(`made ${/do (\w+)/.exec(last)![1]}`) })
    const chat = lab.program().openSession('a', team(llm))
    const goals = ['one', 'two', 'three', 'four'].map((id) => chat.do(id, { id }))
    await until('all of them have been begun', async () => (await answers(chat)).filter((words) => words === 'later').length === 3)
    hold.open()
    expect((await Promise.all(goals)).map(({ ok, output }) => [ok, output])).toEqual(['one', 'two', 'three', 'four'].map((id) => [true, `${id} is done`]))
    expect([told, await given(chat)]).toEqual([['two', 'three', 'four'], expect.objectContaining({ length: 7 })])
  })

  it('goes on, and the session with it, when work that only waited for room is not wanted any more', async () => {
    const hold = gate()
    const llm = await model((last) => last === 'two' ? start({ id: 'b' }) : answer('later'), async () => { await hold.passed; return answer('made a') })
    const chat = lab.program().openSession('a', team(llm))
    const mine = chat.do(list({ id: 'a' }).steps, { id: 'K' })
    await until('a is at work', async () => await states(chat) === 'a working')
    const wanted = new AbortController()
    const two = chat.do('two', { abortSignal: wanted.signal })
    await until('it waits', async () => (await answers(chat)).includes('later'))
    wanted.abort(new Error('not wanted'))
    expect(await two).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    expect((await chat.state()).doing).toBe('working')
    hold.open()
    expect(await mine).toMatchObject({ ok: true, output: 'made a' })
    await sleep(20)
    expect([leadsAsked(llm), (await chat.state()).doing]).toEqual([2, 'idle'])
  })

  it('goes on for the program when a goal that it was for as well is not wanted any more', async () => {
    const hold = gate()
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : answer('begun'), async () => { await hold.passed; return answer('made a') })
    const chat = lab.program().openSession('a', team(llm))
    const wanted = new AbortController()
    const goal = chat.do('go', { abortSignal: wanted.signal })
    await until('the lead has answered', async () => (await answers(chat)).includes('begun') && await states(chat) === 'a working')
    const mine = chat.do(list({ id: 'a' }).steps)
    await sleep(20)
    wanted.abort(new Error('not wanted'))
    expect(await goal).toMatchObject({ ok: false })
    hold.open()
    expect(await mine).toMatchObject({ ok: true, output: 'made a' })
    expect(askedFor(llm, 'a')).toBe(1)
  })

  it('gives its results at once to whoever had to wait for room, when it has come to the same by then', async () => {
    const [hold, leads] = [gate(), gate()]
    const llm = await model(async (last) => {
      if (last === 'go') return start({ id: 'a' })
      if (last.includes('at a time')) { await leads.passed; return start({ id: 'a' }) }
      return answer(last.startsWith('Nothing was done now') ? 'end' : 'asked for nothing')
    }, async () => { await hold.passed; return answer('made a') })
    const chat = lab.program().openSession('a', team(llm))
    const mine = chat.do(list({ id: 'a' }).steps)
    await until('a is at work', async () => await states(chat) === 'a working')
    const goal = chat.do('go')
    await until('it is refused', () => leadsAsked(llm) === 2)
    hold.open()
    await mine
    leads.open()
    expect(await goal).toMatchObject({ ok: true, output: 'end' })
    expect([leadsAsked(llm), askedFor(llm, 'a')]).toEqual([3, 1])
  })

  it('does not wake the lead for somebody who only talks, when it is one of the program, and says so', async () => {
    const hold = gate()
    const llm = await model((last) => last === 'hello' ? start({ id: 'b' }) : answer('later'), async () => { await hold.passed; return answer('made a') })
    const chat = lab.program().openSession('a', team(llm))
    const mine = chat.do(list({ id: 'a' }).steps)
    await until('a is at work', async () => await states(chat) === 'a working')
    await chat.say('hello')
    await until('it has answered', async () => (await answers(chat)).includes('later'))
    expect(await given(chat)).toEqual([expect.stringContaining('You are not told when that one is over')])
    hold.open()
    await mine
    await sleep(20)
    expect([leadsAsked(llm), (await chat.state()).doing]).toEqual([2, 'idle'])
  })

  it('goes on for the lead when the program that had handed it in does not wait for it any more', async () => {
    const hold = gate()
    let bad = true
    const llm = await model((last) => last.endsWith('finish it') ? start(...A_AND_B) : answer(over(last) ? 'end' : 'begun'), async (last) => {
      if (!last.includes('do b')) return answer('made a')
      if (bad) return fails
      await hold.passed
      return answer('made b')
    })
    const chat = lab.program().openSession('a', team(llm))
    const steps = list(...A_AND_B).steps
    expect(await chat.do(steps, { id: 'K' })).toMatchObject({ ok: false })
    bad = false
    const wanted = new AbortController()
    const goal = chat.do('finish it', { abortSignal: wanted.signal })
    await until('b is at work', async () => await states(chat) === 'a done, b working' && (await answers(chat)).includes('begun'))
    const unwanted = new AbortController()
    const mine = chat.do(steps, { id: 'K', abortSignal: unwanted.signal })
    await sleep(20)
    unwanted.abort(new Error('not wanted'))
    expect(await mine).toMatchObject({ ok: false, error: { message: 'not wanted' } })
    expect([await states(chat), (await chat.state()).doing]).toEqual(['a done, b working', 'working'])
    // And when nobody wants the goal either, it is still the one that the program can go on with.
    wanted.abort(new Error('nor this'))
    expect(await goal).toMatchObject({ ok: false })
    const asked = leadsAsked(llm)
    hold.open()
    expect(await chat.do(steps, { id: 'K' })).toMatchObject({ ok: true, output: 'made b' })
    expect([askedFor(llm, 'a'), leadsAsked(llm)]).toEqual([1, asked])
  })

  it('can come from the program after one of the lead has ended, whatever was in that', async () => {
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }) : answer(over(last) ? 'it failed' : 'begun'), (last) => last.includes('do a') ? fails : answer('made z'))
    const oma = lab.program()
    const chat = oma.openSession('a', team(llm))
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'it failed' })
    expect(await chat.do(list({ id: 'z' }).steps)).toMatchObject({ ok: true, output: 'made z' })
  })

  it('does not have the lead woken by what steps of the last one had sent out', async () => {
    const hold = gate()
    const llm = await model((last) => last === 'go' ? start({ id: 'a' }, { id: 'f' }) : last.includes('The steps have ended') ? start({ id: 'n' }) : answer(over(last) ? 'end' : last.includes('seen') ? 'so it was seen' : 'begun'),
      async (last) => {
        if (last.includes('look')) { await hold.passed; return answer('seen') }
        return last.includes('do f') ? fails : last.includes('do a') && !last.includes('sent') ? use(['send']) : answer('made it')
      })
    const send = tool('send', async (_input, context) => { await context.start('eye', 'look'); return 'sent' }, { repeatable: true })
    const chat = lab.program().openSession('a', team(llm, {}, { customTools: [send] }))
    expect(await chat.do('go')).toMatchObject({ ok: true, output: 'end' })
    const asked = leadsAsked(llm)
    hold.open()
    await until('it has reported', async () => (await reports(chat)).some(({ from }) => from !== undefined))
    await sleep(20)
    expect([leadsAsked(llm), (await chat.state()).doing]).toEqual([asked, 'idle'])
    await chat.say('and?')
    await until('it knows', async () => (await answers(chat)).includes('so it was seen'))
  })
})

describe('a session that steps have sent out, and that says something for no job of theirs', () => {
  /** A step has a helper. That has handed in a letter, which is sent after the list was stopped, so the helper has not heard of that. */
  async function stopped(leads: (last: string) => Answer = (last) => answer(last.includes('instead') ? 'never mind' : 'I was woken')) {
    const sending = gate()
    const asks: Ask[] = []
    const llm = await model(leads, (last) => last.includes('do a') ? last.includes('the contract says') ? answer('made a') : use(['read'])
      : last.includes('read it') ? last.includes('A person agreed') ? answer('the contract says so') : last.includes('Submitted') ? answer('I have asked') : use(['mail']) : answer('made it'))
    const read = tool('read', async (_input, { start: begin }) => (await (await begin('reader')).do('read it')).output, { repeatable: true })
    const mail = tool('mail', async () => { await sending.passed; return 'sent' })
    const onToolCall: SessionAgent['onToolCall'] = ({ toolName }) => ({ action: toolName === 'mail' ? 'suspend' : 'allow' })
    const agents = team(llm, {}, { customTools: [read, mail], onToolCall })
    const store = new MemorySessionStore()
    const oma = lab.program({}, { store, onAsk: (ask) => void asks.push(ask) })
    const chat = oma.openSession('a', agents)
    const first = chat.do(list({ id: 'a' }).steps, { id: 'l' })
    await until('the helper has asked', () => asks.length === 1)
    const reader = oma.openSession('a/reader', { ...agents.agents[0]!, name: 'reader' } as SessionAgent)
    await atRest(reader)
    await oma.approve(asks[0]!.id)
    await until('it is being sent', () => asks.at(-1)!.state === 'doing')
    await chat.stop()
    expect(await first).toMatchObject({ ok: false })
    sending.open()
    await until('it is sent', () => asks.at(-1)!.state === 'done')
    return { llm, chat, store, reader }
  }
  const fromReader = async (chat: Session): Promise<unknown[]> => (await reports(chat)).filter(({ from }) => from === 'a/reader').map(({ words }) => words)

  it('does not wake the lead when it first hears of something from before the list was stopped', async () => {
    const { llm, chat, reader } = await stopped()
    await reader.goOn()
    await atRest(reader)
    expect(await chat.do(list({ id: 'a' }).steps, { id: 'l' })).toMatchObject({ ok: true, output: 'made a' })
    await sleep(20)
    expect([leadsAsked(llm), await fromReader(chat), (await chat.state()).doing]).toEqual([0, ['the contract says so'], 'idle'])
  })

  it('does not wake the lead either once another list has taken the place of theirs, and is forgotten when it has nothing left', async () => {
    const { llm, chat, store, reader } = await stopped()
    const before = async (): Promise<unknown> => (await store.load('a'))!.list!.jobsBefore?.map(({ session }) => session)
    expect(await chat.do(list({ id: 'b' }).steps, { id: 'm' })).toMatchObject({ ok: true })
    expect(await before()).toEqual(['a/reader'])
    await reader.goOn()
    await until('it has reported', async () => (await fromReader(chat)).length === 1)
    await sleep(20)
    expect([leadsAsked(llm), (await chat.state()).doing]).toEqual([0, 'idle'])
    expect(await chat.do(list({ id: 'c' }).steps, { id: 'n' })).toMatchObject({ ok: true })
    expect(await before()).toBeUndefined()
  })

  it('wakes the lead when that waits for something of it as well', async () => {
    const asks: Ask[] = []
    const llm = await model((last) => last === 'go' ? use(['send', { what: 'look' }], ['start_steps', list({ id: 'a' })]) : answer(last.includes('hello there') ? 'I hear it' : 'begun'),
      (last) => last.includes('do a') ? last.includes('sent') ? answer('made a') : use(['send', { what: 'more' }])
        : last.endsWith('hi') ? answer('hello there') : last.includes('A person agreed') ? answer('it is sent') : last.includes('Submitted') ? answer('I have asked') : last.includes('look') ? use(['mail']) : answer('ok'))
    const send = tool('send', async ({ what }, { start: begin }) => { await begin('eye', String(what)); return 'sent' }, { repeatable: true })
    const onToolCall: SessionAgent['onToolCall'] = ({ toolName }) => ({ action: toolName === 'mail' ? 'suspend' : 'allow' })
    const scout = { customTools: [send, tool('mail', () => 'sent')], onToolCall }
    const oma = lab.program({}, { onAsk: (ask) => void asks.push(ask) })
    const chat = oma.openSession('a', team(llm, { lead: agentFor(llm, { name: 'boss', systemPrompt: 'You lead a team.', ...scout }) }, scout))
    const goal = chat.do('go')
    await until('only what it has asked is left', async () => asks.length === 1 && await states(chat) === 'a done' && (await answers(chat)).includes('begun'))
    const eye = oma.openSession('a/eye', agentFor(llm, { name: 'eye', ...scout }))
    await atRest(eye)
    await eye.say('hi')
    await until('the lead has heard of it', async () => (await answers(chat)).includes('I hear it'))
    await oma.approve(asks[0]!.id)
    expect(await goal).toMatchObject({ ok: true })
  })

  it('wakes the lead with what is for a job of both', async () => {
    const hold = gate()
    const llm = await model((last) => last === 'go' ? use(['send', { what: 'look' }], ['start_steps', list({ id: 'a' })]) : answer(last.includes('seen by both') ? 'I hear it' : 'begun'),
      async (last) => {
        if (last.includes('do a')) return last.includes('sent') ? answer('made a') : use(['send', { what: 'more' }])
        await hold.passed
        return answer(last.includes('more') ? 'seen by both' : 'seen')
      })
    const send = tool('send', async ({ what }, { start: begin }) => { await begin('eye', String(what)); return 'sent' }, { repeatable: true })
    const chat = lab.program().openSession('a', team(llm, { lead: agentFor(llm, { name: 'boss', systemPrompt: 'You lead a team.', customTools: [send] }) }, { customTools: [send] }))
    const goal = chat.do('go')
    await until('it is asked about both', () => llm.asked().some((lines) => lines.join().includes('look + more')))
    hold.open()
    expect(await goal).toMatchObject({ ok: true })
    expect(await answers(chat)).toContain('I hear it')
    expect((await reports(chat)).find(({ from }) => from === 'a/eye')).toMatchObject({ words: 'seen by both', opens: true })
  })
})

it('takes a line off the queue once, however many have a reason to', () => {
  expect(together({ dequeue: [1, 2] }, undefined, { dequeue: [2, 3] }, { state: { stopped: false } })).toEqual({ dequeue: [1, 2, 3], state: { stopped: false } })
})

describe('who leads', () => {
  const none: StepsOfSession = { begin: async () => ({ kept: [], changed: [] }), list: () => undefined }

  it('is made from the first agent that can, with its egress policy and its key, and none of its tools', () => {
    const fetch = globalThis.fetch
    const { agent, alone } = leadOf({ agents: [
      { name: 'cli', backend: { kind: 'process', command: 'x' } } as never,
      { name: 'scout', model: 'm', apiKey: 'k', baseURL: 'http://here', fetch, egressPolicy: { allowedOrigins: ['http://here'] } as never, tools: ['bash'], systemPrompt: 'mine', cwd: '/x', onToolCall: () => ({ action: 'deny' }) },
    ] }, none)!
    expect(agent).toMatchObject({ name: 'lead', model: 'm', apiKey: 'k', baseURL: 'http://here', fetch, egressPolicy: { allowedOrigins: ['http://here'] } })
    for (const field of ['backend', 'tools', 'cwd', 'onToolCall']) expect(agent).not.toHaveProperty(field)
    expect(agent.customTools!.map(({ name, consequential }) => [name, consequential])).toEqual([['start_steps', false], ['check_steps', false]])
    // What it starts in the background is not in the team.
    expect([alone.customTools, alone.systemPrompt]).toEqual([undefined, undefined])
  })

  it('must be able to, and is nobody when all are external agents', async () => {
    const cli = { name: 'cli', backend: { kind: 'process', command: 'x' } } as never
    const llm = { origin: 'http://x' }
    const oma = lab.program()
    expect(() => oma.openSession('a', team(llm, { lead: cli }))).toThrow(expect.objectContaining({ code: 'SESSION_AGENT_UNSUPPORTED' }))
    expect(() => oma.openSession('b', team(llm, { lead: agentFor(llm, { customTools: [tool('check_steps', () => '')] }) }))).toThrow(/has a tool "check_steps"/)
    await expect(oma.openSession('c', { agents: [cli] }).say('hello')).rejects.toMatchObject({ code: 'SESSION_NOBODY_LISTENS', message: expect.stringContaining('`lead`') })
  })

  it('is told of the others with one line each, and not with all of their prompts', () => {
    const { description } = leadOf(team({ origin: 'http://x' }), none)!.agent.customTools![0]!
    expect(description).toContain('- "scout": Looks things up.')
    expect(description).toContain('- "judge": You compare.')
    expect(description).not.toContain('Secret')
  })

  it('is given all results whole as long as they fit, and then the long ones are cut', () => {
    const done = (id: string, output: string): StepStands => ({ id, title: id, state: 'done', output })
    expect(reportOf([done('a', 'x'.repeat(50)), done('b', 'y')], 1_000)).toContain('x'.repeat(50))
    const cut = reportOf([done('a', 'x'.repeat(5_000)), done('b', 'short')], 1_000)
    expect(cut).toContain('short')
    expect(cut).toMatch(/more characters\. Use check_steps with the id "a"/)
    expect(cut.length).toBeLessThan(1_300)
  })
})
