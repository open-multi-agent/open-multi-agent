/**
 * A goal that is divided into steps, in programs that end at every moment there is.
 * It is played here, in this process, so that none is left out.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { Entry, Result, SessionAgent, Team } from '../src/session/types.js'
import { tool, type WireMessage } from './helpers/session-kit.js'
import { everyLife, unlessEnded, type End, type Program } from './helpers/session-lives.js'
import { flaws, scripted, whole } from './helpers/session-screen.js'
import { about } from './helpers/session-steps-kit.js'

const step = (id: string, ...dependsOn: string[]) => ({ id, title: id, description: `do ${id}`, assignee: 'p', dependsOn })

/** The lead starts two lists, the second from what came of the first. The steps of the first send one letter. */
function teamOf(program: Program): Team {
  const { world } = program
  return {
    lead: {
      name: 'lead',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        await program.moment()
        const problems = flaws(messages)
        if (problems.length > 0) throw new Error(problems.join())
        const last = (messages as unknown as readonly WireMessage[]).at(-1)!.content.map(({ text, content }) => text ?? String(content)).join(' | ')
        const steps = last.includes('the goal') ? [step('look'), step('send', 'look')] : last.includes('did send') ? [step('tell')] : undefined
        yield last.includes('did tell') ? 'all of it is done' : 'on it'
        await program.moment()
        return steps ? { calls: [['start_steps', { steps }]] } : {}
      }),
    },
    agents: [{
      name: 'p',
      model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        await program.moment()
        const { step: title, used } = about(messages as never)
        yield `did ${title}`
        return title === 'send' && used === 0 ? { calls: [['mail']] } : {}
      }),
      customTools: [tool('mail', async (_input, { callId }) => {
        await program.moment()
        world.did.push(callId)
        await program.moment()
        return 'sent'
      }, { lookBack: async (_given, { callId }) => world.times(callId) > 0 ? { done: true, result: { data: 'sent' } } : { done: false } })],
      onToolCall: () => ({ action: 'allow' }),
    }],
  }
}

interface Ending { readonly result: Result; readonly again: Result; readonly history: readonly Entry[]; readonly unfinished: readonly string[] }

function live(program: Program): Promise<Ending | undefined> {
  return unlessEnded(program, (async (): Promise<Ending> => {
    await program.start()
    const oma = program.oma = new OpenMultiAgent({ store: program })
    const chat = oma.openSession('team', teamOf(program))
    const result = await chat.do('the goal', { id: 'g' })
    await program.moment()
    return { result, again: await chat.do('the goal', { id: 'g' }), history: await whole(chat), unfinished: await oma.unfinished() }
  })())
}

describe('a goal, at every moment there is, and then again at some', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it.each<End>(['killed', 'power cut', 'closed'])('%s: each list is begun once, the lead is told once what came of it, and a letter is sent once', async (how) => {
    const moments = await everyLife(how, live, async ({ world, ending: { result, again, history, unfinished }, ends }) => {
      const at = `ended at ${ends.join(', ')}`
      expect(result, at).toMatchObject({ ok: true, output: 'all of it is done' })
      expect(again, at).toMatchObject({ ok: true, output: 'all of it is done', doneBefore: expect.any(Number) })
      expect(world.did, at).toHaveLength(1)
      const lists = history.flatMap((entry) => entry.kind === 'steps' ? [entry.callId] : [])
      expect(lists, at).toHaveLength(2)
      expect(history.flatMap((entry) => entry.kind === 'report' ? [[entry.steps, entry.ok]] : []), at).toEqual(lists.map((id) => [id, true]))
      expect(history.filter(({ kind }) => kind === 'said'), at).toHaveLength(1)
      expect(history.filter((entry) => entry.kind === 'answer' && entry.step).map(({ step: of }) => of), at).toEqual(['look', 'send', 'tell'])
      expect(unfinished, at).toEqual([])
    }, 60)
    expect(moments).toBeGreaterThan(40)
  }, 60_000)
})

describe('a list of the program with a step that sends out others, at every moment there is', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('nobody has died at anything that is only put on record', async () => {
    const moments = await everyLife('killed', (program) => unlessEnded(program, (async () => {
      await program.start()
      const agent: SessionAgent = {
        name: 'p',
        model: 'scripted-1',
        adapter: scripted(async function* (_n, messages) {
          await program.moment()
          const { step: title, used } = about(messages as never)
          yield `did ${title || 'look'}`
          return title !== '' && used === 0 ? { calls: [['send']] } : {}
        }),
        customTools: [tool('send', async (_input, { start }) => { await start('eye', 'look'); return 'sent' }, { repeatable: true })],
        onToolCall: () => ({ action: 'allow' }),
      }
      const oma = program.oma = new OpenMultiAgent({ store: program })
      if ((await oma.unfinished()).includes('team/eye')) oma.openSession('team/eye', agent)
      const chat = oma.openSession('team', { agents: [agent] })
      const result = await chat.do([step('a')], { id: 'l' })
      await program.moment()
      return { result, history: await whole(chat) }
    })()), async ({ program, ending: { result, history }, ends }) => {
      const at = `ended at ${ends.join(', ')}`
      expect(result, at).toMatchObject({ ok: true, output: 'did a' })
      expect(history.filter(({ kind }) => kind === 'report'), at).toHaveLength(1)
      // The steps count for themselves, and the lead had nothing to do.
      expect((await program.load('team'))!.record.crashes, at).toBe(0)
    }, 60)
    expect(moments).toBeGreaterThan(20)
  }, 60_000)
})

describe('two goals at once, at every moment there is, and then again at some', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  /** One of them can only have its steps done once those of the other are over. */
  function both(program: Program): Team {
    const of = (text: string): string | undefined => /goal (one|two)/.exec(text)?.[1]
    return {
      lead: {
        name: 'lead',
        model: 'scripted-1',
        adapter: scripted(async function* (_n, messages) {
          await program.moment()
          const problems = flaws(messages)
          if (problems.length > 0) throw new Error(problems.join())
          const last = (messages as unknown as readonly WireMessage[]).at(-1)!.content.map(({ text, content }) => text ?? String(content)).join(' | ')
          const goal = of(last)
          yield last.includes('did one') ? 'one is done' : last.includes('did two') ? 'two is done' : 'later'
          await program.moment()
          return goal ? { calls: [['start_steps', { steps: [step(goal)] }]] } : {}
        }),
      },
      agents: [{
        name: 'p',
        model: 'scripted-1',
        adapter: scripted(async function* (_n, messages) {
          await program.moment()
          const { step: title } = about(messages as never)
          program.world.did.push(title)
          yield `did ${title}`
          return {}
        }),
      }],
    }
  }

  it.each<End>(['killed', 'power cut'])('%s: each is done with what its own steps have come to', async (how) => {
    const moments = await everyLife(how, (program) => unlessEnded(program, (async () => {
      await program.start()
      const oma = program.oma = new OpenMultiAgent({ store: program })
      const chat = oma.openSession('team', both(program))
      const results = await Promise.all(['one', 'two'].map((id) => chat.do(`goal ${id}`, { id })))
      return { results, history: await whole(chat), unfinished: await oma.unfinished() }
    })()), async ({ ending: { results, history, unfinished }, ends }) => {
      const at = `ended at ${ends.join(', ')}`
      expect(results, at).toMatchObject([{ ok: true, output: 'one is done' }, { ok: true, output: 'two is done' }])
      expect(history.filter(({ kind }) => kind === 'steps'), at).toHaveLength(2)
      expect(history.filter((entry) => entry.kind === 'answer' && entry.step).map(({ step: title }) => title).sort(), at).toEqual(['one', 'two'])
      expect(unfinished, at).toEqual([])
    }, 60)
    expect(moments).toBeGreaterThan(20)
  }, 60_000)
})
