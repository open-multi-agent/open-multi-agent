/**
 * @fileoverview Whether an answer is what the agent's `outputSchema` asks for. The
 * agent has told the model what that is, and here it is only held against it.
 */

import { buildNativeOutputPlan, extractJSON, validateOutput } from '../agent/structured-output.js'
import { copy } from './encoding.js'
import type { SessionAgent } from './types.js'

export interface ReadAnswer {
  /** What the schema makes of it. Absent without a schema. */
  readonly structured?: unknown
  /** What is wrong with it. */
  readonly error?: Error
  /** And another answer would be no better: it is the schema that makes something of it that cannot be stored. */
  readonly hopeless?: boolean
}

/** `stored`: what the schema makes of it has to outlive the program. */
export function readAnswer(
  text: string, { outputSchema, outputSchemaMode }: Pick<SessionAgent, 'outputSchema' | 'outputSchemaMode'>, stored: boolean,
): ReadAnswer {
  if (outputSchema === undefined) return {}
  let structured: unknown
  try {
    const parsed = extractJSON(text)
    try {
      structured = validateOutput(outputSchema, parsed)
    } catch (error) {
      // Under a format that the provider enforces, a model writes something slightly different.
      const native = outputSchemaMode === 'auto' ? buildNativeOutputPlan(outputSchema) : undefined
      if (!native?.ok) throw error
      structured = validateOutput(outputSchema, native.plan.decode(parsed))
    }
  } catch (error) {
    return { error: error as Error }
  }
  try {
    return { structured: stored ? copy(structured, 'The structured result') : structured }
  } catch (error) {
    return { error: error as Error, hopeless: true }
  }
}

/** What the model is told then, which is what an agent is told outside of a session. */
export function correction(error: Error): string {
  return [
    'Your previous response did not produce valid JSON matching the required schema.',
    '',
    `Error: ${error.message}`,
    '',
    'Please try again. Respond with ONLY valid JSON, no other text.',
  ].join('\n')
}
