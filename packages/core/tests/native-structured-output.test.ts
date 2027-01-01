import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const mockCreate = vi.hoisted(() => vi.fn())

vi.mock('openai', () => {
  const OpenAIMock: any = vi.fn(() => ({ chat: { completions: { create: mockCreate } } }))
  OpenAIMock.AzureOpenAI = vi.fn(() => ({ chat: { completions: { create: mockCreate } } }))
  return { default: OpenAIMock, OpenAI: OpenAIMock, AzureOpenAI: OpenAIMock.AzureOpenAI }
})

import {
  buildNativeOutputPlan,
  buildStructuredOutputInstruction,
} from '../src/agent/structured-output.js'
import { Agent } from '../src/agent/agent.js'
import { ToolRegistry, defineTool } from '../src/tool/framework.js'
import { ToolExecutor } from '../src/tool/executor.js'
import { OpenAIAdapter, isOpenAIStructuredOutputModel } from '../src/llm/openai.js'
import { DeepSeekAdapter } from '../src/llm/deepseek.js'
import { DoubaoAdapter } from '../src/llm/doubao.js'
import { GrokAdapter } from '../src/llm/grok.js'
import { NvidiaAdapter } from '../src/llm/nvidia.js'
import { VeniceAdapter } from '../src/llm/venice.js'
import { QiniuAdapter } from '../src/llm/qiniu.js'
import { MiniMaxAdapter } from '../src/llm/minimax.js'
import { MiMoAdapter } from '../src/llm/mimo.js'
import { HunyuanAdapter } from '../src/llm/hunyuan.js'
import { AzureOpenAIAdapter } from '../src/llm/azure-openai.js'
import { StructuredOutputRejectedError } from '../src/errors.js'
import { buildCoordinatorTaskSpecsSchema } from '../src/orchestrator/coordinator.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import type { AgentConfig, LLMResponseFormat, SupportedProvider } from '../src/types.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function completion(text: string) {
  return {
    id: 'chatcmpl-1',
    model: 'gpt-5.4',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text, tool_calls: undefined },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }
}

function apiError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status, code: 'invalid_json_schema' })
}

function requestBody(call: number): Record<string, any> {
  return mockCreate.mock.calls[call]![0] as Record<string, any>
}

function systemText(body: Record<string, any>): string {
  return body.messages.find((m: { role: string }) => m.role === 'system')?.content
}

function buildAgent(config: Partial<AgentConfig>, register?: (registry: ToolRegistry) => void): Agent {
  const registry = new ToolRegistry()
  register?.(registry)
  return new Agent({
    name: 'extractor',
    model: 'gpt-5.4',
    provider: 'openai',
    apiKey: 'test-key',
    systemPrompt: 'Extract the person.',
    ...config,
  } as AgentConfig, registry, new ToolExecutor(registry))
}

/** A schema with a required field, an optional field, and a nullable field. */
const personSchema = z.object({
  name: z.string(),
  nickname: z.string().optional(),
  spouse: z.string().nullable(),
})

let savedBaseURL: string | undefined

beforeEach(() => {
  mockCreate.mockReset()
  savedBaseURL = process.env['OPENAI_BASE_URL']
  delete process.env['OPENAI_BASE_URL']
})

afterEach(() => {
  if (savedBaseURL === undefined) delete process.env['OPENAI_BASE_URL']
  else process.env['OPENAI_BASE_URL'] = savedBaseURL
})

// ---------------------------------------------------------------------------
// Strict-subset conversion
// ---------------------------------------------------------------------------

describe('buildNativeOutputPlan', () => {
  it('lists every property as required, makes optional ones nullable, and closes objects', () => {
    const built = buildNativeOutputPlan(personSchema)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.plan.responseFormat).toEqual({
      type: 'json_schema',
      name: 'response',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          nickname: { type: ['string', 'null'] },
          spouse: { type: ['string', 'null'] },
        },
        required: ['name', 'nickname', 'spouse'],
        additionalProperties: false,
      },
    })
  })

  it('drops null only from properties that were optional and not nullable', () => {
    const built = buildNativeOutputPlan(personSchema)
    if (!built.ok) throw new Error(built.reason)
    expect(built.plan.decode({ name: 'Ada', nickname: null, spouse: null }))
      .toEqual({ name: 'Ada', spouse: null })
  })

  it('keeps a null on a nullable property', () => {
    const built = buildNativeOutputPlan(z.object({ note: z.string().nullable() }))
    if (!built.ok) throw new Error(built.reason)
    expect(built.plan.decode({ note: null })).toEqual({ note: null })
  })

  it('handles optional and nullable properties side by side in a nested object', () => {
    const schema = z.object({
      owner: z.object({
        email: z.string().optional(),
        phone: z.string().nullable(),
        tags: z.array(z.object({ label: z.string(), color: z.string().optional() })),
      }),
    })
    const built = buildNativeOutputPlan(schema)
    if (!built.ok) throw new Error(built.reason)
    const decoded = built.plan.decode({
      owner: {
        email: null,
        phone: null,
        tags: [{ label: 'a', color: null }, { label: 'b', color: 'red' }],
      },
    })
    expect(decoded).toEqual({
      owner: { phone: null, tags: [{ label: 'a' }, { label: 'b', color: 'red' }] },
    })
    expect(schema.parse(decoded)).toEqual(decoded)
  })

  it('wraps a non-object root in { value } and unwraps it on the way back', () => {
    const built = buildNativeOutputPlan(z.array(z.object({ id: z.string(), note: z.string().optional() })))
    if (!built.ok) throw new Error(built.reason)
    expect(built.plan.responseFormat.schema).toEqual({
      type: 'object',
      properties: {
        value: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, note: { type: ['string', 'null'] } },
            required: ['id', 'note'],
            additionalProperties: false,
          },
        },
      },
      required: ['value'],
      additionalProperties: false,
    })
    expect(built.plan.decode({ value: [{ id: '1', note: null }] })).toEqual([{ id: '1' }])
    // Anything else is handed to validation unchanged.
    expect(built.plan.decode([{ id: '1' }])).toEqual([{ id: '1' }])
  })

  it.each([
    ['z.any()', z.object({ data: z.any() })],
    ['z.record()', z.object({ scores: z.record(z.string(), z.number()) })],
    ['z.tuple()', z.object({ pair: z.tuple([z.string(), z.number()]) })],
    ['an intersection', z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() }))],
  ])('reports %s as unsupported', (_label, schema) => {
    const built = buildNativeOutputPlan(schema)
    expect(built.ok).toBe(false)
  })

  it('converts the coordinator task schema, rewriting literal true as a boolean enum', () => {
    const built = buildNativeOutputPlan(buildCoordinatorTaskSpecsSchema([], false))
    if (!built.ok) throw new Error(built.reason)
    const task = (built.plan.responseFormat.schema as any).properties.value.items
    expect(task.additionalProperties).toBe(false)
    expect(task.required).toEqual([
      'title', 'description', 'assignee', 'dependsOn', 'memoryScope', 'maxRetries',
      'retryDelayMs', 'retryBackoff', 'role', 'priority', 'requires', 'verify',
    ])
    expect(task.properties.assignee).toEqual({ type: ['string', 'null'] })
    expect(task.properties.verify.anyOf[0]).toEqual({ type: 'boolean', enum: [true] })
    expect(task.properties.verify.anyOf.at(-1)).toEqual({ type: 'null' })
    expect(task.properties.requires.anyOf[0].additionalProperties).toBe(false)
  })

  it('decodes discriminated unions whose branches share the same keys', () => {
    const schema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), note: z.string().nullable() }),
      z.object({ kind: z.literal('b'), note: z.string().optional() }),
    ])
    const built = buildNativeOutputPlan(schema)
    if (!built.ok) throw new Error(built.reason)

    const decodedA = built.plan.decode({ value: { kind: 'a', note: null } })
    expect(decodedA).toEqual({ kind: 'a', note: null })
    expect(schema.parse(decodedA)).toEqual({ kind: 'a', note: null })

    const decodedB = built.plan.decode({ value: { kind: 'b', note: null } })
    expect(decodedB).toEqual({ kind: 'b' })
    expect(schema.parse(decodedB)).toEqual({ kind: 'b' })
  })

  it('decodes nullable object and array branches inside a union', () => {
    const objUnion = z.union([
      z.object({ name: z.string(), nick: z.string().optional() }).nullable(),
      z.string(),
    ])
    const builtObj = buildNativeOutputPlan(objUnion)
    if (!builtObj.ok) throw new Error(builtObj.reason)

    const decodedObj = builtObj.plan.decode({ value: { name: 'Ada', nick: null } })
    expect(decodedObj).toEqual({ name: 'Ada' })
    expect(objUnion.parse(decodedObj)).toEqual({ name: 'Ada' })
    expect(builtObj.plan.decode({ value: null })).toBeNull()

    const arrUnion = z.union([
      z.array(z.object({ id: z.string(), note: z.string().optional() })).nullable(),
      z.string(),
    ])
    const builtArr = buildNativeOutputPlan(arrUnion)
    if (!builtArr.ok) throw new Error(builtArr.reason)

    const decodedArr = builtArr.plan.decode({ value: [{ id: '1', note: null }] })
    expect(decodedArr).toEqual([{ id: '1' }])
    expect(arrUnion.parse(decodedArr)).toEqual([{ id: '1' }])
    expect(builtArr.plan.decode({ value: [] })).toEqual([])
    expect(builtArr.plan.decode({ value: null })).toBeNull()
  })

  it('picks the matching array branch when a union has multiple array options', () => {
    const schema = z.union([
      z.array(z.string()),
      z.array(z.object({ id: z.string(), note: z.string().optional() })),
    ])
    const built = buildNativeOutputPlan(schema)
    if (!built.ok) throw new Error(built.reason)

    const decoded = built.plan.decode({ value: [{ id: '1', note: null }] })
    expect(decoded).toEqual([{ id: '1' }])
    expect(schema.parse(decoded)).toEqual([{ id: '1' }])
    expect(built.plan.decode({ value: ['x', 'y'] })).toEqual(['x', 'y'])
  })

  it('decodes objects and arrays inside nested unions', () => {
    const schema = z.union([
      z.union([
        z.object({ id: z.string(), note: z.string().optional() }),
        z.array(z.object({ tag: z.string(), color: z.string().optional() })),
      ]),
      z.number(),
    ])
    const built = buildNativeOutputPlan(schema)
    if (!built.ok) throw new Error(built.reason)

    const decodedObj = built.plan.decode({ value: { id: '1', note: null } })
    expect(decodedObj).toEqual({ id: '1' })
    expect(schema.parse(decodedObj)).toEqual({ id: '1' })

    const decodedArr = built.plan.decode({ value: [{ tag: 'a', color: null }] })
    expect(decodedArr).toEqual([{ tag: 'a' }])
    expect(schema.parse(decodedArr)).toEqual([{ tag: 'a' }])
    expect(built.plan.decode({ value: 42 })).toBe(42)
  })

  it('leaves unmatched union values unchanged for schema validation to reject', () => {
    const schema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), note: z.string().optional() }),
      z.object({ kind: z.literal('b'), count: z.number().optional() }),
    ])
    const built = buildNativeOutputPlan(schema)
    if (!built.ok) throw new Error(built.reason)

    const unmatched = { kind: 'c', note: null }
    expect(built.plan.decode({ value: unmatched })).toEqual(unmatched)
    expect(built.plan.decode({ value: {} })).toEqual({})
    expect(built.plan.decode({ value: null })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Adapter capability declarations
// ---------------------------------------------------------------------------

describe('OpenAIAdapter native structured output capability', () => {
  it.each(['gpt-5.4', 'gpt-4o', 'gpt-4o-mini', 'gpt-4o-2024-08-06', 'gpt-4.1-mini', 'o3', 'o4-mini', 'gpt-6.2-astra'])(
    'supports %s on the official endpoint',
    (model) => {
      expect(new OpenAIAdapter('k').supportsNativeStructuredOutput(model)).toBe(true)
    },
  )

  it.each(['gpt-4-turbo', 'gpt-3.5-turbo', 'gpt-4', 'gpt-4o-2024-05-13', 'o1-mini', 'llama3.1', 'my-finetune'])(
    'does not support %s',
    (model) => {
      expect(isOpenAIStructuredOutputModel(model)).toBe(false)
      expect(new OpenAIAdapter('k').supportsNativeStructuredOutput(model)).toBe(false)
    },
  )

  it('does not support a custom baseURL or OPENAI_BASE_URL', () => {
    expect(new OpenAIAdapter('k', 'http://localhost:11434/v1').supportsNativeStructuredOutput('gpt-5.4')).toBe(false)
    process.env['OPENAI_BASE_URL'] = 'https://proxy.example.com/v1'
    expect(new OpenAIAdapter('k').supportsNativeStructuredOutput('gpt-5.4')).toBe(false)
    expect(new OpenAIAdapter('k', 'https://api.openai.com/v1/').supportsNativeStructuredOutput('gpt-5.4')).toBe(true)
  })

  it.each([
    ['deepseek', () => new DeepSeekAdapter('k')],
    ['doubao', () => new DoubaoAdapter('k')],
    ['grok', () => new GrokAdapter('k')],
    ['nvidia', () => new NvidiaAdapter('k')],
    ['venice', () => new VeniceAdapter('k')],
    ['qiniu', () => new QiniuAdapter('k')],
    ['minimax', () => new MiniMaxAdapter('k')],
    ['mimo', () => new MiMoAdapter('k')],
    ['hunyuan', () => new HunyuanAdapter('k')],
    // Even pointed at OpenAI's host, a subclass is not the OpenAI provider.
    ['deepseek at the OpenAI host', () => new DeepSeekAdapter('k', 'https://api.openai.com/v1')],
  ])('the %s adapter inherits no support', (_name, make) => {
    expect(make().supportsNativeStructuredOutput('gpt-5.4')).toBe(false)
  })

  it('the Azure OpenAI adapter declares no support', () => {
    const adapter = new AzureOpenAIAdapter('k', 'https://example.openai.azure.com')
    expect(adapter.supportsNativeStructuredOutput).toBeUndefined()
  })

  const format: LLMResponseFormat = {
    type: 'json_schema',
    name: 'response',
    schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    strict: true,
  }

  it('maps responseFormat onto response_format for a supported model', async () => {
    mockCreate.mockResolvedValue(completion('{}'))
    await new OpenAIAdapter('k').chat(
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      { model: 'gpt-5.4', responseFormat: format },
    )
    expect(requestBody(0).response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'response', schema: format.schema, strict: true },
    })
  })

  it('ignores responseFormat for a model it does not support', async () => {
    mockCreate.mockResolvedValue(completion('{}'))
    await new OpenAIAdapter('k').chat(
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      { model: 'gpt-4-turbo', responseFormat: format },
    )
    expect(requestBody(0)).not.toHaveProperty('response_format')
  })

  it('turns a 400 on a request with response_format into StructuredOutputRejectedError', async () => {
    const providerError = apiError(400, "Invalid schema for response_format 'response'")
    mockCreate.mockRejectedValue(providerError)
    const call = new OpenAIAdapter('k').chat(
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      { model: 'gpt-5.4', responseFormat: format },
    )
    await expect(call).rejects.toBeInstanceOf(StructuredOutputRejectedError)
    await expect(call).rejects.toMatchObject({ provider: 'openai', model: 'gpt-5.4', cause: providerError })
  })

  it('leaves a 400 on a request without response_format untouched', async () => {
    const providerError = apiError(400, 'context_length_exceeded')
    mockCreate.mockRejectedValue(providerError)
    const call = new OpenAIAdapter('k').chat(
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      { model: 'gpt-5.4' },
    )
    await expect(call).rejects.toBe(providerError)
  })
})

// ---------------------------------------------------------------------------
// Agent behavior
// ---------------------------------------------------------------------------

describe('Agent outputSchemaMode', () => {
  it('default mode: an optional-field schema sends no response_format and the same system prompt as before', async () => {
    mockCreate.mockResolvedValue(completion('{"name":"Ada","spouse":null}'))
    const agent = buildAgent({ outputSchema: personSchema })
    const result = await agent.run('Ada, unmarried.')

    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(requestBody(0)).not.toHaveProperty('response_format')
    expect(systemText(requestBody(0)))
      .toBe('Extract the person.\n' + buildStructuredOutputInstruction(personSchema))
    expect(result.success).toBe(true)
    expect(result.structured).toEqual({ name: 'Ada', spouse: null })
  })

  it('default mode: a null on an optional field is still rejected, as before', async () => {
    mockCreate
      .mockResolvedValueOnce(completion('{"name":"Ada","nickname":null,"spouse":null}'))
      .mockResolvedValueOnce(completion('{"name":"Ada","spouse":null}'))
    const result = await buildAgent({ outputSchema: personSchema }).run('Ada')
    expect(mockCreate).toHaveBeenCalledTimes(2)
    expect(result.structured).toEqual({ name: 'Ada', spouse: null })
  })

  it('auto mode: sends the strict schema, keeps the same system prompt, and decodes the reply', async () => {
    mockCreate.mockResolvedValue(completion('{"name":"Ada","nickname":null,"spouse":null}'))
    const agent = buildAgent({ outputSchema: personSchema, outputSchemaMode: 'auto' })
    const result = await agent.run('Ada, unmarried.')

    const body = requestBody(0)
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'response',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            nickname: { type: ['string', 'null'] },
            spouse: { type: ['string', 'null'] },
          },
          required: ['name', 'nickname', 'spouse'],
          additionalProperties: false,
        },
      },
    })
    expect(systemText(body)).toBe('Extract the person.\n' + buildStructuredOutputInstruction(personSchema))
    expect(result.success).toBe(true)
    expect(result.structured).toEqual({ name: 'Ada', spouse: null })
  })

  it('auto mode: decodes a discriminated union reply through the matching branch', async () => {
    const unionSchema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), note: z.string().nullable() }),
      z.object({ kind: z.literal('b'), note: z.string().optional() }),
    ])
    mockCreate.mockResolvedValue(completion('{"value":{"kind":"b","note":null}}'))
    const agent = buildAgent({ outputSchema: unionSchema, outputSchemaMode: 'auto' })
    const result = await agent.run('Return variant b without a note.')

    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
    expect(result.structured).toEqual({ kind: 'b' })
  })

  it('auto mode: a validation failure asks again, still with the response format', async () => {
    const strictAge = z.object({ age: z.number().int().min(0) })
    mockCreate
      .mockResolvedValueOnce(completion('{"age":-3}'))
      .mockResolvedValueOnce(completion('{"age":36}'))
    const result = await buildAgent({ outputSchema: strictAge, outputSchemaMode: 'auto' }).run('How old?')

    expect(mockCreate).toHaveBeenCalledTimes(2)
    expect(requestBody(1).response_format?.type).toBe('json_schema')
    const lastUser = requestBody(1).messages.at(-1)
    expect(JSON.stringify(lastUser.content)).toContain('did not produce valid JSON matching the required schema')
    expect(result.structured).toEqual({ age: 36 })
  })

  it('auto mode: when the provider rejects the format, resends the same call once without it', async () => {
    const warnings: string[] = []
    mockCreate
      .mockRejectedValueOnce(apiError(400, "Invalid schema for response_format 'response'"))
      .mockResolvedValueOnce(completion('{"name":"Ada","spouse":null}'))
    const agent = buildAgent({ outputSchema: personSchema, outputSchemaMode: 'auto' })
    const result = await agent.run('Ada', { onWarning: (message) => warnings.push(message) })

    expect(mockCreate).toHaveBeenCalledTimes(2)
    const [first, second] = [requestBody(0), requestBody(1)]
    expect(first).toHaveProperty('response_format')
    expect(second).not.toHaveProperty('response_format')
    const { response_format: _dropped, ...firstWithoutFormat } = first
    expect(second).toEqual(firstWithoutFormat)
    expect(result.success).toBe(true)
    expect(result.structured).toEqual({ name: 'Ada', spouse: null })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('rejected the response format')

    // The agent does not try the format again on a later run.
    mockCreate.mockResolvedValueOnce(completion('{"name":"Bo","spouse":null}'))
    await agent.run('Bo')
    expect(mockCreate).toHaveBeenCalledTimes(3)
    expect(requestBody(2)).not.toHaveProperty('response_format')
  })

  it('auto mode: when the resent call also fails, the error is the one prompt mode returns', async () => {
    const failure = () => Object.assign(new Error('400 This model\'s maximum context length is 8192 tokens'), { status: 400 })

    mockCreate.mockRejectedValueOnce(failure())
    const promptResult = await buildAgent({ outputSchema: personSchema }).run('Ada')
    expect(mockCreate).toHaveBeenCalledTimes(1)

    mockCreate.mockReset()
    const resentFailure = failure()
    mockCreate
      .mockRejectedValueOnce(apiError(400, "Invalid schema for response_format 'response'"))
      .mockRejectedValueOnce(resentFailure)
    const autoResult = await buildAgent({ outputSchema: personSchema, outputSchemaMode: 'auto' }).run('Ada')

    expect(mockCreate).toHaveBeenCalledTimes(2)
    expect(autoResult.success).toBe(false)
    expect(autoResult.error).toBe(resentFailure)
    expect(autoResult.error?.constructor).toBe(promptResult.error?.constructor)
    expect(autoResult.error?.message).toBe(promptResult.error?.message)
    expect(autoResult.output).toBe(promptResult.output)
    expect(autoResult.errorInfo).toEqual(promptResult.errorInfo)
  })

  it.each([
    ['deepseek', 'deepseek-flash', undefined],
    ['doubao', 'doubao-seed-1-8-251228', undefined],
    ['grok', 'grok-4', undefined],
    ['venice', 'venice-uncensored', undefined],
    ['azure-openai', 'gpt-5.4', 'https://example.openai.azure.com'],
    ['openai', 'gpt-4-turbo', undefined],
    ['openai', 'gpt-5.4', 'http://localhost:8000/v1'],
  ] as const)('auto mode: %s %s (baseURL %s) sends no response_format', async (provider, model, baseURL) => {
    mockCreate.mockResolvedValue(completion('{"name":"Ada","spouse":null}'))
    const agent = buildAgent({
      provider: provider as SupportedProvider,
      model,
      ...(baseURL ? { baseURL } : {}),
      outputSchema: personSchema,
      outputSchemaMode: 'auto',
    })
    const result = await agent.run('Ada')
    expect(requestBody(0)).not.toHaveProperty('response_format')
    expect(result.structured).toEqual({ name: 'Ada', spouse: null })
  })

  it('auto mode: an agent with tools sends no response_format', async () => {
    mockCreate.mockResolvedValue(completion('{"name":"Ada","spouse":null}'))
    const agent = buildAgent(
      { outputSchema: personSchema, outputSchemaMode: 'auto', tools: ['lookup'] },
      (registry) => registry.register(defineTool({
        name: 'lookup',
        description: 'Look up a person.',
        inputSchema: z.object({ q: z.string() }),
        execute: async () => ({ data: 'none' }),
      })),
    )
    await agent.run('Ada')
    expect(requestBody(0).tools).toHaveLength(1)
    expect(requestBody(0)).not.toHaveProperty('response_format')
  })

  it('auto mode: a caller-set extraBody.response_format wins', async () => {
    mockCreate.mockResolvedValue(completion('{"name":"Ada","spouse":null}'))
    await buildAgent({
      outputSchema: personSchema,
      outputSchemaMode: 'auto',
      extraBody: { response_format: { type: 'json_object' } },
    }).run('Ada')
    expect(requestBody(0).response_format).toEqual({ type: 'json_object' })
  })

  it('auto mode: a schema outside the strict subset falls back to the prompt path', async () => {
    const loose = z.object({ data: z.record(z.string(), z.number()) })
    mockCreate.mockResolvedValue(completion('{"data":{"a":1}}'))
    const result = await buildAgent({ outputSchema: loose, outputSchemaMode: 'auto' }).run('go')
    expect(requestBody(0)).not.toHaveProperty('response_format')
    expect(result.structured).toEqual({ data: { a: 1 } })
  })

  it('a responseFormat passed in run options is ignored', async () => {
    mockCreate.mockResolvedValue(completion('{"name":"Ada","spouse":null}'))
    const format: LLMResponseFormat = {
      type: 'json_schema', name: 'other', strict: true,
      schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    }
    await buildAgent({ outputSchema: personSchema }).run('Ada', { responseFormat: format })
    expect(requestBody(0)).not.toHaveProperty('response_format')
  })

  it('auto mode: stream() keeps the prompt path', async () => {
    mockCreate.mockResolvedValue(completion('{"name":"Ada","spouse":null}'))
    const agent = buildAgent({ outputSchema: personSchema, outputSchemaMode: 'auto' })
    for await (const _event of agent.stream('Ada')) { /* drain */ }
    expect(requestBody(0)).not.toHaveProperty('response_format')
  })
})

// ---------------------------------------------------------------------------
// Coordinator decomposition
// ---------------------------------------------------------------------------

describe('coordinator decomposition with outputSchemaMode', () => {
  const nativePlan = {
    value: [
      {
        title: 'Research', description: 'Collect sources', assignee: 'researcher',
        dependsOn: null, memoryScope: null, maxRetries: null, retryDelayMs: null,
        retryBackoff: null, role: null, priority: null, requires: null, verify: null,
      },
      {
        title: 'Write', description: 'Draft the guide', assignee: 'writer',
        dependsOn: ['Research'], memoryScope: null, maxRetries: null, retryDelayMs: null,
        retryBackoff: null, role: null, priority: 'high', requires: null, verify: null,
      },
    ],
  }
  const promptPlan = JSON.stringify([
    { title: 'Research', description: 'Collect sources', assignee: 'researcher' },
    { title: 'Write', description: 'Draft the guide', assignee: 'writer', dependsOn: ['Research'], priority: 'high' },
  ])

  function respond(planReply: string) {
    mockCreate.mockImplementation(async (body: Record<string, any>) => {
      const system = systemText(body) ?? ''
      if (system.includes('Output Format (REQUIRED)')) return completion(planReply)
      return completion('done')
    })
  }

  async function runTeam(coordinator?: { outputSchemaMode: 'auto' | 'prompt' }) {
    const oma = new OpenMultiAgent({ defaultModel: 'gpt-5.4', defaultProvider: 'openai', defaultApiKey: 'k' })
    const team = oma.createTeam('t', {
      name: 't',
      agents: [
        { name: 'researcher', model: 'gpt-5.4', provider: 'openai', apiKey: 'k', systemPrompt: 'You research.' },
        { name: 'writer', model: 'gpt-5.4', provider: 'openai', apiKey: 'k', systemPrompt: 'You write.' },
      ],
    })
    return oma.runTeam(
      team,
      'First research AI safety practices, then write an implementation guide',
      coordinator ? { coordinator } : undefined,
    )
  }

  function decompositionBodies(): Record<string, any>[] {
    return mockCreate.mock.calls
      .map((call) => call[0] as Record<string, any>)
      .filter((body) => (systemText(body) ?? '').includes('Output Format (REQUIRED)'))
  }

  it('auto: the plan comes back through the wrapped strict schema with tasks, dependencies, and assignees intact', async () => {
    respond(JSON.stringify(nativePlan))
    const result = await runTeam({ outputSchemaMode: 'auto' })

    const [decomposition] = decompositionBodies()
    expect(decomposition?.response_format?.json_schema?.schema?.properties?.value?.type).toBe('array')
    expect(result.success).toBe(true)
    expect(result.tasks).toHaveLength(2)
    const byTitle = new Map(result.tasks!.map((task) => [task.title, task]))
    expect(byTitle.get('Research')?.assignee).toBe('researcher')
    expect(byTitle.get('Write')?.assignee).toBe('writer')
    expect(byTitle.get('Write')?.dependsOn).toEqual([byTitle.get('Research')?.id])
    expect(byTitle.get('Write')?.priority).toBe('high')
  })

  it('default: decomposition sends no response_format and parses the bare array as before', async () => {
    respond(promptPlan)
    const result = await runTeam()

    expect(mockCreate.mock.calls.every((call) => !('response_format' in (call[0] as object)))).toBe(true)
    expect(result.success).toBe(true)
    expect(result.tasks).toHaveLength(2)
    const write = result.tasks!.find((task) => task.title === 'Write')
    expect(write?.dependsOn).toHaveLength(1)
  })
})
