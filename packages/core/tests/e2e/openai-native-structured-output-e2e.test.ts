/**
 * E2E tests for `outputSchemaMode: 'auto'` against OpenAI's own endpoint.
 *
 * Each case fails if OpenAI refuses the converted schema: a refusal falls back
 * to the prompt path and reports it through `onWarning`, which these tests
 * assert stays silent.
 *
 * Skipped by default. Run with:
 *   cd packages/core && RUN_E2E=1 npx vitest run tests/e2e/openai-native-structured-output-e2e.test.ts
 * Requires: OPENAI_API_KEY, and no OPENAI_BASE_URL.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Agent } from '../../src/agent/agent.js'
import { ToolRegistry } from '../../src/tool/framework.js'
import { ToolExecutor } from '../../src/tool/executor.js'
import { buildCoordinatorTaskSpecsSchema } from '../../src/orchestrator/coordinator.js'
import type { AgentConfig, ZodSchema } from '../../src/types.js'

const describeE2E = process.env['RUN_E2E'] && process.env['OPENAI_API_KEY'] && !process.env['OPENAI_BASE_URL']
  ? describe
  : describe.skip

const model = 'gpt-4o-mini'

function agent(outputSchema: ZodSchema, systemPrompt: string): Agent {
  const registry = new ToolRegistry()
  const config: AgentConfig = {
    name: 'native-structured-output',
    model,
    provider: 'openai',
    systemPrompt,
    outputSchema,
    outputSchemaMode: 'auto',
    temperature: 0,
    maxTokens: 1500,
  }
  return new Agent(config, registry, new ToolExecutor(registry))
}

describeE2E('OpenAI native structured output E2E', () => {
  it('accepts a schema with optional and nullable fields and returns validated data', async () => {
    const schema = z.object({
      name: z.string(),
      nickname: z.string().optional(),
      spouse: z.string().nullable(),
      languages: z.array(z.object({ name: z.string(), since: z.number().int().optional() })),
    })
    const warnings: string[] = []
    const result = await agent(schema, 'Extract the person described by the user.').run(
      'Ada Lovelace, unmarried, wrote about the Analytical Engine in English and French.',
      { onWarning: (message) => warnings.push(message) },
    )

    expect(warnings).toEqual([])
    expect(result.success).toBe(true)
    expect(schema.parse(result.structured)).toEqual(result.structured)
  }, 60_000)

  it('accepts the coordinator task-list schema and returns a valid plan', async () => {
    const roster: AgentConfig[] = [
      { name: 'researcher', model },
      { name: 'writer', model },
    ]
    const schema = buildCoordinatorTaskSpecsSchema(roster, true)
    const warnings: string[] = []
    const result = await agent(
      schema,
      'Split the goal into tasks for the team: researcher, writer. Use dependsOn with task titles.',
    ).run(
      'First research three AI safety practices, then write a one-page guide based on that research.',
      { onWarning: (message) => warnings.push(message) },
    )

    expect(warnings).toEqual([])
    expect(result.success).toBe(true)
    const tasks = result.structured as Array<{ title: string; assignee?: string; dependsOn?: string[] }>
    expect(tasks.length).toBeGreaterThanOrEqual(2)
    for (const task of tasks) {
      if (task.assignee !== undefined) expect(['researcher', 'writer']).toContain(task.assignee)
    }
  }, 90_000)
})
