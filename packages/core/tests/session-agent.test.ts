/**
 * The agent of a session and its tools: what a tool is told about the work it is
 * for, what an agent that comes from a function may change, and what a session
 * does not take. Also sessions without a name.
 */

import { existsSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { REFUSED_AGENT_FIELDS, type SessionAgent, type Team, type ToolContext } from '../src/session/types.js'
import type { LLMAdapter } from '../src/types.js'
import {
  agentFor, answer, atRest, follow, lines, stored, tool, until, use, type Model, type WireMessage,
} from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'

const lab = useLab()

describe('what a tool is told', () => {
  const about = ({ session, round, callId }: ToolContext) => ({ session, round, callId })

  it('the session, the entry its round began with, and an id of its own', async () => {
    const told: ReturnType<typeof about>[] = []
    const llm = await lab.model((messages) => {
      const { content } = messages.at(-1)!
      return content.some(({ type }) => type === 'tool_result') ? answer('ok') : use(['work', {}, 'same id'], ['work', {}, 'same id'])
    })
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [tool('work', (_input, context) => void told.push(about(context)))],
    }))
    await chat.say('one')
    await atRest(chat)
    await chat.say('two')
    await atRest(chat)
    await oma.close()
    const { history } = await stored(lab.file, 'a')
    const [one, two] = history.filter(({ kind }) => kind === 'said')
    expect(told.map(({ session, round }) => ({ session, round }))).toEqual([
      { session: 'a', round: one!.id }, { session: 'a', round: one!.id },
      { session: 'a', round: two!.id }, { session: 'a', round: two!.id },
    ])
    // The provider called all four of them the same.
    expect(new Set(told.map(({ callId }) => callId)).size).toBe(4)
    expect(history.filter(({ kind }) => kind === 'tool').map(({ detail }) => detail!['callId']).sort())
      .toEqual(told.map(({ callId }) => callId).sort())
  })

  it('the same round for words that were put in on the way', async () => {
    const rounds: number[] = []
    const held = gate()
    const llm = await lab.model((messages) => (messages.length < 5 ? use(['work']) : answer('ok')))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [tool('work', async (_input, { round }) => { rounds.push(round); await held.passed })],
    }))
    await chat.note('first of all')
    await chat.say('one')
    await until('the tool runs', () => rounds.length === 1)
    await chat.say('two')
    held.open()
    await atRest(chat)
    await oma.close()
    const said = (await stored(lab.file, 'a')).history.find(({ kind }) => kind === 'said')!
    expect(rounds).toEqual([said.id, said.id])
  })

  it('another round for the first words after a stop or a failure, and the same one for everything else that goes on', async () => {
    const rounds: number[] = []
    // Works once after each thing that happens, and fails or waits in between.
    const llm = await lab.model((_messages, n) => {
      if (n === 1 || n === 5) return 'silence'
      if (n === 3) return { status: 503 }
      if (n === 8) return { status: 401 }
      return n < 11 ? use(['work']) : answer('ok')
    })
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [tool('work', (_input, { round }) => { rounds.push(round) })],
    }))
    const asked = (n: number) => until(`model call ${n}`, () => llm.requests.length === n)
    await chat.say('one', { id: 'm-1' }) // 0 works, 1 waits
    await asked(2)
    await chat.stop()
    await chat.goOn() // 2 works, 3 fails, 4 works again by itself, 5 waits
    await asked(6)
    await chat.stop()
    await chat.say('one', { id: 'm-1' }) // 6 works, 7 works, 8 fails for good
    expect((await atRest(chat)).doing).toBe('failed')
    expect(rounds).toHaveLength(5)
    await chat.say('two') // 9 works
    await chat.say('three') // 10 works, 11 answers
    await atRest(chat)
    await oma.close()
    const { history } = await stored(lab.file, 'a')
    const [one, two] = history.filter(({ kind }) => kind === 'said').map(({ id }) => id)
    expect(rounds).toEqual([one, one, one, one, one, two, two])
  })

  it('another round for words said after a stop, also when the program was started again since', async () => {
    const rounds: number[] = []
    const llm = await lab.model((_messages, n) => (n === 0 ? 'silence' : n < 3 ? use(['work']) : answer('ok')))
    const agent = agentFor(llm, { customTools: [tool('work', (_input, { round }) => { rounds.push(round) })] })
    const first = lab.program()
    const chat = first.openSession('a', agent)
    await chat.say('write the report')
    await until('the model is asked', () => llm.requests.length === 1)
    await chat.stop()
    await first.close()
    const second = lab.program()
    const again = second.openSession('a', agent)
    await again.say('never mind, how is the weather')
    await atRest(again)
    await second.close()
    expect(llm.asked()[1]).toEqual(['user: write the report + never mind, how is the weather'])
    const { history } = await stored(lab.file, 'a')
    const weather = history.find(({ words }) => words === 'never mind, how is the weather')!
    expect(rounds).toEqual([weather.id, weather.id])
  })

  it('which call it is, even when an adapter hands out the same input twice', async () => {
    const input = {}
    const told: string[] = []
    const call = { type: 'tool_use', id: 'x', name: 'work', input } as const
    const adapter: LLMAdapter = {
      name: 'scripted',
      chat: async () => { throw new Error('not used') },
      async *stream(messages) {
        const first = messages.length === 1
        yield {
          type: 'done',
          data: {
            id: 'r', model: 'm', stop_reason: first ? 'tool_use' : 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
            content: first ? [call, call] : [{ type: 'text', text: 'ok' }],
          },
        }
      },
    }
    const chat = new OpenMultiAgent().openSession({
      name: 'helper', model: 'm', adapter, onToolCall: () => ({ action: 'allow' }),
      customTools: [tool('work', (_input, { callId }) => void told.push(callId))],
    })
    await chat.say('go')
    await atRest(chat)
    expect(new Set(told).size).toBe(2)
  })

  it('and it may return anything for the screen', async () => {
    const llm = await lab.model((_messages, n) => (n === 0 ? use(['a'], ['b'], ['c']) : answer('ok')))
    const oma = lab.program()
    const itself: { self?: unknown } = {}
    itself.self = itself
    const chat = oma.openSession('a', agentFor(llm, {
      customTools: [
        tool('a', () => ({ data: { at: new Date(0), rows: [1, 2] }, modelOutput: '2 rows' })),
        tool('b', () => ({ data: itself, modelOutput: 'a knot' })),
        tool('c', () => 'just text'),
      ],
    }))
    await chat.say('go')
    expect((await atRest(chat)).doing).toBe('idle')
    await oma.close()
    const entries = (await stored(lab.file, 'a')).history.filter(({ kind }) => kind === 'tool')
    expect(lines(entries)).toEqual(['tool a: 2 rows', 'tool b: a knot', 'tool c: just text'])
    expect(entries.map(({ data }) => data)).toEqual([{ at: '1970-01-01T00:00:00.000Z', rows: [1, 2] }, undefined, undefined])
  })
})

describe('an agent that comes from a function', () => {
  it('is asked for before every model call, and each call is made as it says', async () => {
    const llm = await lab.model((messages) => (messages.length < 5 ? use([`tool ${messages.length}`]) : answer('ok')))
    let asked = 0
    const chat = lab.program().openSession('a', () => {
      asked++
      return agentFor(llm, {
        model: `claude-test-${asked}`,
        systemPrompt: `prompt ${asked}`,
        customTools: [tool(`tool ${asked * 2 - 1}`, () => 'ok')],
      })
    })
    const seen = follow(chat)
    await chat.say('go')
    await atRest(chat)
    expect(seen.told()).toEqual(['answer ok'])
    expect(asked).toBe(3)
    expect(llm.requests.map(({ body }) => [body.model, JSON.stringify(body.system).includes(`prompt ${body.model.at(-1)}`), body.tools.map(({ name }: { name: string }) => name)]))
      .toEqual([['claude-test-1', true, ['tool 1']], ['claude-test-2', true, ['tool 3']], ['claude-test-3', true, ['tool 5']]])
  })

  // Newer Claude models sign their thinking for the prompt and the tools it was written under.
  const MODEL = 'claude-opus-5-5'
  const thinks = (messages: readonly WireMessage[]) => messages.flatMap(({ content }) => content.filter(({ type }) => type === 'thinking'))
  /** Thinks each time, and works in the first `steps` calls. */
  const thinking = async (steps = 1): Promise<Model> => lab.model((_messages, n) =>
    ({ ...(n < steps ? use(['work']) : answer('ok')), reasoning: ['hm'] }))

  it('is the same agent as long as the model cannot tell, with the newest code and key', async () => {
    const llm = await thinking(2)
    let n = 0
    const ran: number[] = []
    const gates: number[] = []
    const fetched: number[] = []
    const agent = (): SessionAgent => {
      const mine = ++n
      return agentFor(llm, {
        model: MODEL,
        apiKey: `key-${mine}`,
        customTools: [tool('work', () => void ran.push(mine))],
        onToolCall: () => { gates.push(mine); return { action: 'allow' } },
        fetch: (input, init) => { fetched.push(mine); return fetch(input, init) },
      })
    }
    const first = lab.program()
    const chat = first.openSession('a', agent)
    await chat.say('go')
    await atRest(chat)
    expect(thinks(llm.requests[1]!.body.messages)).toEqual([expect.objectContaining({ signature: 'sig-1' })])
    expect([ran, gates, fetched]).toEqual([[1, 2], [1, 2], [1, 2, 3]])
    expect(llm.requests.map(({ headers }) => headers['x-api-key'])).toEqual(['key-1', 'key-2', 'key-3'])
    await first.close()

    // A restart is no reason to forget it either.
    const again = lab.program().openSession('a', agent)
    await again.say('and now')
    await atRest(again)
    expect(thinks(llm.requests[3]!.body.messages)).toHaveLength(3)
  })

  it.each(['in the same program', 'after a restart'])('is another agent when its prompt is another, and old thinking goes: %s', async (when) => {
    const llm = await thinking()
    let systemPrompt = 'be brief'
    const agent = (): SessionAgent => agentFor(llm, { model: MODEL, systemPrompt, customTools: [tool('work', () => 'ok')] })
    const first = lab.program()
    let chat = first.openSession('a', agent)
    await chat.say('go')
    await atRest(chat)
    expect(thinks(llm.requests[1]!.body.messages)).toHaveLength(1)
    if (when === 'after a restart') {
      await first.close()
      chat = lab.program().openSession('a', agent)
      await atRest(chat)
    }
    systemPrompt = 'be thorough'
    await chat.say('and now')
    await atRest(chat)
    expect(JSON.stringify(llm.requests[2]!.body.system)).toContain('be thorough')
    expect(thinks(llm.requests[2]!.body.messages)).toEqual([])
    expect(llm.asked()[2]).toEqual(['user: go', 'assistant: <work>', 'user: [ok]', 'assistant: ok', 'user: and now'])
    // What came after belongs to the new prompt, and stays.
    await chat.say('once more')
    await atRest(chat)
    expect(thinks(llm.requests[3]!.body.messages)).toHaveLength(1)
  })

  it('is the same agent when it leads a team, and the last who has said something before a restart was one of the others', async () => {
    const llm = await lab.model(() => ({ ...answer('ok'), reasoning: ['hm'] }))
    const lead = agentFor(llm, { name: 'boss', model: MODEL })
    const team: Team = { agents: [agentFor(llm, { name: 'scout' })], lead }
    const first = lab.program()
    const chat = first.openSession('a', team)
    await chat.say('hello')
    await atRest(chat)
    await chat.do([{ title: 'look', description: 'look', assignee: 'scout' }])
    await first.close()
    const again = lab.program().openSession('a', team)
    await again.say('and now')
    await atRest(again)
    expect(llm.requests).toHaveLength(3)
    expect(thinks(llm.requests[2]!.body.messages)).toHaveLength(1)
  })

  it('does not bring old thinking back when the first call to the new agent is cut', async () => {
    const llm = await lab.model((messages, n) => (n === 0 ? { ...use(['work']), reasoning: ['hm'] }
      : n === 2 ? 'silence' : { ...answer('ok'), reasoning: ['hm'] }))
    let systemPrompt = 'be brief'
    const chat = lab.program().openSession('a', () =>
      agentFor(llm, { model: MODEL, systemPrompt, customTools: [tool('work', () => 'ok')] }))
    await chat.say('go')
    await atRest(chat)
    systemPrompt = 'be thorough'
    await chat.say('and now')
    await until('the new agent is asked', () => llm.requests.length === 3)
    await chat.say('quickly')
    await atRest(chat)
    expect(llm.requests.map(({ body }) => thinks(body.messages).length)).toEqual([0, 1, 0, 0])
  })

  it('fails the session when it throws or returns what a session cannot use, and is asked again later', async () => {
    const llm = await lab.model(() => answer('ok'))
    const given = vi.fn<() => SessionAgent>()
      .mockImplementationOnce(() => { throw new Error('no settings yet') })
      .mockImplementationOnce(() => ({ ...agentFor(llm), backend: { kind: 'process', command: 'cat' } }) as SessionAgent)
      .mockImplementation(() => agentFor(llm))
    const chat = lab.program().openSession('a', given)
    await chat.say('hello')
    expect((await atRest(chat)).error!.message).toBe('no settings yet')
    await chat.goOn()
    expect((await atRest(chat)).error).toMatchObject({ code: 'SESSION_AGENT_UNSUPPORTED' })
    expect(llm.requests).toHaveLength(0)
    await chat.goOn()
    expect((await atRest(chat)).doing).toBe('idle')
  })

  it('may replace fetch only where that can be done', async () => {
    const adapter: LLMAdapter = { name: 'scripted', chat: vi.fn(), stream: vi.fn() }
    const chat = new OpenMultiAgent().openSession({ name: 'helper', model: 'm', adapter, fetch })
    await chat.say('hello')
    expect((await atRest(chat)).error).toMatchObject({ code: 'SESSION_AGENT_UNSUPPORTED' })
    expect(adapter.stream).not.toHaveBeenCalled()
  })

  it('keeps its requests where the egress policy allows them', async () => {
    const llm = await lab.model(() => answer('ok'))
    const sent = vi.fn(fetch)
    const agent = (origin: string): SessionAgent =>
      agentFor(llm, { egressPolicy: { mode: 'allowlist', allowedOrigins: [origin] }, fetch: sent })
    const chat = lab.program().openSession('a', agent('https://example.com'))
    await chat.say('hello')
    expect((await atRest(chat)).error).toMatchObject({ code: 'EGRESS_POLICY_DENIED' })
    expect(sent).not.toHaveBeenCalled()
    const allowed = new OpenMultiAgent().openSession(agent(llm.origin))
    await allowed.say('hello')
    expect((await atRest(allowed)).doing).toBe('idle')
    expect(sent).toHaveBeenCalledTimes(1)
  })
})

describe('what a session does not take', () => {
  it('an external agent, which would break on the first words, or anything that would have no effect', () => {
    const oma = new OpenMultiAgent()
    const given: Record<keyof typeof REFUSED_AGENT_FIELDS, unknown> = {
      backend: { kind: 'process', command: 'cat' },
      history: [],
      beforeRun: () => {},
      afterRun: () => {},
      timeoutMs: 1_000,
      loopDetection: {},
      maxTokenBudget: 1_000,
    }
    for (const [field, value] of Object.entries(given)) {
      const agent = { name: 'helper', model: 'm', [field]: value } as SessionAgent
      expect(() => oma.openSession(agent)).toThrow(expect.objectContaining({ code: 'SESSION_AGENT_UNSUPPORTED', message: expect.stringContaining(field) }))
      expect(() => oma.openSession('a', agent)).toThrow(/Agent "helper"/)
    }
    expect(() => oma.openSession({ name: 'helper' })).toThrow(/has no model/)
    expect(() => oma.openSession({ name: 'helper', model: 'm', customTools: [tool('work', () => 'a'), tool('work', () => 'b')] }))
      .toThrow(/"work" is already registered/)
  })
})

describe('without a name', () => {
  it('each is its own, in memory, and leaves the file alone', async () => {
    const llm = await lab.model((messages) => answer(`heard ${messages.length}`))
    const oma = lab.program()
    const [one, two] = [oma.openSession(agentFor(llm)), oma.openSession(agentFor(llm))]
    expect(one).not.toBe(two)
    await Promise.all([one.say('hello'), two.say('hello')])
    await Promise.all([atRest(one), atRest(two)])
    await one.say('more')
    await atRest(one)
    expect(llm.asked().map(({ length }) => length)).toEqual([1, 1, 3])
    expect(existsSync(lab.file)).toBe(false)
    // So another program can have it.
    const other = lab.program()
    expect(await other.unfinished()).toEqual([])
  })

  it('is put down by close() while it works', async () => {
    const llm = await lab.model(() => 'silence')
    const oma = new OpenMultiAgent()
    const chat = oma.openSession(agentFor(llm))
    await chat.say('hello')
    await until('the model is asked', () => llm.requests.length === 1)
    await oma.close()
    await expect(chat.say('more')).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
  })
})
