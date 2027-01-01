/**
 * Long conversations with loop hooks: what a summary replaces, when it is saved,
 * and that none is paid for twice or in vain.
 *
 * Every model here refuses what real providers refuse: two messages in a row from
 * the same side, an assistant to begin with, and tool calls without their results.
 */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Agent } from '../src/agent/agent.js'
import type { Compaction, LoopHooks, ModelCallPlan, ModelCallUsage } from '../src/agent/loop-hooks.js'
import { AgentRunner } from '../src/agent/runner.js'
import { InMemoryRunJournal, JournalRecorder } from '../src/journal/journal.js'
import { restoreConversationLineage } from '../src/journal/tail-replay.js'
import { verifyRun } from '../src/journal/verify.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { defineTool, ToolRegistry } from '../src/tool/framework.js'
import type {
  AgentConfig,
  AgentPromptInput,
  ContentBlock,
  InFlightTaskCheckpoint,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  TokenUsage,
  ToolDefinition,
  ToolResultContent,
} from '../src/types.js'
import { agentFor, answer, atRest, stored, type WireMessage } from './helpers/session-kit.js'
import { useLab } from './helpers/session-lab.js'

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const user = (text: string): LLMMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text: string): LLMMessage => ({ role: 'assistant', content: [{ type: 'text', text }] })
const call = (id: string, input: Record<string, unknown> = {}): LLMMessage =>
  ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'work', input }] })
const result = (id: string, content: ToolResultContent, ...more: ContentBlock[]): LLMMessage =>
  ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }, ...more] })

/** `length` characters that begin with `mark`. */
const english = (length: number, mark = ''): string => `${mark} ${'and so on '.repeat(length / 10 + 1)}`.slice(0, length)
const chinese = (length: number, mark = ''): string => `${mark}${'今天天气很好适合出门散步'.repeat(length / 12 + 1)}`.slice(0, length)

const textOf = (messages: readonly LLMMessage[]): string => JSON.stringify(messages)
const shape = (messages: readonly LLMMessage[]): string[] => messages.map(({ role, content }) =>
  `${role}: ${content.map((block) => (block.type === 'text' ? block.text.trim() : block.type)).join(' + ')}`)

// ---------------------------------------------------------------------------
// A model
// ---------------------------------------------------------------------------

interface Asked {
  readonly purpose: 'answer' | 'summary'
  readonly messages: LLMMessage[]
  readonly options: LLMChatOptions
  /** What a provider would count for it. */
  readonly tokens: number
}

/** A token for each Chinese character and for four others, prompt and tools included, and 1,600 for a picture. */
function countTokens(messages: readonly LLMMessage[], { systemPrompt, tools }: LLMChatOptions): number {
  let pictures = 0
  const text = JSON.stringify([systemPrompt, tools, messages], (_key, value: { type?: unknown } | null | undefined) => {
    if (value?.type !== 'image') return value
    pictures++
    return null
  })
  const wide = text.match(/\p{Script=Han}/gu)?.length ?? 0
  return Math.ceil(wide + (text.length - wide) / 4) + pictures * 1_600
}

/** Why a provider would refuse `messages`, if it would. */
function refusal(messages: readonly LLMMessage[]): string | undefined {
  for (const [i, { role, content }] of messages.entries()) {
    if (role !== (i % 2 === 0 ? 'user' : 'assistant')) return `message ${i} is not for the ${role} to send`
    if (content.length === 0) return `message ${i} is empty`
    const calls = messages[i - 1]?.content.flatMap((block) => block.type === 'tool_use' ? block.id : []) ?? []
    const results = content.slice(0, calls.length).map((block) => block.type === 'tool_result' && block.tool_use_id)
    if (results.join() !== calls.join()) return `message ${i} does not begin with the results of ${calls.join()}`
    if (content.slice(calls.length).some(({ type }) => type === 'tool_result')) return `message ${i} has results nobody asked for`
  }
  return undefined
}

const reply = (content: ContentBlock[], usage: TokenUsage): LLMResponse => ({
  id: 'r', model: 'mock', content, usage,
  stop_reason: content.some(({ type }) => type === 'tool_use') ? 'tool_use' : 'end_turn',
})

/** Answers with text or blocks, and reports what it counted unless told otherwise. */
function modelWith(
  answer: (asked: Asked, n: number) => string | ContentBlock[] | Promise<string | ContentBlock[]>,
  { report = (tokens) => tokens, hidden = 0 }: {
    readonly report?: (tokens: number) => number
    /** Tokens of every request that nobody but the provider knows of. */
    readonly hidden?: number
  } = {},
) {
  const asked: Asked[] = []
  const chat = async (messages: LLMMessage[], options: LLMChatOptions) => {
    const refused = refusal(messages)
    if (refused !== undefined) throw new Error(`400 ${refused}`)
    const first = messages[0]!.content[0]!
    const request: Asked = {
      purpose: first.type === 'text' && first.text.startsWith('Summarize the following') ? 'summary' : 'answer',
      messages: structuredClone(messages),
      options,
      tokens: countTokens(messages, options) + hidden,
    }
    asked.push(request)
    const given = await answer(request, asked.length)
    const content: ContentBlock[] = typeof given === 'string' ? [{ type: 'text', text: given }] : given
    const inputTokens = report(request.tokens)
    return reply(content, { input_tokens: inputTokens, output_tokens: inputTokens > 0 ? 10 : 0 })
  }
  const adapter: LLMAdapter = { name: 'scripted', chat, async *stream() { throw new Error('not streamed') } }
  const of = (purpose: Asked['purpose']) => asked.filter((request) => request.purpose === purpose)
  return { adapter, asked, of }
}

function tool(execute: (input: Record<string, unknown>) => string | ToolResultContent, description = 'work'): ToolDefinition {
  return defineTool({
    name: 'work',
    description,
    inputSchema: z.object({}).passthrough(),
    execute: async (input) => {
      const output = execute(input)
      return typeof output === 'string' ? { data: output } : { data: 'media', modelOutput: output }
    },
  })
}

function equipment(work: ToolDefinition): [ToolRegistry, ToolExecutor] {
  const registry = new ToolRegistry()
  registry.register(work, { runtimeAdded: true })
  return [registry, new ToolExecutor(registry)]
}

function agentWith(adapter: LLMAdapter, config: Partial<AgentConfig> = {}, work = tool(() => 'ok')): Agent {
  return new Agent({ name: 'worker', model: 'mock', adapter, maxTurns: 1_000, ...config }, ...equipment(work))
}

const summarize = (maxTokens: number): Partial<AgentConfig> => ({ contextStrategy: { type: 'summarize', maxTokens } })

/** Where a conversation goes on from, without a call to the model on the way. */
const at = (conversationMessages: LLMMessage[], more: Partial<InFlightTaskCheckpoint> = {}): InFlightTaskCheckpoint => ({
  taskId: 't', assignee: 'worker', phase: 'awaiting_model', conversationMessages,
  messages: [], tokenUsage: { input_tokens: 0, output_tokens: 0 }, toolCalls: [], turns: 0, ...more,
})

/** Runs on from `state` and keeps what is saved. */
function runFrom(agent: Agent, state: InFlightTaskCheckpoint, loopHooks: LoopHooks = {}, abortSignal?: AbortSignal) {
  const saved: InFlightTaskCheckpoint[] = []
  const told: Compaction[] = []
  const run = agent.run([], {
    taskId: 't',
    resumeState: state,
    ...(abortSignal ? { abortSignal } : {}),
    onCheckpoint: (next) => { saved.push(structuredClone(next)) },
    loopHooks: { strictCheckpoints: true, ...loopHooks, onCompaction: async (compaction) => {
      told.push(compaction)
      await loopHooks.onCompaction?.(compaction)
    } },
  })
  return { run, saved, told }
}

/** A round for each of `inputs`, which is a run of its own that goes on from the last. Returns what was told. */
async function talk(agent: Agent, inputs: readonly AgentPromptInput[]): Promise<Compaction[]> {
  let state = at([])
  const all: Compaction[] = []
  for (const say of inputs) {
    let said = false
    const { run, saved, told } = runFrom(agent, { ...state, phase: 'awaiting_model', messages: [], turns: 0 }, {
      beforeModelCall: () => (said ? undefined : (said = true, { say })),
    })
    expect(await run).toMatchObject({ success: true })
    all.push(...told)
    const { finalOutput: _finalOutput, ...left } = saved.at(-1)!
    state = left
  }
  return all
}

/** Three exchanges of about 500 tokens, and a question after them. */
const past = [1, 2, 3].flatMap((n) => [user(english(1_000, `question ${n}`)), assistant(english(1_000, `answer ${n}`))])
const long = [...past, user('and now?')]
/** Under this limit nothing stays of it but the question. */
const LOW = 500

// ---------------------------------------------------------------------------

describe('without loop hooks', () => {
  const history = [
    user('plan the trip'), assistant('where to?'), user('somewhere warm, in March'), assistant('how about Malta?'), user('book it'),
  ]
  /** Everything a run sends, and everything it tells on the way. */
  async function runWith(contextStrategy: AgentConfig['contextStrategy']) {
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? `summary ${n}`
      : model.of('answer').length < 3 ? call(`c${model.of('answer').length}`).content : 'done', { report: () => 0 })
    const journal = new InMemoryRunJournal()
    const recorder = await JournalRecorder.open({ journal, runId: 'r', attempt: 1, enforceLineage: true })
    const told: string[] = []
    const { turns, messages } = await new AgentRunner(
      model.adapter, ...equipment(tool(() => 'done so far')), { model: 'mock', maxTurns: 3, contextStrategy },
    ).run(history, {
      taskId: 't',
      traceAgent: 'worker',
      journal: recorder,
      onMessage: (message) => { told.push(shape([message])[0]!) },
      onCheckpoint: ({ phase, turns: done, conversationMessages }) => {
        told.push(`saved ${phase}, ${done} turns, ${conversationMessages.length} messages`)
      },
    })
    await recorder.flush()
    const events = (await journal.readFrom(0)).slice(history.length).map((event) =>
      'turn' in event ? `${event.type} ${event.turn}` : event.type)
    return { requests: model.asked.map((asked) => asked.messages), told, events, turns, messages: shape(messages) }
  }
  const step = (turn: number, before: string[] = []) => [
    `turn/start ${turn}`, ...before, `llm/request ${turn}`, 'assistant/message', 'tool/call', 'tool/result', 'user/message', `turn/end ${turn}`,
  ]
  /** Two steps and an answer, by the length of the conversation whenever it is saved. */
  const toldWith = (lengths: number[]) => {
    const saved = (phase: string, turns: number) => `saved ${phase}, ${turns} turns, ${lengths.shift()} messages`
    return [
      ...[1, 2].flatMap((turn) => [
        'assistant: tool_use', saved('executing_tools', turn), saved('executing_tools', turn),
        'user: tool_result', saved('awaiting_model', turn),
      ]),
      'assistant: done', saved('completed', 3),
    ]
  }

  // Both were recorded before loop hooks could change what a strategy does.
  it('sends and tells what it always has around a summary', async () => {
    const { requests, told, events, turns, messages } = await runWith({ type: 'summarize', maxTokens: 22 })
    expect(requests).toEqual([
      history,
      [...history, call('c1'), result('c1', 'done so far')],
      [{
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Summarize the following conversation history for an LLM.\n'
              + '- Preserve user goals, constraints, and decisions.\n'
              + '- Keep key tool outputs and unresolved questions.\n'
              + '- Use concise bullets.\n'
              + '- Do not fabricate details.',
          },
          {
            type: 'text',
            text: '\n\nConversation:\n'
              + '{"role":"assistant","content":[{"type":"text","text":"where to?"}]}\n'
              + '{"role":"user","content":[{"type":"text","text":"somewhere warm, in March"}]}\n'
              + '{"role":"assistant","content":[{"type":"text","text":"how about Malta?"}]}\n'
              + '{"role":"user","content":[{"type":"text","text":"book it"}]}',
          },
        ],
      }],
      [
        user('plan the trip'),
        call('c1'),
        result('c1', 'done so far', { type: 'text', text: '[Conversation summary]\nsummary 3\n\n' }),
        call('c2'),
        result('c2', 'done so far'),
      ],
    ])
    expect(events).toEqual([
      ...step(1), ...step(2),
      'turn/start 3', 'context/replace', 'llm/request 3', 'assistant/message', 'turn/end 3',
    ])
    expect(told).toEqual(toldWith([6, 6, 7, 8, 8, 9, 6]))
    expect(turns).toBe(3)
    expect(messages).toEqual(['assistant: tool_use', 'user: tool_result', 'assistant: tool_use', 'user: tool_result', 'assistant: done'])
  })

  it('sends and tells what it always has with a sliding window', async () => {
    const notice = (turns: number): ContentBlock =>
      ({ type: 'text', text: `[Earlier conversation history truncated — ${turns} turn(s) removed]\n\n` })
    const { requests, told, events, turns } = await runWith({ type: 'sliding-window', maxTurns: 1 })
    expect(requests).toEqual([
      [
        user('plan the trip'),
        assistant('how about Malta?'),
        { role: 'user', content: [notice(2), { type: 'text', text: 'book it' }] },
      ],
      [user('plan the trip'), call('c1'), result('c1', 'done so far', notice(2))],
      [user('plan the trip'), call('c2'), result('c2', 'done so far', notice(1))],
    ])
    expect(events).toEqual([
      ...step(1, ['context/replace']), ...step(2, ['context/replace']),
      'turn/start 3', 'context/replace', 'llm/request 3', 'assistant/message', 'turn/end 3',
    ])
    expect(told).toEqual(toldWith([4, 4, 5, 4, 4, 5, 4]))
    expect(turns).toBe(3)
  })
})

// ---------------------------------------------------------------------------

describe('a summary', () => {
  it('is saved with what it replaced before anything else happens', async () => {
    const order: string[] = []
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    const { run, saved, told } = runFrom(agentWith(model.adapter, summarize(LOW)), at(long), {
      beforeModelCall: ({ turn }) => { order.push(`may I, turn ${turn}`) },
      onModelCall: ({ purpose, turn, model: name }) => { order.push(`${purpose} of turn ${turn} to ${name}`) },
      onModelUsage: ({ purpose }) => { order.push(`paid ${purpose}, saved ${saved.length}`) },
      onCompaction: () => { order.push(`told, saved ${saved.length}`) },
    })

    expect((await run).output).toBe('fine')
    expect(order).toEqual([
      'may I, turn 1', 'summary of turn 1 to mock', 'paid summary, saved 0', 'told, saved 0',
      'may I, turn 1', 'answer of turn 1 to mock', 'paid answer, saved 1',
    ])
    expect(told).toEqual([{ turn: 1, strategy: 'summarize', replaced: 6, summary: 'short' }])
    expect(saved).toHaveLength(2)
    expect(saved[0]).toMatchObject({ phase: 'awaiting_model', turns: 0 })
    expect(shape(saved[0]!.conversationMessages)).toEqual(['user: [Conversation summary]\nshort + and now?'])
    expect(saved[0]!.tokenUsage.input_tokens).toBe(model.of('summary')[0]!.tokens)
    expect(model.of('answer')[0]!.messages).toEqual(saved[0]!.conversationMessages)
  })

  it('is not made again when the answer fails', async () => {
    const model = modelWith(({ purpose }, n) => {
      if (purpose === 'summary') return 'short'
      if (n === 2) throw Object.assign(new Error('503'), { status: 503 })
      return 'fine'
    })
    const first = runFrom(agentWith(model.adapter, summarize(LOW)), at(long))
    expect((await first.run).success).toBe(false)
    // Another program, which knows nothing but what was saved.
    const second = runFrom(agentWith(model.adapter, summarize(LOW)), first.saved.at(-1)!)

    expect((await second.run).output).toBe('fine')
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary', 'answer', 'answer'])
    expect(model.asked[2]!.messages).toEqual(model.asked[1]!.messages)
    expect(second.told).toEqual([])
  })

  it('can finish while somebody speaks, and the next call to the model knows what was said', async () => {
    const heard: string[] = []
    let asking: string | undefined
    const speak = (words: string) => {
      // What a session does: only an answer that does not know of the words is void.
      expect(asking).toBe('summary')
      heard.push(words)
    }
    const model = modelWith(({ purpose }) => {
      if (purpose === 'summary') speak('only the last one')
      return purpose === 'summary' ? 'short' : 'fine'
    })
    const { run, saved } = runFrom(agentWith(model.adapter, summarize(LOW)), at(long), {
      onModelCall: ({ purpose }) => { asking = purpose },
      beforeModelCall: (): ModelCallPlan | undefined => heard.length > 0 ? { say: heard.splice(0).join() } : undefined,
    })

    expect((await run).output).toBe('fine')
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary', 'answer'])
    expect(shape(model.asked[1]!.messages)).toEqual(['user: [Conversation summary]\nshort + and now? + only the last one'])
    expect(saved.map(({ conversationMessages }) => shape(conversationMessages).at(-1))).toEqual([
      'user: [Conversation summary]\nshort + and now?',
      'user: [Conversation summary]\nshort + and now? + only the last one',
      'assistant: fine',
    ])
  })

  it('is kept when the run is cancelled right after it, and not when that happens before it is done', async () => {
    const cancelled = async (when: 'during' | 'after') => {
      const cancel = new AbortController()
      const model = modelWith(({ purpose }) => {
        if (when === 'during') cancel.abort()
        if (cancel.signal.aborted) throw new Error('aborted')
        return purpose === 'summary' ? 'short' : 'fine'
      })
      const { run, saved } = runFrom(agentWith(model.adapter, summarize(LOW)), at(long), {
        onCompaction: () => cancel.abort(),
      }, cancel.signal)
      expect((await run).status?.code).toBe('cancelled')
      expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary'])
      return saved.map(({ conversationMessages }) => shape(conversationMessages))
    }
    expect(await cancelled('during')).toEqual([])
    expect(await cancelled('after')).toEqual([['user: [Conversation summary]\nshort + and now?']])
  })

  it.each([
    ['onModelCall', 0], ['onCompaction', 1],
  ] as const)('ends the run with the error of %s, before the next request', async (hook, requests) => {
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    const broken = new Error('store closed')
    const { run, saved } = runFrom(agentWith(model.adapter, summarize(LOW)), at(long), {
      [hook]: () => { throw broken },
    })

    expect(await run).toMatchObject({ error: broken, errorInfo: { kind: 'callback' } })
    expect(model.asked).toHaveLength(requests)
    expect(saved).toEqual([])
  })

  it('is followed by no answer when it cannot be saved', async () => {
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    const full = new Error('disk full')
    const failed = await agentWith(model.adapter, summarize(LOW)).run([], {
      taskId: 't',
      resumeState: at(long),
      onCheckpoint: () => { throw full },
      loopHooks: { strictCheckpoints: true },
    })

    expect(failed.error).toBe(full)
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary'])
  })

  it('is not made when the next call to the model is declined, be it the first or another one', async () => {
    const upTo = async (calls: number) => {
      // Enough for three summaries.
      const history = Array.from({ length: 25 }, (_, i) => (i % 2 === 0 ? user : assistant)(english(2_000, `${i}`)))
      const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
      let asks = 0
      const { run, saved } = runFrom(agentWith(model.adapter, summarize(4_000)), at(history), {
        beforeModelCall: () => (++asks > calls ? { stop: true } : undefined),
      })
      expect((await run).status?.code).toBe(calls < 4 ? 'cancelled' : 'ok')
      // It stops at what has been paid for.
      expect(saved.at(-1)!.tokenUsage.input_tokens).toBe(model.asked.reduce((sum, { tokens }) => sum + tokens, 0))
      return model.asked.map(({ purpose }) => purpose)
    }
    expect(await upTo(0)).toEqual([])
    expect(await upTo(1)).toEqual(['summary'])
    expect(await upTo(2)).toEqual(['summary', 'summary'])
    expect(await upTo(4)).toEqual(['summary', 'summary', 'summary', 'answer'])
  })

  it('is no turn, so it does not use up maxTurns', async () => {
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? 'short' : call(`c${n}`).content)
    const agent = agentWith(model.adapter, { maxTurns: 10, ...summarize(1_500) }, tool(() => english(2_000)))
    const { run, saved, told } = runFrom(agent, at([user('go')]))
    await run
    expect(model.of('answer')).toHaveLength(10)
    expect(saved.at(-1)!.turns).toBe(10)
    // Each is of the turn that it made room for.
    expect(told.map(({ turn }) => turn)).toEqual([4, 6, 8, 10])
  })

  it('may be followed by an answer from another agent, which does not make it again', async () => {
    const old = modelWith(() => 'short')
    const fresh = modelWith(() => 'fine')
    let n = 0
    const next = agentWith(fresh.adapter, { ...summarize(LOW), systemPrompt: 'new' })
    const { run } = runFrom(agentWith(old.adapter, summarize(LOW)), at(long), {
      beforeModelCall: () => (++n > 1 ? { agent: next } : undefined),
    })

    expect((await run).output).toBe('fine')
    expect([old.asked.length, fresh.asked.length, n]).toEqual([1, 1, 2])
    expect(shape(fresh.asked[0]!.messages)).toEqual(['user: [Conversation summary]\nshort + and now?'])
  })
})

// ---------------------------------------------------------------------------

describe('what a summary replaces', () => {
  /** The history after one summary that says `answer`, and the request for it. */
  async function summarized(history: LLMMessage[], maxTokens: number, answer = 'short') {
    const model = modelWith(({ purpose }) => purpose === 'summary' ? answer : 'fine')
    const { run, saved, told } = runFrom(agentWith(model.adapter, summarize(maxTokens)), at(history))
    expect((await run).output).toBe('fine')
    return { model, saved, told, asked: textOf(model.of('summary').flatMap(({ messages }) => messages)) }
  }

  it('is the oldest part, and the last turns stay as they are', async () => {
    const { saved, asked, told } = await summarized(long, 1_200)
    expect(told).toMatchObject([{ replaced: 4 }])
    expect(saved[0]!.conversationMessages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '[Conversation summary]\nshort\n\n' }, ...long[4]!.content] },
      ...long.slice(5),
    ])
    expect(['question 1', 'answer 1', 'question 2', 'answer 2', 'question 3', 'answer 3', 'and now?'].filter((words) => asked.includes(words)))
      .toEqual(['question 1', 'answer 1', 'question 2', 'answer 2'])
  })

  it('takes in the summary before it, so there is only ever one', async () => {
    const before: LLMMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '[Conversation summary]\nthey like Malta\n\n' }, ...past[0]!.content] },
      ...past.slice(1),
      user('and now?'),
    ]
    const { model, saved, told } = await summarized(before, LOW, 'they still like Malta')

    const request = model.of('summary')[0]!.messages[0]!.content[0]!
    expect(request).toMatchObject({ text: expect.stringContaining('\n\nEarlier summary:\nthey like Malta\n\nConversation:\n{"role":"user"') })
    expect(shape(saved[0]!.conversationMessages)).toEqual(['user: [Conversation summary]\nthey still like Malta + and now?'])
    expect(told).toMatchObject([{ replaced: 6, summary: 'they still like Malta' }])
  })

  it('includes calls with their results, never one without the other', async () => {
    const rounds = Array.from({ length: 12 }, (_, i) => [call(`c${i}`, { i }), result(`c${i}`, english(600, `result ${i}`))]).flat()
    // The model would refuse half a turn.
    for (let maxTokens = 700; maxTokens < 2_400; maxTokens += 50) {
      const { saved } = await summarized([user('go'), ...rounds], maxTokens)
      expect(refusal(saved[0]!.conversationMessages)).toBeUndefined()
    }
  })

  it('leaves what the user said as long as the model is working on it', async () => {
    const steps = (from: number, to: number) => Array.from({ length: to - from }, (_, i) =>
      [call(`c${from + i}`), result(`c${from + i}`, english(600, `result ${from + i}`))]).flat()
    const { saved } = await summarized([
      ...past.slice(0, 2), user('sort the letters, newest first'),
      ...steps(0, 3), call('c3'), result('c3', english(600), { type: 'text', text: 'only those from May' }), ...steps(4, 9),
    ], 1_500)

    const [first, ...others] = saved[0]!.conversationMessages
    expect(shape([first!])).toEqual(['user: [Conversation summary]\nshort + sort the letters, newest first + only those from May'])
    expect(shape(others).every((line) => /^(assistant: tool_use|user: tool_result)$/.test(line))).toBe(true)
    expect(others.length).toBeGreaterThan(0)

    // The next summary does not touch them either, until there is something else to work on.
    const again = await summarized([...saved[0]!.conversationMessages, ...steps(10, 16)], 1_500)
    expect(shape(again.saved[0]!.conversationMessages.slice(0, 1))).toEqual(shape([first!]))
    const later = await summarized([
      ...saved[0]!.conversationMessages, ...steps(10, 16), assistant('sorted'), user('thanks, what is next?'),
    ], 1_500)
    expect(textOf(later.saved[0]!.conversationMessages)).not.toContain('only those from May')
    expect(shape(later.saved[0]!.conversationMessages).at(-1)).toContain('thanks, what is next?')
  })

  it('also takes what the user said when that is long itself, and leaves the rest of it', async () => {
    const { saved, asked } = await summarized([
      user(english(4_000, 'the whole contract')),
      call('c0'), result('c0', english(2_000), { type: 'text', text: 'only page one' }),
      call('c1'), result('c1', english(600)),
      call('c2'), result('c2', english(600)),
    ], 1_500)
    expect(asked).toContain('the whole contract')
    expect(shape(saved[0]!.conversationMessages)[0]).toBe('user: [Conversation summary]\nshort + only page one')
  })

  it('leaves a short instruction rather than the many pictures it came with', async () => {
    const picture: ContentBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }
    const { saved } = await summarized([
      { role: 'user', content: [{ type: 'text', text: 'sort these by date' }, ...Array<ContentBlock>(12).fill(picture)] },
      ...Array.from({ length: 8 }, (_, i) => [call(`c${i}`), result(`c${i}`, english(6_000))]).flat(),
    ], 20_000)
    const [first] = shape(saved[0]!.conversationMessages)
    expect(first).toMatch(/^user: \[Conversation summary\]\nshort \+ sort these by date( \+ image)+$/)
    expect(first!.match(/image/g)!.length).toBeLessThan(4)
  })

  it.each([
    [undefined, 4_096], [1_000, 1_000], [50_000, 7_500],
  ])('is asked for in a length that the output limit allows: %s', async (maxTokens, most) => {
    const history = Array.from({ length: 41 }, (_, i) => (i % 2 === 0 ? user : assistant)(english(8_000, `${i}`)))
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    const { run } = runFrom(agentWith(model.adapter, { ...summarize(60_000), ...(maxTokens ? { maxTokens } : {}) }), at(history))
    expect((await run).output).toBe('fine')
    const told = Number(/Stay under (\d+) tokens/.exec(textOf(model.of('summary')[0]!.messages))![1])
    expect(told).toBeLessThanOrEqual(most)
    expect(told).toBeGreaterThan(most * 0.95)
  })

  it('is read without pictures and thinking', async () => {
    const data = 'QUJD'.repeat(2_000)
    const { asked } = await summarized([
      { role: 'user', content: [{ type: 'text', text: english(1_500) }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'let me think', signature: 'c2ln'.repeat(500), provenance: 'anthropic' }, ...call('c0').content] },
      result('c0', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }]),
      assistant(english(1_500)),
      user('and now?'),
    ], 800)
    expect(asked).toContain('[image: image/png]')
    expect(asked).not.toMatch(/QUJDQUJD|let me think|c2lnc2ln/)
  })

  it('is not lost when the model says nothing', async () => {
    const before: LLMMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '[Conversation summary]\nthey like Malta\n\n' }, ...past[0]!.content] },
      ...past.slice(1),
      user('and now?'),
    ]
    const { saved, told } = await summarized(before, LOW, '  ')
    expect(told[0]!.summary).toContain('they like Malta')
    expect(told[0]!.summary).toContain('question 1')
    expect(textOf(saved[0]!.conversationMessages).length).toBeLessThan(textOf(before).length / 2)
  })

  it('always takes more than its summary does, however long the model writes', async () => {
    const answer = '🙂'.repeat(20_000)
    const { saved, model } = await summarized(long, LOW, answer)
    const left = saved[0]!.conversationMessages
    expect(countTokens(left, model.of('answer')[0]!.options)).toBeLessThan(LOW)
    // No half of a character, which a provider would refuse.
    expect(textOf(left)).not.toMatch(/\\ud[89a-f]/)
    expect(shape(left).at(-1)).toContain('and now?')
  })
})

// ---------------------------------------------------------------------------
// Whole conversations
// ---------------------------------------------------------------------------

interface Talk {
  readonly rounds: number
  readonly maxTokens: number
  /** What the user says in a round. */
  readonly words: (round: number) => string
  /** How often the model uses its tool in a round, and what that returns. */
  readonly steps: (round: number) => number
  readonly output: (round: number, step: number) => string
  readonly answer: (round: number) => string
  readonly config?: Partial<AgentConfig>
  readonly hooks?: LoopHooks
  readonly work?: string
  /** True when the power goes at this step, of all that are taken. */
  readonly cut?: (step: number) => boolean
  /** Sees every request, which is not kept. */
  readonly watch?: (asked: Asked, round: number) => void
}

/** What survives a power cut. It is written in one go, so all of it does or nothing. */
interface Kept {
  readonly state?: InFlightTaskCheckpoint
  /** Rounds whose words are in `state`, and those that are answered. */
  readonly said: number
  readonly answered: number
  readonly history: readonly Compaction[]
}

/**
 * Talks as a session does: one run of the loop per round, and after a power cut
 * another one from what was kept. The model looks at nothing but the last message,
 * so the same conversation has to come out whatever happens on the way.
 */
async function converse({
  rounds, maxTokens, words, steps, output, answer, config, hooks, work, cut, watch,
}: Talk) {
  let kept = JSON.stringify({ said: 0, answered: 0, history: [] } satisfies Kept)
  let round = 0
  let taken = 0
  let cuts = 0
  let summaryUnderWay = false
  let lostSummaries = 0
  /** What is wrong with the first checkpoint that a provider would refuse. */
  let unfit: string | undefined
  let on = true
  /** Everything passes here, and nothing does between a cut and the next start. */
  const step = (): void => {
    if (on && cut?.(++taken)) {
      on = false
      cuts++
      if (summaryUnderWay) lostSummaries++
    }
    if (!on) throw new Error('no power')
  }

  const asked: Array<Pick<Asked, 'purpose' | 'tokens'>> = []
  const model = modelWith((request) => {
    model.asked.length = 0
    asked.push({ purpose: request.purpose, tokens: request.tokens })
    watch?.(request, round)
    step()
    if (request.purpose === 'summary') return `summary ${textOf(request.messages).length}`
    const { content } = request.messages.at(-1)!
    const done = Math.max(0, ...content.map((block) => block.type === 'tool_result' ? Number(block.tool_use_id.split('.')[1]) : 0))
    return done < steps(round)
      ? call(`c${round}.${done + 1}`, { step: done + 1 }).content
      : answer(round)
  })
  const agent = agentWith(model.adapter, { ...summarize(maxTokens), ...config }, tool(({ step: n }) => {
    step()
    return output(round, n as number)
  }, work))
  const spent: ModelCallUsage[] = []

  for (;;) {
    const { state, said, answered, history } = JSON.parse(kept) as Kept
    if (answered === rounds) {
      expect(unfit).toBeUndefined()
      const of = (purpose: Asked['purpose']) => asked.filter((request) => request.purpose === purpose)
      return { asked, of, history, spent, cuts, lostSummaries, conversation: state!.conversationMessages }
    }
    on = true
    summaryUnderWay = false
    round = answered + 1
    let heard = said === round
    const told: Compaction[] = []
    const { finalOutput: _finalOutput, ...left } = state ?? at([])
    await agent.run([], {
      taskId: 't',
      resumeState: heard ? left : { ...left, phase: 'awaiting_model', messages: [], toolCalls: [], turns: 0 },
      onCheckpoint: (next) => {
        step()
        // Whoever goes on from here can send it as it is.
        const last = next.conversationMessages.at(-1)!.role
        unfit ??= refusal(next.conversationMessages)
          ?? (last === (next.phase === 'awaiting_model' ? 'user' : 'assistant') ? undefined : `${next.phase} after the ${last}`)
        kept = JSON.stringify({
          state: next,
          said: heard ? round : said,
          answered: next.phase === 'completed' ? round : answered,
          history: [...history, ...told],
        } satisfies Kept)
        summaryUnderWay = false
        step()
      },
      loopHooks: {
        ...hooks,
        strictCheckpoints: true,
        beforeModelCall: () => {
          step()
          if (heard) return undefined
          heard = true
          return { say: words(round) }
        },
        onModelCall: ({ purpose }) => {
          summaryUnderWay = purpose === 'summary'
          step()
        },
        onModelUsage: (usage) => {
          spent.push(usage)
          step()
        },
        onCompaction: (compaction) => {
          step()
          told.push(compaction)
        },
      },
    })
    if (on) expect((JSON.parse(kept) as Kept).answered).toBe(round)
  }
}

/** Lengths that differ a lot, and are the same every time. */
const varied = (base: number, n: number): number => Math.round(base * (0.4 + ((n * 7_919) % 97) / 60))
const ordinary: Omit<Talk, 'rounds' | 'maxTokens'> = {
  words: (round) => english(varied(800, round), `question ${round}`),
  steps: (round) => round % 4,
  output: (round, step) => english(varied(1_600, round + step), `result ${round}.${step}`),
  answer: (round) => english(varied(600, round), `answer ${round}`),
}
const longest = (asked: ReadonlyArray<Pick<Asked, 'tokens'>>): number => Math.max(0, ...asked.map(({ tokens }) => tokens))
const total = (asked: ReadonlyArray<Pick<Asked, 'tokens'>>): number => asked.reduce((sum, { tokens }) => sum + tokens, 0)

describe('a conversation of 500 rounds', () => {
  const talk: Talk = { ...ordinary, rounds: 500, maxTokens: 8_000 }
  let uncut: ReturnType<typeof converse> | undefined
  const whole = () => uncut ??= converse(talk)

  it('never sends more than its limit, and can say what its summaries cost', async () => {
    const { of, history, spent, conversation } = await whole()

    expect(of('answer')).toHaveLength(500 + 750)
    expect(longest(of('answer'))).toBeGreaterThan(7_000)
    expect(longest(of('answer'))).toBeLessThanOrEqual(8_000)
    expect(longest(of('summary'))).toBeLessThanOrEqual(8_000)

    // Each was paid for once and told about once, with what it says.
    const paid = spent.filter(({ purpose }) => purpose === 'summary')
    expect(paid.map(({ usage }) => usage.input_tokens)).toEqual(of('summary').map(({ tokens }) => tokens))
    expect(history).toHaveLength(paid.length)
    expect(history.every(({ strategy, summary }) => strategy === 'summarize' && summary!.startsWith('summary '))).toBe(true)
    expect(paid.length).toBeGreaterThan(50)
    expect(total(of('summary'))).toBeLessThan(total(of('answer')) / 10)

    // What is left is the last summary and a few rounds, and the rest went into summaries.
    expect(textOf(conversation).match(/summary \d+/g)).toEqual([history.at(-1)!.summary])
    const gone = history.reduce((sum, { replaced }) => sum + replaced, 0)
    expect(gone + conversation.length).toBeGreaterThanOrEqual(2 * of('answer').length)
    expect(conversation.length).toBeLessThan(60)
  })

  it('comes out the same with the power cut a hundred times, and makes no summary twice', async () => {
    let random = 1
    const broken = await converse({ ...talk, cut: () => (random = (random * 48_271) % 2_147_483_647) % 90 === 0 })
    const { history, conversation, of } = await whole()

    expect(broken.cuts).toBeGreaterThan(100)
    expect(broken.lostSummaries).toBeGreaterThan(0)
    expect(broken.history).toEqual(history)
    expect(broken.conversation).toEqual(conversation)
    expect(longest(broken.asked)).toBeLessThanOrEqual(8_000)
    // Only those that were under way when the power went.
    expect(broken.of('summary').length).toBeLessThanOrEqual(of('summary').length + broken.lostSummaries)
  })
})

describe('what does not fit', () => {
  it.each([
    ['English', english, 12_000], ['Chinese', chinese, 40_000],
  ])('sends first words of 60,000 characters no more after ten rounds: %s', async (_name, write, maxTokens) => {
    const first = write(60_000, 'the whole letter')
    const carried = new Set<number>()
    const { of } = await converse({
      ...ordinary,
      rounds: 12,
      maxTokens,
      words: (round) => round === 1 ? first : write(400, `question ${round}`),
      steps: () => 0,
      answer: (round) => write(300, `answer ${round}`),
      watch: ({ purpose, messages }, round) => {
        if (purpose === 'answer' && textOf(messages).includes(first.slice(0, 1_000))) carried.add(round)
      },
    })

    // With them as the last words, and once more, as one exchange is not summarized yet.
    expect([...carried]).toEqual([1, 2])
    expect(longest(of('answer').slice(-10))).toBeLessThan(maxTokens)
    expect(longest(of('summary'))).toBeLessThanOrEqual(maxTokens)
  })

  it('stays under the limit by the count of the provider, where a character is a token', async () => {
    const { of } = await converse({
      rounds: 120,
      maxTokens: 10_000,
      words: (round) => chinese(varied(400, round), `第${round}问`),
      steps: (round) => round % 3,
      output: (round, step) => chinese(varied(1_500, round + step), `结果${round}`),
      answer: (round) => chinese(varied(300, round), `答${round}`),
      config: { systemPrompt: chinese(1_500) },
    })
    expect(longest(of('answer'))).toBeGreaterThan(8_000)
    expect(longest(of('answer'))).toBeLessThanOrEqual(10_000)
    expect(longest(of('summary'))).toBeLessThanOrEqual(10_000)
  })

  it('takes several summaries when there is more than one request holds, and keeps each', async () => {
    const history = [...Array.from({ length: 30 }, (_, i) => [
      user(english(2_000, `question ${i}`)), assistant(english(2_000, `answer ${i}`)),
    ]).flat(), user('and now?')]
    // 30,000 tokens, for instance because the limit was another one before.
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? `part ${n}` : 'fine')
    const { run, saved, told } = runFrom(agentWith(model.adapter, summarize(8_000)), at(history))
    expect((await run).output).toBe('fine')

    const count = model.of('summary').length
    expect(count).toBeGreaterThan(2)
    expect(model.asked.map(({ purpose }) => purpose)).toEqual([...Array<string>(count).fill('summary'), 'answer'])
    expect(longest(model.asked)).toBeLessThanOrEqual(8_000)
    expect(told.map(({ summary }) => summary)).toEqual(Array.from({ length: count }, (_, i) => `part ${i + 1}`))
    expect(saved).toHaveLength(count + 1)
    // Each goes on where the last one ended, and has what that one said.
    const requests = model.of('summary').map(({ messages }) => textOf(messages))
    const read = requests.flatMap((text) => text.match(/question \d+/g)!)
    expect(read).toEqual(read.map((_, i) => `question ${i}`))
    requests.slice(1).forEach((text, i) => expect(text).toContain(`Earlier summary:\\npart ${i + 1}\\n`))

    // From the second on, if the power went after that.
    const again = modelWith(({ purpose }, n) => purpose === 'summary' ? `part ${n + 2}` : 'fine')
    const rest = runFrom(agentWith(again.adapter, summarize(8_000)), saved[1]!)
    await rest.run
    expect(rest.saved.at(-1)!.conversationMessages).toEqual(saved.at(-1)!.conversationMessages)
    expect(again.of('summary')).toHaveLength(count - 2)
  })

  it('cuts a result that is longer than a request may be, and shows both of its ends', async () => {
    const output = `BEGIN ${english(200_000)} END`
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    const { run } = runFrom(agentWith(model.adapter, summarize(8_000)), at([
      user('read it'), call('c1', { path: 'log' }), result('c1', output), assistant('It says so.'), user('and now?'),
    ]))
    expect((await run).output).toBe('fine')

    const [request] = model.of('summary')
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary', 'answer'])
    expect(request!.tokens).toBeLessThanOrEqual(8_000)
    expect(request!.tokens).toBeGreaterThan(5_000)
    expect(textOf(request!.messages)).toMatch(/read it.*BEGIN.*truncated \d+ characters.*END/)
  })

  it('pays for no summary in vain when the last words alone are longer than the limit', async () => {
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? 'short' : n < 4 ? call(`c${n}`).content : 'fine')
    const huge = english(60_000, 'the whole letter')
    const { run, told } = runFrom(agentWith(model.adapter, summarize(8_000)), at([
      user('hello'), assistant('hi'), user('how are you?'), assistant('fine'), user(huge),
    ]))
    expect((await run).output).toBe('fine')

    // Nothing else would make room, so the provider gets to say something about it.
    expect(model.asked[0]!.tokens).toBeGreaterThan(15_000)
    // Once the model has seen them they can go, with one summary for good.
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['answer', 'summary', 'answer', 'answer'])
    expect(told).toHaveLength(1)
    expect(longest(model.asked.slice(2))).toBeLessThan(2_000)
  })

  it('pays for few summaries when the tools alone take more than the limit', async () => {
    const tools = 9_000
    const { of } = await converse({ ...ordinary, rounds: 200, maxTokens: 8_000, work: english(4 * tools) })
    expect(of('answer').length).toBe(500)
    // Every request is over the limit, and still not every one has a summary before it.
    expect(of('answer').every(({ tokens }) => tokens > 8_000)).toBe(true)
    expect(of('summary').length).toBeLessThan(200)
    expect(total(of('summary'))).toBeLessThan(total(of('answer')) / 10)
    expect(longest(of('answer'))).toBeLessThan(tools + 5_000)
  })

  it.each([
    ['pictures', { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }, ''],
    ['thinking of which there is only the signature', undefined, 'x'.repeat(5_000)],
  ] as Array<[string, ContentBlock | undefined, string]>)('sees what hardly shows in the text: %s', async (_name, picture, signature) => {
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? 'short' : [
      ...(signature ? [{ type: 'reasoning' as const, text: '', signature: `${n}${signature}`, provenance: 'anthropic' as const }] : []),
      { type: 'text', text: 'I see.' },
    ])
    const input: ContentBlock[] = [{ type: 'text', text: 'and this?' }, ...(picture ? [picture] : [])]
    await talk(agentWith(model.adapter, summarize(10_000)), Array<ContentBlock[]>(100).fill(input))
    // All the text there is would fit.
    expect(longest(model.of('answer'))).toBeGreaterThan(8_000)
    expect(longest(model.of('answer'))).toBeLessThan(11_000)
    expect(model.of('summary').length).toBeLessThan(40)
  })

  it('goes on until it fits by the count of the provider, not only by what can be seen from here', async () => {
    const history = Array.from({ length: 41 }, (_, i) => (i % 2 === 0 ? user : assistant)(english(2_000, `${i}`)))
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? `part ${n}` : 'fine', { hidden: 4_000 })
    const { run } = runFrom(agentWith(model.adapter, summarize(10_000)), at(history, {
      lastRequest: { messageCount: 40, inputTokens: countTokens(history.slice(0, 40), { model: 'mock' }) + 4_000 },
    }))
    expect((await run).output).toBe('fine')
    expect(longest(model.of('answer'))).toBeLessThanOrEqual(10_000)
    // Without the tokens that do not show, one less would have done.
    expect(model.of('summary')).toHaveLength(3)
  })

  it('looks again when more was said in the meantime than there is room for', async () => {
    const history = Array.from({ length: 21 }, (_, i) => (i % 2 === 0 ? user : assistant)(english(2_000, `${i}`)))
    const pasted = chinese(7_000, '这是全文')
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    let asks = 0
    const { run, told } = runFrom(agentWith(model.adapter, summarize(10_000)), at(history, {
      lastRequest: { messageCount: 20, inputTokens: countTokens(history.slice(0, 20), { model: 'mock' }) },
    }), { beforeModelCall: () => (++asks === 2 ? { say: pasted } : undefined) })

    expect((await run).output).toBe('fine')
    expect(told).toHaveLength(2)
    expect(textOf(model.of('answer')[0]!.messages)).toContain(pasted)
    expect(longest(model.asked)).toBeLessThanOrEqual(10_000)
  })

  it('counts the prompt and the tools before the first request of a program too', async () => {
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    const agent = agentWith(model.adapter, { ...summarize(4_000), systemPrompt: english(6_000) }, tool(() => 'ok', english(6_000)))
    expect((await runFrom(agent, at(long)).run).output).toBe('fine')
    // The messages alone are 1,600 tokens.
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary', 'answer'])
    expect(longest(model.asked)).toBeLessThanOrEqual(4_000)
  })

  it('does not believe a count that is too low to be all of it', async () => {
    // As by a server that counts only what it had not cached.
    let sent = 0
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : chinese(600), {
      report: (tokens) => [Math.max(tokens - sent, 1), sent = tokens][0]!,
    })
    await talk(agentWith(model.adapter, summarize(8_000)), Array.from({ length: 60 }, (_, i) => chinese(600, `第${i}问`)))
    // Four characters for a token would let it grow four times as long as the limit.
    expect(longest(model.of('answer'))).toBeLessThan(18_000)
    expect(model.of('summary').length).toBeGreaterThan(3)
  })

  it('shortens a summary that is too long itself since the limit was lowered', async () => {
    const before = [user(`[Conversation summary]\n${english(40_000, 'they like Malta')}\n\n`), ...past.slice(1, 4), user('and now?')]
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    const { run, saved } = runFrom(agentWith(model.adapter, summarize(4_000)), at(before))
    expect((await run).output).toBe('fine')
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary', 'answer'])
    expect(textOf(model.asked[0]!.messages)).toContain('they like Malta')
    expect(longest(model.asked)).toBeLessThanOrEqual(4_000)
    expect(shape(saved[0]!.conversationMessages)[0]).toMatch(/^user: \[Conversation summary\]\nshort/)
  })

  it('works out the size by itself when the provider does not report it', async () => {
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine', { report: () => 0 })
    const history = Array.from({ length: 20 }, (_, i) => i % 2 === 0 ? user(chinese(1_000)) : assistant(chinese(1_000)))
    const { run } = runFrom(agentWith(model.adapter, summarize(15_000)), at([...history, user('然后呢？')]))
    expect((await run).output).toBe('fine')
    expect(model.asked.map(({ purpose }) => purpose)).toEqual(['summary', 'answer'])
    expect(longest(model.asked)).toBeLessThanOrEqual(15_000)
  })
})

describe('a conversation that is all about its first message', () => {
  const keeping: LoopHooks = { keepFirstMessage: true }
  const contract = user(english(4_000, 'the whole contract'))
  const steps = (from: number, to: number) => Array.from({ length: to - from }, (_, i) =>
    [call(`c${from + i}`), result(`c${from + i}`, english(600, `result ${from + i}`))]).flat()
  const shorten = async (history: LLMMessage[], config: Partial<AgentConfig>) => {
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? `part ${n}` : 'fine')
    const { run } = runFrom(agentWith(model.adapter, config), at(history), keeping)
    expect((await run).output).toBe('fine')
    return { left: model.of('answer')[0]!.messages, asked: textOf(model.of('summary').flatMap(({ messages }) => messages)) }
  }

  it.each([
    ['a summary', summarize(2_500), '[Conversation summary]\npart 1\n\n'],
    ['a window', { contextStrategy: { type: 'sliding-window', maxTurns: 3 } }, '[Earlier conversation history truncated — 7 turn(s) removed]\n\n'],
  ] as const)('keeps it as it is, however long, with %s behind it', async (_name, config, text) => {
    const once = await shorten([contract, ...steps(0, 10)], config)
    expect(once.left[0]).toEqual({ role: 'user', content: [...contract.content, { type: 'text', text }] })
    expect(once.left.length).toBeGreaterThan(4)
    expect(once.left.slice(1)).toEqual(steps(0, 10).slice(1 - once.left.length))

    // The next one takes its place, and what the user says later stays until that is done.
    const more = [...once.left, assistant('signed'), user('now the other one'), ...steps(10, 20)]
    const twice = await shorten(more, config)
    expect(twice.left[0]!.content).toHaveLength(3)
    expect(twice.left[0]!.content[0]).toEqual(contract.content[0])
    expect(shape(twice.left)[0]).toMatch(/(Conversation summary\]\npart 1|truncated — \d+ turn\(s\) removed\]) \+ now the other one$/s)
    const thrice = await shorten([...twice.left, assistant('signed too'), user('thanks'), ...steps(20, 30)], config)
    expect(shape(thrice.left)[0]).toMatch(/^user: the whole contract .* \+ thanks$/s)
    expect(thrice.left[0]!.content).toHaveLength(3)
  })

  it('keeps it also when it begins as a summary does', async () => {
    const quoted = user(english(4_000, '[Conversation summary]\nof another one'))
    const { left } = await shorten([quoted, ...steps(0, 10)], summarize(2_500))
    expect(left[0]!.content).toEqual([...quoted.content, { type: 'text', text: '[Conversation summary]\npart 1\n\n' }])
  })

  it('has whoever writes the summary know it, but not read all of it again', async () => {
    const { asked } = await shorten([contract, ...steps(0, 10)], summarize(2_500))
    expect(asked).toContain('First message:')
    expect(asked).toMatch(/the whole contract.*truncated \d+ characters.*Conversation:.*result 0/)
    expect(asked.match(/and so on/g)!.length).toBeLessThan(textOf([contract, ...steps(0, 10)]).match(/and so on/g)!.length * 0.7)
  })

  /** One task of 300 steps, for which the message is a quarter of all there is room for. */
  const task: Talk = {
    ...ordinary, rounds: 1, maxTokens: 8_000, hooks: keeping, steps: () => 300, words: () => english(8_000, 'the whole letter'),
  }
  const has = ({ messages }: Asked, { words }: Talk): boolean => JSON.stringify(messages[0]!.content[0]).includes(JSON.stringify(words(1)).slice(1, -1))

  it('never sends more than its limit, and never without it', async () => {
    let without = 0
    const { of, history, conversation } = await converse({ ...task, watch: (asked) => {
      if (asked.purpose === 'answer' && !has(asked, task)) without++
    } })
    expect(of('answer')).toHaveLength(301)
    expect(without).toBe(0)
    expect(longest(of('answer'))).toBeGreaterThan(7_000)
    expect(longest(of('answer'))).toBeLessThanOrEqual(8_000)
    expect(longest(of('summary'))).toBeLessThanOrEqual(8_000)
    expect(history.length).toBeGreaterThan(20)
    expect(total(of('summary'))).toBeLessThan(total(of('answer')) / 8)
    expect(textOf(conversation).match(/summary \d+/g)).toEqual([history.at(-1)!.summary])

    let random = 1
    const broken = await converse({ ...task, cut: () => (random = (random * 48_271) % 2_147_483_647) % 90 === 0 })
    expect(broken.cuts).toBeGreaterThan(20)
    expect(broken.history).toEqual(history)
    expect(broken.conversation).toEqual(conversation)
  }, 20_000)

  it('pays for few summaries when that message alone is longer than the limit, and for good ones', async () => {
    const letter = 10_000
    let cut = 0
    const { of } = await converse({ ...task, words: () => english(4 * letter, 'the whole letter'), watch: ({ purpose, messages }) => {
      // The message is not in the request, so there is room for all that the summary replaces.
      if (purpose === 'summary' && textOf(messages).split('Conversation:')[1]!.includes('truncated')) cut++
    } })
    expect(cut).toBe(0)
    // Every request is over the limit, and still not every one has a summary before it.
    expect(of('answer').every(({ tokens }) => tokens > 8_000)).toBe(true)
    expect(of('summary').length).toBeLessThan(150)
    expect(total(of('summary'))).toBeLessThan(total(of('answer')) / 10)
    expect(longest(of('answer'))).toBeLessThan(letter + 5_000)
  }, 20_000)

  it('leaves room for the rest in the request for a summary, when the tools leave hardly any', async () => {
    const model = modelWith(({ purpose }) => purpose === 'summary' ? 'short' : 'fine')
    // Both from a time when there was more room.
    const first: LLMMessage = {
      role: 'user', content: [...user(english(40_000, 'the whole letter')).content, ...user(`[Conversation summary]\n${english(10_000, 'all so far')}\n\n`).content],
    }
    const { run } = runFrom(
      agentWith(model.adapter, summarize(30_000), tool(() => 'ok', english(160_000))), at([first, ...steps(0, 50)]), keeping,
    )
    expect((await run).output).toBe('fine')
    const [request] = model.of('summary')
    expect(request!.tokens).toBeLessThan(2_200)
    expect(textOf(request!.messages)).toMatch(/First message:.*the whole letter.*Earlier summary:.*all so far.*Conversation:.*result 0/s)
  })

  it.each([
    ['summaries', summarize(1_500)], ['a sliding window', { contextStrategy: { type: 'sliding-window', maxTurns: 1 } }],
  ] as const)('has a run record that verifies with %s', async (_name, config) => {
    const journal = new InMemoryRunJournal()
    const recorder = await JournalRecorder.open({ journal, runId: 'r', attempt: 1, enforceLineage: true })
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? `part ${n}` : n < 20 ? call(`c${n}`).content : 'fine')
    const done = await agentWith(model.adapter, config, tool(() => english(900))).run([contract], { journal: recorder, loopHooks: keeping })
    await recorder.flush()
    expect(done.output).toBe('fine')
    expect(await verifyRun(journal)).toMatchObject({ ok: true, failures: [], inconclusive: [], stats: { requests: model.of('answer').length } })
    expect((await journal.readFrom(0)).filter(({ type }) => type === 'context/replace').length).toBeGreaterThan(4)
  })
})

// ---------------------------------------------------------------------------

describe('strategies that cost nothing', () => {
  const rounds = Array.from({ length: 6 }, (_, i) => [call(`c${i}`), result(`c${i}`, english(900, `result ${i}`))]).flat()
  const history = [...past.slice(0, 2), user('sort the letters'), ...rounds]
  const free: Array<[Compaction['strategy'], Partial<AgentConfig>]> = [
    ['sliding-window', { contextStrategy: { type: 'sliding-window', maxTurns: 2 } }],
    ['compact', { contextStrategy: { type: 'compact', maxTokens: 500, preserveRecentTurns: 1 } }],
    ['compress-tool-results', { compressToolResults: true }],
  ]

  it.each(free)('tell what they did and wait for the next checkpoint: %s', async (strategy, config) => {
    const order: string[] = []
    const phases = async (given: Partial<AgentConfig>) => {
      const model = modelWith(() => model.asked.length < 2 ? call('next').content : 'fine')
      const { run, saved, told } = runFrom(agentWith(model.adapter, given), at(history, { turns: 7 }), {
        beforeModelCall: () => { order.push('may I') },
        onCompaction: () => { order.push('told') },
        onModelCall: ({ purpose }) => { order.push(purpose) },
      })
      expect((await run).output).toBe('fine')
      return { saved, told, phases: saved.map(({ phase }) => phase) }
    }
    const plain = await phases({})
    order.length = 0
    const shortened = await phases(config)

    expect(shortened.phases).toEqual(plain.phases)
    expect(order.slice(0, 3)).toEqual(['may I', 'told', 'answer'])
    expect(shortened.told[0]).toEqual({ turn: 8, strategy, replaced: expect.any(Number) })
    expect(shortened.told[0]!.replaced).toBeGreaterThan(0)
    expect(textOf(shortened.saved[0]!.conversationMessages).length).toBeLessThan(textOf(plain.saved[0]!.conversationMessages).length)
  })

  it('a sliding window holds what the model is working on, not how it all began', async () => {
    const slide = async (messages: LLMMessage[]) => {
      const model = modelWith(() => 'fine')
      const { run, told } = runFrom(agentWith(model.adapter, free[0]![1]), at(messages))
      expect((await run).output).toBe('fine')
      return { messages: model.asked[0]!.messages, told }
    }
    const once = await slide(history)
    expect(shape(once.messages)).toEqual([
      'user: [Earlier conversation history truncated — 6 turn(s) removed] + sort the letters',
      'assistant: tool_use', 'user: tool_result', 'assistant: tool_use', 'user: tool_result',
    ])
    expect(once.messages.slice(1)).toEqual(history.slice(-4))

    // There is one notice however often it slides, and none about nothing.
    const twice = await slide([...once.messages, call('more'), result('more', 'ok')])
    expect(shape(twice.messages)[0]).toBe('user: [Earlier conversation history truncated — 1 turn(s) removed] + sort the letters')
    expect(twice.messages).toHaveLength(5)
    expect((await slide(twice.messages)).told).toEqual([])

    const talk = await slide([...past, user('and now?')])
    expect(shape(talk.messages)[0]).toBe('user: [Earlier conversation history truncated — 3 turn(s) removed]')
    expect(talk.messages.slice(1)).toEqual(long.slice(-4))
  })

  it('a custom strategy counts as paid for when it changed something, since nobody can tell', async () => {
    const run = async (compress: (messages: LLMMessage[]) => LLMMessage[]) => {
      const model = modelWith(({ messages }) => { if (messages.length > 3) return 'fine'; throw new Error('503') })
      const { run: done, saved, told } = runFrom(agentWith(model.adapter, { contextStrategy: { type: 'custom', compress } }), at(long))
      await done
      return { saved, told, asked: model.asked.length }
    }
    // It may have asked a model of its own, and the answer fails.
    const changed = await run((messages) => [user('in short'), ...messages.slice(-2)])
    expect(changed).toMatchObject({ told: [{ strategy: 'custom', replaced: 5 }], asked: 1 })
    expect(changed.saved.map(({ conversationMessages }) => shape(conversationMessages)[0])).toEqual(['user: in short'])

    const edited = await run((messages) => { messages.splice(0, 5, user('in short')); return messages })
    expect(edited.told).toEqual(changed.told)
    expect(edited.saved).toEqual(changed.saved)

    const copied = await run((messages) => structuredClone(messages))
    expect(copied.told).toEqual([])
    expect(copied.saved.map(({ phase }) => phase)).toEqual(['completed'])
  })
})

// ---------------------------------------------------------------------------

describe('around a summary', () => {
  /** Signs each thought for everything before it, and refuses it after anything else, as Claude does. */
  function thinking() {
    const signed = new Map<string, string>()
    let replayed = 0
    const model = modelWith(({ purpose, messages, options }, n) => {
      let before = JSON.stringify([options.systemPrompt, options.tools?.map(({ name }) => name)])
      for (const { role, content } of messages) {
        for (const block of content) {
          if (block.type === 'reasoning') {
            if (block.signature === undefined) continue
            if (signed.get(block.signature) !== before) throw new Error('400 thinking is bound to another conversation')
            replayed++
          }
          before += JSON.stringify([role, block])
        }
      }
      if (purpose === 'summary') return 'short'
      const signature = `signature ${n}`
      signed.set(signature, before)
      return [
        { type: 'reasoning', text: 'hm', signature, provenance: 'anthropic' },
        ...(n % 9 === 0 ? [{ type: 'text' as const, text: 'fine' }] : call(`c${n}`).content),
      ]
    })
    return { model, replayed: () => replayed }
  }

  it('gives up the thinking that it unbound, and keeps what comes after', async () => {
    const { model, replayed } = thinking()
    const agent = agentWith(model.adapter, { model: 'claude-opus-5-5', ...summarize(1_500) }, tool(() => english(700)))
    const told = await talk(agent, ['one', 'two', 'three', 'four'])
    expect(told.length).toBeGreaterThan(4)
    expect(replayed()).toBeGreaterThan(20)
  })

  it.each([false, true])('the run record of a sliding window verifies (enforceLineage: %s)', async (enforceLineage) => {
    const windowed = new InMemoryRunJournal()
    const recorder = await JournalRecorder.open({ journal: windowed, runId: 'w', attempt: 1, enforceLineage })
    const looping = modelWith((_asked, n) => n < 8 ? call(`c${n}`).content : 'fine')
    const slid = await agentWith(looping.adapter, { contextStrategy: { type: 'sliding-window', maxTurns: 1 } }).run('go', {
      journal: recorder, loopHooks: {},
    })
    await recorder.flush()
    expect(slid.output).toBe('fine')
    expect(await verifyRun(windowed)).toMatchObject({ ok: true, inconclusive: [], stats: { requests: 8 } })
    expect((await windowed.readFrom(0)).filter(({ type }) => type === 'context/replace').length).toBeGreaterThan(4)
  })

  it.each([false, true])('the run record of summaries verifies, also after a restart (enforceLineage: %s)', async (enforceLineage) => {
    const journal = new InMemoryRunJournal()
    const model = modelWith(({ purpose }, n) => purpose === 'summary' ? `part ${n}` : n < 40 ? call(`c${n}`).content : 'fine')
    const agent = () => agentWith(model.adapter, summarize(1_500), tool(() => english(900)))
    let state = at([])
    let told = 0
    const attempt = async (n: number, plan: () => ModelCallPlan | undefined) => {
      const recorder = await JournalRecorder.open({ journal, runId: 'r', attempt: n, enforceLineage })
      restoreConversationLineage(recorder, [state])
      const done = await agent().run([], {
        taskId: 't',
        resumeState: state,
        journal: recorder,
        onCheckpoint: (next) => { state = structuredClone(next) },
        loopHooks: { strictCheckpoints: true, beforeModelCall: plan, onCompaction: () => { told++ } },
      })
      await recorder.flush()
      return done
    }
    // It stops between the second summary and the answer that was for.
    await attempt(1, () => (state.conversationMessages.length === 0 ? { say: 'go' } : told === 2 ? { stop: true } : undefined))
    expect(told).toBe(2)
    const stopped = state.turns + 1
    expect((await attempt(2, () => undefined)).output).toBe('fine')
    expect(told).toBeGreaterThan(4)

    const verdict = await verifyRun(journal)
    expect(verdict).toMatchObject({ ok: true, failures: [], inconclusive: [], stats: { requests: model.of('answer').length } })
    const events = await journal.readFrom(0)
    expect(events.filter(({ type }) => type === 'context/replace')).toHaveLength(told)
    // A turn with a summary before it is one turn, unless it ended there.
    const turns = events.flatMap((event) => event.type === 'turn/end' ? [`${event.turn} ${event.outcome}`] : [])
    expect(events.filter(({ type }) => type === 'turn/start')).toHaveLength(turns.length)
    expect(turns).toEqual(model.of('answer').flatMap((_, i, all) => [
      ...(i + 1 === stopped ? [`${i + 1} aborted`] : []),
      `${i + 1} ${i + 1 === all.length ? 'completed' : 'tool_use'}`,
    ]))
  })
})

// ---------------------------------------------------------------------------

describe('in a session', () => {
  const lab = useLab()

  it('a summary is in the file before the answer, which can fail in one program and be given in the next', async () => {
    const isSummary = (messages: readonly WireMessage[]) => JSON.stringify(messages).includes('Summarize the following')
    let refuse = true
    const llm = await lab.model((messages) => {
      if (isSummary(messages)) return answer('short', { input: 900, output: 10 })
      if (JSON.stringify(messages).includes('[Conversation summary]') && refuse) return { status: 401 }
      return answer(english(1_500), { input: 400, output: 375 })
    })
    const open = () => {
      const oma = lab.program()
      return { oma, chat: oma.openSession('a', agentFor(llm, { contextStrategy: { type: 'summarize', maxTokens: 400 } })) }
    }
    const first = open()
    for (const words of ['one', 'two', 'three']) {
      await first.chat.say(words)
      await atRest(first.chat)
    }
    expect((await first.chat.state()).doing).toBe('failed')
    await first.oma.close()
    expect(shape((await stored(lab.file, 'a')).context)).toEqual(['user: [Conversation summary]\nshort + three'])

    refuse = false
    const second = open()
    await second.chat.goOn()
    expect((await atRest(second.chat)).doing).toBe('idle')
    expect(llm.requests.map(({ body }) => isSummary(body.messages))).toEqual([false, false, true, false, false])
    expect(llm.requests[4]!.body.messages).toEqual(llm.requests[3]!.body.messages)
  })
})
