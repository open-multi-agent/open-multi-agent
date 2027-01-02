/**
 * The run journal of a session: whole whatever happens, and never in the way. What
 * is done to it at random is in `session-random-journal.test.ts`, and with a real
 * SIGKILL in `session-kills-journal.test.ts`.
 */

import { describe, expect, it } from 'vitest'
import { InMemoryRunJournal, verifyRun, type RunEvent, type RunJournal } from '../src/index.js'
import { Recording } from '../src/session/recording.js'
import { conversationsIn, runSteps } from '../src/session/step-engine.js'
import type { StepsChange } from '../src/session/steps.js'
import type { Ask, SessionAgent, SessionEvent } from '../src/session/types.js'
import { agentFor, answer, atRest, resultsIn, stored, tool, until, use } from './helpers/session-kit.js'
import { useLab } from './helpers/session-lab.js'
import { Shelf, about, progressOf, step } from './helpers/session-steps-kit.js'

const lab = useLab()
const ofType = <T extends RunEvent['type']>(events: readonly RunEvent[], type: T): Extract<RunEvent, { type: T }>[] =>
  events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type)
const unrecorded = (events: readonly SessionEvent[]): string[] => events.flatMap((event) => event.type === 'unrecorded' ? event.error.message : [])
const FINE = { ok: true, failures: [], inconclusive: [] }
const echo = () => lab.model((messages) => answer(`re: ${JSON.stringify(messages.at(-1)).length}`))

describe('the journal of a session', () => {
  it('is one from the first words on, and each opening is an attempt', async () => {
    const model = await echo()
    const journal = new InMemoryRunJournal()
    for (const words of ['one', 'two']) {
      const oma = lab.program()
      const chat = oma.openSession('a', agentFor(model), { journal })
      await chat.say(words)
      await atRest(chat)
      await oma.close()
    }
    const events = await journal.readFrom(0)
    expect(await verifyRun(journal)).toMatchObject(FINE)
    expect(ofType(events, 'run/start').map(({ mode, attempt }) => [mode, attempt])).toEqual([['session', 1], ['session', 2]])
    expect(ofType(events, 'run/end').map(({ status }) => status.code)).toEqual(['ok', 'ok'])
    // Nothing is entered twice because of the restart.
    expect(ofType(events, 'user/message').map(({ origin }) => origin)).toEqual(['input', 'input'])
  })

  it('says where it has a gap, when it lost its end or was not there from the start', async () => {
    const model = await echo()
    const journal = new InMemoryRunJournal()
    for (const [words, options] of [['one', {}], ['two', { journal }]] as const) {
      const oma = lab.program()
      const chat = oma.openSession('a', agentFor(model), options)
      await chat.say(words)
      await atRest(chat)
      await oma.close()
    }
    expect(await verifyRun(journal)).toMatchObject(FINE)
    const events = await journal.readFrom(0)
    expect([...ofType(events, 'user/message'), ...ofType(events, 'assistant/message')].map(({ origin }) => origin))
      .toEqual(['seed', 'input', 'seed', 'response'])
  })

  it('has what somebody was asked, who agreed, and what was done then', async () => {
    const model = await lab.model((messages) => resultsIn(messages) === 0 ? use(['send', { to: 'x' }]) : answer('ok'))
    const journal = new InMemoryRunJournal()
    const asks: Ask[] = []
    const oma = lab.program({}, { onAsk: (ask) => void asks.push(ask) })
    const chat = oma.openSession('a', agentFor(model, { customTools: [tool('send', () => 'sent')], onToolCall: () => ({ action: 'suspend', reason: 'why' }) }), { journal })
    await chat.say('go')
    await until('asked', () => asks.length > 0)
    await oma.approve(asks[0]!.id, { by: { id: 'jo', name: 'Jo' } })
    await until('done', () => asks.at(-1)!.state === 'done')
    await atRest(chat)
    await oma.close()
    const events = await journal.readFrom(0)
    const { id } = asks[0]!
    expect(ofType(events, 'approval/request').map(({ request }) => [request.id, request.reason, request.content])).toEqual([[id, 'why', expect.objectContaining({ toolName: 'send', input: { to: 'x' } })]])
    expect(ofType(events, 'approval/decision').map(({ decision }) => [decision.requestId, decision.decision, decision.reviewer])).toEqual([[id, 'approved', { id: 'jo', displayName: 'Jo' }]])
    expect(ofType(events, 'tool/result').filter(({ toolCallId }) => toolCallId === id).map(({ result }) => result.content)).toEqual(['sent'])
    expect(await verifyRun(journal)).toMatchObject(FINE)
  })

  it('gets a decision that was stored right before a crash, and only that', async () => {
    const model = await lab.model((messages) => resultsIn(messages) === 0 ? use(['send']) : answer('ok'))
    const journal = new InMemoryRunJournal()
    const asks: Ask[] = []
    const agent = (): SessionAgent => agentFor(model, { customTools: [tool('send', () => new Promise(() => {}))], onToolCall: () => ({ action: 'suspend' }) })
    const first = lab.program({ stopWaitMs: 20 }, { onAsk: (ask) => void asks.push(ask) })
    await first.openSession('a', agent(), { journal }).say('go')
    await until('asked', () => asks.length > 0)
    await first.approve(asks[0]!.id)
    await first.close()
    // As if the program had died before the journal was written.
    const events = await journal.readFrom(0)
    const before = events.findIndex(({ type }) => type === 'approval/decision')
    expect(before).toBeGreaterThan(0)
    const short = new InMemoryRunJournal()
    await short.append(events.slice(0, before))

    const second = lab.program({ stopWaitMs: 20 }, { onAsk: () => {} })
    await second.openSession('a', agent(), { journal: short }).state()
    await second.close()
    const all = await short.readFrom(0)
    expect(ofType(all, 'approval/request')).toHaveLength(1)
    expect(ofType(all, 'approval/decision').map(({ decision }) => [decision.decision, decision.reviewer.id])).toEqual([['approved', '(not given)']])
  })

  it('says what the model was made to forget', async () => {
    const model = await echo()
    const journal = new InMemoryRunJournal()
    const chat = lab.program().openSession('a', agentFor(model), { journal })
    await chat.say('one')
    await atRest(chat)
    await chat.startOver()
    await chat.say('two')
    await atRest(chat)
    const events = await journal.readFrom(0)
    const [first, second] = ofType(events, 'llm/request')
    const [replaced] = ofType(events, 'context/replace')
    expect(replaced!.dropped!.sourceEventSeqs).toEqual([first!.blocks[0]!.sourceEventSeqs![0], ofType(events, 'assistant/message')[0]!.seq])
    expect(second!.blocks).toHaveLength(1)
    expect(await verifyRun(journal)).toMatchObject(FINE)
  })

  it('has the steps of a list as well, also when they go on after a restart', async () => {
    const model = await lab.model((messages) => about(messages).used < 2 ? use(['work']) : answer(`${about(messages).step} is done`))
    const journal = new InMemoryRunJournal()
    const shelf = new Shelf()
    const stop = new AbortController()
    let made = 0
    const agents = ['p', 'q'].map((name) => agentFor(model, { name, customTools: [tool('work', () => {
      if (++made === 3) stop.abort(new Error('enough'))
    })] }))
    const go = async (more: object): Promise<void> => {
      const recording = await Recording.open({ journal, enforceLineage: true }, 'main', conversationsIn(shelf.stored), (error) => { throw error })
      await runSteps({ agents, stored: shelf.stored, save: shelf.save, recording, ...more })
      await recording!.close('ok')
    }
    await go({ steps: [step('a'), step('b', { assignee: 'q' }), step('c', { dependsOn: ['a', 'b'] })], abortSignal: stop.signal })
    // Nothing in the list points into the journal, which may be another one next time.
    expect(JSON.stringify(shelf.stored)).not.toMatch(/conversationLineage|journalSeq/)
    await go({})

    expect(shelf.stored.map(({ state }) => state)).toEqual(['done', 'done', 'done'])
    expect(await verifyRun(journal)).toMatchObject(FINE)
    const events = await journal.readFrom(0)
    expect(ofType(events, 'plan/set').map(({ attempt, tasks }) => [attempt, tasks.map(({ taskId }) => taskId)])).toEqual([[1, ['a', 'b', 'c']], [2, ['a', 'b', 'c']]])
    expect(ofType(events, 'task/status').filter(({ status }) => status === 'completed').map(({ taskId }) => taskId).sort()).toEqual(['a', 'b', 'c'])
    expect([...new Set(ofType(events, 'llm/request').map(({ taskId, agentName }) => `${taskId} ${agentName}`))].sort()).toEqual(['a p', 'b q', 'c p'])
  })

  it('has what is said to an agent whose result is not accepted, and where the rest of its conversation came from', async () => {
    const model = await lab.model((messages) => {
      const { role, used, prompt } = about(messages)
      if (role === 'verifying') return answer(JSON.stringify({ accept: prompt.includes('better'), critique: 'too short' }))
      return role === 'improving' ? answer('better') : used === 0 ? use(['work']) : answer('first')
    })
    const journal = new InMemoryRunJournal()
    const shelf = new Shelf()
    const agents = ['p', 'q'].map((name) => agentFor(model, { name, customTools: [tool('work', () => 'found')] }))
    const stop = new AbortController()
    const go = async (more: object): Promise<void> => {
      const { stored: steps } = shelf
      const recording = await Recording.open({ journal, enforceLineage: true }, 'main', conversationsIn(steps), (error) => { throw error })
      await runSteps({ agents, stored: steps, save: shelf.save, recording, ...more })
      await recording!.close('ok')
    }
    // The program ends before the agent hears of it.
    await go({
      steps: [step('a', { verify: { by: ['q'] } })], abortSignal: stop.signal,
      save: (change: StepsChange) => { shelf.save(change); if (progressOf(shelf.of('a')!).done === 2) stop.abort(new Error('enough')) },
    })
    expect(model.requests).toHaveLength(3)
    await go({})
    expect(shelf.of('a')).toMatchObject({ state: 'done', output: 'better' })
    expect(model.requests).toHaveLength(5)
    expect(await verifyRun(journal)).toMatchObject(FINE)
    const said = ofType(await journal.readFrom(0), 'user/message').filter(({ agentName, message }) => agentName === 'p' && message.content.some(({ type }) => type === 'text'))
    expect(said.map(({ attempt, origin, message }) => [attempt, origin, message.content.map((block) => block.type === 'text' ? block.text.split('\n')[0] : '')])).toEqual([
      [1, 'input', ['# Task: a']], [2, 'input', ['## Reviewer critiques to address']],
    ])
  })

  it('does not hold up a session when it cannot be written', async () => {
    const model = await echo()
    const journal: RunJournal = { append: async () => { throw new Error('no room') }, readFrom: async () => [], close: async () => {} }
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(model), { journal })
    const events: SessionEvent[] = []
    chat.on((event) => events.push(event))
    await chat.say('one')
    expect((await atRest(chat)).doing).toBe('idle')
    expect(unrecorded(events)).toContain('no room')
    // Whatever else there is to tell, the state comes first.
    expect(events[0]!.type).toBe('state')
    expect(events.some(({ type }) => type === 'answer')).toBe(true)
  })

  it('is left alone when it cannot be read, or belongs to another session', async () => {
    const model = await echo()
    const kept = new InMemoryRunJournal()
    const other = lab.program()
    await other.openSession(agentFor(model), { journal: kept }).say('hello')
    await other.close()
    const before = await kept.readFrom(0)
    let wrote = 0
    const unreadable: RunJournal = { append: async () => { wrote++ }, readFrom: async () => { throw new Error('unreadable') }, close: async () => {} }
    for (const [journal, why] of [[kept, 'holds only one session'], [unreadable, 'unreadable']] as const) {
      const oma = lab.program()
      const chat = oma.openSession('a', agentFor(model), { journal })
      const events: SessionEvent[] = []
      chat.on((event) => events.push(event))
      await chat.say('one')
      await atRest(chat)
      await oma.close()
      expect(unrecorded(events)).toEqual([expect.stringContaining(why)])
    }
    expect([await kept.readFrom(0), wrote]).toEqual([before, 0])
  })

  it('is refused for a second session while the first is open, and a function gives each its own', async () => {
    const model = await echo()
    const journal = new InMemoryRunJournal()
    const oma = lab.program()
    oma.openSession('a', agentFor(model), { journal })
    expect(() => oma.openSession('b', agentFor(model), { journal })).toThrow(expect.objectContaining({ code: 'SESSION_JOURNAL_TAKEN' }))
    const asked: string[] = []
    for (const name of ['c', 'd']) oma.openSession(name, agentFor(model), { journal: (session) => { asked.push(session); return new InMemoryRunJournal() } })
    expect(asked).toEqual(['c', 'd'])
  })

  it('is the same for one in the background when that is opened by itself, while the one that started it is open', async () => {
    const model = await echo()
    const journals = new Map<string, InMemoryRunJournal>()
    const journal = (session: string): RunJournal => journals.get(session) ?? journals.set(session, new InMemoryRunJournal()).get(session)!
    for (const words of ['one', 'two']) {
      const oma = lab.program()
      const main = oma.openSession('main', agentFor(model), { journal })
      await main.state()
      const one = words === 'one' ? await main.start('eye', words) : oma.openSession('main/eye', agentFor(model))
      if (words === 'two') await one.say(words)
      await atRest(one)
      await atRest(main)
      await oma.close()
    }
    const events = await journals.get('main/eye')!.readFrom(0)
    expect(await verifyRun(journals.get('main/eye')!)).toMatchObject(FINE)
    expect(ofType(events, 'user/message').map(({ origin }) => origin)).toEqual(['input', 'input'])
  })

  it('changes nothing in the store or in the requests, and asks for the agent no more often', async () => {
    const seen: unknown[] = []
    for (const name of ['with', 'without']) {
      const model = await lab.model((messages) => resultsIn(messages) < 2 ? use(['work', { n: 1 }]) : answer('done'))
      const oma = lab.program()
      const agent = agentFor(model, { customTools: [tool('work', () => 'did it')] })
      let asked = 0
      const chat = oma.openSession(name, () => { asked++; return agent }, name === 'with' ? { journal: new InMemoryRunJournal() } : {})
      await chat.say('go')
      await atRest(chat)
      await chat.say('again')
      await atRest(chat)
      await oma.close()
      const { context, loop, queue, history } = await stored(lab.file, name)
      const plain = JSON.stringify([context, loop, queue, history.map(({ at, id, detail, ...entry }) => [entry, Object.keys(detail ?? {})])])
      seen.push([plain, asked, model.requests.map(({ body }) => JSON.stringify(body))])
    }
    expect(seen[0]).toEqual(seen[1])
  })
})
