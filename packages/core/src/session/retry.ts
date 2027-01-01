/**
 * @fileoverview Which failed model calls are worth making again, and when.
 */

import { isRetryableError, OutputTruncatedError } from '../errors.js'
import { parseRetryAfter } from '../image/http.js'
import type { StructuredTraceError } from '../types.js'

/** Waits between tries, in milliseconds. Their number is how often a call is made again. */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000]

/** So that programs cut off at the same moment do not all come back at the same moment. */
const JITTER = 0.2

/**
 * True for what may be over in a moment: no network, a provider that went silent,
 * was too slow, is overloaded, or asks for patience.
 *
 * `sent` tells whether a request had left. A failure without an HTTP status from
 * before that is about this program, such as a missing key, and not the network.
 */
export function isPassing(
  error: Error, info: StructuredTraceError | undefined, sent: boolean,
): boolean {
  // Our own hooks and store failed, not the provider.
  if (info?.kind === 'callback') return false
  // It would spend the same tokens on thinking once more.
  if (error instanceof OutputTruncatedError) return false
  if (!isRetryableError(error)) return false
  const status = httpStatus(error)
  if (status === undefined) return sent
  return status >= 500 || status === 408 || status === 409 || status === 429
}

/** How long to wait before the next try when `tries` have failed, or nothing when that was the last. */
export function retryDelay(
  error: Error, tries: number, delays: readonly number[],
): number | undefined {
  const delay = delays[tries - 1]
  if (delay === undefined) return undefined
  return askedToWait(error) ?? Math.round(delay * (1 + Math.random() * JITTER))
}

function httpStatus(error: Error): number | undefined {
  const { status, statusCode, $metadata } = error as {
    status?: unknown
    statusCode?: unknown
    /** Where the AWS SDK puts it. */
    $metadata?: { httpStatusCode?: unknown }
  }
  const found = status ?? statusCode ?? $metadata?.httpStatusCode
  return typeof found === 'number' && Number.isFinite(found) ? found : undefined
}

/**
 * What the provider asked for with its refusal, in milliseconds. No time at all
 * counts as not asked: all tries would be gone before anything could pass.
 */
function askedToWait(error: Error): number | undefined {
  const { headers } = error as { headers?: unknown }
  if (!(headers instanceof Headers)) return undefined
  const exact = Number.parseFloat(headers.get('retry-after-ms') ?? '')
  return (exact > 0 ? exact : parseRetryAfter(headers.get('retry-after'))) || undefined
}
