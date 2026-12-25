import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { layoutWaterfall } from '../src/dashboard/layout-waterfall.js'
import { buildRunViewerModel } from '../src/dashboard/run-viewer-model.js'
import { ImageModelError } from '../src/errors.js'
import { runImage } from '../src/image/run-image.js'
import { createImageTool } from '../src/image/tool.js'
import type { ImageModelAdapter, ImageModelOutput } from '../src/image/types.js'
import { InMemoryTraceStore } from '../src/observability/in-memory-store.js'
import type { SpanEndRecord, SpanStartRecord, TraceRecord } from '../src/observability/records.js'
import type { TraceSink } from '../src/observability/sink.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import { Team } from '../src/team/team.js'
import { defineTool } from '../src/tool/framework.js'
import type { LLMAdapter, TraceEvent } from '../src/types.js'
import { pngHeader } from './helpers/image-bytes.js'

const request = { prompt: 'private prompt ALPHA' }
const image: ImageModelOutput = {
  data: pngHeader(64, 32),
  mediaType: 'image/png',
  params: { arbitrary: 'private params BETA' },
}
const ok = { status: 'ok' as const, accepted: 0, exported: 0, dropped: 0, failed: 0 }

function collector() {
  const records: TraceRecord[] = []
  const sink: TraceSink = {
    emit: record => { records.push(record) },
    forceFlush: async () => ok,
    shutdown: async () => ok,
  }
  return { records, sink }
}

function adapter(generate: ImageModelAdapter['generate'] = async () => image): ImageModelAdapter {
  return { provider: 'fake-provider', model: 'fake-model', generate }
}

function starts(records: readonly TraceRecord[]): SpanStartRecord[] {
  return records.filter((record): record is SpanStartRecord => record.recordType === 'span_start')
}
function ends(records: readonly TraceRecord[]): SpanEndRecord[] {
  return records.filter((record): record is SpanEndRecord => record.recordType === 'span_end')
}
function expectClosed(records: readonly TraceRecord[]) {
  const allStarts = starts(records)
  const allEnds = ends(records)
  expect(allEnds).toHaveLength(allStarts.length)
  for (const start of allStarts) expect(allEnds.filter(end => end.spanId === start.spanId)).toHaveLength(1)
  expect(records.map(record => record.sequence)).toEqual(records.map((_, index) => index + 1))
}

describe('image tracing', () => {
  it('traces retries, a rejected image and a success without recording private data', async () => {
    const { records, sink } = collector()
    let calls = 0
    const model = adapter(async () => {
      if (++calls === 1) throw new ImageModelError('rate_limit', 'private error GAMMA', true)
      return image
    })
    let validations = 0
    const result = await runImage({
      chain: [model], request, backoffBaseMs: 0,
      validate: () => ++validations === 1 ? { ok: false, reason: 'private reason DELTA' } : { ok: true },
      trace: { observability: { sinks: [sink] }, runId: 'image-job' },
    })
    expect(result.status).toBe('succeeded')
    expect(result.identity?.runId).toBe('image-job')
    expectClosed(records)
    const root = starts(records).find(span => span.kind === 'run')!
    const operation = starts(records).find(span => span.kind === 'image')!
    const attempts = ends(records).filter(span => span.kind === 'image_attempt')
    expect(operation.parentSpanId).toBe(root.spanId)
    expect(attempts.map(span => span.parentSpanId)).toEqual([operation.spanId, operation.spanId, operation.spanId])
    expect(attempts.map(span => span.status.code)).toEqual(['error', 'rejected', 'ok'])
    expect(attempts.map(span => span.attributes['oma.image.attempt'])).toEqual([1, 2, 3])
    expect(attempts[0]!.attributes['oma.image.error_type']).toBe('rate_limit')
    expect(attempts[1]!.attributes).toMatchObject({
      'oma.image.status': 'rejected', 'oma.image.error_type': 'invalid_output',
      'oma.image.output.format': 'image/png', 'oma.image.output.width': 64,
      'oma.image.output.height': 32, 'oma.image.output.bytes': image.data.byteLength,
    })
    const serialized = JSON.stringify(records)
    for (const privateValue of ['ALPHA', 'BETA', 'GAMMA', 'DELTA', Buffer.from(image.data).toString('base64')]) {
      expect(serialized).not.toContain(privateValue)
    }
    expect(serialized).not.toContain(JSON.stringify(Array.from(image.data)))

    const store = new InMemoryTraceStore()
    await store.append(records)
    const run = await store.getRun('image-job')
    expect(run).not.toBeNull()
    const viewer = buildRunViewerModel({ run: run! })
    const displayed = viewer.spans.filter(span => span.kind === 'image_attempt')
    expect(displayed).toHaveLength(3)
    expect(displayed[1]).toMatchObject({ provider: 'fake-provider', model: 'fake-model', status: 'rejected' })
    expect(displayed[1]!.facts).toEqual(expect.arrayContaining([
      { label: 'Image attempt', value: 2 }, { label: 'Image width', value: 64 },
    ]))
    const operationInViewer = viewer.spans.find(span => span.kind === 'image')!
    const rows = layoutWaterfall(viewer.spans).attempts[0]!.rows
    expect(rows.find(row => row.key === displayed[1]!.key)).toMatchObject({
      parentKey: operationInViewer.key, depth: 2, timingKnown: true,
    })
  })

  it('resets the model attempt counter when falling back to another provider', async () => {
    const { records, sink } = collector()
    const first = adapter(async () => { throw new ImageModelError('content_policy', 'blocked', false) })
    const second: ImageModelAdapter = { ...adapter(), provider: 'other-provider', model: 'other-model' }
    const result = await runImage({ chain: [first, second], request, trace: { observability: { sinks: [sink] } } })
    expect(result.status).toBe('succeeded')
    expectClosed(records)
    expect(ends(records).filter(span => span.kind === 'image_attempt').map(span => span.attributes)).toEqual([
      expect.objectContaining({ 'oma.provider': 'fake-provider', 'oma.image.attempt': 1, 'oma.image.model_attempt': 1 }),
      expect.objectContaining({ 'oma.provider': 'other-provider', 'oma.image.attempt': 2, 'oma.image.model_attempt': 1 }),
    ])
  })

  it('closes timeout and exhausted failure spans', async () => {
    const { records, sink } = collector()
    const model = adapter((_request, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const result = await runImage({
      chain: [model], request, attemptTimeoutMs: 5, maxRetriesPerModel: 0,
      trace: { observability: { sinks: [sink] } },
    })
    expect(result.status).toBe('failed')
    expectClosed(records)
    expect(ends(records).find(span => span.kind === 'image_attempt')).toMatchObject({
      status: { code: 'timeout' }, attributes: { 'oma.image.error_type': 'timeout' },
    })
    expect(ends(records).find(span => span.kind === 'run')?.status.code).toBe('error')
  })

  it('closes spans on cancellation', async () => {
    const { records, sink } = collector()
    const controller = new AbortController()
    const reason = new Error('private abort EPSILON')
    const model = adapter(async (_request, { signal }) => {
      controller.abort(reason)
      throw signal.reason
    })
    await expect(runImage({ chain: [model], request, signal: controller.signal,
      trace: { observability: { sinks: [sink] } },
    })).rejects.toBe(reason)
    expectClosed(records)
    expect(ends(records).map(span => span.status.code)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    expect(JSON.stringify(records)).not.toContain('EPSILON')
  })

  it('preserves existing ImageModelError abort behavior with or without tracing', async () => {
    for (const traced of [false, true]) {
      for (const retryable of [false, true]) {
        const { records, sink } = collector()
        const controller = new AbortController()
        const reason = new ImageModelError('api_error', 'private abort reason', retryable)
        const model = adapter(async (_request, { signal }) => {
          controller.abort(reason)
          throw signal.reason
        })
        const seen: string[] = []
        const pending = runImage({
          chain: [model], request, signal: controller.signal,
          maxRetriesPerModel: 1, backoffBaseMs: 0,
          onAttempt: entry => { seen.push(entry.status) },
          ...(traced ? { trace: { observability: { sinks: [sink] } } } : {}),
        })
        if (retryable) {
          await expect(pending).rejects.toBe(reason)
        } else {
          await expect(pending).resolves.toMatchObject({ status: 'failed', error: { type: 'api_error' } })
        }
        expect(seen).toEqual(['failed'])
        if (traced) {
          expectClosed(records)
          expect(ends(records).find(span => span.kind === 'image_attempt')?.status.code).toBe('error')
          expect(ends(records).find(span => span.kind === 'image')?.status.code)
            .toBe(retryable ? 'cancelled' : 'error')
          expect(JSON.stringify(records)).not.toContain('private abort reason')
        }
      }
    }
  })

  it('closes spans and keeps validation exceptions private', async () => {
    const { records, sink } = collector()
    const failure = new Error('private validation ZETA')
    await expect(runImage({ chain: [adapter()], request, validate: () => { throw failure },
      trace: { observability: { sinks: [sink] } },
    })).rejects.toBe(failure)
    expectClosed(records)
    expect(ends(records).map(span => span.status.code)).toEqual(['error', 'error', 'error'])
    expect(ends(records).find(span => span.kind === 'image_attempt')?.attributes['oma.image.error_type']).toBe('validator_error')
    expect(JSON.stringify(records)).not.toContain('ZETA')
  })

  it('identifies a validator ImageModelError without changing retry behavior', async () => {
    const { records, sink } = collector()
    const failure = new ImageModelError('invalid_output', 'private validator error', false)
    const result = await runImage({ chain: [adapter()], request, validate: () => { throw failure },
      trace: { observability: { sinks: [sink] } },
    })
    expect(result.status).toBe('failed')
    expect(result.attempts[0]?.status).toBe('failed')
    expectClosed(records)
    expect(ends(records).find(span => span.kind === 'image_attempt')?.error).toMatchObject({
      kind: 'validation', code: 'invalid_output', retryable: false,
    })
  })

  it('closes the operation when cancelled before a call or during retry backoff', async () => {
    for (const when of ['before', 'backoff'] as const) {
      const { records, sink } = collector()
      const controller = new AbortController()
      const reason = new Error('cancelled for test')
      if (when === 'before') controller.abort(reason)
      const model = adapter(async () => { throw new ImageModelError('network', 'retry', true) })
      await expect(runImage({
        chain: [model], request, signal: controller.signal, backoffBaseMs: 100,
        onAttempt: () => controller.abort(reason),
        trace: { observability: { sinks: [sink] } },
      })).rejects.toBe(reason)
      expectClosed(records)
      expect(starts(records).filter(span => span.kind === 'image_attempt')).toHaveLength(when === 'before' ? 0 : 1)
      expect(ends(records).find(span => span.kind === 'image')?.status.code).toBe('cancelled')
      expect(ends(records).find(span => span.kind === 'run')?.status.code).toBe('cancelled')
    }
  })

  it('isolates a failing synchronous sink and leaves untraced results unchanged', async () => {
    const broken: TraceSink = { emit: () => { throw new Error('sink') }, forceFlush: async () => ok, shutdown: async () => ok }
    const { records, sink } = collector()
    const diagnostics: string[] = []
    const result = await runImage({ chain: [adapter()], request,
      trace: { observability: { sinks: [broken, sink], onDiagnostic: diagnostic => diagnostics.push(diagnostic.code) } },
    })
    expect(result.status).toBe('succeeded')
    expectClosed(records)
    expect(diagnostics).toContain('sink_emit_failed')
    const plain = await runImage({ chain: [adapter()], request })
    expect(plain).not.toHaveProperty('identity')
    const empty = await runImage({ chain: [adapter()], request, trace: { observability: { sinks: [] } } })
    expect(empty).not.toHaveProperty('identity')
  })

  it.each([false, true])('preserves adapters with metadata getters when tracing is %s', async traced => {
    let providerReads = 0
    let modelReads = 0
    const model: ImageModelAdapter = {
      get provider() {
        if (++providerReads > 2) throw new Error('provider read too many times')
        return 'fake-provider'
      },
      get model() {
        if (++modelReads > 2) throw new Error('model read too many times')
        return 'fake-model'
      },
      generate: async () => image,
    }
    const { sink } = collector()
    const result = await runImage({
      chain: [model], request,
      ...(traced ? { trace: { observability: { sinks: [sink] } } } : {}),
    })
    expect(result).toMatchObject({ status: 'succeeded', provider: 'fake-provider', model: 'fake-model' })
  })

  it('parents concurrent built-in and custom tool calls and preserves legacy events', async () => {
    const { records, sink } = collector()
    const legacy: TraceEvent[] = []
    const imageTool = createImageTool({ chain: [adapter()], trace: true })
    const plainImageTool = createImageTool({ chain: [adapter()], name: 'plain_image' })
    const customTool = defineTool({
      name: 'custom_image', description: 'generate an image', inputSchema: z.object({}),
      async execute(_input, context) {
        const result = await runImage({ chain: [adapter()], request, trace: { context: { ...context } } })
        return { data: result.status }
      },
    })
    let turn = 0
    const llm: LLMAdapter = {
      name: 'fake-llm',
      async chat() {
        if (turn++ === 0) return {
          id: 'call', model: 'test', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
          content: [
            { type: 'tool_use', id: 'one', name: 'generate_image', input: { prompt: 'private prompt ALPHA' } },
            { type: 'tool_use', id: 'two', name: 'custom_image', input: {} },
            { type: 'tool_use', id: 'three', name: 'plain_image', input: { prompt: 'plain' } },
          ],
        }
        return { id: 'done', model: 'test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text: 'done' }] }
      },
      async *stream() {},
    }
    const oma = new OpenMultiAgent({ observability: { sinks: [sink] }, onTrace: event => { legacy.push(event) } })
    const result = await oma.runAgent({
      name: 'worker', model: 'test', adapter: llm, customTools: [imageTool, customTool, plainImageTool],
    }, 'go')
    expect(result.success).toBe(true)
    expectClosed(records)
    const tools = starts(records).filter(span => span.kind === 'tool')
    const operations = starts(records).filter(span => span.kind === 'image')
    const attempts = starts(records).filter(span => span.kind === 'image_attempt')
    expect(tools).toHaveLength(3)
    expect(operations).toHaveLength(2)
    expect(attempts).toHaveLength(2)
    const tracedTools = tools.filter(span => span.attributes['oma.tool.name'] !== 'plain_image')
    expect(new Set(operations.map(span => span.parentSpanId))).toEqual(new Set(tracedTools.map(span => span.spanId)))
    expect(new Set(attempts.map(span => span.parentSpanId))).toEqual(new Set(operations.map(span => span.spanId)))
    expect([...operations, ...attempts].every(span => span.attributes['oma.agent.name'] === 'worker')).toBe(true)
    expect(new Set(records.map(record => record.traceId)).size).toBe(1)
    expect(legacy.filter(event => event.type === 'tool_call')).toHaveLength(3)
    expect(legacy.some(event => (event as { type: string }).type === 'image_call')).toBe(false)
    expect(JSON.stringify(records.filter(record => 'kind' in record && record.kind.startsWith('image')))).not.toContain('ALPHA')
  })

  it('includes the agent and task on image spans in the Run Viewer model', async () => {
    const { records, sink } = collector()
    const imageTool = createImageTool({ chain: [adapter()], trace: true })
    let turn = 0
    const llm: LLMAdapter = {
      name: 'fake-llm',
      async chat() {
        if (turn++ === 0) return {
          id: 'call', model: 'test', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'tool_use', id: 'one', name: 'generate_image', input: { prompt: 'draw' } }],
        }
        return { id: 'done', model: 'test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text: 'done' }] }
      },
      async *stream() {},
    }
    const team = new Team({ name: 'test', agents: [{ name: 'worker', model: 'test', adapter: llm, customTools: [imageTool] }] })
    const result = await new OpenMultiAgent({ observability: { sinks: [sink] } }).runTasks(team, [
      { title: 'image task', description: 'draw an image', assignee: 'worker' },
    ])
    expect(result.success).toBe(true)
    expectClosed(records)
    const store = new InMemoryTraceStore()
    await store.append(records)
    const run = await store.getRun(result.identity!.runId)
    expect(run).not.toBeNull()
    const viewer = buildRunViewerModel({ run: run! })
    const tool = viewer.spans.find(span => span.kind === 'tool')!
    const images = viewer.spans.filter(span => span.kind === 'image' || span.kind === 'image_attempt')
    expect(images).toHaveLength(2)
    expect(tool.taskId).toBeDefined()
    expect(images.every(span => span.agent === 'worker' && span.taskId === tool.taskId)).toBe(true)
  })

  it('passes tool trace context to a separately loaded copy of core', async () => {
    // A fresh module registry gives runImage and its context carrier different
    // module instances from the orchestrator imported above.
    vi.resetModules()
    const { runImage: runImageFromOtherCopy } = await import('../src/image/run-image.js')
    const { records, sink } = collector()
    const customTool = defineTool({
      name: 'other_copy', description: 'generate an image', inputSchema: z.object({}),
      async execute(_input, context) {
        const result = await runImageFromOtherCopy({ chain: [adapter()], request, trace: { context } })
        return { data: result.identity?.runId ?? 'missing trace' }
      },
    })
    let turn = 0
    const llm: LLMAdapter = {
      name: 'fake-llm',
      async chat() {
        if (turn++ === 0) return {
          id: 'call', model: 'test', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'tool_use', id: 'one', name: 'other_copy', input: {} }],
        }
        return { id: 'done', model: 'test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text: 'done' }] }
      },
      async *stream() {},
    }
    const result = await new OpenMultiAgent({ observability: { sinks: [sink] } })
      .runAgent({ name: 'worker', model: 'test', adapter: llm, customTools: [customTool] }, 'go')
    expect(result.success).toBe(true)
    expectClosed(records)
    const tool = starts(records).find(span => span.kind === 'tool')!
    const operation = starts(records).find(span => span.kind === 'image')!
    const attempt = starts(records).find(span => span.kind === 'image_attempt')!
    expect(operation.parentSpanId).toBe(tool.spanId)
    expect(attempt.parentSpanId).toBe(operation.spanId)
  })
})
