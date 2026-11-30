import { describe, expect, it } from 'vitest'
import { SpanKind, type Tracer } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import {
  OpenMultiAgent,
  runImage,
  type AgentConfig,
  type LLMAdapter,
  type LLMChatOptions,
  type LLMMessage,
  type LLMResponse,
} from '@open-multi-agent/core'
import { createOtelTraceSink } from '../src/index.js'

function adapter(): LLMAdapter {
  return {
    name: 'otel-failure-test',
    async chat(_messages: LLMMessage[], _options: LLMChatOptions): Promise<LLMResponse> {
      return {
        id: 'response',
        content: [{ type: 'text', text: 'completed despite telemetry failure' }],
        model: 'test-model',
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }
    },
    async *stream() { /* unused */ },
  }
}

describe('OTel sink failure isolation', () => {
  it('does not change an Agent result when a user tracer rejects OTel records', async () => {
    const rejectingTracer = {
      startSpan: () => { throw new Error('otel unavailable') },
    } as unknown as Tracer
    const sink = createOtelTraceSink({
      tracer: rejectingTracer,
      batching: { scheduledDelayMs: 1, maxRetries: 0, diagnostics: 'silent', retryJitter: false },
    })
    const agent: AgentConfig = { name: 'worker', model: 'test-model', adapter: adapter() }
    const result = await new OpenMultiAgent({ observability: { sinks: [sink] } }).runAgent(agent, 'hello')

    expect(result.success).toBe(true)
    expect(result.status?.code).toBe('ok')
    const delivery = await sink.forceFlush({ timeoutMs: 100 })
    expect(delivery.status).toBe('error')
    expect(delivery.failed).toBeGreaterThan(0)
  })
})

describe('image spans', () => {
  it('exports the actual image trace with parentage and safe output facts', async () => {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    const sink = createOtelTraceSink({ tracerProvider: provider, batching: { diagnostics: 'silent' } })
    const bytes = new Uint8Array(33)
    bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
    const view = new DataView(bytes.buffer)
    view.setUint32(16, 64)
    view.setUint32(20, 32)
    const result = await runImage({
      request: { prompt: 'private prompt PHI' },
      chain: [{ provider: 'fake', model: 'model-1', async generate() {
        return { data: bytes, mediaType: 'image/png', params: { note: 'private params PSI' } }
      } }],
      trace: { observability: { sinks: [sink] }, runId: 'otel-image' },
    })
    expect(result.status).toBe('succeeded')
    expect((await sink.forceFlush({ timeoutMs: 1_000 })).status).toBe('ok')
    const spans = exporter.getFinishedSpans()
    const root = spans.find(span => span.name === 'oma.run')!
    const operation = spans.find(span => span.name === 'image.run')!
    const attempt = spans.find(span => span.name === 'image.attempt')!
    expect(operation.parentSpanContext?.spanId).toBe(root.spanContext().spanId)
    expect(attempt.parentSpanContext?.spanId).toBe(operation.spanContext().spanId)
    expect(operation.kind).toBe(SpanKind.INTERNAL)
    expect(attempt.kind).toBe(SpanKind.CLIENT)
    expect(attempt.attributes).toMatchObject({
      'oma.image.attempt': 1,
      'oma.image.model_attempt': 1,
      'oma.image.status': 'succeeded',
      'oma.image.output.format': 'image/png',
      'oma.image.output.width': 64,
      'oma.image.output.height': 32,
      'oma.image.output.bytes': 33,
      'gen_ai.provider.name': 'fake',
      'gen_ai.request.model': 'model-1',
    })
    const serialized = JSON.stringify(spans.map(span => ({
      name: span.name, attributes: span.attributes, events: span.events, status: span.status,
    })))
    expect(serialized).not.toContain('PHI')
    expect(serialized).not.toContain('PSI')
    expect(serialized).not.toContain(Buffer.from(bytes).toString('base64'))
    await sink.shutdown()
    await provider.shutdown()
  })
})
