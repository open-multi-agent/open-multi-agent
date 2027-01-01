/**
 * What a run reports as used when a model call fails after others completed.
 */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Agent } from '../src/agent/agent.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { defineTool, ToolRegistry } from '../src/tool/framework.js'
import type {
  AgentConfig,
  AgentRunResult,
  LLMAdapter,
  LLMResponse,
  OrchestratorEvent,
  TokenUsage,
  TraceEvent,
} from '../src/types.js'

const USAGE: TokenUsage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40 }
const times = (n: number): TokenUsage => ({
  input_tokens: 100 * n, output_tokens: 10 * n, cache_read_input_tokens: 40 * n,
})

const noop = defineTool({
  name: 'noop', description: 'noop', inputSchema: z.object({}), execute: async () => ({ data: 'ok' }),
})

type Step = { readonly tool: string; readonly input?: Record<string, unknown> } | { readonly say: string } | 'fail'
const useTool: Step = { tool: 'noop' }

/** Plays `steps`, one per model call. Each costs `USAGE`, except a failed one. */
function scripted(...steps: Step[]): LLMAdapter & { calls: number } {
  const adapter = {
    name: 'scripted',
    calls: 0,
    async chat(): Promise<LLMResponse> {
      const step = steps[adapter.calls++]
      if (step === undefined) throw new Error('unexpected model call')
      if (step === 'fail') throw Object.assign(new Error('upstream 500'), { status: 500 })
      return {
        id: `r${adapter.calls}`,
        model: 'mock',
        usage: USAGE,
        ...('tool' in step
          ? {
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: `c${adapter.calls}`, name: step.tool, input: step.input ?? {} }],
            }
          : { stop_reason: 'end_turn', content: [{ type: 'text', text: step.say }] }),
      }
    },
    // The loop only calls chat() here.
    async *stream() {},
  }
  return adapter
}

const config = (adapter: LLMAdapter, extra: Partial<AgentConfig> = {}): AgentConfig => ({
  name: 'worker', model: 'mock', adapter, customTools: [noop], tools: ['noop'], ...extra,
})

/** One run through `run()` or `stream()`, and the usage in its trace event. */
async function runAgent(agentConfig: AgentConfig, streaming: boolean) {
  const registry = new ToolRegistry()
  registry.register(noop)
  const agent = new Agent(agentConfig, registry, new ToolExecutor(registry))
  const traced: TokenUsage[] = []
  const onTrace = (event: TraceEvent) => { if (event.type === 'agent') traced.push(event.tokens) }

  let result: AgentRunResult | undefined
  if (streaming) {
    for await (const _ of agent.stream('go', { onTrace, onStreamFailure: failed => { result = failed } })) { /* drain */ }
  } else {
    result = await agent.run('go', { onTrace })
  }
  return { result: result!, traced, total: agent.getState().tokenUsage }
}

describe.each([false, true])('usage of a run whose model call fails (streaming: %s)', (streaming) => {
  it('keeps what the completed calls used', async () => {
    const { result, traced, total } = await runAgent(config(scripted(useTool, useTool, 'fail')), streaming)

    expect(result).toMatchObject({ success: false, output: 'upstream 500', errorInfo: { kind: 'provider' } })
    expect(result.tokenUsage).toEqual(times(2))
    expect(traced).toEqual([times(2)])
    expect(total).toEqual(times(2))
  })

  it('is zero when the first call fails', async () => {
    const { result, total } = await runAgent(config(scripted('fail')), streaming)

    expect(result.success).toBe(false)
    expect(result.tokenUsage).toEqual({ input_tokens: 0, output_tokens: 0 })
    expect(total).toEqual({ input_tokens: 0, output_tokens: 0 })
  })

  it('includes the rejected answer when the structured output correction fails', async () => {
    const outputSchema = z.object({ ok: z.boolean() })
    const adapter = scripted(useTool, { say: 'not json' }, useTool, 'fail')
    const { result, traced, total } = await runAgent(config(adapter, { outputSchema }), streaming)

    expect(result).toMatchObject({ success: false, output: 'upstream 500' })
    expect(result.tokenUsage).toEqual(times(3))
    expect(traced).toEqual([times(3)])
    expect(total).toEqual(times(3))
  })

  it('leaves the usage of another run of the same agent in the total', async () => {
    const registry = new ToolRegistry()
    const agent = new Agent(
      config(scripted({ tool: 'other_run' }, { say: 'done' }, 'fail'), { tools: ['other_run'] }),
      registry,
      new ToolExecutor(registry),
    )
    // Starts and ends while the run that fails is under way.
    registry.register(defineTool({
      name: 'other_run',
      description: 'other run',
      inputSchema: z.object({}),
      execute: async () => ({ data: (await agent.run('other')).output }),
    }))

    if (streaming) {
      for await (const _ of agent.stream('go')) { /* drain */ }
    } else {
      expect((await agent.run('go')).tokenUsage).toEqual(times(1))
    }

    expect(agent.getState().tokenUsage).toEqual(times(2))
  })

  it('counts toward the run budget, also when a retry succeeds', async () => {
    const adapter = scripted(useTool, useTool, 'fail', { say: 'done' })
    const events: OrchestratorEvent['type'][] = []
    const oma = new OpenMultiAgent({
      maxTokenBudget: 300,
      onProgress: event => { events.push(event.type) },
      ...(streaming ? { onAgentStream: () => {} } : {}),
    })
    const team = oma.createTeam('t', { name: 't', agents: [config(adapter)], sharedMemory: false })

    const result = await oma.runTasks(team, [
      { title: 'Draft', description: 'Draft it', assignee: 'worker', maxRetries: 1, retryDelayMs: 0 },
      { title: 'Review', description: 'Review it', assignee: 'worker', dependsOn: ['Draft'] },
    ])

    expect(result.totalTokenUsage).toEqual(times(3))
    expect(result.tasks?.map(task => task.status)).toEqual(['completed', 'skipped'])
    expect(result.tasks?.[0]?.metrics).toMatchObject({ retries: 1, tokenUsage: times(3) })
    expect(events).toContain('budget_exceeded')
    expect(adapter.calls).toBe(4)
  })

  it('reaches the agent that delegated the work', async () => {
    const lead = scripted(
      { tool: 'delegate_to_agent', input: { target_agent: 'helper', prompt: 'help' } },
      { say: 'done' },
    )
    const oma = new OpenMultiAgent(streaming ? { onAgentStream: () => {} } : {})
    const team = oma.createTeam('t', {
      name: 't',
      agents: [
        config(lead, { name: 'lead', tools: ['delegate_to_agent'] }),
        config(scripted(useTool, useTool, 'fail'), { name: 'helper' }),
      ],
      sharedMemory: false,
    })

    const result = await oma.runTasks(team, [{ title: 'Lead', description: 'Lead it', assignee: 'lead' }])

    expect(result.success).toBe(true)
    expect(result.totalTokenUsage).toEqual(times(4))
  })
})
