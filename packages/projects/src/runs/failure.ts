/**
 * What to do when a workline's agent ends without finishing. The decision
 * reads only the driver's structured `category` on `error` events, never
 * message text. An error without a known category counts as `unknown`.
 */
import type { WorklineEventRecord } from '../drivers/events.js'
import type { WorklineErrorCode } from './types.js'

/** Error categories the drivers report on `error` events. */
export type ErrorCategory = 'signed_out' | 'rate_limited' | 'quota_exhausted' | 'upstream' | 'not_installed' | 'bad_config' | 'unknown'

const CATEGORIES: ReadonlySet<string> = new Set<ErrorCategory>(['signed_out', 'rate_limited', 'quota_exhausted', 'upstream', 'not_installed', 'bad_config', 'unknown'])

/** Waits before automatic retries of a rate-limited workline; one retry per entry. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000]

export type FailureAction =
  | { readonly action: 'retry'; readonly delayMs: number; readonly message: string }
  | { readonly action: 'quota'; readonly message: string }
  | { readonly action: 'needs_you'; readonly code: WorklineErrorCode; readonly message: string }

/** The category of an `error` event, when the driver gave a known one. */
export function errorCategory(event: WorklineEventRecord): ErrorCategory | undefined {
  if (event.type !== 'error') return undefined
  const category = (event as { category?: unknown }).category
  return typeof category === 'string' && CATEGORIES.has(category) ? (category as ErrorCategory) : undefined
}

/**
 * Decide on a failed attempt from its events. Errors the agent was still
 * retrying itself (`retrying: true`) do not count; the last final error wins.
 * `retriesSoFar` counts automatic retries already made.
 */
export function classifyFailure(
  events: readonly WorklineEventRecord[],
  doneError: string | undefined,
  retriesSoFar: number,
  retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): FailureAction {
  let category: ErrorCategory = 'unknown'
  let message = doneError ?? ''
  for (const event of events) {
    if (event.type !== 'error' || event.retrying) continue
    category = errorCategory(event) ?? 'unknown'
    message = event.message
  }
  message ||= 'The agent stopped before finishing.'
  switch (category) {
    case 'rate_limited':
      if (retriesSoFar < retryDelaysMs.length) return { action: 'retry', delayMs: retryDelaysMs[retriesSoFar], message }
      return { action: 'needs_you', code: 'rate_limited', message }
    case 'quota_exhausted':
      return { action: 'quota', message }
    default:
      return { action: 'needs_you', code: category, message }
  }
}
