/**
 * @fileoverview `runImage`: one image generation or edit across an ordered
 * model chain, with per-model retries, output validation, and a record for
 * every provider call.
 */

import { ImageModelError } from '../errors.js'
import { abortableDelay } from '../utils/abort.js'
import type { TraceSpan } from '../observability/runtime.js'
import { sniffImage } from './sniff.js'
import { createImageTrace, endAttempt, imageTraceContext, startAttempt } from './trace.js'
import type {
  ImageAttemptRecord,
  ImageModelAdapter,
  ImageOutput,
  RunImageOptions,
  RunImageResult,
} from './types.js'

const DEFAULT_MAX_RETRIES_PER_MODEL = 2
const DEFAULT_BACKOFF_BASE_MS = 2_000
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000
const DEFAULT_ATTEMPT_TIMEOUT_MS = 180_000

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`runImage: ${name} must be a non-negative integer`)
  }
}

function assertNonNegativeNumber(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`runImage: ${name} must be a non-negative number`)
  }
}

function callerAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * Run one attempt with its own deadline. Resolves the adapter's output or
 * rejects with an {@link ImageModelError}; a caller cancellation rejects with
 * the caller's abort reason instead so the chain stops.
 */
async function callWithDeadline(
  adapter: ImageModelAdapter,
  options: RunImageOptions,
  timeoutMs: number,
  maxRetryAfterMs: number,
) {
  const deadline = new AbortController()
  // A deadline aborts with a TimeoutError reason, the same convention as
  // AbortSignal.timeout(), so an adapter can tell it from a caller cancellation.
  const timer = setTimeout(
    () => deadline.abort(new DOMException(`Attempt exceeded ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  )
  // The attempt signal fires on either the deadline or the caller, carrying
  // that source's reason. The listener on the caller's signal is removed when
  // the attempt ends, so a long-lived caller signal does not accumulate one
  // per attempt.
  const attempt = new AbortController()
  const onDeadline = () => attempt.abort(deadline.signal.reason)
  const abortAttempt = () => attempt.abort(options.signal?.reason)
  deadline.signal.addEventListener('abort', onDeadline, { once: true })
  if (options.signal?.aborted) attempt.abort(options.signal.reason)
  else options.signal?.addEventListener('abort', abortAttempt, { once: true })
  try {
    return await adapter.generate(options.request, { signal: attempt.signal, maxRetryAfterMs })
  } catch (error) {
    if (options.signal?.aborted) throw callerAbortReason(options.signal)
    if (deadline.signal.aborted) {
      // An adapter may declare a deadline final, for example after it has
      // started paid work that a retry would repeat. Keep that verdict.
      if (error instanceof ImageModelError && !error.retryable) throw error
      throw new ImageModelError(
        'timeout',
        `${adapter.provider} call exceeded ${timeoutMs}ms`,
        true,
        { provider: adapter.provider },
      )
    }
    if (error instanceof ImageModelError) throw error
    throw new ImageModelError(
      'api_error',
      `${adapter.provider} adapter threw: ${error instanceof Error ? error.message : String(error)}`,
      false,
      { provider: adapter.provider },
    )
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abortAttempt)
  }
}

/**
 * Generate or edit one image, trying each model in `chain` until one returns
 * an image that passes `validate`.
 *
 * Within a model, retryable failures are retried up to `maxRetriesPerModel`
 * times with jittered exponential backoff, waiting at least as long as a
 * Retry-After the provider sent. A non-retryable failure, or a Retry-After
 * above `maxRetryAfterMs`, moves on to the next model.
 *
 * Returns a result rather than throwing when every model fails, so the attempt
 * records are always available. Rejects for invalid options, when `signal`
 * aborts, or when the caller's `validate` callback throws a value other than
 * `ImageModelError`. An `ImageModelError` thrown by `validate` is recorded as
 * an attempt failure and follows the normal retry and model-fallback rules.
 */
export async function runImage(options: RunImageOptions): Promise<RunImageResult> {
  const maxRetries = options.maxRetriesPerModel ?? DEFAULT_MAX_RETRIES_PER_MODEL
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
  const attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS
  if (options.chain.length === 0) throw new TypeError('runImage: chain must not be empty')
  assertNonNegativeInteger(maxRetries, 'maxRetriesPerModel')
  assertNonNegativeNumber(backoffBaseMs, 'backoffBaseMs')
  assertNonNegativeNumber(maxRetryAfterMs, 'maxRetryAfterMs')
  if (!Number.isFinite(attemptTimeoutMs) || attemptTimeoutMs <= 0) {
    throw new TypeError('runImage: attemptTimeoutMs must be a positive number')
  }

  const startedAt = Date.now()
  const attempts: ImageAttemptRecord[] = []
  let lastError: ImageModelError | undefined
  const trace = createImageTrace(options.trace)
  const imageSpan = trace?.runtime.startSpan({
    kind: 'image',
    name: 'image.run',
    parent: trace.parent,
    attributes: imageTraceContext(trace.parent),
  })
  const finish = (code: 'ok' | 'error' | 'cancelled') => {
    imageSpan?.end({ status: { code } })
    if (trace?.owned) trace.runtime.close({ status: { code } })
  }

  // Attempt sinks are observability: they are not awaited, and neither a throw
  // nor a stalled promise may change or delay the result.
  const record = (entry: ImageAttemptRecord, span: TraceSpan | undefined, validating = false): void => {
    endAttempt(span, entry, validating)
    attempts.push(entry)
    if (options.onAttempt === undefined) return
    try {
      const pending = options.onAttempt(entry)
      if (pending !== undefined) Promise.resolve(pending).catch(() => {})
    } catch {
      // Ignored for the same reason.
    }
  }

  try {
    for (const adapter of options.chain) {
      for (let modelAttempt = 1; modelAttempt <= maxRetries + 1; modelAttempt++) {
        if (options.signal?.aborted) throw callerAbortReason(options.signal)
        const base = {
          attempt: attempts.length + 1,
          modelAttempt,
          provider: adapter.provider,
          model: adapter.model,
        }
        const attemptStart = Date.now()
        const attemptSpan = startAttempt(trace, imageSpan, base.attempt, modelAttempt, base.provider, base.model)
        let failure: ImageModelError
        let validating = false

        try {
          const raw = await callWithDeadline(adapter, options, attemptTimeoutMs, maxRetryAfterMs)
          const sniffed = sniffImage(raw.data)
          if (sniffed === undefined) {
            throw new ImageModelError(
              'invalid_output',
              `${adapter.provider} returned bytes that are not a PNG, JPEG, or WebP image`,
              true,
              { provider: adapter.provider },
            )
          }
          const output: ImageOutput = { data: raw.data, ...sniffed }
          const outputSummary = { ...sniffed, byteLength: raw.data.byteLength }
          validating = options.validate !== undefined
          const verdict = options.validate === undefined
            ? { ok: true as const }
            : await options.validate(output, options.request)
          validating = false
          // A caller that cancelled while validate was pending gets its abort, not an image.
          if (options.signal?.aborted) throw callerAbortReason(options.signal)

          if (verdict.ok) {
            record({
              ...base,
              startMs: attemptStart,
              durationMs: Date.now() - attemptStart,
              status: 'succeeded',
              params: raw.params,
              output: outputSummary,
            }, attemptSpan)
            finish('ok')
            return {
              status: 'succeeded',
              output,
              provider: adapter.provider,
              model: adapter.model,
              attempts,
              durationMs: Date.now() - startedAt,
              ...(trace ? { identity: trace.runtime.identity } : {}),
            }
          }

          failure = new ImageModelError(
            'invalid_output',
            `Output rejected by validate: ${verdict.reason}`,
            verdict.retryable ?? true,
            { provider: adapter.provider },
          )
          record({
            ...base,
            startMs: attemptStart,
            durationMs: Date.now() - attemptStart,
            status: 'rejected',
            errorType: failure.type,
            errorMessage: failure.message,
            retryable: failure.retryable,
            params: raw.params,
            output: outputSummary,
            rejectedOutput: output,
          }, attemptSpan)
        } catch (error) {
          // Preserve existing ImageModelError handling, including when the
          // caller uses one as its abort reason.
          if (!(error instanceof ImageModelError)) {
            if (options.signal?.aborted) {
              attemptSpan?.end({ status: { code: 'cancelled' }, attributes: { 'oma.image.status': 'cancelled' } })
            } else {
              attemptSpan?.end({
                status: { code: 'error' },
                attributes: {
                  'oma.image.status': 'failed',
                  ...(validating ? { 'oma.image.error_type': 'validator_error' } : {}),
                },
              })
            }
            throw error
          }
          failure = error
          record({
            ...base,
            startMs: attemptStart,
            durationMs: Date.now() - attemptStart,
            status: 'failed',
            errorType: failure.type,
            errorMessage: failure.message,
            retryable: failure.retryable,
            ...(failure.params !== undefined ? { params: failure.params } : {}),
          }, attemptSpan, validating)
        }

        lastError = failure
        if (!failure.retryable || modelAttempt > maxRetries) break
        const retryAfterMs = failure.retryAfterMs ?? 0
        if (retryAfterMs > maxRetryAfterMs) break
        const backoffMs = backoffBaseMs * 2 ** (modelAttempt - 1) * (0.5 + 0.5 * Math.random())
        await abortableDelay(Math.max(backoffMs, retryAfterMs), options.signal)
      }
    }

    finish('error')
    return {
      status: 'failed',
      error: {
        type: lastError?.type ?? 'api_error',
        message: lastError?.message ?? 'No model produced an image',
      },
      attempts,
      durationMs: Date.now() - startedAt,
      ...(trace ? { identity: trace.runtime.identity } : {}),
    }
  } catch (error) {
    finish(options.signal?.aborted ? 'cancelled' : 'error')
    throw error
  }
}
