/**
 * Loop hooks with a scripted adapter: what stays as it was without them, when a
 * failed save stops the run, what is counted, and what happens between two
 * model calls.
 */

import { setTimeout as wait } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Agent } from '../src/agent/agent.js'
import type { LoopHooks, ModelCallPlan, ModelCallUsage } from '../src/agent/loop-hooks.js'
import { LLMIdleTimeoutError } from '../src/errors.js'
import type { RunEvent } from '../src/journal/events.js'
import { InMemoryRunJournal, JournalRecorder } from '../src/journal/journal.js'
import { restoreConversationLineage } from '../src/journal/tail-replay.js'
import { verifyRun } from '../src/journal/verify.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { defineTool, ToolRegistry } from '../src/tool/framework.js'
import type {
  AgentConfig,
  AgentRunResult,
  ContentBlock,
  InFlightTaskCheckpoint,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  StreamEvent,
  TokenUsage,
  ToolDefinition,
} from '../src/types.js'
import { addUsage } from '../src/utils/usage.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const USAGE: TokenUsage = { input_tokens: 500, output_tokens: 100 }

function reply(content: ContentBlock[], usage: TokenUsage = USAGE): LLMResponse {
  return {
    id: 'r', model: 'mock', content, usage,
    stop_reason: content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
  }
}
const say = (text: string, usage?: TokenUsage) => reply([{ type: 'text', text }], usage)
const call = (...calls: Array<[id: string, name: string]>) =>
  reply(calls.map(([id, name]) => ({ type: 'tool_use', id, name, input: {} })))
const user = (text: string): LLMMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text: string): LLMMessage => ({ role: 'assistant', content: [{ type: 'text', text }] })

interface Asked { readonly messages: LLMMessage[]; readonly options: LLMChatOptions }

/** Answers from a script, and keeps what it was asked. */
function scripted(
  answer: (n: number, asked: Asked) => LLMResponse | Promise<LLMResponse>,
) {
  const asked: Asked[] = []
  const chat = vi.fn(async (messages: LLMMessage[], options: LLMChatOptions) => {
    const request = { messages: structuredClone(messages), options }
    asked.push(request)
    return answer(asked.length, request)
  })
  const stream = vi.fn(async function* (messages: LLMMessage[], options: LLMChatOptions): AsyncGenerator<StreamEvent> {
    const response = await chat(messages, options)
    for (const block of response.content) {
      if (block.type === 'text') yield { type: 'text', data: block.text }
    }
    yield { type: 'done', data: response }
  })
  const adapter: LLMAdapter = { name: 'scripted', chat, stream }
  return { adapter, asked, chat, stream }
}

function tool(name: string, execute: (context: { abortSignal?: AbortSignal }) => unknown = () => 'ok'): ToolDefinition {
  return defineTool({
    name,
    description: name,
    inputSchema: z.object({}),
    execute: async (_input, context) => ({ data: String(await execute(context)) }),
  })
}

function agentWith(adapter: LLMAdapter, config: Partial<AgentConfig> = {}, tools: ToolDefinition[] = [tool('work')]): Agent {
  const registry = new ToolRegistry()
  for (const definition of tools) registry.register(definition, { runtimeAdded: true })
  return new Agent({ name: 'worker', model: 'mock', adapter, maxTurns: 20, ...config }, registry, new ToolExecutor(registry))
}

const shape = (messages: readonly LLMMessage[]) => messages.map((message) => `${message.role}: ${message.content.map((block) =>
  block.type === 'text' ? block.text : block.type).join(' + ')}`)

const sum = (reports: readonly ModelCallUsage[]) =>
  reports.reduce((total, report) => addUsage(total, report.usage), { input_tokens: 0, output_tokens: 0 } as TokenUsage)

function expectNoTwoUserMessages(asked: readonly Asked[]): void {
  for (const { messages } of asked) {
    for (let i = 1; i < messages.length; i++) {
      expect([messages[i - 1]!.role, messages[i]!.role]).not.toEqual(['user', 'user'])
    }
  }
}

/** A history whose length is all in the part that a summary replaces. */
const long = [user('0'), assistant('word '.repeat(400)), user('word '.repeat(400)), assistant('3'), user('4'), assistant('5')]

/** Plans by the number of the question, counted from one. */
const planned = (plans: Record<number, ModelCallPlan>) => {
  let n = 0
  return vi.fn(async () => plans[++n])
}

// ---------------------------------------------------------------------------

describe('without loop hooks', () => {
  it('never streams, ignores a failed checkpoint, and reports a failed run as before', async () => {
    const { adapter, stream, chat } = scripted((n) => {
      if (n === 1) return call(['c1', 'work'])
      throw Object.assign(new Error('503'), { status: 503 })
    })
    const onCheckpoint = vi.fn(async () => { throw new Error('disk full') })

    const result = await agentWith(adapter).run('go', { taskId: 't', onCheckpoint })

    expect(stream).not.toHaveBeenCalled()
    expect(chat).toHaveBeenCalledTimes(2)
    expect(onCheckpoint).toHaveBeenCalledTimes(3)
    expect(result).toMatchObject({
      success: false, output: '503', messages: [], toolCalls: [], tokenUsage: { input_tokens: 0, output_tokens: 0 },
    })
  })

  it('does not stream for hooks that do not need it', async () => {
    const { adapter, stream } = scripted(() => say('hi'))
    await agentWith(adapter).run('go', {
      loopHooks: { strictCheckpoints: true, maxRetries: 0, onModelUsage: () => {}, beforeModelCall: () => undefined },
    })
    expect(stream).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------

describe('streaming an adapter of any kind', () => {
  async function runWith(stream: LLMAdapter['stream'], loopHooks: LoopHooks, abortSignal?: AbortSignal) {
    const adapter: LLMAdapter = { name: 'custom', chat: async () => { throw new Error('not chat') }, stream }
    const started = Date.now()
    const result = await agentWith(adapter).run('go', { loopHooks, ...(abortSignal ? { abortSignal } : {}) })
    return { result, elapsed: Date.now() - started }
  }

  it('judges silence by stream events when it cannot see the network', async () => {
    const { result, elapsed } = await runWith(async function* () {
      for (let i = 0; i < 5; i++) {
        await wait(80)
        yield { type: 'reasoning', data: '.' }
      }
      yield { type: 'done', data: say('done') }
    }, { idleTimeoutMs: 250 })

    expect(result.output).toBe('done')
    expect(elapsed).toBeGreaterThan(350)
  })

  it('cuts one that goes silent, even when it ignores its signal', async () => {
    const reports: ModelCallUsage[] = []
    const { result, elapsed } = await runWith(async function* () {
      yield { type: 'text', data: 'half' }
      await new Promise(() => {})
    }, { idleTimeoutMs: 120, onModelUsage: (usage) => { reports.push(usage) } })

    expect(result.error).toBeInstanceOf(LLMIdleTimeoutError)
    expect(elapsed).toBeLessThan(10_000)
    expect(reports).toMatchObject([{ outcome: 'failed', estimated: true, usage: { output_tokens: 1 } }])
  })

  it('does not wait for one that ignores a cancellation', async () => {
    const cancel = new AbortController()
    const { result, elapsed } = await runWith(async function* () {
      yield { type: 'text', data: 'half' }
      await new Promise(() => {})
    }, { onDelta: () => setTimeout(() => cancel.abort(), 20) }, cancel.signal)

    expect(result.status?.code).toBe('cancelled')
    expect(elapsed).toBeLessThan(10_000)
  })

  it('does not take time the process was busy for silence', async () => {
    const { result } = await runWith(async function* () {
      yield { type: 'text', data: 'a' }
      // The next event is ready before the limit, and the process is not.
      const ready = wait(50)
      const until = Date.now() + 300
      while (Date.now() < until) { /* busy */ }
      await ready
      yield { type: 'done', data: say('a') }
    }, { idleTimeoutMs: 150 })

    expect(result.success).toBe(true)
  })

  it('fails a stream without a final event', async () => {
    const { result } = await runWith(async function* () { yield { type: 'text', data: 'half' } }, { onDelta: () => {} })
    expect(result.success).toBe(false)
    expect(result.output).toContain('incomplete')
  })

  it('ends the run when the receiver of the pieces throws', async () => {
    const { result } = await runWith(async function* () {
      yield { type: 'text', data: 'a' }
      yield { type: 'done', data: say('a') }
    }, { onDelta: () => { throw new Error('screen is gone') } })

    expect(result.output).toBe('screen is gone')
    expect(result.errorInfo?.kind).toBe('callback')
  })

  it('leaves no timer behind', async () => {
    const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
    await runWith(async function* () { yield { type: 'done', data: say('a') } }, { idleTimeoutMs: 60_000 })
    expect(process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length).toBeLessThanOrEqual(before)
  })
})

// ---------------------------------------------------------------------------

describe('a checkpoint that cannot be saved', () => {
  const full = new Error('disk full')

  async function runFailingAt(
    fails: (state: InFlightTaskCheckpoint) => boolean,
    tools: ToolDefinition[],
    config: Partial<AgentConfig> = {},
    answer: (n: number) => LLMResponse = (n) => (n < 4 ? call([`c${n}`, 'work']) : say('done')),
  ) {
    const model = scripted(answer)
    const result = await agentWith(model.adapter, config, tools).run('go', {
      taskId: 't',
      onCheckpoint: (state) => { if (fails(state)) throw full },
      loopHooks: { strictCheckpoints: true },
    })
    expect(result.success).toBe(false)
    expect(result.error).toBe(full)
    expect(result.errorInfo?.kind).toBe('callback')
    return { result, model }
  }

  it('before a tool: the tool does not run, and the model is not asked again', async () => {
    const execute = vi.fn()
    const { model, result } = await runFailingAt((state) => state.phase === 'executing_tools', [tool('work', execute)])

    expect(execute).not.toHaveBeenCalled()
    expect(model.chat).toHaveBeenCalledTimes(1)
    expect(result.tokenUsage).toEqual(USAGE)
  })

  it('after a tool: no other tool runs, and the model is not asked again', async () => {
    const execute = vi.fn()
    const { model } = await runFailingAt(
      (state) => state.pendingToolCalls?.some((pending) => pending.commit) === true, [tool('work', execute)],
    )

    expect(execute).toHaveBeenCalledTimes(1)
    expect(model.chat).toHaveBeenCalledTimes(1)
  })

  it('after a tool: the result still says that it ran, and what it used', async () => {
    const delegating: ToolDefinition = {
      ...tool('work'),
      execute: async () => ({ data: 'ok', metadata: { tokenUsage: { input_tokens: 7, output_tokens: 3 } } }),
    }
    const { result } = await runFailingAt(
      (state) => state.pendingToolCalls?.some((pending) => pending.commit) === true, [delegating],
    )

    expect(result.toolCalls.map((entry) => entry.toolName)).toEqual(['work'])
    expect(result.tokenUsage).toEqual({ input_tokens: 507, output_tokens: 103 })
  })

  it('before the model: it is not asked', async () => {
    const { model } = await runFailingAt(
      (state) => state.phase === 'awaiting_model' && state.turns === 1, [tool('work')],
    )
    expect(model.chat).toHaveBeenCalledTimes(1)
  })

  it('after the last answer: the run still fails, and keeps the answer', async () => {
    const { result } = await runFailingAt((state) => state.phase === 'completed', [], {}, () => say('the answer'))
    expect(shape(result.messages)).toEqual(['assistant: the answer'])
  })

  it('while other tools are under way: those at their gate do not start, and running ones are told and waited for', async () => {
    const late = vi.fn()
    let told = false
    let ended = false
    const slow = tool('slow', async ({ abortSignal }) => {
      await new Promise<void>((resolve) => abortSignal!.addEventListener('abort', () => { told = true; resolve() }, { once: true }))
      await wait(40)
      ended = true
      return 'stopped'
    })

    await runFailingAt(
      (state) => state.pendingToolCalls?.some((pending) => pending.commit) === true,
      [tool('quick'), slow, tool('late', late)],
      { onToolCall: async ({ toolName }) => {
        if (toolName === 'late') await wait(60)
        return { action: 'allow' }
      } },
      () => call(['c1', 'quick'], ['c2', 'slow'], ['c3', 'late']),
    )

    expect({ told, ended }).toEqual({ told: true, ended: true })
    await wait(80)
    expect(late).not.toHaveBeenCalled()
  })

  it('is a mistake worth reporting when there is no taskId to keep it under', async () => {
    const { adapter } = scripted(() => say('hi'))
    const result = await agentWith(adapter).run('go', { onCheckpoint: () => {}, loopHooks: {} })
    expect(result.output).toContain('taskId')
  })
})

// ---------------------------------------------------------------------------

describe('what a run cost', () => {
  it('reports each call, and waits for the report before going on', async () => {
    const order: string[] = []
    const { adapter } = scripted((n) => {
      order.push(`model ${n}`)
      return n === 1 ? call(['c1', 'work']) : say('done')
    })

    const result = await agentWith(adapter, {}, [tool('work', () => { order.push('tool') })]).run('go', {
      loopHooks: {
        onModelUsage: async (usage) => {
          await wait(20)
          order.push(`saved ${usage.purpose} ${usage.turn}`)
        },
      },
    })

    expect(order).toEqual(['model 1', 'saved answer 1', 'tool', 'model 2', 'saved answer 2'])
    expect(result.tokenUsage).toEqual({ input_tokens: 1000, output_tokens: 200 })
  })

  it('stops when a report cannot be kept, and still counts that call', async () => {
    const { adapter, chat } = scripted(() => call(['c1', 'work']))
    const execute = vi.fn()

    const result = await agentWith(adapter, {}, [tool('work', execute)]).run('go', {
      loopHooks: { onModelUsage: () => { throw new Error('disk full') } },
    })

    expect(result.output).toBe('disk full')
    expect(result.errorInfo?.kind).toBe('callback')
    expect(result.tokenUsage).toEqual(USAGE)
    expect(chat).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('estimates an answer whose usage the provider did not report', async () => {
    const { adapter } = scripted(() => say('x'.repeat(400), { input_tokens: 0, output_tokens: 0 }))
    const reports: ModelCallUsage[] = []

    const result = await agentWith(adapter, { systemPrompt: 's'.repeat(40) }, []).run('y'.repeat(80), {
      loopHooks: { onModelUsage: (usage) => { reports.push(usage) } },
    })

    expect(reports).toMatchObject([{ estimated: true, outcome: 'completed', usage: { input_tokens: 30, output_tokens: 100 } }])
    expect(result.tokenUsage).toEqual(sum(reports))
  })

  it('estimates from the last reported count, not only from the characters', async () => {
    const adapter: LLMAdapter = {
      name: 'custom',
      chat: async () => { throw new Error('not chat') },
      async *stream(messages) {
        if (messages.length === 1) return yield { type: 'done', data: call(['c1', 'work']) }
        yield { type: 'text', data: 'half' }
        throw new Error('connection lost')
      },
    }
    const reports: ModelCallUsage[] = []
    await agentWith(adapter).run('go', {
      loopHooks: { onDelta: () => {}, onModelUsage: (usage) => { reports.push(usage) } },
    })

    // The first request was reported as 500 tokens, and the second one is longer.
    expect(reports[1]!.estimated).toBe(true)
    expect(reports[1]!.usage.input_tokens).toBeGreaterThanOrEqual(500)
    expect(reports[1]!.usage.input_tokens).toBeLessThan(510)
  })

  it('adds the agent\'s own count once, and resets nothing', async () => {
    const { adapter } = scripted((n) => {
      if (n !== 2) return n === 3 ? call(['c1', 'work']) : say('one')
      throw new Error('503')
    })
    const agent = agentWith(adapter)
    await agent.run('a', { loopHooks: {} })
    await agent.run('b', { loopHooks: {} })
    await agent.run('c', { loopHooks: {} })
    expect(agent.getState().tokenUsage).toEqual({ input_tokens: 1500, output_tokens: 300 })
  })

  it('reaches stream() through onStreamFailure, and afterRun failures keep the messages', async () => {
    const failing = scripted((n) => { if (n === 1) return call(['c1', 'work']); throw new Error('503') })
    const failures: AgentRunResult[] = []
    const events: string[] = []
    for await (const event of agentWith(failing.adapter).stream('go', {
      loopHooks: {}, onStreamFailure: (result) => failures.push(result),
    })) events.push(event.type)

    expect(events).toEqual(['tool_use', 'tool_result', 'error'])
    expect(failures).toMatchObject([{ success: false, output: '503', tokenUsage: USAGE }])
    expect(failures[0]!.messages).toHaveLength(2)

    const { adapter } = scripted(() => say('fine'))
    const result = await agentWith(adapter, { afterRun: () => { throw new Error('rejected') } }).run('go', { loopHooks: {} })
    expect(result).toMatchObject({ success: false, output: 'rejected', tokenUsage: USAGE })
    expect(shape(result.messages)).toEqual(['assistant: fine'])
  })

  it('covers both attempts when a structured-output correction fails', async () => {
    const { adapter } = scripted((n) => { if (n === 1) return say('not json'); throw new Error('503') })
    const reports: ModelCallUsage[] = []

    const result = await agentWith(adapter, { outputSchema: z.object({ a: z.number() }) }, []).run('go', {
      loopHooks: { onModelUsage: (usage) => { reports.push(usage) } },
    })

    expect(result.output).toBe('503')
    expect(result.tokenUsage).toEqual(USAGE)
    expect(result.tokenUsage).toEqual(sum(reports))
    expect(result.messages.map((message) => message.role)).toEqual(['assistant', 'user'])
  })

  it('refuses a fetch the adapter cannot use, before asking', async () => {
    const { adapter, chat } = scripted(() => say('hi'))
    const result = await agentWith(adapter).run('go', { loopHooks: { fetch } })
    expect(result.output).toContain('does not let OMA replace its fetch')
    expect(result.errorInfo?.kind).toBe('callback')
    expect(chat).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------

describe('before each model call', () => {
  it('asks once per call, and again between a summary and its turn', async () => {
    const order: string[] = []
    const { adapter } = scripted((_n, { messages }) => {
      const summary = JSON.stringify(messages).includes('Summarize the following')
      order.push(summary ? 'summary' : 'answer')
      return say(summary ? 'short' : 'ok')
    })

    await agentWith(adapter, { contextStrategy: { type: 'summarize', maxTokens: 500 } }).run([...long, user('now')], {
      loopHooks: { beforeModelCall: ({ turn, tokenUsage }) => { order.push(`ask ${turn} at ${tokenUsage.input_tokens}`) } },
    })

    expect(order).toEqual(['ask 1 at 0', 'summary', 'ask 1 at 500', 'answer'])
  })

  it('puts new input into the last user message, or a new one after the model', async () => {
    const order: string[] = []
    const model = scripted((n) => {
      order.push(`model ${n}`)
      return n === 1 ? call(['c1', 'work']) : say('done')
    })
    const states: InFlightTaskCheckpoint[] = []

    const result = await agentWith(model.adapter).run([user('hi'), assistant('hello')], {
      taskId: 't',
      onCheckpoint: (state) => {
        states.push(structuredClone(state))
        order.push(`checkpoint: ${shape(state.conversationMessages).at(-1)}`)
      },
      loopHooks: { beforeModelCall: planned({ 1: { say: 'do it' }, 2: { say: [{ type: 'text', text: 'only today' }] } }) },
    })

    expect(model.asked.map(({ messages }) => shape(messages))).toEqual([
      ['user: hi', 'assistant: hello', 'user: do it'],
      ['user: hi', 'assistant: hello', 'user: do it', 'assistant: tool_use', 'user: tool_result + only today'],
    ])
    expectNoTwoUserMessages(model.asked)
    // Each input is in a checkpoint before the model hears of it.
    expect(order).toEqual([
      'checkpoint: user: do it',
      'model 1',
      'checkpoint: assistant: tool_use',
      'checkpoint: assistant: tool_use',
      'checkpoint: user: tool_result',
      'checkpoint: user: tool_result + only today',
      'model 2',
      'checkpoint: assistant: done',
    ])
    expect(shape(result.messages)).toEqual([
      'user: do it', 'assistant: tool_use', 'user: tool_result + only today', 'assistant: done',
    ])
    expect(states.at(-1)!.messages).toEqual(result.messages)
  })

  it('starts a conversation, and does not touch the messages it was given', async () => {
    const fresh = scripted(() => say('hello'))
    const first = await agentWith(fresh.adapter).run([], {
      loopHooks: { beforeModelCall: planned({ 1: { say: 'hi' } }) },
    })
    expect(shape(first.messages)).toEqual(['user: hi', 'assistant: hello'])

    const input = [user('one')]
    const merged = scripted(() => say('ok'))
    const second = await agentWith(merged.adapter).run(input, {
      loopHooks: { beforeModelCall: planned({ 1: { say: 'two' } }) },
    })
    expect(shape(merged.asked[0]!.messages)).toEqual(['user: one + two'])
    expect(shape(input)).toEqual(['user: one'])
    // It joined a message the caller has, so it is listed on its own.
    expect(shape(second.messages)).toEqual(['user: two', 'assistant: ok'])
  })

  it('returns no signed thinking when its prompt is not the one the caller has', async () => {
    const thinking = () => reply([
      { type: 'reasoning', text: 'hm', signature: 'sig', provenance: 'anthropic' }, { type: 'text', text: 'ok' },
    ])
    const run = (input: LLMMessage[]) => agentWith(scripted(thinking).adapter, { model: 'claude-opus-5-5' })
      .run(input, { loopHooks: { beforeModelCall: planned({ 1: { say: 'two' } }) } })

    const joined = await run([user('one')])
    const apart = await run([user('one'), assistant('hi')])

    expect(joined.messages.at(-1)!.content[0]).not.toHaveProperty('signature')
    expect(apart.messages.at(-1)!.content[0]).toHaveProperty('signature', 'sig')
  })

  it('keeps input that joined the prompt when a structured answer has to be corrected', async () => {
    const model = scripted((n) => say(n === 1 ? 'not json' : '{"a":1}'))
    const result = await agentWith(model.adapter, { outputSchema: z.object({ a: z.number() }) }, []).run('one', {
      loopHooks: { beforeModelCall: planned({ 1: { say: 'two' } }) },
    })
    expect(result.structured).toEqual({ a: 1 })
    expect(shape(model.asked[1]!.messages).slice(0, 2)).toEqual(['user: one + two', 'assistant: not json'])
    expectNoTwoUserMessages(model.asked)
  })

  it('stops without asking, at a checkpoint the run goes on from', async () => {
    const model = scripted((n) => (n === 1 ? call(['c1', 'work']) : say('done')))
    const execute = vi.fn()
    let state: InFlightTaskCheckpoint | undefined
    const options = { taskId: 't', onCheckpoint: (next: InFlightTaskCheckpoint) => { state = structuredClone(next) } }

    const notStarted = await agentWith(model.adapter, {}, [tool('work', execute)]).run('go', {
      ...options, loopHooks: { beforeModelCall: () => ({ stop: true }) },
    })
    expect(model.chat).not.toHaveBeenCalled()
    expect(notStarted).toMatchObject({ success: false, status: { code: 'cancelled' } })
    expect(state).toMatchObject({ phase: 'awaiting_model', turns: 0 })

    const halfWay = await agentWith(model.adapter, {}, [tool('work', execute)]).run('ignored', {
      ...options, resumeState: state, loopHooks: { beforeModelCall: planned({ 2: { stop: true } }) },
    })
    expect(model.chat).toHaveBeenCalledTimes(1)
    expect(halfWay).toMatchObject({ status: { code: 'cancelled' }, tokenUsage: USAGE })
    expect(state).toMatchObject({ phase: 'awaiting_model', turns: 1 })

    const finished = await agentWith(model.adapter, {}, [tool('work', execute)]).run('ignored', {
      ...options, resumeState: state, loopHooks: { beforeModelCall: planned({}) },
    })
    expect(finished).toMatchObject({ success: true, output: 'done', tokenUsage: { input_tokens: 1000, output_tokens: 200 } })
    expect(shape(model.asked[1]!.messages)).toEqual(['user: go', 'assistant: tool_use', 'user: tool_result'])
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('stops after a summary with the compacted history, and does not summarize again', async () => {
    const model = scripted((_n, { messages }) =>
      say(JSON.stringify(messages).includes('Summarize the following') ? 'short' : 'ok', { input_tokens: 5000, output_tokens: 1 }))
    const config = { contextStrategy: { type: 'summarize', maxTokens: 800 } } as const
    let state: InFlightTaskCheckpoint | undefined
    const options = { taskId: 't', onCheckpoint: (next: InFlightTaskCheckpoint) => { state = structuredClone(next) } }
    const before: InFlightTaskCheckpoint = {
      taskId: 't', assignee: 'worker', phase: 'awaiting_model', conversationMessages: [...long, user('now')],
      messages: [], tokenUsage: { input_tokens: 0, output_tokens: 0 }, toolCalls: [], turns: 0,
      lastRequest: { inputTokens: 5000, messageCount: 5 },
    }

    await agentWith(model.adapter, config).run('ignored', {
      ...options, resumeState: before, loopHooks: { beforeModelCall: planned({ 2: { stop: true } }) },
    })
    expect(model.chat).toHaveBeenCalledTimes(1)
    expect(state!.conversationMessages.length).toBeLessThan(before.conversationMessages.length)
    expect(state!.tokenUsage.input_tokens).toBe(5000)

    const result = await agentWith(model.adapter, config).run('ignored', { ...options, resumeState: state, loopHooks: {} })
    expect(result.output).toBe('ok')
    expect(model.chat).toHaveBeenCalledTimes(2)
  })

  it('does not ask the model when the run was cancelled meanwhile', async () => {
    const { adapter, chat } = scripted(() => say('hi'))
    const cancel = new AbortController()
    const result = await agentWith(adapter).run('go', {
      abortSignal: cancel.signal,
      loopHooks: { beforeModelCall: async () => { cancel.abort(); return { say: 'too late' } } },
    })
    expect(chat).not.toHaveBeenCalled()
    expect(result.status?.code).toBe('cancelled')
    expect(result.messages).toEqual([])
  })

  it('ends the run when the hook fails', async () => {
    const { adapter, chat } = scripted(() => say('hi'))
    const broken = new Error('store closed')
    const result = await agentWith(adapter).run('go', { loopHooks: { beforeModelCall: () => { throw broken } } })
    expect(result.error).toBe(broken)
    expect(result.errorInfo?.kind).toBe('callback')
    expect(chat).not.toHaveBeenCalled()
  })

  describe('with another agent', () => {
    it('uses its model, tools, prompt, and adapter from that call on', async () => {
      const old = scripted(() => call(['c1', 'work']))
      const fresh = scripted((n) => (n === 1 ? call(['c2', 'search']) : say('found')))
      const work = vi.fn()
      const search = vi.fn()
      const before = agentWith(old.adapter, { systemPrompt: 'old prompt' }, [tool('work', work)])
      const after = agentWith(fresh.adapter, { model: 'new-model', systemPrompt: 'new prompt' }, [tool('search', search)])
      const reports: ModelCallUsage[] = []
      const states: InFlightTaskCheckpoint[] = []
      let n = 0

      const result = await before.run('go', {
        taskId: 't',
        onCheckpoint: (state) => { states.push(structuredClone(state)) },
        loopHooks: {
          beforeModelCall: () => (++n === 2 ? { agent: after, say: 'use search' } : n > 2 ? { agent: after } : undefined),
          onModelUsage: (usage) => { reports.push(usage) },
        },
      })

      expect(old.chat).toHaveBeenCalledTimes(1)
      expect(fresh.asked.map(({ options }) => [options.model, options.systemPrompt, options.tools?.map((t) => t.name)]))
        .toEqual([['new-model', 'new prompt', ['search']], ['new-model', 'new prompt', ['search']]])
      expect(shape(fresh.asked[0]!.messages)).toEqual(['user: go', 'assistant: tool_use', 'user: tool_result + use search'])
      expect([work.mock.calls.length, search.mock.calls.length]).toEqual([1, 1])
      // One question per call, though the loop changed hands.
      expect(n).toBe(3)
      expect(reports.map((report) => [report.turn, report.model])).toEqual([[1, 'mock'], [2, 'new-model'], [3, 'new-model']])
      expect(result).toMatchObject({ success: true, output: 'found', tokenUsage: sum(reports) })
      expect(result.toolCalls.map((entry) => entry.toolName)).toEqual(['work', 'search'])
      expect(states.at(-1)).toMatchObject({ phase: 'completed', turns: 3, messages: result.messages })
    })

    it('takes effect for the turn a summary made room for', async () => {
      const old = scripted(() => say('short'))
      const fresh = scripted(() => say('ok'))
      const config = { contextStrategy: { type: 'summarize', maxTokens: 500 } } as const
      const journal = new InMemoryRunJournal()
      const recorder = await JournalRecorder.open({ journal, runId: 'r', attempt: 1, enforceLineage: true })

      const result = await agentWith(old.adapter, config).run([...long, user('now')], {
        journal: recorder,
        loopHooks: { beforeModelCall: planned({ 2: { agent: agentWith(fresh.adapter, { ...config, model: 'new-model' }) } }) },
      })
      await recorder.flush()

      expect([old.chat.mock.calls.length, fresh.chat.mock.calls.length]).toEqual([1, 1])
      expect(JSON.stringify(fresh.asked[0]!.messages)).toContain('short')
      expect(result.output).toBe('ok')
      expect(await verifyRun(journal)).toMatchObject({ ok: true, inconclusive: [] })
      const turns = (await journal.readFrom(0)).filter((event) => event.type.startsWith('turn/'))
      expect(turns.map((event) => event.type)).toEqual(['turn/start', 'turn/end'])
    })

    it('gets to an answer when every question brings a new agent and the history stays too long', async () => {
      const model = scripted((_n, { messages }) =>
        say(JSON.stringify(messages).includes('Summarize the following') ? 'short' : 'ok'))
      const next = () => agentWith(model.adapter, { contextStrategy: { type: 'summarize', maxTokens: 1 } })

      const result = await next().run([...long, user('now')], {
        loopHooks: { beforeModelCall: () => ({ agent: next() }) },
      })

      expect(result.output).toBe('ok')
      expect(model.chat).toHaveBeenCalledTimes(2)
    })

    it('reports a failure of the agent it continued with, once', async () => {
      const old = scripted(() => call(['c1', 'work']))
      const fresh = scripted(() => { throw new Error('503') })
      const onFailure = vi.fn()
      const result = await agentWith(old.adapter).run('go', {
        loopHooks: { beforeModelCall: planned({ 2: { agent: agentWith(fresh.adapter) } }), onFailure },
      })
      expect(result).toMatchObject({ success: false, output: '503', tokenUsage: USAGE })
      expect(result.messages).toHaveLength(2)
      expect(onFailure).toHaveBeenCalledTimes(1)
    })

    it('does not replay thinking that was bound to another prompt', async () => {
      const thinking = reply([
        { type: 'reasoning', text: 'hm', signature: 'sig', provenance: 'anthropic' },
        { type: 'tool_use', id: 'c1', name: 'work', input: {} },
      ])
      const old = scripted(() => thinking)
      const same = scripted((n) => (n === 1 ? thinking : say('ok')))
      const fresh = scripted(() => say('ok'))
      const agent = agentWith(same.adapter, { model: 'claude-opus-5-5' })

      await agent.run('go', { loopHooks: { beforeModelCall: () => ({ agent }) } })
      const changed = await agentWith(old.adapter, { model: 'claude-opus-5-5' }).run('go', {
        loopHooks: { beforeModelCall: planned({ 2: { agent: agentWith(fresh.adapter, { model: 'claude-opus-5-5', systemPrompt: 'new' }) } }) },
      })

      expect(same.asked[1]!.messages[1]!.content[0]).toMatchObject({ signature: 'sig' })
      const released = { type: 'reasoning', text: 'hm', provenance: 'anthropic' }
      expect(fresh.asked[0]!.messages[1]!.content[0]).toEqual(released)
      expect(changed.messages[0]!.content[0]).toEqual(released)
    })

    it('refuses an agent that does not call a model', async () => {
      const { adapter, chat } = scripted(() => say('hi'))
      const registry = new ToolRegistry()
      const outside = new Agent({ name: 'cli', backend: { kind: 'process', command: 'cat' } }, registry, new ToolExecutor(registry))
      const result = await agentWith(adapter).run('go', { loopHooks: { beforeModelCall: () => ({ agent: outside }) } })
      expect(result.output).toContain('calls a model')
      expect(chat).not.toHaveBeenCalled()
    })
  })

  it.each([false, true])('leaves a run record that verifies (enforceLineage: %s)', async (enforceLineage) => {
    const journal = new InMemoryRunJournal()
    const record = (attempt: number) => JournalRecorder.open({ journal, runId: 'r', attempt, enforceLineage })
    const model = scripted((n) => (n === 1 || n === 2 ? call([`c${n}`, 'work']) : say('done')))
    let state: InFlightTaskCheckpoint | undefined
    const options = { taskId: 't', onCheckpoint: (next: InFlightTaskCheckpoint) => { state = structuredClone(next) } }

    // Input at the start, half way, and after a restart.
    const first = await record(1)
    await agentWith(model.adapter).run([], {
      ...options,
      journal: first,
      loopHooks: { beforeModelCall: planned({ 1: { say: 'go' }, 2: { say: 'only today' }, 3: { stop: true } }) },
    })
    await first.flush()
    const second = await record(2)
    restoreConversationLineage(second, [state!])
    await agentWith(model.adapter).run([], {
      ...options, resumeState: state, journal: second, loopHooks: { beforeModelCall: planned({ 1: { say: 'and briefly' } }) },
    })
    await second.flush()
    // The next round goes on from what the last one left.
    const third = await record(3)
    restoreConversationLineage(third, [state!])
    const { finalOutput: _finalOutput, ...left } = state!
    const last = await agentWith(model.adapter).run([], {
      ...options,
      resumeState: { ...left, phase: 'awaiting_model', messages: [], toolCalls: [], turns: 0 },
      journal: third,
      loopHooks: { beforeModelCall: planned({ 1: { say: 'thanks' } }) },
    })
    await third.flush()

    expect(last.success).toBe(true)
    expect(model.chat).toHaveBeenCalledTimes(4)
    expect(shape(model.asked[3]!.messages)).toEqual([
      'user: go', 'assistant: tool_use', 'user: tool_result + only today',
      'assistant: tool_use', 'user: tool_result + and briefly', 'assistant: done', 'user: thanks',
    ])
    expectNoTwoUserMessages(model.asked)
    const verdict = await verifyRun(journal)
    expect(verdict).toMatchObject({ ok: true, failures: [], inconclusive: [], stats: { requests: 4 } })
    const inputs = (await journal.readFrom(0))
      .filter((event): event is Extract<RunEvent, { type: 'user/message' }> => event.type === 'user/message' && event.origin === 'input')
    expect(inputs.flatMap((event) => shape([event.message]))).toEqual([
      'user: go', 'user: only today', 'user: and briefly', 'user: thanks',
    ])
  })
})
