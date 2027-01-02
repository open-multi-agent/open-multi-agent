/**
 * Calls that need a person to agree, in a whole session: who is asked what, what
 * the model is told, and what is done once somebody has answered. How one ask gets
 * from one state to the next is in `session-asks.test.ts`, and a program that dies
 * in the middle of it in `session-approval-crash.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { classifyRunFailure } from '../src/observability/status.js'
import { systemRun } from '../src/session/acts.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent, type OpenMultiAgentOptions } from '../src/session/open-multi-agent.js'
import type { SessionTiming } from '../src/session/session.js'
import { SessionStoreError, type SessionChange } from '../src/session/store.js'
import type { Ask, Decision, Entry, Session, SessionAgent, SessionEvent, Tool, ToolContext } from '../src/session/types.js'
import { agentFor, answer, atRest, follow, shape, tool, until, use, type Answer, type Followed, type Model } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, scripted, told, whole } from './helpers/session-screen.js'

const lab = useLab()

/** Outlives the program. */
class LastingStore extends MemorySessionStore {
  override async close(): Promise<void> {}
}

/** Gives these answers in turn, and after them `ok`. */
const model = (...answers: readonly Answer[]): Promise<Model> => lab.model((_messages, n) => answers[n] ?? answer('ok'))

/** A program in which somebody hears of every ask. */
function office(timing?: Partial<SessionTiming>, options?: OpenMultiAgentOptions) {
  const heard: Ask[] = []
  return { heard, oma: lab.program(timing, { onAsk: (ask) => heard.push(ask), ...options }) }
}

const suspend = (more: Omit<Decision & { action: 'suspend' }, 'action'> = {}) => (): Decision => ({ action: 'suspend', ...more })

/** Sends letters, and keeps what it was told. */
function post(more: Partial<Tool> = {}, sends: (context: ToolContext) => unknown = () => 'sent') {
  const sent: { readonly to: unknown; readonly context: ToolContext }[] = []
  const send = tool('send', ({ to }, context) => {
    sent.push({ to, context })
    return sends(context)
  }, more)
  return { sent, send }
}

const lines = async (chat: Session): Promise<string[]> => (await whole(chat)).map(line)
/** The last message of each request, which is what the model was asked about. */
const asked = (llm: Model): string[] => llm.requests.map(({ body }) => shape(body.messages).at(-1)!)
const only = async (oma: OpenMultiAgent): Promise<Ask> => {
  const { items } = await oma.asks()
  expect(items).toHaveLength(1)
  return items[0]!
}
const UNTIL_THEN = 'That can take minutes or days. A new message will tell you what came of it, also when you have ended your turn. Waiting, sleeping, or checking '
  + 'does not bring it any sooner. So do what does not depend on it, then say what you are waiting for and end your turn.'
const submitted = (id: string, reason = ''): string => `Submitted, and not done yet: a person has to agree first. This is ask ${id}. `
  + `${UNTIL_THEN} Do not submit it again.${reason}`

// ---------------------------------------------------------------------------

describe('a call that somebody has to agree to', () => {
  it('is handed in, the conversation goes on, and it is done once when they agree', async () => {
    const llm = await model(use(['send', { to: 'lin' }]), answer('I have asked'), answer('fine'), answer('it is out'))
    const { sent, send } = post()
    const { oma, heard } = office()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [send], onToolCall: suspend({ reason: 'It goes to a customer.', data: { risk: 2 } }),
    }))
    const seen = follow(chat)
    await chat.say('write to lin')
    expect((await atRest(chat)).doing).toBe('waiting')
    expect(sent).toEqual([])

    const ask = await only(oma)
    expect(ask).toEqual({
      id: expect.any(String), session: 'a', tool: 'send', plan: { to: 'lin' }, reason: 'It goes to a customer.', data: { risk: 2 },
      at: expect.any(Number), state: 'waiting', answers: [],
    })
    expect(heard).toEqual([ask])
    const words = submitted(ask.id, ' Why a person is asked: It goes to a customer.')
    expect(asked(llm)).toEqual(['user: write to lin', `user: [${words}]`])

    // Nobody waits for it, and it waits for nobody.
    await chat.say('thank you')
    await atRest(chat)
    expect(asked(llm).at(-1)).toBe('user: thank you')

    expect(await oma.approve(ask.id, { by: { id: 'u-1', name: 'Jo' }, note: 'Go ahead.' })).toBe(true)
    expect((await atRest(chat)).doing).toBe('idle')
    const [{ id: round }, { callId }] = await whole(chat) as [Entry, Entry & { kind: 'tool' }]
    expect(sent).toEqual([{ to: 'lin', context: expect.objectContaining({ session: 'a', round, callId: ask.id, agent: expect.objectContaining({ name: 'helper' }) }) }])
    expect(callId).toBe(ask.id)
    const done: Ask = {
      ...ask, state: 'done', answers: [{ kind: 'approved', at: expect.any(Number), by: { id: 'u-1', name: 'Jo' }, note: 'Go ahead.' }],
      result: { at: expect.any(Number), words: 'sent' },
    }
    expect(heard.slice(1)).toEqual([{ ...done, state: 'doing', result: undefined }, done])
    expect((await oma.asks()).items).toEqual([])
    expect((await oma.asks({ all: true })).items).toEqual([done])

    const report = `Ask ${ask.id}, "send" with {"to":"lin"}. A person agreed, and it was done.\nThe person who agreed said: Go ahead.\nIt returned: sent`
    expect(asked(llm).at(-1)).toBe(`user: ${report}`)
    expect(seen.told()).toEqual(['answer I have asked', 'answer fine', 'answer it is out'])
    expect(seen.did()).toEqual(['idle', 'working', 'waiting', 'working', 'waiting', 'working', 'idle'])
    const history = await whole(chat)
    expect(history.map(line)).toEqual([
      'said write to lin', `tool send: ${words}`, 'ask send: done', 'answer I have asked',
      'said thank you', 'answer fine', `report ${report}`, 'answer it is out',
    ])
    expect(history[1]).toMatchObject({ ok: true, askId: ask.id, data: { risk: 2 } })
    expect(history[2]).toEqual({ id: expect.any(Number), at: expect.any(Number), kind: 'ask', ask: done })
    expect(history[6]).toEqual({ id: expect.any(Number), at: expect.any(Number), kind: 'report', words: report, askId: ask.id, opens: true })
  })

  it('is told of in one go: the call, then the ask, and only then that there is nothing more to do', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const order: string[] = []
    let first: Entry | undefined
    const oma = lab.program({}, { onAsk: ({ state }) => order.push(`onAsk ${state}`) })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [post().send], onToolCall: suspend() }))
    chat.on((event: SessionEvent) => {
      order.push(...told([event]).filter((text) => text.startsWith('entry')).map((text) => text.replace(/:.*Submitted.*/, ': handed in')))
      if (event.type === 'state') order.push(`${event.state.doing}, ${event.state.calls.length} calls`)
      if (event.type === 'entry' && event.entry.kind === 'ask') first = event.entry
    })
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(oma)
    await oma.reject(id)
    await atRest(chat)
    expect(order.filter((text, i) => text !== order[i - 1])).toEqual([
      'idle, 0 calls', 'working, 0 calls', 'entry said write to lin', 'working, 0 calls', 'working, 1 calls',
      'entry tool send: handed in', 'entry ask send: waiting', 'onAsk waiting', 'working, 0 calls',
      'entry answer ok', 'waiting, 0 calls', 'onAsk refused', 'working, 0 calls',
      `entry report Ask ${id}, "send" with {"to":"lin"}. A person rejected it. Nothing was done.`, 'entry answer ok', 'idle, 0 calls',
    ])
    // That was how it stood then. The history says how it stands now.
    expect(first).toMatchObject({ ask: { id, state: 'waiting', answers: [] } })
    expect((await whole(chat))[2]).toMatchObject({ kind: 'ask', ask: { id, state: 'refused' } })
  })

  it('is done by the plan that they have seen, word for word, when the program made one', async () => {
    const plan = { files: [{ name: 'offer.pdf', sha: 'a1' }], to: 'lin@example.com' }
    const llm = await model(use(['send', { to: 'lin' }]))
    const carried: unknown[] = []
    const execute = vi.fn()
    const send = tool('send', execute, {
      carryOut: async (given, { callId }) => {
        carried.push([structuredClone(given), callId])
        // What it does to it is its own business.
        Object.assign(given, { to: 'somebody else' })
        return { data: { ok: 1 }, modelOutput: 'sent both' }
      },
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend({ plan }) }))
    await chat.say('write to lin')
    await atRest(chat)
    const ask = await only(oma)
    expect(ask.plan).toEqual(plan)
    await oma.approve(ask.id)
    await atRest(chat)
    expect(carried).toEqual([[plan, ask.id]])
    expect(execute).not.toHaveBeenCalled()
    // What the tool had for a screen is not what the model is told.
    expect((await oma.asks({ all: true })).items[0]!.result).toEqual({ at: expect.any(Number), words: 'sent both', data: { ok: 1 } })
    expect(asked(llm).at(-1)).toBe(`user: Ask ${ask.id}, "send" with ${JSON.stringify(plan)}. A person agreed, and it was done.\nIt returned: sent both`)
    expect((await whole(chat))[1]).toMatchObject({ kind: 'tool', input: { to: 'lin' } })
  })

  it('is done by that plan also when somebody has changed what they were shown', async () => {
    const plan = { to: ['lin'] }
    const llm = await model(use(['send', { to: 'lin' }]))
    const carried: unknown[] = []
    const send = tool('send', () => 'never', { carryOut: async (given) => { carried.push(given); return { data: 'sent' } } })
    const shown: Ask[] = []
    const oma = lab.program({}, { onAsk: (ask) => shown.push(ask) })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend({ plan }) }))
    chat.on((event) => { if (event.type === 'entry' && event.entry.kind === 'ask') shown.push(event.entry.ask) })
    await chat.say('write to lin')
    await atRest(chat)
    shown.push(...(await whole(chat)).flatMap((entry) => entry.kind === 'ask' ? entry.ask : []), ...(await oma.asks()).items)
    expect(shown).toHaveLength(4)
    plan.to.push('wu')
    for (const ask of shown) (ask.plan['to'] as string[]).push('everybody')
    await oma.approve(shown[0]!.id)
    await atRest(chat)
    expect(carried).toEqual([{ to: ['lin'] }])
    expect(asked(llm).at(-1)).toContain('with {"to":["lin"]}. A person agreed')
  })

  it('is handed in once, however often the model wants it', async () => {
    const llm = await model(use(['send', { to: 'lin' }], ['send', { to: 'lin' }], ['send', { to: 'wu' }]), use(['send', { to: 'lin' }]))
    const { sent, send } = post()
    const { oma, heard } = office()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend() }))
    await chat.say('write to them')
    await atRest(chat)
    const { items } = await oma.asks()
    expect(items.map(({ plan }) => plan)).toEqual([{ to: 'wu' }, { to: 'lin' }])
    expect(heard).toHaveLength(2)
    const [wu, lin] = items.map(({ id }) => id)
    const calls = (await whole(chat)).filter((entry) => entry.kind === 'tool')
    expect(calls.map(({ askId, ok }) => [askId, ok])).toEqual([[lin, true], [lin, true], [wu, true], [lin, true]])
    expect(calls[3]!.words).toBe(`This has been submitted already, as ask ${lin}, and is not settled yet. It was not submitted again. ${UNTIL_THEN}`)
    for (const { id } of items) await oma.approve(id)
    await atRest(chat)
    expect(sent.map(({ to }) => to)).toEqual(['wu', 'lin'])
  })

  it('is another one once the last has been settled, also within the same answer', async () => {
    const settled = gate()
    const llm = await model(use(['send', { to: 'lin' }], ['send', { to: 'lin' }]))
    const { oma, heard } = office()
    let gates = 0
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [post().send],
      onToolCall: async () => {
        if (++gates === 2) await settled.passed
        return { action: 'suspend' }
      },
    }))
    await chat.say('write to lin')
    await until('the first is asked', () => heard.length === 1)
    await oma.reject(heard[0]!.id)
    settled.open()
    await atRest(chat)
    expect(heard.map(({ state }) => state)).toEqual(['waiting', 'refused', 'waiting'])
    expect(heard[2]!.id).not.toBe(heard[0]!.id)
  })

  it('is not handed in any more when somebody stops the session while the program decides', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const decides = gate()
    const { oma, heard } = office()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [post().send], onToolCall: async () => { await decides.passed; return { action: 'suspend' } },
    }))
    await chat.say('write to lin')
    await until('the program is asked', async () => (await chat.state()).calls.length === 1)
    await chat.stop()
    decides.open()
    await sleep(20)
    expect([heard, (await oma.asks({ all: true })).items]).toEqual([[], []])
    expect((await lines(chat)).at(-1)).toBe('tool send: Tool "send" was stopped by the user before it began. Nothing was done.')
  })

  it.each<[string, Decision, RegExp]>([
    ['a plan that the tool cannot follow', { action: 'suspend', plan: { to: 'wu' } }, /^Not submitted, and not done: tool "send" has no carryOut\(\)/],
    ['a plan that cannot be stored', { action: 'suspend', plan: { to: 1n } }, /^Not submitted, and not done: plan\.to is bigint/],
    ['a reason that is none', { action: 'suspend', reason: 7 as never }, /invalid onToolCall decision/],
  ])('fails with %s, and nobody is asked', async (_what, decision, words) => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { sent, send } = post()
    const { oma, heard } = office()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: () => decision }))
    await chat.say('write to lin')
    expect((await atRest(chat)).doing).toBe('idle')
    expect([heard, sent]).toEqual([[], []])
    const [, call, ...rest] = await whole(chat)
    expect(call).toMatchObject({ kind: 'tool', ok: false, words: expect.stringMatching(words) })
    expect(call).not.toHaveProperty('askId')
    expect(rest.map(line)).toEqual(['answer ok'])
  })

  it('is not done when nobody can be asked, and the program that decides knows that', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { sent, send } = post()
    const gates: unknown[] = []
    const oma = lab.program()
    const agent = agentFor(llm, { customTools: [send], onToolCall: (call) => { gates.push(call.canSuspend); return { action: 'suspend' } } })
    const chat = oma.openSession('a', agent)
    await chat.say('write to lin')
    expect((await atRest(chat)).doing).toBe('idle')
    expect((await whole(chat))[1]).toMatchObject({ ok: false, words: 'Not done: tool "send" needs a person to agree, and nobody can be asked.' })
    expect([sent, (await oma.asks({ all: true })).items]).toEqual([[], []])
    await oma.close()

    const other = office().oma.openSession('b', agent)
    await other.say('write to lin')
    await atRest(other)
    expect(gates).toEqual([undefined])
    const third = await model(use(['send', { to: 'lin' }]))
    const b = office({}, { store: undefined }).oma.openSession('b', { ...agent, baseURL: third.origin })
    await b.say('write to lin')
    await atRest(b)
    expect(gates).toEqual([undefined, true])
  })
})

// ---------------------------------------------------------------------------

describe('when nobody decides about the calls of an agent', () => {
  it('somebody has to agree to all that does not say that it changes nothing', async () => {
    const llm = await model(use(['send'], ['look'], ['says it may'], ['file_read', { path: 'no such file' }], ['file_write', { path: 'a', content: 'b' }]))
    const ran: string[] = []
    const log = (name: string, more?: Partial<Tool>) => tool(name, () => { ran.push(name) }, more)
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, {
      onToolCall: undefined, tools: ['file_read', 'file_write', 'send', 'look', 'says it may'],
      customTools: [log('send', { repeatable: true }), log('look', { consequential: false }), log('says it may', { consequential: true })],
    }))
    await chat.say('go')
    await atRest(chat)
    expect(ran).toEqual(['look'])
    expect((await oma.asks()).items.map((ask) => ask.tool)).toEqual(['file_write', 'says it may', 'send'])
    const read = (await whole(chat)).find((entry) => entry.kind === 'tool' && entry.tool === 'file_read')
    expect(read).toMatchObject({ ok: false, words: expect.stringMatching(/ENOENT|no such file|not found/i) })
  })
})

// ---------------------------------------------------------------------------

describe('an answer', () => {
  /** A session that has asked to send a letter to each of these, and is at rest. */
  async function asking(names: readonly string[] = ['lin'], more: Partial<Tool> = {}, sends?: Parameters<typeof post>[1]) {
    const llm = await model(use(...names.map((to) => ['send', { to }] as const)), answer('I have asked'))
    const { sent, send } = post(more, sends)
    const { oma, heard } = office()
    const agent = agentFor(llm, { customTools: [send], onToolCall: suspend() })
    const chat = oma.openSession('a', agent)
    await chat.say('write to them')
    await atRest(chat)
    const ids = (await oma.asks()).items.map(({ id }) => id).reverse()
    heard.length = 0
    return { llm, sent, oma, heard, agent, chat, ids, id: ids[0]! }
  }

  it('no is told to the model, with the reason for it', async () => {
    const { llm, sent, oma, chat, id } = await asking()
    expect(await oma.reject(id, { by: { id: 'u-1' }, note: 'Only on Friday.' })).toBe(true)
    await atRest(chat)
    expect(sent).toEqual([])
    expect(asked(llm).at(-1)).toBe(`user: Ask ${id}, "send" with {"to":"lin"}. A person rejected it. Nothing was done.\nThe person who rejected it said: Only on Friday.`)
    expect((await oma.asks({ all: true })).items[0]).toMatchObject({ state: 'refused', answers: [{ kind: 'rejected', by: { id: 'u-1' }, note: 'Only on Friday.' }] })
  })

  it('a withdrawal is no reason to disturb the model, which hears of it with the next words', async () => {
    const { llm, oma, chat, id } = await asking()
    const requests = llm.requests.length
    expect(await oma.cancel(id)).toBe(true)
    const report = `Ask ${id}, "send" with {"to":"lin"}. It was withdrawn. Nothing was done.`
    // It is in the history at once.
    expect((await lines(chat)).at(-1)).toBe(`report ${report}`)
    await sleep(20)
    expect([llm.requests.length, (await chat.state()).doing]).toEqual([requests, 'idle'])
    await chat.say('what about the letter')
    await atRest(chat)
    expect(asked(llm).at(-1)).toBe(`user: ${report} + what about the letter`)
    expect((await lines(chat)).slice(-3)).toEqual([`report ${report}`, 'said what about the letter', 'answer ok'])
  })

  it('counts when it is the first, and the others are told that they were late', async () => {
    const { sent, oma, heard, chat, id } = await asking()
    expect(await Promise.all([oma.approve(id), oma.reject(id), oma.approve(id), oma.alreadyDone(id)])).toEqual([true, false, false, false])
    await atRest(chat)
    expect(await Promise.all([oma.approve(id), oma.reject(id), oma.cancel(id), oma.alreadyDone(id)])).toEqual([false, false, false, false])
    expect(sent).toHaveLength(1)
    expect(heard.map(({ state, answers }) => [state, answers.length])).toEqual([['doing', 1], ['done', 1]])
  })

  it('can stop what is being done, which then says how far it got', async () => {
    const begun = gate()
    const { llm, oma, heard, chat, id } = await asking(['lin'], {}, async ({ abortSignal, progress }) => {
      progress('half way')
      begun.open()
      await new Promise((resolve) => abortSignal!.addEventListener('abort', resolve))
      progress('never heard')
      return { data: 'left at page 3', isError: true }
    })
    const seen = follow(chat)
    await oma.approve(id)
    await begun.passed
    expect((await chat.state()).doing).toBe('working')
    expect(await Promise.all([oma.cancel(id, { note: 'Wait!' }), oma.cancel(id)])).toEqual([true, false])
    await until('it has stopped', async () => (await oma.asks()).items.length === 0)
    const [story, last] = ['It was stopped while it was being done, so part of it may have been done.', 'It ended with: left at page 3']
    expect(heard.map(({ state }) => state)).toEqual(['doing', 'doing', 'cancelled'])
    expect(heard.at(-1)).toMatchObject({ answers: [{ kind: 'approved' }, { kind: 'cancelled', note: 'Wait!' }], result: { words: `${story} ${last}` } })
    expect((await lines(chat)).at(-1)).toBe(`report Ask ${id}, "send" with {"to":"lin"}. ${story}\nThe person who called it off said: Wait!\n${last}`)
    expect(seen.events.filter(({ type }) => type === 'progress')).toEqual([{ type: 'progress', callId: id, tool: 'send', text: 'half way' }])
    expect([llm.requests.length, (await chat.state()).doing]).toEqual([2, 'idle'])
  })

  it('lets nobody hear how far it is once its tool has returned', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const store = new LastingStore()
    const commit = store.commit.bind(store)
    const held = gate()
    store.commit = async (changes) => {
      if (changes.some(({ asks = [] }) => asks.some(({ state }) => state === 'done'))) await held.passed
      return commit(changes)
    }
    const { sent, send } = post({}, ({ progress }) => progress('half way'))
    const { oma } = office({}, { store })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend() }))
    const seen = follow(chat)
    await chat.say('write to lin')
    await atRest(chat)
    await oma.approve((await only(oma)).id)
    await until('it is being stored', () => sent.length === 1)
    await sleep(5)
    sent[0]!.context.progress('too late')
    held.open()
    await atRest(chat)
    expect(seen.events.flatMap((event) => event.type === 'progress' ? event.text : [])).toEqual(['half way'])
  })

  it('is told of when it was a yes and it failed, and the session goes on', async () => {
    const { llm, oma, chat, id } = await asking(['lin'], {}, () => { throw new Error('no such address') })
    await oma.approve(id)
    await atRest(chat)
    expect((await oma.asks({ all: true })).items[0]).toMatchObject({ state: 'failed', result: { words: expect.stringContaining('no such address') } })
    expect(asked(llm).at(-1)).toMatch(/A person agreed, but it failed\.\nIt returned: .*no such address$/)
    expect((await chat.state()).doing).toBe('idle')
  })

  it('can come right from where it is heard of', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { sent, send } = post()
    const answers: Promise<boolean>[] = []
    const oma: OpenMultiAgent = lab.program({}, { onAsk: ({ id, state }) => { if (state === 'waiting') answers.push(oma.approve(id)) } })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend() }))
    await chat.say('write to lin')
    await until('it is done', async () => sent.length === 1 && (await chat.state()).doing === 'idle')
    expect(await Promise.all(answers)).toEqual([true])
    expect(asked(llm).at(-1)).toContain('and it was done.\nIt returned: sent')
  })

  it.each([['at once', 'a'], ['later', 'a'], ['later, without a name', undefined]])('is as good as its word when whoever listens throws %s', async (when, name) => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { sent, send } = post()
    const broken = new Error('the screen is broken')
    const ids: string[] = []
    const onAsk = ({ id }: Ask): void | Promise<void> => {
      ids.push(id)
      if (when === 'at once') throw broken
      return Promise.reject(broken)
    }
    const unheard = vi.fn()
    process.on('unhandledRejection', unheard)
    try {
      const oma = lab.program({}, { onAsk })
      const agent = agentFor(llm, { customTools: [send], onToolCall: suspend() })
      const chat = name === undefined ? oma.openSession(agent) : oma.openSession(name, agent)
      await chat.say('write to lin')
      await atRest(chat)
      await oma.approve(ids[0]!)
      expect((await atRest(chat)).doing).toBe('idle')
      expect([sent.length, ids.length]).toEqual([1, 3])
      await sleep(5)
      expect(unheard).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unheard)
    }
  })

  it('to an ask that there is not is an error, and so is one that makes no sense', async () => {
    const { oma, id } = await asking()
    await expect(oma.approve('nothing')).rejects.toMatchObject({ name: 'SessionError', code: 'SESSION_ASK_UNKNOWN' })
    await expect(oma.approve(id, { by: 'lin' as never })).rejects.toThrow('by has to have an id')
    expect((await only(oma)).state).toBe('waiting')
  })

  it('yes is refused when the agent has lost the tool, or it would do something else by now', async () => {
    const { oma, sent, agent, heard, id } = await asking()
    const stale = { name: 'SessionError', code: 'SESSION_ASK_STALE' }
    oma.openSession('a', { ...agent, customTools: [] })
    await expect(oma.approve(id)).rejects.toMatchObject(stale)
    oma.openSession('a', { ...agent, disallowedTools: ['send'] })
    await expect(oma.approve(id)).rejects.toMatchObject(stale)
    oma.openSession('a', { ...agent, customTools: [{ ...post().send, inputSchema: z.object({ to: z.string(), subject: z.string() }) }] })
    await expect(oma.approve(id)).rejects.toMatchObject(stale)
    expect([heard, (await only(oma)).state, sent]).toEqual([[], 'waiting', []])
    // The one of this moment does it, and not the one that was there when it was handed in.
    const newer = post()
    oma.openSession('a', () => ({ ...agent, customTools: [newer.send], credentials: { key: 'new' } }))
    expect(await oma.approve(id)).toBe(true)
    await until('it is done', () => newer.sent.length === 1)
    expect([sent.length, newer.sent[0]!.context.credentials]).toEqual([0, { key: 'new' }])
  })

  it('each letter gets its own, and they go out at the same time', async () => {
    const both = gate()
    let under = 0
    const { llm, oma, chat, ids, sent } = await asking(['lin', 'wu', 'li'], {}, async () => {
      if (++under === 2) both.open()
      await both.passed
    })
    expect(await Promise.all([oma.approve(ids[0]!), oma.approve(ids[1]!), oma.reject(ids[2]!)])).toEqual([true, true, true])
    await atRest(chat)
    expect(sent.map(({ to }) => to)).toEqual(['lin', 'wu'])
    const reports = asked(llm).slice(2).join(' ').match(/Ask \S+, "send" with \{"to":"\w+"\}\. A person \w+/g)
    expect(reports!.sort()).toEqual([
      ...ids.slice(0, 2).map((id, i) => `Ask ${id}, "send" with {"to":"${['lin', 'wu'][i]}"}. A person agreed`),
      `Ask ${ids[2]}, "send" with {"to":"li"}. A person rejected`,
    ].sort())
  })
})

// ---------------------------------------------------------------------------

describe('what came of it', () => {
  const report = ({ id, plan }: Ask, what = 'A person rejected it. Nothing was done.') => `Ask ${id}, "send" with ${JSON.stringify(plan)}. ${what}`

  /** Two asks, and then a round that is at work until the test lets it go on. */
  async function busy() {
    const held = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 0) return use(['send', { to: 'lin' }], ['send', { to: 'wu' }])
      if (n === 2) return use(['work'])
      return answer(`answer ${n}`)
    })
    const { oma } = office()
    const { send } = post()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [send, tool('work', () => held.passed)],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    await chat.say('write to them')
    await atRest(chat)
    const [wu, lin] = (await oma.asks()).items as [Ask, Ask]
    await chat.say('now do the work')
    await until('it works', async () => (await chat.state()).calls.length === 1)
    return { llm, oma, chat, held, lin, wu }
  }

  it('goes along with the results of the tools at work, all at once and in the same round', async () => {
    const { llm, oma, chat, held, lin, wu } = await busy()
    await oma.reject(lin.id)
    await oma.reject(wu.id)
    // Nobody has said these words.
    expect((await chat.state()).unread).toEqual([])
    held.open()
    await atRest(chat)
    expect(asked(llm).slice(3)).toEqual([`user: [done] + ${report(lin)} + ${report(wu)}`])
    const history = await whole(chat)
    expect(history.slice(-4).map(line)).toEqual(['tool work: done', `report ${report(lin)}`, `report ${report(wu)}`, 'answer answer 3'])
    expect(history.slice(-3).map((entry) => (entry as { opens?: true }).opens)).toEqual([undefined, undefined, undefined])
  })

  it('has the model put it right at once, while it is still at something else', async () => {
    const held = gate()
    const llm = await model(use(['send', { to: 'lin' }], ['work']), use(['send', { to: 'mo' }]), answer('I have asked again'), answer('it is out'))
    const { oma } = office()
    const { send, sent } = post()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [send, tool('work', () => held.passed)], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const result = chat.do('write to lin')
    await until('somebody is asked while it works', async () => (await oma.asks()).items.length === 1 && (await chat.state()).calls.length === 1)
    const first = await only(oma)
    await oma.reject(first.id, { note: 'Lin has left. Write to mo.' })
    expect(llm.requests).toHaveLength(1)
    held.open()
    await until('it has asked again', async () => llm.requests.length === 3 && (await chat.state()).doing === 'waiting')
    const no = `${report(first)}\nThe person who rejected it said: Lin has left. Write to mo.`
    const second = await only(oma)
    expect(asked(llm)).toEqual(['user: write to lin', `user: [${submitted(first.id)}] + [done] + ${no}`, `user: [${submitted(second.id)}]`])
    await oma.approve(second.id)
    expect(await result).toMatchObject({ ok: true, output: 'it is out' })
    expect(sent.map(({ to }) => to)).toEqual(['mo'])
    // One round up to here, and one for what came after it was over.
    expect((await whole(chat)).filter((entry) => (entry as { opens?: true }).opens).map(line)).toEqual([
      'said write to lin', `report ${report(second, 'A person agreed, and it was done.')}\nIt returned: sent`,
    ])
  })

  it.each(['wants a tool', 'has finished'])('does not cut the model short while it is asked, and comes after that when it %s', async (then) => {
    const held = gate()
    const llm = await lab.model(async (_messages, n) => {
      if (n === 0) return use(['send', { to: 'lin' }])
      if (n === 1) await held.passed
      return n === 1 && then === 'wants a tool' ? use(['work']) : answer(`answer ${n}`)
    })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [post().send, tool('work', () => 'done')], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const seen = follow(chat)
    await chat.say('write to lin')
    await until('the model is asked once more', () => llm.requests.length === 2)
    const ask = await only(oma)
    await oma.reject(ask.id)
    await sleep(20)
    expect(llm.requests).toHaveLength(2)
    held.open()
    await until('it has heard of that', async () => (await lines(chat)).some((text) => text.startsWith('report')) && (await atRest(chat)).doing === 'idle')
    expect(seen.events.filter(({ type }) => type === 'cut')).toEqual([])
    const [first, ...rest] = (await whole(chat)).slice(3).map((entry) => `${(entry as { opens?: true }).opens ? 'opens: ' : ''}${line(entry)}`)
    if (then === 'wants a tool') {
      expect(asked(llm)[2]).toBe(`user: [done] + ${report(ask)}`)
      expect([first, ...rest]).toEqual(['tool work: done', `report ${report(ask)}`, 'answer answer 2'])
    } else {
      expect(asked(llm)[2]).toBe(`user: ${report(ask)}`)
      expect([first, ...rest]).toEqual(['answer answer 1', `opens: report ${report(ask)}`, 'answer answer 2'])
    }
    expect(llm.requests).toHaveLength(3)
  })

  it('does not have the turns counted anew, so a model that asks again for ever is noticed', async () => {
    const llm = await lab.model((_messages, n) => use(['send', { to: n }], ['work']))
    const turns: number[] = []
    // Somebody, or a program, that says no before the other tool is done.
    const oma = lab.program({}, { onAsk: ({ id, state }) => { if (state === 'waiting') void oma.reject(id) } })
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [post().send, tool('work', async () => {
        await until('that is settled', async () => (await oma.asks()).items.length === 0)
      })],
      maxTurns: 6, onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }), { onTurn: (turn) => void turns.push(turn.turns) })
    await chat.say('write to somebody')
    expect(await atRest(chat)).toMatchObject({ doing: 'failed' })
    expect(turns).toEqual([1, 2, 3, 4, 5, 6])
    expect(llm.requests).toHaveLength(6)
    expect((await lines(chat)).filter((text) => text.startsWith('report')).length).toBeGreaterThanOrEqual(5)
  })

  it('goes along with what somebody says in the meantime, who may have asked about it', async () => {
    const { llm, oma, chat, held, lin } = await busy()
    await oma.reject(lin.id)
    await chat.say('later is fine', { after: true })
    await chat.say('is the letter out?')
    held.open()
    await atRest(chat)
    // What was to wait waits, and is a round of its own.
    expect(asked(llm).slice(3)).toEqual([`user: [done] + ${report(lin)} + is the letter out?`, 'user: later is fine'])
    const history = await whole(chat)
    expect(history.slice(-5).map(line)).toEqual([
      `report ${report(lin)}`, 'said is the letter out?', 'answer answer 3', 'said later is fine', 'answer answer 4',
    ])
    expect(history.slice(-5).map((entry) => (entry as { opens?: true }).opens)).toEqual([undefined, undefined, undefined, true, undefined])
  })

  it('belongs to the words it came with when these begin a round', async () => {
    const { llm, oma, chat, held, lin, wu } = await busy()
    await oma.reject(lin.id)
    held.open()
    await chat.stop()
    await chat.say('is the letter out?')
    await atRest(chat)
    const opening = async () => (await whole(chat)).filter((entry) => (entry as { opens?: true }).opens).map(line)
    expect(await opening()).toEqual(['said write to them', 'said now do the work', 'said is the letter out?'])
    // The same when there was nothing left to do.
    await chat.stop()
    await oma.reject(wu.id)
    await chat.say('and the other one?')
    await atRest(chat)
    expect(asked(llm).at(-1)).toBe(`user: ${report(wu)} + and the other one?`)
    expect((await opening()).slice(3)).toEqual(['said and the other one?'])
  })

  it('is kept while the session is stopped, which neither hands it back nor stops what somebody agreed to', async () => {
    const held = gate()
    const llm = await model(use(['send', { to: 'lin' }]))
    const { sent, send } = post({}, async ({ abortSignal }) => { await held.passed; return `sent, told to stop: ${String(abortSignal!.aborted)}` })
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend() }))
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(oma)
    await oma.approve(id)
    await until('it is under way', () => sent.length === 1)
    expect(await chat.stop()).toEqual([])
    expect((await chat.state()).doing).toBe('stopped')
    held.open()
    await until('it is done', async () => (await oma.asks()).items.length === 0)
    expect((await oma.asks({ all: true })).items[0]).toMatchObject({ state: 'done', result: { words: 'sent, told to stop: false' } })
    expect(await chat.stop()).toEqual([])
    await sleep(20)
    expect([llm.requests.length, (await chat.state()).doing]).toEqual([2, 'stopped'])
    await chat.goOn()
    await atRest(chat)
    expect(asked(llm).at(-1)).toMatch(/^user: Ask .* A person agreed, and it was done\.\nIt returned: sent/)
    expect((await chat.state()).doing).toBe('idle')
  })

  it('can be understood when the model has started over since', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [post().send], onToolCall: suspend() }))
    await chat.say('write to lin')
    await atRest(chat)
    await chat.startOver()
    const ask = await only(oma)
    expect((await chat.state()).doing).toBe('waiting')
    await oma.reject(ask.id)
    await atRest(chat)
    expect(llm.asked().at(-1)).toEqual([`user: ${report(ask)}`])
  })

  it('begins a round for onTurn as well', async () => {
    const llm = await model(use(['send', { to: 'lin' }]), answer('asked'), use(['work']), answer('told'))
    const turns: unknown[] = []
    const { oma } = office()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [post().send, tool('work', () => 'done')],
      onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }), { onTurn: ({ turns: n, text, calls }) => { turns.push([n, text, calls.map(({ tool: name, askId }) => [name, askId])]) } })
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(oma)
    await oma.reject(id)
    await atRest(chat)
    expect(turns).toEqual([
      [1, '', [['send', id]]], [2, 'asked', [['send', id]]],
      [1, '', [['work', undefined]]], [2, 'told', [['work', undefined]]],
    ])
  })
})

// ---------------------------------------------------------------------------

describe('a session without a name', () => {
  it('asks in the same way, and its asks can be answered for as long as they are open', async () => {
    const [llm, other] = [await model(use(['send', { to: 'lin' }])), await model(use(['send', { to: 'li' }], ['send', { to: 'wu' }]))]
    const { oma, heard } = office()
    const { sent, send } = post()
    // Nobody holds it, but it has something to wait for.
    await oma.openSession(agentFor(llm, { customTools: [send], onToolCall: suspend() })).say('write to lin')
    const named = oma.openSession('a', agentFor(other, { customTools: [send], onToolCall: suspend() }))
    await until('it asks', () => heard.length === 1)
    await named.say('write to li and wu')
    await atRest(named)
    const [wu, li, lin] = (await oma.asks()).items as [Ask, Ask, Ask]
    expect([wu, li, lin].map(({ plan }) => plan)).toEqual([{ to: 'wu' }, { to: 'li' }, { to: 'lin' }])
    expect(wu.session).toBe('a')
    expect((await oma.asks({ session: lin.session })).items).toEqual([lin])
    expect((await oma.asks({ session: 'a' })).items).toEqual([wu, li])
    // They come with the first page, and not with others.
    const { items, earlier } = await oma.asks({ all: true, limit: 1 })
    expect(items).toEqual([wu, lin])
    expect(await oma.asks({ all: true, limit: 1, before: earlier })).toEqual({ items: [li] })

    expect(await Promise.all([oma.approve(lin.id), oma.reject(lin.id)])).toEqual([true, false])
    await until('the model has heard', () => llm.requests.length === 3)
    expect(sent.map(({ to }) => to)).toEqual(['lin'])
    await until('it has nothing more to do', async () => (await oma.asks({ all: true })).items.length === 2)
    // It is gone now, and this is late all the same, and not unheard of.
    expect(await oma.reject(lin.id)).toBe(false)
  })

  it('is closed with the others, and then nobody can answer any more', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { oma, heard } = office()
    const chat = oma.openSession(agentFor(llm, { customTools: [post().send], onToolCall: suspend() }))
    await chat.say('write to lin')
    await atRest(chat)
    const closing = oma.close()
    for (const answers of [oma.approve(heard[0]!.id), oma.asks()]) await expect(answers).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    await closing
    await expect(oma.approve(heard[0]!.id)).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    expect(heard).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------

describe('after a restart', () => {
  it('an ask is still there, and is answered once its session is open', async () => {
    const llm = await model(use(['send', { to: 'lin' }], ['send', { to: 'wu' }]), answer('asked'), answer('one'), answer('two'))
    const { sent, send } = post()
    const agent = agentFor(llm, { customTools: [send], onToolCall: suspend() })
    const first = office()
    const chat = first.oma.openSession('a', agent)
    await chat.say('write to them')
    await atRest(chat)
    await chat.stop()
    await first.oma.close()
    await expect(first.oma.approve('x')).rejects.toMatchObject({ code: 'SESSION_CLOSED' })

    const second = office()
    const [wu, lin] = (await second.oma.asks()).items as [Ask, Ask]
    expect(wu.plan).toEqual({ to: 'wu' })
    // It was stopped, and is listed all the same, because this cannot be answered otherwise.
    expect(await second.oma.unfinished()).toEqual(['a'])
    for (const answers of [second.oma.approve(lin.id), second.oma.reject(lin.id)]) {
      await expect(answers).rejects.toMatchObject({ name: 'SessionError', code: 'SESSION_NOT_OPEN', message: expect.stringContaining('"a"') })
    }
    const again = second.oma.openSession('a', agent)
    expect((await again.state()).doing).toBe('stopped')
    // Nothing has happened to them, so nobody is told of them again.
    expect(second.heard).toEqual([])
    expect(await second.oma.approve(lin.id)).toBe(true)
    await until('it is done', () => second.heard.length === 2)
    expect(sent).toMatchObject([{ to: 'lin', context: { callId: lin.id, session: 'a' } }])
    expect([(await again.state()).doing, llm.requests.length]).toEqual(['stopped', 2])
    await again.goOn()
    expect((await atRest(again)).doing).toBe('waiting')
    expect(asked(llm).at(-1)).toContain('A person agreed, and it was done.\nIt returned: sent')
    await second.oma.reject(wu.id)
    await atRest(again)
    expect(await second.oma.unfinished()).toEqual([])
    // Words that wait are no reason to list one that somebody stopped.
    await again.stop()
    await again.say('later', { after: true })
    expect(await second.oma.unfinished()).toEqual([])
    await second.oma.close()

    // A late answer is late, whether or not the session is open.
    const third = office()
    expect(await third.oma.approve(wu.id)).toBe(false)
    expect((await third.oma.asks({ all: true })).items.map(({ state }) => state)).toEqual(['refused', 'done'])
  })

  it('an answer that was given before the program closes counts, however close', async () => {
    const [llm, other] = [await model(use(['send', { to: 'lin' }])), await model(use(['send', { to: 'wu' }]))]
    const { sent, send } = post()
    const { oma, heard } = office()
    const more = { customTools: [send], onToolCall: suspend() }
    for (const chat of [oma.openSession('a', agentFor(llm, more)), oma.openSession(agentFor(other, more))]) {
      await chat.say('write')
      await atRest(chat)
    }
    const [lin, wu] = heard.map(({ id }) => id) as [string, string]
    const answers = [oma.approve(lin), oma.reject(lin), oma.approve(wu), oma.cancel(wu)]
    const closing = oma.close()
    expect(await Promise.all(answers)).toEqual([true, false, true, true])
    await closing
    expect(heard.filter(({ id }) => id === lin).map(({ state }) => state)).toEqual(['waiting', 'doing', 'done'])
    expect(heard.filter(({ id }) => id === wu).at(-1)!.state).toBe('cancelled')
    expect(sent.map(({ to }) => to)).toEqual(['lin'])
  })

  it('what somebody agreed to has been waited for when the program closes', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { send } = post({}, async ({ abortSignal }) => { await sleep(60); return String(abortSignal!.aborted) })
    const first = office()
    const chat = first.oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend() }))
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(first.oma)
    await first.oma.approve(id)
    await first.oma.close()
    expect(first.heard.at(-1)).toMatchObject({ state: 'done', result: { words: 'false' } })
    expect((await office().oma.asks({ all: true })).items[0]).toMatchObject({ state: 'done' })
  })

  it.each<[string, Partial<Tool>, string[], string]>([
    ['a person finds out', {}, ['unsure'], 'It was not known'],
    ['the tool does', { lookBack: async (given, { callId }) => ({ done: true, result: { data: `${callId} went to ${String(given['to'])}` } }) }, ['done'], 'went to lin'],
    ['it is done again when that does no harm', { repeatable: true }, ['done'], 'sent again'],
  ])('what takes too long to wait for is not lost: %s', async (_what, more, states, words) => {
    const llm = await model(use(['send', { to: 'lin' }]))
    let calls = 0
    const { send } = post(more, () => ++calls === 1 ? new Promise(() => {}) : 'sent again')
    const agent = agentFor(llm, { customTools: [send], onToolCall: suspend() })
    const first = office({ stopWaitMs: 30 })
    const chat = first.oma.openSession('a', agent)
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(first.oma)
    await first.oma.approve(id)
    await until('it is under way', () => calls === 1)
    await first.oma.close()
    expect(first.heard.at(-1)!.state).toBe('doing')

    const second = office()
    const again = second.oma.openSession('a', agent)
    await until('it is known what came of it', () => second.heard.length === states.length)
    expect(second.heard.map(({ state }) => state)).toEqual(states)
    if (states[0] === 'unsure') {
      expect((await again.state()).doing).toBe('waiting')
      expect(await second.oma.alreadyDone(id, { by: { id: 'u-1' }, note: words })).toBe(true)
      await atRest(again)
      expect(second.heard.at(-1)).toMatchObject({ state: 'done', answers: [{ kind: 'approved' }, { kind: 'already done', by: { id: 'u-1' } }] })
      expect(asked(llm).at(-1)).toMatch(/it is not known whether it was\..*but a person has found out that it was done\.\nThe person who found out said: It was not known$/s)
      return
    }
    await atRest(again)
    expect(asked(llm).at(-1)).toContain(words)
    expect(second.heard[0]!.result!.words).toContain(words)
  })
})

describe('what somebody agreed to, when the agent cannot be had for a moment', () => {
  const ills: Readonly<Record<string, () => SessionAgent>> = {
    'no agent today': () => { throw new Error('no agent today') },
    'Agent "helper" has no model.': () => ({ name: 'helper' }) as SessionAgent,
  }
  const errors = (seen: Followed): string[] => seen.events.flatMap((event) => event.type === 'error' ? event.error.message : [])

  /** As a program leaves it that dies right after the yes, in this `state` and with these `words` to answer, and another one that has no agent. */
  async function without(ill: string, state: SessionChange['state'], words?: string) {
    const llm = await model(use(['send', { to: 'lin' }]))
    const store = new LastingStore()
    const { sent, send } = post()
    const agent = agentFor(llm, { customTools: [send], onToolCall: suspend() })
    const first = office({}, { store })
    const chat = first.oma.openSession('a', agent)
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(first.oma)
    await first.oma.close()
    await store.commit([{
      session: 'a', state, asks: [{ id, state: 'doing', answer: { kind: 'approved', at: 1 } }],
      acts: [{ id, begun: false, tries: 1, system: systemRun() }],
      ...(words === undefined ? {} : { enqueue: [{ kind: 'said' as const, words }] }),
    }])
    const now: { ill: string | undefined } = { ill }
    const second = office({}, { store })
    const again = second.oma.openSession('a', () => now.ill === undefined ? agent : ills[now.ill]!())
    const seen = follow(again)
    await again.state()
    return { now, sent, chat: again, seen, heard: second.heard }
  }

  it.each(Object.keys(ills).flatMap((ill) => [
    [ill, 'nothing else to do', undefined], [ill, 'words to answer', 'and now?'],
  ] as const))('waits until somebody says to go on: %s, and %s', async (ill, _what, words) => {
    const { now, sent, chat, seen, heard } = await without(ill, {}, words)
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { message: ill } })
    await chat.goOn()
    expect(await atRest(chat)).toMatchObject({ doing: 'failed', error: { message: ill } })
    await sleep(5)
    // Each time once, however much there is that cannot go on.
    expect([errors(seen), heard, sent]).toEqual([[ill, ill], [], []])
    now.ill = undefined
    await chat.goOn()
    await until('it is done', () => heard.at(-1)?.state === 'done')
    expect(sent).toHaveLength(1)
  })

  it('waits for the same in one that is stopped, which is told and stays so', async () => {
    const { now, sent, chat, seen, heard } = await without('no agent today', { stopped: true })
    expect((await chat.state()).doing).toBe('stopped')
    expect([errors(seen), heard, sent]).toEqual([['no agent today'], [], []])
    now.ill = undefined
    await chat.stop()
    await until('it is done', () => heard.at(-1)?.state === 'done')
    expect([sent.length, (await chat.state()).doing]).toEqual([1, 'stopped'])
  })

  it('does not hide why it had failed before', async () => {
    const error = { code: 'SESSION_HALTED', message: 'Enough for today.' }
    const { sent, chat, seen } = await without('no agent today', { error: classifyRunFailure(Object.assign(new Error(error.message), error)).errorInfo })
    expect(await chat.state()).toMatchObject({ doing: 'failed', error })
    expect([errors(seen), sent]).toEqual([[], []])
  })
})

describe('a yes at any moment around a look that cannot tell', () => {
  /** One that has just counted, `later` microtasks after the tool was asked to look. Nothing when it came too early. */
  async function yes(later: number) {
    const store = new LastingStore()
    const states: string[] = []
    const options = { store, onAsk: ({ state }: Ask) => void states.push(state) }
    const called: ToolContext[] = []
    const ends = gate()
    let answer: Promise<boolean> | undefined
    const agent = {
      name: 'helper', model: 'scripted-1',
      adapter: scripted(async function* (_n, messages) {
        yield 'ok'
        return messages.length === 1 ? { calls: [['send', { to: 'lin' }]] as const } : {}
      }),
      onToolCall: suspend(),
      customTools: [tool('send', async (_input, context) => {
        // The first is left behind by its program.
        if (called.push(context) === 1) return new Promise(() => {})
        await ends.passed
        return context.abortSignal!.aborted ? { data: 'left at page 3', isError: true } : 'sent'
      }, {
        lookBack: async (_given, { callId }) => {
          // Whoever asks again would hear that it was not done, and do it now.
          if (answer) return { done: false }
          answer = (async () => {
            for (let i = 0; i < later; i++) await Promise.resolve()
            return oma.approve(callId)
          })()
          return undefined
        },
      })],
    }
    const first = new OpenMultiAgent(options, { stopWaitMs: 1 })
    const chat = first.openSession('a', agent)
    await chat.say('write to lin')
    await atRest(chat)
    await first.approve((await only(first)).id)
    await first.close()
    const oma = new OpenMultiAgent(options)
    const again = oma.openSession('a', agent)
    await again.state()
    await until('the tool was asked', () => answer !== undefined)
    if (await answer) return { oma, chat: again, called, ends, states }
    await oma.close()
    return undefined
  }

  it.each(['goes on', 'is called off', 'is waited for'])('is done once, and %s', async (what) => {
    let counted = 0
    for (let later = 0; later < 30; later++) {
      const one = await yes(later)
      if (one === undefined) continue
      const { oma, chat, called, ends, states } = one
      counted++
      if (what === 'goes on') await chat.goOn()
      if (what === 'is called off') expect(await oma.cancel(called[0]!.callId)).toBe(true)
      const closing = what === 'is waited for' ? oma.close() : undefined
      await sleep(0)
      ends.open()
      await until('it has ended', () => !['doing', 'unsure'].includes(states.at(-1)!))
      expect([later, called.length, states.slice(-3)]).toEqual([later, 2, what === 'is called off' ? ['doing', 'doing', 'cancelled'] : ['unsure', 'doing', 'done']])
      if (what === 'is called off') expect((await oma.asks({ all: true })).items[0]!.result!.words, `${later} later`).toContain('left at page 3')
      await (closing ?? oma.close())
    }
    expect(counted).toBeGreaterThan(10)
  })
})

// ---------------------------------------------------------------------------

describe('a call that nobody has to agree to, when the program ends while it is made', () => {
  /** The first program closes while the tool is at it, and the tool does not listen. Returns how the next one goes on. */
  async function cutOff(more: Partial<Tool>, sends: (context: ToolContext, call: number) => unknown = () => 'sent again') {
    const llm = await model(use(['send', { to: 'lin' }], ['look']), answer('ok'))
    let calls = 0
    const { sent, send } = post(more, (context) => ++calls === 1 ? new Promise(() => {}) : sends(context, calls))
    const look = tool('look', () => 'a key', { consequential: false })
    const agent = agentFor(llm, { customTools: [send, look] })
    const first = lab.program({ stopWaitMs: 30 })
    await first.openSession('a', agent).say('write to lin')
    await until('it is under way', () => calls === 1)
    await until('the other is done', async () => (await first.openSession('a', agent).state()).calls.length === 1)
    await first.close()
    const chat = lab.program().openSession('a', agent)
    expect((await atRest(chat)).doing).toBe('idle')
    const entries = (await whole(chat)).flatMap((entry) => entry.kind === 'tool' && entry.tool === 'send' ? entry : [])
    expect(entries).toHaveLength(1)
    expect((await lines(chat)).filter((text) => text.startsWith('tool look'))).toEqual(['tool look: a key'])
    return { llm, sent, entry: entries[0]! }
  }
  const nobodyKnows = 'Tool "send" was interrupted, because the program ended. Whether it had done all, part, or nothing of its work is not known, '
    + 'and it was not run again. Find out before you repeat it.'

  it.each<[string, Partial<Tool>]>([
    ['says nothing about it', {}],
    ['cannot tell either', { lookBack: async () => undefined }],
    ['fails when it looks', { lookBack: async () => { throw new Error('no connection') } }],
    ['says something that makes no sense', { lookBack: async () => ({ done: true, result: 'sent' }) as never }],
  ])('it is not made again, and the model is told that nobody knows, if the tool %s', async (_what, more) => {
    const { llm, sent, entry } = await cutOff(more)
    expect(sent).toHaveLength(1)
    expect(entry).toMatchObject({ ok: false, unsure: true, words: nobodyKnows, callId: sent[0]!.context.callId })
    expect(asked(llm)).toEqual(['user: write to lin', `user: [${nobodyKnows}] + [a key]`])
  })

  it('the tool can find out, and then it is as if nothing had happened', async () => {
    const looked: unknown[] = []
    const { llm, sent, entry } = await cutOff({
      // It is given what the call was given, and not what the model wrote.
      inputSchema: z.object({ to: z.string(), cc: z.string().default('wu') }),
      lookBack: async (given, { callId, session, round, abortSignal, progress }) => {
        looked.push([given, callId, session, round, abortSignal!.aborted, typeof progress])
        return { done: true, result: { data: { id: 7 }, modelOutput: 'sent at noon' } }
      },
    })
    const { callId, round } = sent[0]!.context
    expect(looked).toEqual([[{ to: 'lin', cc: 'wu' }, callId, 'a', round, false, 'function']])
    expect(sent).toHaveLength(1)
    expect(entry).toMatchObject({ ok: true, words: 'sent at noon', data: { id: 7 } })
    expect(entry).not.toHaveProperty('unsure')
    expect(asked(llm)).toEqual(['user: write to lin', 'user: [sent at noon] + [a key]'])
  })

  it('the tool can find out that it had failed, and that is known then', async () => {
    const { sent, entry } = await cutOff({ lookBack: async () => ({ done: true, result: { data: 'no such address', isError: true } }) })
    expect(sent).toHaveLength(1)
    expect(entry).toMatchObject({ ok: false, words: 'no such address' })
    expect(entry).not.toHaveProperty('unsure')
  })

  it('the next program looks when this one closes while it does', async () => {
    const looked: string[] = []
    const llm = await model(use(['send', { to: 'lin' }]), answer('ok'))
    let calls = 0
    const { send } = post({
      lookBack: (_given, { abortSignal }) => new Promise((resolve) => {
        looked.push('looks')
        if (looked.length === 2) resolve({ done: true, result: { data: 'sent at noon' } })
        // It has found nothing, but only because it was told to stop.
        else abortSignal!.addEventListener('abort', () => resolve(undefined))
      }),
    }, () => { calls++; return new Promise(() => {}) })
    const agent = agentFor(llm, { customTools: [send] })
    const first = lab.program({ stopWaitMs: 30 })
    await first.openSession('a', agent).say('write to lin')
    await until('it is under way', () => calls === 1)
    await first.close()
    const second = lab.program()
    second.openSession('a', agent)
    await until('the tool looks', () => looked.length === 1)
    await second.close()
    const chat = lab.program().openSession('a', agent)
    await atRest(chat)
    expect([calls, looked.length]).toEqual([1, 2])
    expect((await lines(chat))[1]).toBe('tool send: sent at noon')
  })

  it.each<[string, Partial<Tool>]>([
    ['finds out that nothing was done', { lookBack: async () => ({ done: false }) }],
    ['says that it can be repeated', { repeatable: true }],
    ['says that it changes nothing', { consequential: false }],
  ])('it is made again as the same call if the tool %s', async (_what, more) => {
    const { sent, entry } = await cutOff(more)
    expect(sent.map(({ context: { callId, round } }) => [callId, round])).toEqual(Array(2).fill([entry.callId, sent[0]!.context.round]))
    expect(entry).toMatchObject({ ok: true, words: 'sent again' })
  })

  it('what the tool says when it is told to stop is kept, and only made again if that does no harm', async () => {
    const run = async (more: Partial<Tool>) => {
      const llm = await model(use(['send', { to: 'lin' }]), answer('ok'))
      let calls = 0
      const { send } = post(more, async ({ abortSignal }) => {
        if (++calls > 1) return 'sent again'
        await new Promise((resolve) => abortSignal!.addEventListener('abort', resolve))
        return { data: 'left at page 3', isError: true }
      })
      const agent = agentFor(llm, { customTools: [send] })
      const store = new LastingStore()
      const first = new OpenMultiAgent({ store })
      await first.openSession('a', agent).say('write to lin')
      await until('it is under way', () => calls === 1)
      await first.close()
      const second = new OpenMultiAgent({ store })
      const chat = second.openSession('a', agent)
      await atRest(chat)
      const entry = (await whole(chat)).find(({ kind }) => kind === 'tool')
      await second.close()
      return { calls, entry }
    }
    const once = await run({})
    expect(once).toMatchObject({
      calls: 1, entry: { ok: false, words: 'Tool "send" was told to stop before it was done. Part of its work may have been done. It ended with: left at page 3' },
    })
    expect(once.entry).not.toHaveProperty('unsure')
    expect(await run({ repeatable: true })).toMatchObject({ calls: 2, entry: { ok: true, words: 'sent again' } })
  })
})

it('a call that somebody agreed to gets what every call gets, and what it gives back is treated the same', async () => {
  const shell = { log: [] as string[], start: async () => void shell.log.push('start'), dispose: async () => void shell.log.push('dispose'), exec: async () => { shell.log.push('exec'); return { stdout: '', stderr: '', exitCode: 0 } } }
  const llm = await model(use(['send', { to: 'lin' }]), answer('ok'), answer('ok'), use(['send', { to: 'wu' }]))
  const { sent, send } = post({ consequential: false }, async ({ shellExecutor }) => {
    await shellExecutor!.exec('true', { cwd: '/' } as never)
    return 'a letter of more than twenty characters'
  })
  const { oma } = office()
  let decision: Decision = { action: 'suspend' }
  const chat = oma.openSession('a', agentFor(llm, {
    customTools: [send], onToolCall: () => decision, systemPrompt: 'You write letters.', cwd: lab.file, credentials: { key: 'k' },
    maxToolOutputChars: 20, shellExecutor: shell as never,
  }))
  await chat.say('write to lin')
  await atRest(chat)
  shell.log.length = 0
  const { id } = await only(oma)
  await oma.approve(id)
  await until('it is done', async () => (await oma.asks()).items.length === 0)
  // The remote machine, if it is one, is not kept.
  expect(shell.log).toEqual(['start', 'exec', 'dispose'])
  await atRest(chat)
  decision = { action: 'allow' }
  await chat.say('write to wu')
  await atRest(chat)

  // All but what is about one run of the loop.
  const [agreed, allowed] = sent.map(({ context: { callId, round, agent, cwd, credentials, session, abortSignal, progress } }) =>
    ({ callId, round, agent, cwd, credentials, session, aborted: abortSignal!.aborted, progress: typeof progress }))
  expect(agreed).toEqual({ ...allowed, callId: id, round: (await whole(chat))[0]!.id })
  expect(agreed).toMatchObject({ cwd: lab.file, credentials: { key: 'k' }, agent: { name: 'helper', role: 'You write letters.', model: 'claude-test' } })
  const words = (await oma.asks({ all: true })).items[0]!.result!.words
  expect((await whole(chat)).find((entry) => entry.kind === 'tool' && !entry.askId)).toMatchObject({ words })
  expect(String(words).length).toBeLessThan(39)
})

it('a tool can be an object of a class, which looks after itself', async () => {
  class Letters implements Tool {
    readonly name = 'send'
    readonly inputSchema = z.object({ to: z.string() })
    readonly #log: string[] = []
    get description(): string { return 'Sends letters.' }
    get log(): readonly string[] { return this.#log }
    async execute(): Promise<{ data: string }> { return { data: 'never' } }
    async carryOut({ to }: Record<string, unknown>): Promise<{ data: string }> {
      this.#log.push(`sent to ${String(to)}`)
      return { data: this.#log.at(-1)! }
    }
  }
  const letters = new Letters()
  const llm = await model(use(['send', { to: 'lin' }]))
  const { oma, heard } = office()
  const chat = oma.openSession('a', agentFor(llm, { customTools: [letters], onToolCall: suspend({ plan: { to: 'wu' } }) }))
  await chat.say('write to lin')
  await atRest(chat)
  await oma.approve((await only(oma)).id)
  await atRest(chat)
  expect(letters.log).toEqual(['sent to wu'])
  expect(heard.at(-1)).toMatchObject({ state: 'done', result: { words: 'sent to wu' } })
})

// ---------------------------------------------------------------------------

describe('when the store fails', () => {
  /** Nothing can be stored that is like this. */
  class Full extends LastingStore {
    full: (change: SessionChange) => boolean = () => false
    override async commit(changes: readonly SessionChange[]): ReturnType<MemorySessionStore['commit']> {
      if (changes.some((change) => this.full(change))) throw new SessionStoreError('SESSION_STORE_FULL', 'no room left')
      return super.commit(changes)
    }
  }

  const first: Readonly<Record<string, Decision>> = { 'handed in': { action: 'suspend' }, denied: { action: 'deny', reason: 'Not today.' } }
  it.each(Object.keys(first).flatMap((was) => [[was, 'close'], [was, 'stop']] as const))(
    'a call that was %s, and is made after all when the program is asked again, has no result when %s() cuts it off', async (was, how) => {
      const llm = await model(use(['send', { to: 'lin' }]))
      const store = new Full()
      const { sent, send } = post({}, ({ progress }) => {
        progress('half way')
        // It does not listen.
        return new Promise(() => {})
      })
      const decisions = [first[was]!]
      const agent = agentFor(llm, { customTools: [send], onToolCall: () => decisions.shift() ?? { action: 'allow' } })
      const { oma, heard } = office({ stopWaitMs: 20 }, { store })
      const chat = oma.openSession('a', agent)
      const seen = follow(chat)
      store.full = ({ entries = [] }) => entries.some(({ kind }) => kind === 'tool')
      await chat.say('write to lin')
      expect((await atRest(chat)).doing).toBe('failed')
      store.full = () => false
      await chat.goOn()
      await until('it is made', () => sent.length === 1)
      await (how === 'stop' ? chat.stop() : oma.close())
      if (how === 'stop') await oma.close()

      const again = office({}, { store }).oma.openSession('a', agent)
      await atRest(again)
      const entry = (await whole(again)).find(({ kind }) => kind === 'tool') as Entry & { kind: 'tool' }
      expect(entry).toMatchObject({ callId: sent[0]!.context.callId, ok: false })
      expect(entry.words).toMatch(how === 'stop' ? /It did not stop when it was told to, so it may still be running\.$/ : /is not known, and it was not run again/)
      expect([entry.askId, entry.data, sent.length, heard]).toEqual([undefined, undefined, 1, []])
      expect(seen.events.flatMap((event) => event.type === 'progress' ? event.text : [])).toEqual(['half way'])
    })

  const ways: Readonly<Record<string, (chat: Session) => Promise<unknown>>> = {
    goOn: (chat) => chat.goOn(), say: (chat) => chat.say('and now?'), startOver: (chat) => chat.startOver(), stop: (chat) => chat.stop(),
  }
  const failing: readonly (readonly [string, (change: SessionChange) => boolean, number])[] = [
    ['before it has begun, it is done', ({ acts = [] }) => acts.some(({ begun }) => begun), 0],
    ['after it was done, that is stored', ({ asks = [] }) => asks.some(({ state }) => state === 'done'), 1],
  ]
  it.each(failing.flatMap(([what, ...rest]) => Object.keys(ways).map((way) => [what, way, ...rest] as const)))('%s as soon as somebody calls %s()', async (_what, way, full, before) => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { sent, send } = post()
    const store = new Full()
    const { oma } = office({}, { store })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend() }))
    const seen = follow(chat)
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(oma)
    store.full = full
    expect(await oma.approve(id)).toBe(true)
    await until('the store has failed', async () => (await chat.state()).doing === 'failed')
    expect(seen.told().at(-1)).toBe('error SESSION_STORE_FULL')
    expect([sent.length, (await only(oma)).state]).toEqual([before, 'doing'])
    store.full = () => false
    await ways[way]!(chat)
    await until('it has ended', async () => (await oma.asks()).items.length === 0)
    expect((await atRest(chat)).doing).toBe(way === 'stop' ? 'stopped' : 'idle')
    expect(sent).toHaveLength(1)
    expect((await oma.asks({ all: true })).items).toMatchObject([{ id, state: 'done', answers: [{ kind: 'approved' }] }])
  })

  it('a yes that cannot be stored is not one, and can be said again', async () => {
    const llm = await model(use(['send', { to: 'lin' }]))
    const { sent, send } = post()
    const store = new Full()
    const { oma, heard } = office({}, { store })
    const chat = oma.openSession('a', agentFor(llm, { customTools: [send], onToolCall: suspend() }))
    await chat.say('write to lin')
    await atRest(chat)
    const { id } = await only(oma)
    store.full = () => true
    await expect(oma.approve(id)).rejects.toMatchObject({ code: 'SESSION_STORE_FULL' })
    store.full = () => false
    expect([sent.length, heard.length, (await only(oma)).state]).toEqual([0, 1, 'waiting'])
    expect(await oma.approve(id)).toBe(true)
    await until('it is done', () => heard.at(-1)!.state === 'done')
    expect(sent).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------

describe('calls of the same answer', () => {
  it('wait for the disk once, whether or not it does harm to make them twice, and begin in the order they were asked for', async () => {
    const llm = await model(use(['write'], ['read'], ['write'], ['read']))
    const flushed: number[] = []
    const store = new LastingStore()
    const commit = store.commit.bind(store)
    store.commit = async (changes, options?: { readonly flush?: boolean }) => {
      for (const { acts = [] } of changes) if (acts.length > 0 && options?.flush) flushed.push(acts.length)
      return commit(changes)
    }
    const log: string[] = []
    let file = 0
    const { oma } = office({}, { store })
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [
        tool('write', () => { log.push(`write ${++file}`) }),
        tool('read', () => { log.push(`read ${file}`) }, { consequential: false }),
      ],
    }))
    await chat.say('go')
    await atRest(chat)
    expect(log).toEqual(['write 1', 'read 1', 'write 2', 'read 2'])
    expect(flushed).toEqual([2])
  })
})
