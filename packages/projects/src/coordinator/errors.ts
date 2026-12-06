import type { FailureCategory } from '../failure.js'

/**
 * Every failure the coordinator reports carries a `code` the service and the
 * UI can branch on without parsing the message. A failed CLI call also
 * carries the same `category` a workline error event would (see
 * `failure.ts`); its `cli_*` code is `cli_` plus that category, except
 * `unknown`, which is `cli_failed`.
 */
export type CoordinatorErrorCode =
  /** The CLI executable was not found or could not be started. */
  | 'cli_not_installed'
  /** The CLI is installed but not signed in. */
  | 'cli_signed_out'
  /** The CLI produced no answer within the call timeout. */
  | 'cli_timeout'
  /** The model service behind the CLI is rate limiting or overloaded; retrying after a wait works. */
  | 'cli_rate_limited'
  /** The CLI's plan, credits, or spend cap is used up; retrying will not work until it resets. */
  | 'cli_quota_exhausted'
  /** The model service behind the CLI had an outage or a network error; trying again later may work. */
  | 'cli_upstream'
  /** The CLI rejected a setting, such as a model it does not have. */
  | 'cli_bad_config'
  /** The CLI exited with an error or without an answer. */
  | 'cli_failed'
  /** The model API fallback failed (wrong key, unknown model, provider error, missing provider SDK). */
  | 'api_failed'
  /** The call was cancelled by its caller. */
  | 'cancelled'
  /** The coordinator was restarted while the call was in flight. */
  | 'restarted'
  /** The coordinator returned a plan that cannot be run. */
  | 'plan_invalid'
  /** The coordinator returned a plan with no worklines. */
  | 'plan_empty'
  /** The coordinator's reply did not have the requested shape. */
  | 'reply_invalid'
  /** Coordinator settings are missing a field or have a wrong value. */
  | 'settings_invalid'

export class CoordinatorError extends Error {
  readonly code: CoordinatorErrorCode
  /** Specific problems, for example one entry per invalid plan task. */
  readonly details: readonly string[]
  /** For a failed CLI call: the failure category shared with workline error events. */
  readonly category?: FailureCategory
  /**
   * For `reply_invalid`, `plan_invalid`, and `plan_empty`: the coordinator's
   * whole reply, so a failed call can be diagnosed afterwards. `details` shows
   * only its first 300 characters. It is model output and may repeat the
   * goal or the materials the coordinator read.
   */
  readonly reply?: string

  constructor(
    code: CoordinatorErrorCode,
    message: string,
    details: readonly string[] = [],
    options?: { cause?: unknown; category?: FailureCategory; reply?: string },
  ) {
    super(message, options)
    this.name = 'CoordinatorError'
    this.code = code
    this.details = details
    if (options?.category) this.category = options.category
    if (options?.reply) this.reply = options.reply
  }
}

export function isCoordinatorError(error: unknown, code?: CoordinatorErrorCode): error is CoordinatorError {
  return error instanceof CoordinatorError && (code === undefined || error.code === code)
}
