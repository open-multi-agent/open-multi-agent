/**
 * Every failure the coordinator reports carries a `code` the service and the
 * UI can branch on without parsing the message.
 */
export type CoordinatorErrorCode =
  /** The CLI executable was not found or could not be started. */
  | 'cli_not_installed'
  /** The CLI is installed but not signed in. */
  | 'cli_signed_out'
  /** The CLI produced no answer within the call timeout. */
  | 'cli_timeout'
  /** The model service behind the CLI was unreachable, overloaded, or rate limited; trying again later may work. */
  | 'cli_upstream'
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

  constructor(code: CoordinatorErrorCode, message: string, details: readonly string[] = [], options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CoordinatorError'
    this.code = code
    this.details = details
  }
}

export function isCoordinatorError(error: unknown, code?: CoordinatorErrorCode): error is CoordinatorError {
  return error instanceof CoordinatorError && (code === undefined || error.code === code)
}
