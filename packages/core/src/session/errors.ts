/**
 * @fileoverview Errors on their way into the store and back.
 */

import type { StructuredTraceError } from '../types.js'
import { SessionError } from './types.js'

/** What took the program down this many times in a row is not tried again until somebody says so. */
export const MAX_CRASHES = 5
/** The code of the error that says so. */
export const KEEPS_CRASHING = 'SESSION_KEEPS_CRASHING'

/** Whatever was thrown, as an error. */
export function asError(thrown: unknown): Error {
  return thrown instanceof Error ? thrown : new Error(String(thrown))
}

export function closedError(): SessionError {
  return new SessionError('SESSION_CLOSED', 'The session has been closed.')
}

/** Why a piece of work is not done when somebody has stopped its session. */
export function stoppedError(): SessionError {
  return new SessionError('SESSION_STOPPED', 'Somebody stopped the session before this was done.')
}

/** An error that was stored, good enough to show and to tell apart by its `code`. */
export function fromStored({ name, message, code, kind, httpStatus }: StructuredTraceError): Error {
  const error = new Error(message ?? 'The session could not go on.')
  if (name !== undefined) error.name = name
  return Object.assign(error, {
    kind,
    ...(code !== undefined ? { code } : {}),
    ...(httpStatus !== undefined ? { status: httpStatus } : {}),
  })
}
