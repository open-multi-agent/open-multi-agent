/**
 * @fileoverview Structured output utilities for agent responses.
 *
 * Provides JSON extraction, Zod validation, and system-prompt injection so
 * that agents can return typed, schema-validated output.
 */

import type { ZodSchema } from '../types.js'
import { zodToJsonSchema } from '../tool/framework.js'
import { formatValidationIssues } from '../utils/validation-issues.js'

// ---------------------------------------------------------------------------
// System-prompt instruction builder
// ---------------------------------------------------------------------------

/**
 * Build a JSON-mode instruction block to append to the agent's system prompt.
 *
 * Converts the Zod schema to JSON Schema and formats it as a clear directive
 * for the LLM to respond with valid JSON matching the schema.
 */
export function buildStructuredOutputInstruction(schema: ZodSchema): string {
  const jsonSchema = zodToJsonSchema(schema)
  return [
    '',
    '## Output Format (REQUIRED)',
    'Respond with only valid JSON that conforms to the following JSON Schema, with no text or code fence around it.',
    '',
    '```',
    JSON.stringify(jsonSchema, null, 2),
    '```',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// JSON extraction
// ---------------------------------------------------------------------------

/**
 * Attempt to extract and parse JSON from the agent's raw text output.
 *
 * Handles three cases in order:
 * 1. The output is already valid JSON (ideal case)
 * 2. The output contains a ` ```json ` fenced block
 * 3. The output contains a bare JSON object/array: the array slice is
 *    tried first only when it encloses the object slice, otherwise the
 *    object slice is tried first, falling back to the other shape when
 *    that slice fails to parse
 *
 * @throws {Error} when no valid JSON can be extracted
 */
export function extractJSON(raw: string): unknown {
  const trimmed = raw.trim()

  // Case 1: Direct parse
  try {
    return JSON.parse(trimmed)
  } catch {
    // Continue to fallback strategies
  }

  // Case 2a: Prefer ```json tagged fence
  const jsonFenceMatch = trimmed.match(/```json\s*([\s\S]*?)```/)
  if (jsonFenceMatch?.[1]) {
    try {
      return JSON.parse(jsonFenceMatch[1].trim())
    } catch {
      // Continue
    }
  }

  // Case 2b: Fall back to bare ``` fence
  const bareFenceMatch = trimmed.match(/```\s*([\s\S]*?)```/)
  if (bareFenceMatch?.[1]) {
    try {
      return JSON.parse(bareFenceMatch[1].trim())
    } catch {
      // Continue
    }
  }

  // Case 3: Try the array slice first only when it encloses the object
  // slice — e.g. `[{"a":1}]` — otherwise keep main's object-first
  // order, so a stray bracket in prose (a `[1]` citation, a `- [ ]`
  // checkbox line) cannot shadow the JSON object that follows it.
  // Trying the object slice first mis-parses a single-element object
  // array ([{"a":1}]) as the object inside it, since {"a":1} parses.
  const objStart = trimmed.indexOf('{')
  const objEnd = trimmed.lastIndexOf('}')
  const arrStart = trimmed.indexOf('[')
  const arrEnd = trimmed.lastIndexOf(']')
  const attempts: Array<[number, number]> = []
  if (objStart !== -1 && objEnd > objStart) {
    attempts.push([objStart, objEnd])
  }
  if (arrStart !== -1 && arrEnd > arrStart) {
    attempts.push([arrStart, arrEnd])
  }
  const arrayEnclosesObject =
    arrStart !== -1 &&
    objStart !== -1 &&
    arrStart < objStart &&
    arrEnd > objEnd
  if (arrayEnclosesObject) {
    attempts.reverse()
  }
  for (const [start, end] of attempts) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      // Fall through to the next attempt
    }
  }

  throw new Error(
    `Failed to extract JSON from output. Raw output begins with: "${trimmed.slice(0, 100)}"`,
  )
}

// ---------------------------------------------------------------------------
// Zod validation
// ---------------------------------------------------------------------------

/**
 * Validate a parsed JSON value against a Zod schema.
 *
 * @returns The validated (and potentially transformed) value on success.
 * @throws {Error} with a human-readable Zod error message on failure.
 */
export function validateOutput(schema: ZodSchema, data: unknown): unknown {
  const result = schema.safeParse(data)
  if (result.success) {
    return result.data
  }
  const issues = formatValidationIssues(result.error.issues, {
    bullet: '-',
    rootLabel: '(root)',
  })
  throw new Error(`Output validation failed:\n${issues}`)
}
