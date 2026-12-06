/**
 * An OMA `LLMAdapter` that answers through a local CLI agent (`claude -p` or
 * `codex exec`) on the user's own sign-in, so the coordinator needs no model
 * API key. OMA's coordinator asks for structured output in the prompt and
 * parses JSON from the reply, so the adapter only exchanges text; it refuses
 * calls that carry tool definitions.
 *
 * The adapter supports OMA's native structured output for every model
 * (`supportsNativeStructuredOutput`): a call with `responseFormat` hands its
 * schema to the CLI. Codex gets it as `--output-schema <file>` and its answer
 * stays the final agent message; Claude Code gets `--json-schema <schema>` and
 * its answer is the result's `structured_output`, or the result text when that
 * field is missing. The caller parses and checks the reply as without a
 * schema. When the CLI rejects the schema itself, the call runs once more
 * without it, and later calls on this adapter send no schema, so the worst
 * case is a call without a schema. The adapter never throws
 * `StructuredOutputRejectedError`, so OMA's runner never adds a third run.
 *
 * Project materials are passed by path. The CLI may open them with its own
 * read-only tools: Codex runs in its read-only sandbox, Claude Code gets
 * `Read`, `Glob`, and `Grep` plus `--add-dir` for each `readDirs` entry.
 *
 *   claude -p --output-format stream-json --verbose --tools <"" | Read,Glob,Grep>
 *          --no-session-persistence [--add-dir d] --system-prompt-file <f> [--effort e] [--model m]
 *          [--json-schema <schema>]
 *   codex exec --json --sandbox read-only --skip-git-repo-check --ephemeral
 *          [-c model_reasoning_effort="e"] [-m m] [--output-schema <f>] -        (system prompt prepended)
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  LLMAdapter,
  LLMChatOptions,
  LLMResponseFormat,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  StreamEvent,
} from '@open-multi-agent/core'
import { cleanAgentEnv } from '../env.js'
import { runCliOnce, type CliOutcome, type CliRunner } from './cli-process.js'
import type { CoordinatorCliAgent } from './effort.js'
import { classifyFailure, type FailureCategory } from '../failure.js'
import { CoordinatorError, type CoordinatorErrorCode } from './errors.js'

export const DEFAULT_CLI_TIMEOUT_MS = 600_000

export interface CliLLMAdapterOptions {
  readonly agent: CoordinatorCliAgent
  /** Executable path from agent detection; defaults to the command name on `PATH`. */
  readonly executable?: string
  /** Effort for every call; `undefined` keeps the CLI default. See `coordinatorEffort`. */
  readonly effort?: string
  /** Model override; `undefined` keeps the CLI default. */
  readonly model?: string
  /** Working directory for the CLI. Defaults to a scratch folder under the system temp directory. */
  readonly cwd?: string
  /** Directories the CLI may read with its own read-only tools. */
  readonly readDirs?: readonly string[]
  /** Per call. Default 10 minutes. */
  readonly timeoutMs?: number
  /** Base environment; host Claude Code session variables are removed from it. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /** Replaces the process runner, for tests. */
  readonly runner?: CliRunner
}

/** What one CLI call did, kept for diagnostics. Never holds the prompt or the system prompt. */
export interface CliCallRecord {
  readonly agent: CoordinatorCliAgent
  readonly args: readonly string[]
  readonly durationMs: number
  readonly ok: boolean
  readonly usage: { readonly input_tokens: number; readonly output_tokens: number }
  readonly model?: string
  readonly error?: string
  /** `used`: the call carried the `responseFormat` schema. `rejected`: the CLI refused the schema, so the next call ran without it. */
  readonly outputSchema?: 'used' | 'rejected'
}

function blockText(message: LLMMessage): string {
  return message.content
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'tool_use') return `[tool call ${block.name} ${JSON.stringify(block.input)}]`
      if (block.type === 'tool_result') {
        return `[tool result ${typeof block.content === 'string' ? block.content : JSON.stringify(block.content)}]`
      }
      return `[${block.type}]`
    })
    .join('\n')
}

/** One prompt string from an OMA message list: a single user turn as is, a longer exchange as a transcript. */
export function renderPrompt(messages: readonly LLMMessage[]): string {
  if (messages.length === 1 && messages[0]!.role === 'user') return blockText(messages[0]!)
  return [
    'Below is the conversation so far. Write the next assistant message only.',
    '',
    ...messages.map((m) => `### ${m.role === 'user' ? 'User' : 'Assistant'}\n${blockText(m)}`),
    '',
    '### Assistant',
  ].join('\n')
}

interface Parsed {
  readonly text: string
  readonly usage: { input_tokens: number; output_tokens: number }
  readonly model?: string
  /** Error text the CLI reported in its own stream. */
  readonly errors: readonly string[]
  /** Claude only: the result subtype, `success` or an error name. */
  readonly subtype?: string
}

/** Parse `claude -p --output-format stream-json --verbose` output. */
export function parseClaudeStream(lines: readonly string[]): Parsed {
  let result: Record<string, any> | undefined
  for (const line of lines) {
    try {
      const event = JSON.parse(line) as Record<string, any>
      if (event.type === 'result') result = event
    } catch {
      // not an event line
    }
  }
  const usage = {
    input_tokens: (result?.usage?.input_tokens ?? 0)
      + (result?.usage?.cache_read_input_tokens ?? 0)
      + (result?.usage?.cache_creation_input_tokens ?? 0),
    output_tokens: result?.usage?.output_tokens ?? 0,
  }
  const model = result?.modelUsage ? Object.keys(result.modelUsage)[0] : undefined
  if (result === undefined) return { text: '', usage, errors: [] }
  // With --json-schema the checked answer is `structured_output`; without it, or when it is missing, the result text.
  const text = result.structured_output !== undefined && result.structured_output !== null
    ? JSON.stringify(result.structured_output)
    : typeof result.result === 'string' ? result.result : ''
  const failed = result.is_error === true || (typeof result.subtype === 'string' && result.subtype !== 'success')
  return {
    text: failed ? '' : text,
    usage,
    ...(model ? { model } : {}),
    errors: failed ? [text || String(result.subtype ?? 'error')] : [],
    ...(typeof result.subtype === 'string' ? { subtype: result.subtype } : {}),
  }
}

/** Parse `codex exec --json` output. */
export function parseCodexStream(lines: readonly string[]): Parsed {
  let text = ''
  let usage = { input_tokens: 0, output_tokens: 0 }
  let completed = false
  const errors: string[] = []
  const notices: string[] = []
  for (const line of lines) {
    try {
      const event = JSON.parse(line) as Record<string, any>
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text ?? text
      if (event.type === 'turn.completed') {
        completed = true
        if (event.usage) usage = { input_tokens: event.usage.input_tokens ?? 0, output_tokens: event.usage.output_tokens ?? 0 }
      }
      if (event.type === 'turn.failed') errors.push(String(event.error?.message ?? event.message ?? line))
      // Codex also reports retries it recovered from as `error` events; they matter only if the turn did not complete.
      if (event.type === 'error') notices.push(String(event.message ?? event.error?.message ?? line))
    } catch {
      // not an event line
    }
  }
  if (!completed || text === '') errors.push(...notices)
  return { text, usage, errors }
}

/**
 * The CLI refused the output schema itself rather than failing the call:
 * Codex cannot read or parse the schema file (it exits 1 with these messages)
 * or the model service rejects the schema it was sent as `codex_output_schema`;
 * Claude Code finds `--json-schema` invalid, or ends without an answer that
 * passed the schema.
 */
const SCHEMA_REJECTED: Readonly<Record<CoordinatorCliAgent, RegExp>> = {
  codex: /Failed to read output schema file|Output schema file .* is not valid JSON|codex_output_schema|Invalid schema for response_format/i,
  claude: /--json-schema is not a valid JSON Schema|error_max_structured_output_retries/,
}

function schemaRejected(agent: CoordinatorCliAgent, outcome: CliOutcome, parsed: Parsed): boolean {
  if (outcome.aborted || outcome.timedOut) return false
  if (agent === 'claude' && parsed.subtype === 'error_max_structured_output_retries') return true
  return SCHEMA_REJECTED[agent].test([...parsed.errors, outcome.stderr].join('\n'))
}

const CLI_CODES: Readonly<Record<FailureCategory, CoordinatorErrorCode>> = {
  not_installed: 'cli_not_installed',
  signed_out: 'cli_signed_out',
  rate_limited: 'cli_rate_limited',
  quota_exhausted: 'cli_quota_exhausted',
  upstream: 'cli_upstream',
  bad_config: 'cli_bad_config',
  unknown: 'cli_failed',
}

function failure(agent: CoordinatorCliAgent, outcome: CliOutcome, parsed: Parsed): CoordinatorError {
  const raw = [...parsed.errors, outcome.stderr].join('\n').trim()
  const detail = raw.slice(0, 500)
  if (outcome.aborted) return new CoordinatorError('cancelled', `The ${agent} coordinator call was cancelled.`)
  const { category } = classifyFailure({
    text: raw,
    exitCode: outcome.exitCode,
    ...(outcome.spawnErrorCode ? { spawnErrorCode: outcome.spawnErrorCode } : {}),
  })
  if (outcome.timedOut && category !== 'not_installed') {
    return new CoordinatorError('cli_timeout', `The ${agent} CLI gave no answer in time.`)
  }
  const details = detail ? [detail] : []
  const messages: Readonly<Record<FailureCategory, string>> = {
    not_installed: `The ${agent} CLI was not found or cannot be started.`,
    signed_out: `The ${agent} CLI is not signed in. Sign in from a terminal, then try again.`,
    rate_limited: `The model service behind the ${agent} CLI is busy or rate limiting. Try again in a moment.`,
    quota_exhausted: `The ${agent} CLI has used up its plan or credit limit. Use another agent, or wait for the limit to reset.`,
    upstream: `The model service behind the ${agent} CLI could not be reached. Try again later.`,
    bad_config: `The ${agent} CLI rejected the model or a setting. Pick another one.`,
    unknown: `The ${agent} CLI failed${outcome.exitCode !== null ? ` with exit code ${outcome.exitCode}` : ''}${parsed.text === '' && raw === '' ? ' without an answer' : ''}.`,
  }
  return new CoordinatorError(CLI_CODES[category], messages[category], details, { category })
}

export class CliLLMAdapter implements LLMAdapter {
  readonly name: string
  /** One record per call, oldest first; at most the last 50. */
  readonly calls: CliCallRecord[] = []
  private readonly options: CliLLMAdapterOptions
  /** Set once the CLI rejects a schema; later calls on this adapter send none. */
  private schemaRefused = false

  constructor(options: CliLLMAdapterOptions) {
    this.options = options
    this.name = `cli:${options.agent}`
  }

  /** Both CLIs take a JSON Schema for the answer, whatever the model. */
  supportsNativeStructuredOutput(): boolean {
    return true
  }

  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    if (options.tools && options.tools.length > 0) {
      throw new CoordinatorError(
        'cli_failed',
        `${this.name} exchanges text only and cannot serve tool definitions (${options.tools.map((t) => t.name).join(', ')}).`,
      )
    }
    const prompt = renderPrompt(messages)
    const schema = this.schemaRefused ? undefined : options.responseFormat?.schema
    let result = await this.call(prompt, options, schema)
    if (schema && !result.ok && schemaRejected(this.options.agent, result.outcome, result.parsed)) {
      this.schemaRefused = true
      this.record({ ...result.record, outputSchema: 'rejected' })
      result = await this.call(prompt, options, undefined)
    }
    this.record(result.record)
    if (result.error) throw result.error
    const { parsed, started } = result
    return {
      id: `${this.name}-${started}`,
      content: [{ type: 'text', text: parsed.text }],
      model: parsed.model ?? this.options.model ?? options.model,
      stop_reason: 'end_turn',
      usage: parsed.usage,
    }
  }

  /** One CLI run; with `schema` the answer must follow it. Temporary files are removed afterwards. */
  private async call(prompt: string, options: LLMChatOptions, schema: LLMResponseFormat['schema'] | undefined): Promise<{
    ok: boolean
    outcome: CliOutcome
    parsed: Parsed
    started: number
    record: CliCallRecord
    error?: CoordinatorError
  }> {
    const { agent } = this.options
    const cwd = this.workDir()
    // Claude reads the system prompt from a file: a multi-line argument does not survive cmd.exe on Windows.
    const systemFile = agent === 'claude' && options.systemPrompt
      ? join(cwd, `system-${process.pid}-${randomUUID()}.md`)
      : undefined
    const schemaFile = agent === 'codex' && schema ? join(cwd, `schema-${process.pid}-${randomUUID()}.json`) : undefined
    const args = agent === 'claude' ? this.claudeArgs(systemFile, schema) : this.codexArgs(schemaFile)
    const stdin = agent === 'codex' && options.systemPrompt ? `${options.systemPrompt}\n\n---\n\n${prompt}` : prompt
    const started = Date.now()
    let outcome: CliOutcome
    try {
      if (systemFile) await writeFile(systemFile, options.systemPrompt!)
      if (schemaFile) await writeFile(schemaFile, JSON.stringify(schema))
      outcome = await (this.options.runner ?? runCliOnce)({
        executable: this.options.executable ?? agent,
        args,
        stdin,
        cwd,
        env: cleanAgentEnv(this.options.env).env,
        timeoutMs: this.options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        ...(options.abortSignal ? { signal: options.abortSignal } : {}),
      })
    } finally {
      if (systemFile) await rm(systemFile, { force: true })
      if (schemaFile) await rm(schemaFile, { force: true })
    }
    const parsed = agent === 'claude' ? parseClaudeStream(outcome.stdoutLines) : parseCodexStream(outcome.stdoutLines)
    const ok = !outcome.aborted && !outcome.timedOut && outcome.exitCode === 0 && parsed.errors.length === 0 && parsed.text !== ''
    const error = ok ? undefined : failure(agent, outcome, parsed)
    const record: CliCallRecord = {
      agent,
      args,
      durationMs: Date.now() - started,
      ok,
      usage: parsed.usage,
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(error ? { error: `${error.code}: ${error.message}` } : {}),
      ...(schema ? { outputSchema: 'used' as const } : {}),
    }
    return { ok, outcome, parsed, started, record, ...(error ? { error } : {}) }
  }

  async *stream(messages: LLMMessage[], options: LLMStreamOptions): AsyncIterable<StreamEvent> {
    try {
      const response = await this.chat(messages, options)
      const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      if (text) yield { type: 'text', data: text }
      yield { type: 'done', data: response }
    } catch (error) {
      yield { type: 'error', data: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  /** Arguments for `claude -p`; the prompt goes to stdin. */
  claudeArgs(systemPromptFile?: string, outputSchema?: LLMResponseFormat['schema']): string[] {
    const { readDirs = [], effort, model } = this.options
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--tools', readDirs.length > 0 ? 'Read,Glob,Grep' : '',
      '--no-session-persistence',
    ]
    for (const dir of readDirs) args.push('--add-dir', dir)
    if (systemPromptFile) args.push('--system-prompt-file', systemPromptFile)
    if (effort) args.push('--effort', effort)
    if (model) args.push('--model', model)
    if (outputSchema) args.push('--json-schema', JSON.stringify(outputSchema))
    return args
  }

  /** Arguments for `codex exec`; the prompt, system prompt first, goes to stdin. */
  codexArgs(outputSchemaFile?: string): string[] {
    const { effort, model } = this.options
    const args = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral']
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`)
    if (model) args.push('-m', model)
    if (outputSchemaFile) args.push('--output-schema', outputSchemaFile)
    args.push('-')
    return args
  }

  private workDir(): string {
    const dir = this.options.cwd ?? join(tmpdir(), 'oma-projects-coordinator')
    mkdirSync(dir, { recursive: true })
    return dir
  }

  private record(call: CliCallRecord): void {
    this.calls.push(call)
    if (this.calls.length > 50) this.calls.shift()
  }
}
