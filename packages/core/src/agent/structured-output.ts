/**
 * @fileoverview Structured output utilities for agent responses.
 *
 * Provides JSON extraction, Zod validation, and system-prompt injection so
 * that agents can return typed, schema-validated output.
 */

import type { LLMResponseFormat, ZodSchema } from '../types.js'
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
 * Leading `<think>…</think>` blocks, which some local reasoning models leave
 * in the content, are skipped unless the whole output already parses.
 *
 * Handles four cases in order:
 * 1. The output is already valid JSON (ideal case)
 * 2. The output contains a ` ```json ` fenced block
 * 3. The output contains a bare JSON object/array: the array slice is
 *    tried first only when it encloses the object slice, otherwise the
 *    object slice is tried first, falling back to the other shape when
 *    that slice fails to parse
 * 4. Neither slice parses because prose around the JSON holds its own
 *    braces (`{name}` placeholders, `if (x) { ... }`): every balanced
 *    top-level `{...}` object is tried, and the object is returned when
 *    exactly one of them parses. Bracket spans are not candidates here, so
 *    a `[1]` citation or a `- [ ]` checkbox never becomes the answer. No
 *    object is returned when another span starts like JSON but does not
 *    parse or never closes, since that span is most likely the answer
 *
 * @throws {Error} when no valid JSON can be extracted, when several separate
 *   JSON objects parse and none of them is clearly the answer, or when a
 *   JSON-shaped span is malformed or cut off
 */
export function extractJSON(raw: string): unknown {
  let trimmed = raw.trim()

  // Case 1: Direct parse
  try {
    return JSON.parse(trimmed)
  } catch {
    // Continue to fallback strategies
  }

  // Reasoning may hold braces or draft fences that would win over the answer.
  // Only leading blocks go, so tags inside a JSON string value survive.
  trimmed = trimmed.replace(/^(?:<think>[\s\S]*?<\/think>\s*)+/, '')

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

  // Case 4: the slices above run from the first opening to the last closing
  // bracket, so a brace in the surrounding prose (`{"accept": true}` followed
  // by "the {name} placeholder is unused") makes both of them invalid even
  // though the reply holds exactly one JSON object. Try each balanced
  // top-level object instead. More than one parsing object is ambiguous (a
  // draft verdict in the reasoning, then the final one), so it still throws.
  // So does a span that starts like JSON but does not parse, or one that is
  // cut off: that is most likely the real answer, broken, and returning an
  // example object from the prose instead would hide the failure.
  const { spans, unclosed } = balancedSpans(trimmed)
  if (!unclosed.some((index) => startsLikeJSON(trimmed, index))) {
    const parsed: unknown[] = []
    let malformed = false
    for (const [start, end] of spans) {
      try {
        const value: unknown = JSON.parse(trimmed.slice(start, end + 1))
        if (trimmed[start] === '{') parsed.push(value)
      } catch {
        if (startsLikeJSON(trimmed, start)) malformed = true
      }
    }
    if (!malformed && parsed.length === 1) return parsed[0]
  }

  throw new Error(
    `Failed to extract JSON from output. Raw output begins with: "${trimmed.slice(0, 100)}"`,
  )
}

/**
 * Whether the bracket at `index` opens something shaped like JSON rather
 * than prose: an object whose first key is quoted, or an array whose first
 * element is an object or a string. `{name}` placeholders, code blocks, and
 * `[1]` citations do not qualify.
 */
function startsLikeJSON(text: string, index: number): boolean {
  const next = text.slice(index + 1).trimStart()[0]
  return text[index] === '{' ? next === '"' : next === '{' || next === '"'
}

/**
 * Find every top-level balanced `{...}` or `[...]` span in `text`, in source
 * order, and the indices of the opening brackets that never close. Quotes
 * only delimit strings inside a bracket, so a stray `"` in prose cannot hide
 * what follows; a closing bracket that does not match the innermost open one
 * is ignored. An opening bracket that never closes does not swallow the
 * spans inside it.
 */
function balancedSpans(text: string): {
  spans: Array<[number, number]>
  unclosed: number[]
} {
  const open: Array<{ readonly char: '{' | '['; readonly index: number }> = []
  const closed: Array<{ readonly start: number; readonly end: number; readonly parent: number }> = []
  let inString = false
  let escape = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (escape) {
      escape = false
      continue
    }
    if (inString) {
      if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"' && open.length > 0) {
      inString = true
    } else if (ch === '{' || ch === '[') {
      open.push({ char: ch, index: i })
    } else if (ch === '}' || ch === ']') {
      const top = open.at(-1)
      if (top === undefined || top.char !== (ch === '}' ? '{' : '[')) continue
      open.pop()
      closed.push({ start: top.index, end: i, parent: open.at(-1)?.index ?? -1 })
    }
  }

  const unclosed = new Set(open.map((entry) => entry.index))
  const spans = closed
    .filter((span) => span.parent === -1 || unclosed.has(span.parent))
    .sort((a, b) => a.start - b.start)
    .map((span): [number, number] => [span.start, span.end])
  return { spans, unclosed: [...unclosed] }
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

// ---------------------------------------------------------------------------
// Provider-side (native) response format
// ---------------------------------------------------------------------------

/**
 * A response format derived from an agent's `outputSchema`, plus the step that
 * turns a reply written against it back into the shape `outputSchema` expects.
 *
 * @internal
 */
export interface NativeOutputPlan {
  readonly responseFormat: LLMResponseFormat
  /**
   * Undo the strict-subset rewrite on a parsed reply: take the value out of
   * the root wrapper (when the schema root is not an object) and drop `null`
   * from properties that were optional but not nullable. Values that do not
   * have the expected shape are returned unchanged for validation to reject.
   */
  readonly decode: (value: unknown) => unknown
}

/** Name sent with the response format. */
const RESPONSE_FORMAT_NAME = 'response'

/** Property that carries a non-object root through the object-only root rule. */
const ROOT_WRAPPER_KEY = 'value'

/** String formats OpenAI's strict mode accepts; others are dropped. */
const STRICT_STRING_FORMATS = new Set([
  'date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid',
])

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])

class UnsupportedSchemaError extends Error {}

type Decoder = (value: unknown) => unknown
type Matcher = (value: unknown) => boolean
const identity: Decoder = (value) => value

interface StrictNode {
  readonly schema: Record<string, unknown>
  readonly matches: Matcher
  readonly decode: Decoder
  readonly acceptsNull: boolean
  readonly isObject: boolean
}

/**
 * Build the provider-side response format for `schema`, or report why the
 * schema cannot be expressed in the strict subset.
 *
 * The rewrite only ever loosens constraints the provider cannot express
 * (`const` becomes a one-value `enum`, unsupported string formats and
 * `default` are dropped): the reply is still validated against `schema`
 * afterwards. Shapes the subset cannot describe at all (`any`, records,
 * tuples, intersections, `not`) make the whole schema unsupported.
 *
 * @internal
 */
export function buildNativeOutputPlan(
  schema: ZodSchema,
): { readonly ok: true; readonly plan: NativeOutputPlan } | { readonly ok: false; readonly reason: string } {
  let root: StrictNode
  try {
    root = toStrictNode(zodToJsonSchema(schema), '(root)')
  } catch (error) {
    if (error instanceof UnsupportedSchemaError) return { ok: false, reason: error.message }
    throw error
  }

  if (root.isObject) {
    return {
      ok: true,
      plan: {
        responseFormat: { type: 'json_schema', name: RESPONSE_FORMAT_NAME, schema: root.schema, strict: true },
        decode: root.decode,
      },
    }
  }

  const wrapped: Record<string, unknown> = {
    type: 'object',
    properties: { [ROOT_WRAPPER_KEY]: root.schema },
    required: [ROOT_WRAPPER_KEY],
    additionalProperties: false,
  }
  return {
    ok: true,
    plan: {
      responseFormat: { type: 'json_schema', name: RESPONSE_FORMAT_NAME, schema: wrapped, strict: true },
      decode: (value) => isPlainObject(value) && Object.keys(value).length === 1 && ROOT_WRAPPER_KEY in value
        ? root.decode(value[ROOT_WRAPPER_KEY])
        : value,
    },
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function matchesPrimitiveType(type: string, value: unknown): boolean {
  switch (type) {
    case 'null': return value === null
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    default: return false
  }
}

function toStrictNode(node: unknown, path: string): StrictNode {
  if (!isPlainObject(node)) throw new UnsupportedSchemaError(`${path}: not a schema object`)
  const out: Record<string, unknown> = {}
  if (typeof node.description === 'string') out.description = node.description

  for (const key of Object.keys(node)) {
    if (![
      'description', 'type', 'enum', 'const', 'format', 'default',
      'properties', 'required', 'additionalProperties', 'items', 'anyOf',
    ].includes(key)) {
      throw new UnsupportedSchemaError(`${path}: "${key}" is not supported`)
    }
  }

  if (Array.isArray(node.anyOf)) {
    if (node.type !== undefined || node.properties !== undefined || node.items !== undefined) {
      throw new UnsupportedSchemaError(`${path}: "anyOf" beside other keywords is not supported`)
    }
    const options = node.anyOf.map((option, index) => toStrictNode(option, `${path}.anyOf[${index}]`))
    out.anyOf = options.map((option) => option.schema)
    return {
      schema: out,
      acceptsNull: options.some((option) => option.acceptsNull),
      isObject: false,
      matches: (value) => options.some((option) => option.matches(value)),
      decode: (value) => {
        const branch = options.find((option) => option.matches(value))
        return branch ? branch.decode(value) : value
      },
    }
  }

  if ('const' in node) {
    const value = node.const
    if (value === null) {
      return { schema: { ...out, type: 'null' }, acceptsNull: true, isObject: false, matches: (v) => v === null, decode: identity }
    }
    const type = typeof value === 'string' ? 'string'
      : typeof value === 'number' ? 'number'
      : typeof value === 'boolean' ? 'boolean'
      : undefined
    if (type === undefined) throw new UnsupportedSchemaError(`${path}: non-primitive "const" is not supported`)
    return { schema: { ...out, type, enum: [value] }, acceptsNull: false, isObject: false, matches: (v) => v === value, decode: identity }
  }

  if (Array.isArray(node.enum)) {
    if (!node.enum.every((value) => value === null || ['string', 'number', 'boolean'].includes(typeof value))) {
      throw new UnsupportedSchemaError(`${path}: non-primitive "enum" values are not supported`)
    }
    const valueTypes = new Set(node.enum.filter((value) => value !== null).map((value) => typeof value))
    if (typeof node.type === 'string') out.type = node.type
    else if (valueTypes.size === 1) out.type = [...valueTypes][0]
    out.enum = [...node.enum]
    const allowed = new Set<unknown>(node.enum)
    return {
      schema: out,
      acceptsNull: node.enum.includes(null),
      isObject: false,
      matches: (value) => allowed.has(value),
      decode: identity,
    }
  }

  const types = typeof node.type === 'string' ? [node.type]
    : Array.isArray(node.type) ? node.type
    : []
  if (types.length === 0) throw new UnsupportedSchemaError(`${path}: a schema without a type is not supported`)
  const acceptsNull = types.includes('null')
  const nonNull = types.filter((type) => type !== 'null')

  if (nonNull.length === 1 && nonNull[0] === 'object') {
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
      throw new UnsupportedSchemaError(`${path}: objects with schema-valued "additionalProperties" are not supported`)
    }
    const properties = isPlainObject(node.properties) ? node.properties : {}
    const required = new Set(Array.isArray(node.required) ? node.required as string[] : [])
    const outProperties: Record<string, unknown> = {}
    const children = new Map<string, StrictNode>()
    const dropNull = new Set<string>()
    for (const [key, child] of Object.entries(properties)) {
      const strict = toStrictNode(child, `${path}.${key}`)
      children.set(key, strict)
      if (required.has(key) || strict.acceptsNull) {
        outProperties[key] = strict.schema
      } else {
        outProperties[key] = withNull(strict.schema)
        dropNull.add(key)
      }
    }
    out.type = 'object'
    out.properties = outProperties
    out.required = Object.keys(outProperties)
    out.additionalProperties = false
    return {
      schema: acceptsNull ? withNull(out) : out,
      acceptsNull,
      isObject: !acceptsNull,
      matches: (value) => {
        if (value === null) return acceptsNull
        if (!isPlainObject(value)) return false
        const keys = Object.keys(value)
        if (keys.length !== children.size) return false
        for (const key of keys) {
          const child = children.get(key)
          if (child === undefined) return false
          const item = value[key]
          if (item === null && dropNull.has(key)) continue
          if (!child.matches(item)) return false
        }
        return true
      },
      decode: (value) => {
        if (!isPlainObject(value)) return value
        const decoded: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(value)) {
          if (item === null && dropNull.has(key)) continue
          const child = children.get(key)
          decoded[key] = child ? child.decode(item) : item
        }
        return decoded
      },
    }
  }

  if (nonNull.length === 1 && nonNull[0] === 'array') {
    if (node.items === undefined) throw new UnsupportedSchemaError(`${path}: arrays without "items" are not supported`)
    const items = toStrictNode(node.items, `${path}[]`)
    out.type = 'array'
    out.items = items.schema
    return {
      schema: acceptsNull ? withNull(out) : out,
      acceptsNull,
      isObject: false,
      matches: (value) => {
        if (value === null) return acceptsNull
        return Array.isArray(value) && value.every(items.matches)
      },
      decode: (value) => Array.isArray(value) ? value.map(items.decode) : value,
    }
  }

  if (!nonNull.every((type) => PRIMITIVE_TYPES.has(type))) {
    throw new UnsupportedSchemaError(`${path}: type ${JSON.stringify(node.type)} is not supported`)
  }
  out.type = node.type
  if (typeof node.format === 'string' && STRICT_STRING_FORMATS.has(node.format)) out.format = node.format
  return {
    schema: out,
    acceptsNull,
    isObject: false,
    matches: (value) => types.some((type) => matchesPrimitiveType(type, value)),
    decode: identity,
  }
}

/** Add `null` to a strict schema, for a property the model may leave empty. */
function withNull(schema: Record<string, unknown>): Record<string, unknown> {
  if (typeof schema.type === 'string' && PRIMITIVE_TYPES.has(schema.type) && schema.enum === undefined) {
    return { ...schema, type: [schema.type, 'null'] }
  }
  if (Array.isArray(schema.anyOf)) {
    return { ...schema, anyOf: [...schema.anyOf, { type: 'null' }] }
  }
  return { anyOf: [schema, { type: 'null' }] }
}
