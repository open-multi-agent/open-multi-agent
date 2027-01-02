/**
 * What people have to agree to in a list of steps. Unlike in a conversation, the
 * step waits where it is, and the steps that need nothing of it go on.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import type { OpenMultiAgent, OpenMultiAgentOptions } from '../src/session/open-multi-agent.js'
import type { StoredSession } from '../src/session/store.js'
import type { Ask, Decision, Session, Step, StepStands, Team, Tool } from '../src/session/types.js'
import { agentFor, answer, follow, shape, tool, until, use, type Answer, type Model, type WireMessage } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, Screen, whole } from './helpers/session-screen.js'
import { about, step, type About } from './helpers/session-steps-kit.js'

const lab = useLab()

/** Each step sends one letter, and then says what it was told of that. */
const letters = ({ step, used }: About, messages: readonly WireMessage[]): Answer =>
  used === 0 ? use(['send', { to: step }]) : answer(`${step}: ${told(messages)}`)
const told = (messages: readonly WireMessage[]): string => /\[([^]*)\]$/.exec(shape(messages).at(-1)!)?.[1] ?? 'nothing'
const model = (script: (about: About, messages: readonly WireMessage[]) => Answer | Promise<Answer> = letters): Promise<Model> =>
  lab.model((messages) => script(about(messages), messages))

/** A program in which somebody hears of every ask. */
function office(options?: OpenMultiAgentOptions) {
  const heard: Ask[] = []
  return { heard, oma: lab.program({}, { onAsk: (ask) => heard.push(ask), ...options }) }
}

const suspend = (more: Omit<Decision & { action: 'suspend' }, 'action'> = {}) => (): Decision => ({ action: 'suspend', ...more })
const stands = (steps: readonly StepStands[] = []): string => steps.map(({ id, state }) => `${id} ${state}`).join(', ')
const now = async (session: Session): Promise<string> => stands((await session.state()).steps)
const open = async (oma: OpenMultiAgent): Promise<readonly Ask[]> => [...(await oma.asks()).items].sort((a, b) => String(a.step).localeCompare(String(b.step)))
const asking = async (oma: OpenMultiAgent, count: number): Promise<readonly Ask[]> => {
  await until(`${count} are asked`, async () => (await open(oma)).length === count)
  return open(oma)
}

/** Sends letters, and keeps to whom and for which step. */
function post(more: Partial<Tool> = {}, sends: () => unknown = () => 'sent') {
  const sent: { readonly to: unknown; readonly step: string | undefined; readonly callId: string }[] = []
  const send = tool('send', async ({ to }, { step: of, callId }) => {
    sent.push({ to, step: of, callId })
    return sends()
  }, more)
  return { sent, send }
}

/** Lets a program read everything but how far the steps had got, once it `forgets`, as if that were of another engine. */
class Forgetful extends MemorySessionStore {
  forgets = false
  override async load(session: string): Promise<StoredSession | undefined> {
    const stored = await super.load(session)
    if (!this.forgets || !stored?.list) return stored
    return {
      ...stored,
      list: { ...stored.list, steps: stored.list.steps.map(({ step: { progress: _progress, ...one }, ...record }) => ({ ...record, step: one })) },
    }
  }
  override async close(): Promise<void> {}
}

const teamOf = (llm: Model, send: Tool, more: Parameters<typeof agentFor>[1] = {}): Team =>
  ({ agents: [agentFor(llm, { name: 'p', customTools: [send], onToolCall: suspend(), ...more })] })

// ---------------------------------------------------------------------------

describe('a call in a step that somebody has to agree to', () => {
  const LIST: readonly Step[] = [step('A'), step('B', { dependsOn: ['A'] }), step('C', { assignee: 'q' })]

  it('is waited for where it is, while other steps go on, and is done once as it was agreed to', async () => {
    const llm = await model()
    const { send, sent } = post()
    const { oma, heard } = office()
    const team: Team = { agents: [...teamOf(llm, send, { onToolCall: suspend({ reason: 'It goes to a customer.', data: { risk: 2 } }) }).agents, agentFor(llm, { name: 'q', customTools: [post().send] })] }
    const release = oma.openSession('release', team)
    const seen = follow(release)
    const result = release.do(LIST)
    const [a] = await asking(oma, 1)
    expect(a).toEqual({
      id: expect.any(String), session: 'release', step: 'A', tool: 'send', plan: { to: 'A' }, reason: 'It goes to a customer.', data: { risk: 2 },
      at: expect.any(Number), state: 'waiting', answers: [],
    })
    await until('C is done', async () => (await now(release)).includes('C done'))
    expect([await now(release), (await release.state()).doing]).toEqual(['A asking, B waiting, C done', 'waiting'])
    expect(sent).toEqual([])

    expect(await oma.approve(a!.id, { by: { id: 'u-1' } })).toBe(true)
    await until('B is asked about', async () => (await open(oma))[0]?.step === 'B')
    const [b] = await open(oma)
    await oma.approve(b!.id, { note: 'Go ahead.' })
    expect(await result).toMatchObject({ ok: true, output: 'B: The person who agreed said: Go ahead.\nIt returned: sent\n\nC: sent' })
    expect(sent).toEqual([{ to: 'A', step: 'A', callId: a!.id }, { to: 'B', step: 'B', callId: b!.id }])
    expect(seen.did()).toEqual(['idle', 'working', 'waiting', 'working', 'waiting', 'working', 'idle'])
    expect(heard.map(({ step: of, state }) => `${of} ${state}`)).toEqual(['A waiting', 'A doing', 'A done', 'B waiting', 'B doing', 'B done'])

    // What came of it is the result of the call, and is told nowhere else.
    const history = await whole(release)
    expect(history.filter(({ step: of }) => of === 'A').map(line)).toEqual(['ask send: done', 'tool send: sent', 'answer A: sent'])
    expect(history.find((entry) => entry.kind === 'tool' && entry.step === 'A')).toMatchObject({ callId: a!.id, askId: a!.id, ok: true, data: { risk: 2 } })
    expect(history.some(({ kind }) => kind === 'report')).toBe(false)
  })

  it.each<readonly [string, (oma: OpenMultiAgent, id: string) => Promise<boolean>, string]>([
    ['rejects it', (oma, id) => oma.reject(id, { note: 'Too early.' }), 'A person rejected it. Nothing was done.\nThe person who rejected it said: Too early.'],
    ['withdraws it', (oma, id) => oma.cancel(id), 'It was withdrawn. Nothing was done.'],
  ])('goes on without it when somebody %s', async (_how, settle, words) => {
    const llm = await model()
    const { send, sent } = post()
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send))
    const result = release.do([step('A')])
    const [ask] = await asking(oma, 1)
    await settle(oma, ask!.id)
    expect(await result).toMatchObject({ ok: true, output: `A: ${words}` })
    expect(sent).toEqual([])
    expect((await whole(release)).find((entry) => entry.kind === 'tool')).toMatchObject({ ok: false, askId: ask!.id })
  })

  it('is not decided about once more after a restart, while it waits for somebody', async () => {
    const llm = await model()
    const { send, sent } = post()
    const first = office()
    first.oma.openSession('release', teamOf(llm, send)).do([step('A')], { id: 'one' }).catch(() => {})
    const [ask] = await asking(first.oma, 1)
    await first.oma.close()
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send, { onToolCall: () => ({ action: 'deny' }) }))
    const result = release.do([step('A')], { id: 'one' })
    await until('the step waits again', async () => (await release.state()).doing === 'waiting')
    await sleep(20)
    await oma.approve(ask!.id)
    expect(await result).toMatchObject({ ok: true, output: 'A: sent' })
    expect(sent).toHaveLength(1)
  })

  it('is told of the error when it was agreed to and failed, or was stopped', async () => {
    const llm = await model()
    const { oma } = office()
    const failing = oma.openSession('failing', teamOf(llm, post({}, () => { throw new Error('no such address') }).send))
    const failed = failing.do([step('A')])
    await oma.approve((await asking(oma, 1))[0]!.id)
    expect(await failed).toMatchObject({ ok: true, output: 'A: Tool "send" threw an error: no such address' })

    const { passed, open: opened } = gate()
    const slow = tool('send', async (_input, { abortSignal }) => {
      opened()
      await until('it is told to stop', () => abortSignal!.aborted)
      throw new Error('half of it')
    })
    const stopping = oma.openSession('stopping', teamOf(llm, slow))
    const result = stopping.do([step('B')])
    const [ask] = await asking(oma, 1)
    await oma.approve(ask!.id)
    await passed
    expect([await now(stopping), (await stopping.state()).doing]).toEqual(['B working', 'working'])
    await oma.cancel(ask!.id)
    expect((await result).output).toMatch(/^B: It was stopped while it was being done, so part of it may have been done\.[^]*half of it/)
  })

  it('is done by the plan that somebody has seen', async () => {
    const llm = await model()
    const carried: unknown[] = []
    const send = tool('send', () => 'never', { carryOut: async (plan, { step: of }) => { carried.push([plan, of]); return { data: 'as agreed' } } })
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send, { onToolCall: suspend({ plan: { frozen: true } }) }))
    const result = release.do([step('A')])
    const [ask] = await asking(oma, 1)
    expect(ask!.plan).toEqual({ frozen: true })
    await oma.approve(ask!.id)
    expect(await result).toMatchObject({ output: 'A: as agreed' })
    expect(carried).toEqual([[{ frozen: true }, 'A']])
  })

  it('is not done when nobody can be asked, and the model is told', async () => {
    const llm = await model()
    const { send, sent } = post()
    const release = lab.program().openSession('release', teamOf(llm, send, { onToolCall: undefined }))
    expect(await release.do([step('A')])).toMatchObject({ ok: true, output: 'A: Not done: tool "send" needs a person to agree, and nobody can be asked.' })
    expect(sent).toEqual([])
    expect((await whole(release)).find((entry) => entry.kind === 'tool')).not.toHaveProperty('askId')
  })

  it('is asked about once when two steps want the very same, and both are told what came of it', async () => {
    const llm = await model((of, messages) => of.used === 0 ? use(['send', { to: 'lin' }]) : letters(of, messages))
    const { send, sent } = post()
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send))
    const result = release.do([step('A'), step('B')])
    await until('both wait', async () => await now(release) === 'A asking, B asking')
    const [ask] = await asking(oma, 1)
    await oma.approve(ask!.id)
    const { output } = await result
    expect(sent).toHaveLength(1)
    expect(output).toContain('sent')
    expect(output).toContain(`The very same thing had been submitted already, as ask ${ask!.id}, and was not submitted again. This came of it:\nsent`)
    expect((await whole(release)).flatMap((entry) => entry.kind === 'tool' ? entry.askId : [])).toEqual([ask!.id, ask!.id])
  })

  it('is known by its ask as long as it waits, and that can be the one of another step', async () => {
    const llm = await model((of, messages) => of.used === 0 ? use(['send', { to: 'lin' }]) : letters(of, messages))
    const { send } = post()
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send))
    const window = await Screen.open(release)
    const result = release.do([step('A'), step('B')])
    await until('both wait', async () => await now(release) === 'A asking, B asking')
    const [ask] = await asking(oma, 1)
    const state = await release.state()
    expect(state.calls.map(({ askId }) => askId)).toEqual([ask!.id, ask!.id])
    expect(state.calls.find(({ step: of }) => of === ask!.step)!.callId).toBe(ask!.id)
    expect(new Set(state.calls.map(({ callId }) => callId)).size).toBe(2)
    expect(window.missed(state)).toEqual([])
    await oma.approve(ask!.id)
    await result
    expect(window.disagreed).toEqual([])
  })

  it('can still be answered while the list is stopped, and the step finds that when it goes on', async () => {
    const llm = await model()
    const { send, sent } = post()
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send))
    const first = release.do(LIST.slice(0, 2))
    const [ask] = await asking(oma, 1)
    await release.stop()
    await first
    expect([await now(release), (await release.state()).doing]).toEqual(['A asking, B waiting', 'stopped'])
    await oma.approve(ask!.id)
    await until('it is sent', () => sent.length === 1)
    await until('that is stored', async () => (await open(oma)).length === 0)
    expect((await release.state()).doing).toBe('stopped')
    const again = release.do(LIST.slice(0, 2))
    await oma.approve((await asking(oma, 1))[0]!.id)
    expect(await again).toMatchObject({ ok: true })
    expect(sent.map(({ to }) => to)).toEqual(['A', 'B'])
    expect((await whole(release)).filter((entry) => entry.step === 'A').map(line)).toEqual(['ask send: done', 'tool send: sent', 'answer A: sent'])
  })

  it('is withdrawn when the list is not wanted any more, is started over, or makes room for another one', async () => {
    const llm = await model()
    for (const how of ['unwanted', 'started over', 'another']) {
      const { send, sent } = post()
      const { oma } = office({ store: undefined })
      const release = oma.openSession('release', teamOf(llm, send))
      const unwanted = new AbortController()
      const first = release.do([step('A')], { id: 'one', abortSignal: unwanted.signal })
      const [ask] = await asking(oma, 1)
      if (how === 'unwanted') unwanted.abort()
      if (how === 'started over') await release.startOver()
      if (how === 'another') {
        await release.stop()
        void release.do([step('B')], { id: 'two' }).catch(() => {})
        await until('the other one asks', async () => (await open(oma)).some(({ step: of }) => of === 'B'))
      }
      expect((await first).ok).toBe(false)
      const { items } = await oma.asks({ all: true })
      expect(items.find(({ id }) => id === ask!.id)).toMatchObject({ state: 'cancelled', answers: [{ kind: 'cancelled', note: expect.stringContaining('not wanted any more') }] })
      expect(sent).toEqual([])
    }
  })
})

// ---------------------------------------------------------------------------

describe('a step that waits for somebody when the program ends', () => {
  it('waits for the same ask in the next one', async () => {
    const llm = await model()
    const { send, sent } = post()
    const first = office()
    void first.oma.openSession('release', teamOf(llm, send)).do([step('A')]).catch(() => {})
    const [ask] = await asking(first.oma, 1)
    await first.oma.close()

    const { oma, heard } = office()
    const release = oma.openSession('release', teamOf(llm, send))
    const result = release.do([step('A')])
    await sleep(20)
    expect([await now(release), (await release.state()).doing, heard]).toEqual(['A asking', 'waiting', []])
    expect((await open(oma)).map(({ id }) => id)).toEqual([ask!.id])
    await oma.approve(ask!.id)
    expect(await result).toMatchObject({ ok: true, output: 'A: sent' })
    expect(sent).toHaveLength(1)
    expect(llm.requests).toHaveLength(2)
  })

  it('gets the answer that somebody gave when the list was closed', async () => {
    const llm = await model()
    const { send, sent } = post()
    const first = office()
    const release = first.oma.openSession('release', teamOf(llm, send))
    const result = release.do([step('A')])
    const [ask] = await asking(first.oma, 1)
    await release.stop()
    await result
    await first.oma.reject(ask!.id, { note: 'No.' })
    await first.oma.close()
    const { oma } = office()
    const again = oma.openSession('release', teamOf(llm, send))
    expect(await again.do([step('A')])).toMatchObject({ ok: true, output: 'A: A person rejected it. Nothing was done.\nThe person who rejected it said: No.' })
    expect(sent).toEqual([])
  })
})

// ---------------------------------------------------------------------------

describe('a step that is done over from the start', () => {
  const firstWords = (messages: readonly WireMessage[]): string => messages[0]!.content.map(({ text }) => text ?? '').join('')

  it('is told what was done for it before, and by whose leave', async () => {
    let tries = 0
    const prompts: string[] = []
    const llm = await model((of, messages) => {
      if (of.used > 0) return tries === 1 ? { status: 401 } : answer('there')
      prompts.push(firstWords(messages))
      return ++tries === 1 ? use(['send', { to: 'lin' }], ['charge', { eur: 5 }], ['send', { to: 'mo' }], ['look']) : answer('enough')
    })
    const { send, sent } = post()
    const charge = tool('charge', () => 'charged')
    const look = tool('look', () => 'a key', { consequential: false })
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send, {
      customTools: [send, charge, look], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    const first = release.do([step('A')])
    const asks = await asking(oma, 2)
    await oma.approve(asks.find(({ plan }) => plan['to'] === 'lin')!.id)
    await oma.reject(asks.find(({ plan }) => plan['to'] === 'mo')!.id, { note: 'Not him.' })
    expect(await first).toMatchObject({ ok: false })
    expect(await release.do([step('A', { description: 'do A better' })])).toMatchObject({ ok: true, output: 'enough' })
    expect(prompts[0]).not.toContain('earlier')
    expect(prompts[1]).toContain('do A better')
    const before = prompts[1]!.slice(prompts[1]!.indexOf('This is not the first try.')).split('\n-').map((text, i) => i > 0 ? `-${text}` : text)
    expect(before.slice(1).sort()).toEqual([
      '- "charge" with {"eur":5}. It was done, and this was the result: charged',
      '- "send" with {"to":"lin"}. It was done, and this was the result: sent',
      '- "send" with {"to":"mo"}. It was not done, or not all of it, and this was the result: A person rejected it. Nothing was done.\n  The person who rejected it said: Not him.',
    ])
    expect(sent).toHaveLength(1)
  })

  it('hears of the last hundred things that it has done, in their order, and that there were more', async () => {
    const prompts: string[] = []
    const llm = await model((of, messages) => {
      if (of.used > 0) return prompts.length === 1 ? { status: 401 } : answer('enough')
      prompts.push(firstWords(messages))
      return prompts.length === 1 ? use(...Array.from({ length: 103 }, (_, n) => ['charge', { n }] as const)) : answer('enough')
    })
    const release = office().oma.openSession('release', { agents: [agentFor(llm, { name: 'p', customTools: [tool('charge', () => 'charged')] })] })
    expect(await release.do([step('A')])).toMatchObject({ ok: false })
    expect(await release.do([step('A')])).toMatchObject({ ok: true, output: 'enough' })
    const told = [...prompts[1]!.matchAll(/^- "charge" with {"n":(\d+)}/gm)].map(([, n]) => Number(n))
    expect(told).toEqual(Array.from({ length: 100 }, (_, i) => i + 3))
    expect(prompts[1]).toContain('- And more before that')
  })

  it('leaves alone what other steps have asked, and does not hear of what a step of its name did in another list', async () => {
    const prompts: string[] = []
    let failures = 0
    const llm = await model((of, messages) => {
      if (of.step === 'B') return of.used === 0 ? use(['send', { to: 'mo' }]) : answer('B is done')
      if (of.used === 0) prompts.push(firstWords(messages))
      if (of.used === 0 && prompts.length < 3) return use(['charge', { n: prompts.length }])
      // More often than a model call is made again.
      return prompts.length === 2 && failures++ < 5 ? { status: 500 } : answer('A is done')
    })
    const { send, sent } = post()
    const { oma } = office()
    const release = oma.openSession('release', teamOf(llm, send, {
      customTools: [send, tool('charge', () => 'charged')], onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
    }))
    expect(await release.do([step('A')], { id: 'one' })).toMatchObject({ ok: true })
    const second = release.do([step('A', { retries: 1 }), step('B')], { id: 'two' })
    const [ask] = await asking(oma, 1)
    await until('A is done, which was tried twice', async () => await now(release) === 'A done, B asking')
    expect(await open(oma)).toMatchObject([{ id: ask!.id, state: 'waiting' }])
    await oma.approve(ask!.id)
    expect(await second).toMatchObject({ ok: true })
    expect(sent).toHaveLength(1)
    // What it did in the same list is all it is told.
    expect(prompts.map((text) => [1, 2].filter((n) => text.includes(`"charge" with {"n":${n}}`)))).toEqual([[], [], [2]])
  })

  it('has nobody asked twice: what waits is withdrawn first, and what somebody agreed to is done first', async () => {
    const { passed, open: letThrough } = gate()
    const prompts: string[] = []
    const llm = await model((of, messages) => {
      if (of.used === 0) prompts.push(firstWords(messages))
      return of.used === 0 && prompts.length === 1 ? use(['send', { to: 'lin' }], ['send', { to: 'mo' }]) : answer('enough')
    })
    const sent: unknown[] = []
    const send = tool('send', async ({ to }, { abortSignal }) => {
      await passed
      if (abortSignal!.aborted) return { data: 'interrupted', isError: true }
      sent.push(to)
      return 'sent'
    }, { repeatable: true })
    const store = new Forgetful()
    const first = office({ store })
    first.oma.openSession('release', teamOf(llm, send)).do([step('A')], { id: 'one' }).catch(() => {})
    const asks = await asking(first.oma, 2)
    await first.oma.approve(asks.find(({ plan }) => plan['to'] === 'lin')!.id)
    await first.oma.close()

    // The next program cannot read how far the step had got, so it has to begin with it from the start.
    store.forgets = true
    const { oma, heard } = office({ store })
    const release = oma.openSession('release', teamOf(llm, send))
    const result = release.do([step('A')], { id: 'one' })
    await until('the other one is withdrawn', () => heard.some(({ state }) => state === 'cancelled'))
    await sleep(20)
    expect([prompts.length, await now(release)]).toEqual([1, 'A working'])
    letThrough()
    expect(await result).toMatchObject({ ok: true, output: 'enough' })
    expect(heard.map(({ plan, state }) => `${String(plan['to'])} ${state}`)).toEqual(['mo cancelled', 'lin done'])
    expect(sent).toEqual(['lin'])
    expect(prompts[1]).toMatch(/"send" with {"to":"lin"}\. It was done, and this was the result: .*sent/s)
    expect(prompts[1]).not.toContain('"mo"')
  })

  it('is told that as well when it is tried again by itself, and knows it when its result is to be made better', async () => {
    const prompts: string[] = []
    let tries = 0
    let improving: string[] = []
    const llm = await model((of, messages) => {
      if (of.role === 'verifying') return answer(JSON.stringify({ accept: tries > 2, critique: 'not yet' }))
      if (of.used > 0) return tries === 1 ? { status: 503 } : answer('there')
      prompts.push(firstWords(messages))
      if (++tries < 3) return use(['charge', { n: tries }])
      improving = shape(messages).slice(1)
      return answer('better')
    })
    const release = office().oma.openSession('release', { agents: [
      agentFor(llm, { name: 'p', customTools: [tool('charge', () => 'charged')] }), agentFor(llm, { name: 'judge' }),
    ] })
    expect(await release.do([step('A', { retries: 1, verify: { by: ['judge'] } })])).toMatchObject({ ok: true, output: 'better' })
    const charged = (n: number): string => `- "charge" with {"n":${n}}. It was done, and this was the result: charged`
    expect(prompts.map((text) => [1, 2].filter((n) => text.includes(charged(n))))).toEqual([[], [1], [1]])
    // That is no new try: its conversation goes on.
    expect(improving).toEqual(['assistant: <charge>', 'user: [charged]', 'assistant: there', expect.stringMatching(/^user: ## Reviewer critiques to address\n- judge: not yet\n/)])
  })
})
