import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Agent } from '../src/agent/agent.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { ToolRegistry, defineTool } from '../src/tool/framework.js'
import type { LLMAdapter, LLMMessage, LLMResponse } from '../src/types.js'

type Turn = Pick<LLMResponse, 'content' | 'stop_reason'>

const call = (id: string, ...text: string[]): Turn => ({
  content: [
    ...text.map(t => ({ type: 'text' as const, text: t })),
    { type: 'tool_use' as const, id, name: 'search', input: { query: id } },
  ],
  stop_reason: 'tool_use',
})

function buildAgent(turns: Turn[], maxTurns: number): Agent {
  const adapter: LLMAdapter = {
    name: 'mock',
    async chat() {
      return {
        id: 'r',
        model: 'mock-model',
        usage: { input_tokens: 1, output_tokens: 1 },
        ...turns.shift()!,
      }
    },
    async *stream() {
      /* unused */
    },
  }
  const registry = new ToolRegistry()
  registry.register(defineTool({
    name: 'search',
    description: 'Search.',
    inputSchema: z.object({ query: z.string() }),
    execute: async () => ({ data: 'found' }),
  }))
  return new Agent(
    { name: 'researcher', model: 'mock-model', adapter, tools: ['search'], maxTurns },
    registry,
    new ToolExecutor(registry),
  )
}

describe('output at the turn limit', () => {
  it('falls back to the most recent text when the last turn only called tools', async () => {
    const agent = buildAgent([call('a', 'First finding.'), call('b', 'Second finding.'), call('c')], 3)

    const result = await agent.run('Research this.')

    expect(result.success).toBe(true)
    expect(result.output).toBe('Second finding.')
  })

  it('does not return text from before this run', async () => {
    const agent = buildAgent([call('a')], 1)
    const history: LLMMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Earlier question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'New question' }] },
    ]

    const result = await agent.run(history)

    expect(result.output).toBe('')
  })

  it('leaves a deliberately empty final reply empty', async () => {
    const agent = buildAgent([call('a', 'Working on it.'), { content: [], stop_reason: 'end_turn' }], 5)

    const result = await agent.run('Research this.')

    expect(result.output).toBe('')
  })

  it('still fails when the last reply was cut off without any text', async () => {
    const agent = buildAgent([
      call('a', 'Working on it.'),
      { ...call('b'), stop_reason: 'max_tokens' },
    ], 2)

    const result = await agent.run('Research this.')

    expect(result.success).toBe(false)
    expect(result.error?.name).toBe('OutputTruncatedError')
  })
})
