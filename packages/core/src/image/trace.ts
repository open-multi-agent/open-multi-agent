import { CompositeSink } from '../observability/composite.js'
import { createRunIdentity } from '../observability/identity.js'
import { LegacyCallbackTraceSink } from '../observability/legacy-callback.js'
import { SensitiveDataProcessor } from '../observability/processors.js'
import { TraceRuntime, type TraceSpan } from '../observability/runtime.js'
import { toolTraceFrom } from '../observability/tool-context.js'
import type { RunStatus, StructuredTraceError, TraceAttributeValue } from '../types.js'
import type { ImageAttemptRecord, ImageTraceOptions } from './types.js'

export interface ImageTrace {
  readonly runtime: TraceRuntime
  readonly parent: TraceSpan
  readonly owned: boolean
}

/** Carry only the tool's agent and task identity into its image spans. */
export function imageTraceContext(parent: TraceSpan): Readonly<Record<string, TraceAttributeValue>> {
  const agent = parent.attributes['oma.agent.name']
  const taskId = parent.attributes['oma.task.id']
  return {
    ...(typeof agent === 'string' ? { 'oma.agent.name': agent } : {}),
    ...(typeof taskId === 'string' ? { 'oma.task.id': taskId } : {}),
  }
}

/** Reuse the tool runtime's sequence, or create a separately owned run. */
export function createImageTrace(options: ImageTraceOptions | undefined): ImageTrace | undefined {
  if (!options) return undefined
  if ('context' in options) {
    const inherited = toolTraceFrom(options.context)
    return inherited ? { ...inherited, owned: false } : undefined
  }
  const { observability } = options
  if (observability.sinks.length === 0) return undefined
  const sink = new CompositeSink(observability.sinks.map((child) =>
    child instanceof LegacyCallbackTraceSink
      ? child
      : new SensitiveDataProcessor(child, { capture: observability.capture })), {
    onDiagnostic: observability.onDiagnostic,
    sinkName: 'runImage',
  })
  const runtime = new TraceRuntime(createRunIdentity({ runId: options.runId }), undefined, undefined, sink)
  return { runtime, parent: runtime.root, owned: true }
}

export function startAttempt(
  trace: ImageTrace | undefined,
  parent: TraceSpan | undefined,
  attempt: number,
  modelAttempt: number,
  provider: string,
  model: string,
): TraceSpan | undefined {
  return trace && parent ? trace.runtime.startSpan({
    kind: 'image_attempt',
    name: 'image.attempt',
    parent,
    attributes: {
      ...imageTraceContext(parent),
      'oma.image.attempt': attempt,
      'oma.image.model_attempt': modelAttempt,
      'oma.provider': provider,
      'oma.model': model,
    },
  }) : undefined
}

/** Only copy explicitly selected facts; attempt records may contain image bytes and arbitrary params. */
export function endAttempt(span: TraceSpan | undefined, entry: ImageAttemptRecord, validating = false): void {
  if (!span) return
  const code: RunStatus['code'] = entry.status === 'succeeded' ? 'ok'
    : entry.status === 'rejected' ? 'rejected'
      : entry.errorType === 'timeout' ? 'timeout' : 'error'
  const attributes: Record<string, TraceAttributeValue> = {
    'oma.image.status': entry.status,
    ...(entry.errorType ? { 'oma.image.error_type': entry.errorType } : {}),
    ...(entry.output ? {
      'oma.image.output.format': entry.output.mediaType,
      'oma.image.output.width': entry.output.width,
      'oma.image.output.height': entry.output.height,
      'oma.image.output.bytes': entry.output.byteLength,
    } : {}),
  }
  const error: StructuredTraceError | undefined = entry.errorType ? {
    kind: entry.status === 'rejected' || validating ? 'validation' : entry.errorType === 'timeout' ? 'timeout' : 'provider',
    code: entry.errorType,
    ...(entry.retryable !== undefined ? { retryable: entry.retryable } : {}),
  } : undefined
  span.end({ status: { code }, attributes, ...(error ? { error } : {}) })
}
