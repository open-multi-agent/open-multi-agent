/**
 * What to do when a workline's agent ends without finishing. The decision
 * reads only structured fields of the driver's events, never message text:
 * the driver classifies errors into `category` (sign-in, rate limit, quota,
 * upstream); anything without a category is a plain failure.
 */
import type { WorklineEventRecord } from '../drivers/events.js'
import type { WorklineErrorCode } from './types.js'

/** Error categories the drivers report on `error` events. */
export type ErrorCategory = 'sign_in_required' | 'rate_limited' | 'quota_exhausted' | 'upstream' | 'stalled'

const CATEGORIES: ReadonlySet<string> = new Set<ErrorCategory>(['sign_in_required', 'rate_limited', 'quota_exhausted', 'upstream', 'stalled'])

/** Waits before automatic retries of a rate-limited workline; one retry per entry. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000]

export type FailureAction =
  | { readonly action: 'retry'; readonly delayMs: number; readonly message: string }
  | { readonly action: 'quota'; readonly message: string }
  | { readonly action: 'needs_you'; readonly code: WorklineErrorCode; readonly message: string }

/** The category of an `error` event, when the driver gave one. */
export function errorCategory(event: WorklineEventRecord): ErrorCategory | undefined {
  if (event.type !== 'error') return undefined
  const category = (event as { category?: unknown }).category
  return typeof category === 'string' && CATEGORIES.has(category) ? (category as ErrorCategory) : undefined
}

/**
 * Decide on a failed attempt from its events. The last categorized error
 * wins; `retriesSoFar` counts automatic retries already made.
 */
export function classifyFailure(
  events: readonly WorklineEventRecord[],
  doneError: string | undefined,
  retriesSoFar: number,
  retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): FailureAction {
  let category: ErrorCategory | undefined
  let message = doneError ?? ''
  for (const event of events) {
    const c = errorCategory(event)
    if (c) {
      category = c
      if (event.type === 'error') message = event.message
    } else if (event.type === 'error' && !event.retrying && !category) {
      message = event.message
    }
  }
  message ||= 'The agent stopped before finishing.'
  switch (category) {
    case 'rate_limited':
      if (retriesSoFar < retryDelaysMs.length) return { action: 'retry', delayMs: retryDelaysMs[retriesSoFar], message }
      return { action: 'needs_you', code: 'rate_limited', message }
    case 'quota_exhausted':
      return { action: 'quota', message }
    case 'sign_in_required':
    case 'upstream':
    case 'stalled':
      return { action: 'needs_you', code: category, message }
    default:
      return { action: 'needs_you', code: 'failed', message }
  }
}
