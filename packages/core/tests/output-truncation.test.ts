/**
 * A response that stops at the output token limit is unfinished. These tests
 * pin what a run reports then, and that a tool call cut off partway never runs.
 */
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { Agent } from '../src/agent/agent.js'
import { AgentRunner, type RunnerOptions } from '../src/agent/runner.js'
import { isRetryableError, OutputTruncatedError } from '../src/errors.js'
import { foldJournalTail } from '../src/journal/tail-replay.js'
import type { RunEvent } from '../src/journal/events.js'
import { LLMTaskProfiler } from '../src/orchestrator/task-profiler.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { defineTool, ToolRegistry } from '../src/tool/framework.js'
import type {
  AgentConfig,
  AgentRunResult,
  ContentBlock,
  InFlightTaskCheckpoint,
  LLMAdapter,
  LLMMessage,
  LLMResponse,
  StreamEvent,
} from '../src/types.js'

const thinking: ContentBlock = { type: 'reasoning', text: 'still working it out' }
const text = (value: string): ContentBlock => ({ type: 'text', text: value })
const call = (id: string, value: string): ContentBlock =>
  ({ type: 'tool_use', id, name: 'write', input: { value } })
const user = (value: string): LLMMessage => ({ role: 'user', content: [{ type: 'text', text: value }] })

function reply(content: ContentBlock[], stop_reason = 'end_turn'): LLMResponse {
  return {
    id: 'r', model: 'mock', content, stop_reason,
    usage: { input_tokens: 10, output_tokens: 5 },
  }
}

function adapterOf(...responses: LLMResponse[]): LLMAdapter & { seen: LLMMessage[][] } {
  const seen: LLMMessage[][] = []
  return {
    name: 'mock',
    seen,
    async chat(messages) {
      seen.push(structuredClone(messages))
      const next = responses[seen.length - 1]
      if (next === undefined) throw new Error('unexpected model call')
      return next
    },
    async *stream() { yield { type: 'done', data: {} } satisfies StreamEvent },
  }
}

function setup(adapter: LLMAdapter, config: Partial<AgentConfig> = {}) {
  const written: string[] = []
  const registry = new ToolRegistry()
  registry.register(defineTool({
    name: 'write',
    description: 'Write a value.',
    inputSchema: z.object({ value: z.string() }),
    execute: async ({ value }) => {
      written.push(value)
      return { data: `wrote ${value}` }
    },
  }))
  const executor = new ToolExecutor(registry)
  const agent = new Agent(
    { name: 'writer', model: 'mock', adapter, tools: ['write'], ...config }, registry, executor,
  )
  const runner = (options: Partial<RunnerOptions> = {}) => new AgentRunner(
    adapter, registry, executor,
    { model: 'mock', allowedTools: ['write'], agentName: 'writer', ...options },
  )
  return { agent, runner, written }
}

async function streamed(agent: Agent): Promise<AgentRunResult> {
  for await (const event of agent.stream('go')) {
    if (event.type === 'done') return event.data as AgentRunResult
  }
  throw new Error('no done event')
}

describe('a final response cut off at the output token limit', () => {
  it.each(['run', 'stream'] as const)('fails agent.%s() when it left no text', async (mode) => {
    const { agent } = setup(adapterOf(reply([thinking], 'max_tokens')), { maxTokens: 4096 })
    const result = mode === 'run' ? await agent.run('go') : await streamed(agent)

    expect(result.success).toBe(false)
    expect(result.truncated).toBe(true)
    expect(result.status?.code).toBe('error')
    expect(result.errorInfo).toMatchObject({ kind: 'provider', code: 'OUTPUT_TRUNCATED', retryable: true })
    expect(result.error).toBeInstanceOf(OutputTruncatedError)
    expect((result.error as Error).message).toContain('4096')
    // The spend and the transcript of a failed run stay visible.
    expect(result.tokenUsage).toEqual({ input_tokens: 10, output_tokens: 5 })
    expect(result.messages).toHaveLength(1)
  })

  it.each(['run', 'stream'] as const)('flags partial text from agent.%s() without failing it', async (mode) => {
    const { agent } = setup(adapterOf(reply([text('The first half')], 'max_tokens')))
    const result = mode === 'run' ? await agent.run('go') : await streamed(agent)

    expect(result).toMatchObject({ success: true, truncated: true, output: 'The first half' })
    expect(result.status?.code).toBe('ok')
  })

  it('warns, naming the agent and the limit', async () => {
    const onWarning = vi.fn()
    const { runner } = setup(adapterOf(reply([text('half')], 'max_tokens')))
    await runner({ maxTokens: 123 }).run([user('go')], { onWarning })
    expect(onWarning.mock.calls.flat().join('\n')).toMatch(/"writer".*maxTokens: 123/)
  })

  it('leaves a finished response alone, empty or not', async () => {
    for (const response of [reply([text('done')]), reply([])]) {
      const { agent } = setup(adapterOf(response))
      const result = await agent.run('go')
      expect(result.success).toBe(true)
      expect(result).not.toHaveProperty('truncated')
    }
  })

  it('reports only the last response, not one the run recovered from', async () => {
    const { agent } = setup(adapterOf(reply([call('a', 'x')], 'max_tokens'), reply([text('done')])))
    const result = await agent.run('go')
    expect(result).toMatchObject({ success: true, output: 'done' })
    expect(result).not.toHaveProperty('truncated')
  })

  it('keeps the corrective retry for structured output', async () => {
    const outputSchema = z.object({ ok: z.boolean() })
    const recovered = setup(
      adapterOf(reply([text('{"ok":')], 'max_tokens'), reply([text('{"ok":true}')])),
      { outputSchema },
    )
    const good = await recovered.agent.run('go')
    expect(good).toMatchObject({ success: true, structured: { ok: true } })
    expect(good).not.toHaveProperty('truncated')

    const stuck = setup(
      adapterOf(reply([text('{"ok":')], 'max_tokens'), reply([text('{"ok":')], 'max_tokens')),
      { outputSchema },
    )
    expect(await stuck.agent.run('go')).toMatchObject({
      success: false, truncated: true, errorInfo: { code: 'STRUCTURED_OUTPUT_VALIDATION_FAILED' },
    })
  })

  it('survives a checkpoint taken after the run completed', async () => {
    const states: InFlightTaskCheckpoint[] = []
    const first = setup(adapterOf(reply([thinking], 'max_tokens')))
    await first.runner().run([user('go')], {
      taskId: 't', onCheckpoint: (state) => { states.push(structuredClone(state)) },
    })
    const completed = states.at(-1)!
    expect(completed.phase).toBe('completed')

    const restored = setup(adapterOf())
    const result = await restored.runner().run([user('go')], { resumeState: completed })
    expect(result.truncated).toBe(true)
  })

  it('reaches the merged result of an agent that ran several tasks', async () => {
    const adapter = adapterOf(reply([text('half')], 'max_tokens'), reply([text('done')]))
    const oma = new OpenMultiAgent()
    const team = oma.createTeam('t', { name: 't', agents: [{ name: 'writer', model: 'mock', adapter }] })
    const result = await oma.runTasks(team, [
      { title: 'first', description: 'first', assignee: 'writer' },
      { title: 'second', description: 'second', assignee: 'writer', dependsOn: ['first'] },
    ])
    expect(result.agentResults.get('writer')).toMatchObject({ success: true, truncated: true })
  })

  it('names the limit when the task profiler is cut off', async () => {
    const profiler = new LLMTaskProfiler({
      adapter: adapterOf(reply([text('{"complexity"')], 'max_tokens')), model: 'mock',
    })
    await expect(profiler.profile({ goal: 'g', roster: [] } as never)).rejects.toThrow(/maxTokens: 800/)
  })
})

describe('a tool call cut off at the output token limit', () => {
  it('is not executed, and the model is told why', async () => {
    const adapter = adapterOf(reply([call('a', 'partial')], 'max_tokens'), reply([text('done')]))
    const { agent, written } = setup(adapter)
    const result = await agent.run('go')

    expect(written).toEqual([])
    expect(result.toolCalls).toHaveLength(1)
    expect(adapter.seen[1]!.at(-1)!.content[0]).toMatchObject({
      type: 'tool_result', tool_use_id: 'a', is_error: true,
      content: expect.stringContaining('output token limit'),
    })
  })

  it('does not hold back the complete calls before it', async () => {
    const { agent, written } = setup(adapterOf(
      reply([call('a', 'whole'), call('b', 'partial')], 'max_tokens'), reply([text('done')]),
    ))
    await agent.run('go')
    expect(written).toEqual(['whole'])
  })

  it('runs a call that later text shows was complete', async () => {
    const { agent, written } = setup(adapterOf(
      reply([call('a', 'whole'), text('and then')], 'max_tokens'), reply([text('done')]),
    ))
    await agent.run('go')
    expect(written).toEqual(['whole'])
  })

  it('is still not executed after a restore', async () => {
    const states: InFlightTaskCheckpoint[] = []
    const first = setup(adapterOf(reply([call('a', 'partial')], 'max_tokens'), reply([text('done')])))
    await first.runner().run([user('go')], {
      taskId: 't', onCheckpoint: (state) => { states.push(structuredClone(state)) },
    })
    const beforeTools = states.find((state) =>
      state.phase === 'executing_tools' && state.pendingToolCalls![0]!.commit === undefined)!

    const restored = setup(adapterOf(reply([text('done')])))
    await restored.runner().run([user('go')], { resumeState: beforeTools })
    expect(restored.written).toEqual([])
  })

  it('is still marked when the journal tail rebuilds the round', () => {
    const base: InFlightTaskCheckpoint = {
      taskId: 't', assignee: 'writer', phase: 'awaiting_model',
      conversationMessages: [user('go')], messages: [], toolCalls: [], turns: 0,
      tokenUsage: { input_tokens: 0, output_tokens: 0 },
    }
    const whole = call('a', 'whole')
    const partial = call('b', 'partial')
    const scope = { taskId: 't', agentName: 'writer' }
    const events = [
      {
        ...scope, seq: 1, type: 'assistant/message', origin: 'response', stopReason: 'max_tokens',
        message: { role: 'assistant', content: [whole, partial] },
      },
      { ...scope, seq: 2, type: 'tool/call', call: whole },
      { ...scope, seq: 3, type: 'tool/call', call: partial },
    ] as unknown as RunEvent[]
    const fold = foldJournalTail([base], events, 0)
    expect(fold.discardReason).toBeUndefined()
    expect(fold.tasks[0]!.pendingToolCalls).toEqual([{ call: whole }, { call: partial, truncated: true }])
  })
})

it('classifies OutputTruncatedError as retryable', () => {
  expect(isRetryableError(new OutputTruncatedError('writer', 4096))).toBe(true)
})
