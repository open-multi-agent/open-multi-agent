import { copyFile, chmod, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CliLLMAdapter,
  CoordinatorError,
  type CliInvocation,
  type CliOutcome,
  type CliRunner,
} from '../src/index.js'

const FIXTURES = join(import.meta.dirname, 'fixtures', 'coordinator')
const fixtureLines = async (name: string): Promise<string[]> =>
  (await readFile(join(FIXTURES, name), 'utf8')).split('\n').filter((line) => line !== '')

const userMessage = (text: string) => [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }]

/** A runner that replays a recorded transcript and remembers what it was asked to run. */
function replay(outcome: Partial<CliOutcome>): { runner: CliRunner; calls: CliInvocation[] } {
  const calls: CliInvocation[] = []
  return {
    calls,
    runner: async (invocation) => {
      calls.push(invocation)
      return { exitCode: 0, stdoutLines: [], stderr: '', timedOut: false, aborted: false, ...outcome }
    },
  }
}

async function failureOf(promise: Promise<unknown>): Promise<CoordinatorError> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(CoordinatorError)
  return error as CoordinatorError
}

describe('CliLLMAdapter arguments', () => {
  it('runs claude -p with text-only tools, per-call effort, and the system prompt from a file', () => {
    const adapter = new CliLLMAdapter({ agent: 'claude', effort: 'medium', model: 'opus' })
    expect(adapter.claudeArgs('/tmp/system.md')).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence',
      '--system-prompt-file', '/tmp/system.md', '--effort', 'medium', '--model', 'opus',
    ])
  })

  it('gives claude read-only tools and one --add-dir per material folder', () => {
    const adapter = new CliLLMAdapter({ agent: 'claude', readDirs: ['/p/materials', '/p/outputs/market'] })
    expect(adapter.claudeArgs()).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose', '--tools', 'Read,Glob,Grep', '--no-session-persistence',
      '--add-dir', '/p/materials', '--add-dir', '/p/outputs/market',
    ])
  })

  it('runs codex exec in its read-only sandbox with effort as a per-call config override', () => {
    const adapter = new CliLLMAdapter({ agent: 'codex', effort: 'low', model: 'gpt-5.5' })
    expect(adapter.codexArgs()).toEqual([
      'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral',
      '-c', 'model_reasoning_effort="low"', '-m', 'gpt-5.5', '-',
    ])
    expect(new CliLLMAdapter({ agent: 'codex' }).codexArgs()).toEqual([
      'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-',
    ])
  })
})

const SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
}

const FORMAT = { type: 'json_schema', name: 'response', schema: SCHEMA, strict: true } as const

const codexAnswer = (text: string) => [
  '{"type":"turn.started"}',
  JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } }),
  '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}',
]

const claudeResult = (fields: Record<string, unknown>) =>
  [JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', usage: { input_tokens: 1, output_tokens: 1 }, ...fields })]

/** A runner that answers each call in turn (the last answer repeats) and remembers what it was asked to run. */
function sequence(outcomes: Partial<CliOutcome>[]): { runner: CliRunner; calls: CliInvocation[]; schemas: (string | null)[] } {
  const calls: CliInvocation[] = []
  const schemas: (string | null)[] = []
  return {
    calls,
    schemas,
    runner: async (invocation) => {
      const at = invocation.args.indexOf('--output-schema')
      schemas.push(at === -1 ? null : await readFile(invocation.args[at + 1]!, 'utf8'))
      const outcome = outcomes[Math.min(calls.length, outcomes.length - 1)]!
      calls.push(invocation)
      return { exitCode: 0, stdoutLines: [], stderr: '', timedOut: false, aborted: false, ...outcome }
    },
  }
}

describe('CliLLMAdapter with an output schema', () => {
  it('passes codex the schema file and reads the answer from the final agent message', async () => {
    const { runner, calls, schemas } = sequence([{ stdoutLines: codexAnswer('{"answer":"yes"}') }])
    const cwd = await mkdtemp(join(tmpdir(), 'oma-coordinator-schema-'))
    try {
      const adapter = new CliLLMAdapter({ agent: 'codex', runner, cwd, effort: 'low' })
      const response = await adapter.chat(userMessage('x'), { model: 'm', responseFormat: FORMAT })
      expect(response.content).toEqual([{ type: 'text', text: '{"answer":"yes"}' }])
      const file = calls[0]!.args[calls[0]!.args.indexOf('--output-schema') + 1]!
      expect(calls[0]!.args).toEqual([
        'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral',
        '-c', 'model_reasoning_effort="low"', '--output-schema', file, '-',
      ])
      expect(file.startsWith(cwd)).toBe(true)
      expect(JSON.parse(schemas[0]!)).toEqual(SCHEMA)
      expect(await readdir(cwd)).toEqual([])
      expect(adapter.calls).toEqual([expect.objectContaining({ ok: true, outputSchema: 'used' })])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('passes claude the schema inline and reads structured_output instead of the result text', async () => {
    const { runner, calls } = sequence([{ stdoutLines: claudeResult({ result: 'Done, see the answer.', structured_output: { answer: 'yes' } }) }])
    const adapter = new CliLLMAdapter({ agent: 'claude', runner })
    const response = await adapter.chat(userMessage('x'), { model: 'm', responseFormat: FORMAT })
    expect(response.content).toEqual([{ type: 'text', text: '{"answer":"yes"}' }])
    expect(calls[0]!.args.slice(-2)).toEqual(['--json-schema', JSON.stringify(SCHEMA)])
  })

  it('falls back to the claude result text when structured_output is missing', async () => {
    const { runner, calls } = sequence([{ stdoutLines: claudeResult({ result: '{"answer":"from text"}' }) }])
    const response = await new CliLLMAdapter({ agent: 'claude', runner }).chat(userMessage('x'), { model: 'm', responseFormat: FORMAT })
    expect(response.content).toEqual([{ type: 'text', text: '{"answer":"from text"}' }])
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['codex: the model service rejects the schema', 'codex', { exitCode: 1, stdoutLines: ['{"type":"turn.failed","error":{"message":"Invalid schema for response_format \'codex_output_schema\': In context=(), \'required\' is required to be supplied"}}'] }],
    ['codex: the schema file cannot be parsed', 'codex', { exitCode: 1, stderr: 'Output schema file /tmp/s.json is not valid JSON: expected value at line 1 column 1' }],
    ['claude: the schema is not valid', 'claude', { exitCode: 1, stderr: 'Error: --json-schema is not a valid JSON Schema' }],
    ['claude: no answer passed the schema', 'claude', { exitCode: 1, stdoutLines: claudeResult({ subtype: 'error_max_structured_output_retries', is_error: true }) }],
  ] as const)('runs once more without the schema when %s', async (_, agent, rejected) => {
    const answer = agent === 'codex' ? { stdoutLines: codexAnswer('{"answer":"plain"}') } : { stdoutLines: claudeResult({ result: '{"answer":"plain"}' }) }
    const { runner, calls } = sequence([rejected, answer])
    const adapter = new CliLLMAdapter({ agent, runner })
    const response = await adapter.chat(userMessage('x'), { model: 'm', responseFormat: FORMAT })
    expect(response.content).toEqual([{ type: 'text', text: '{"answer":"plain"}' }])
    expect(calls).toHaveLength(2)
    expect(calls[0]!.args.join(' ')).toMatch(/--output-schema|--json-schema/)
    expect(calls[1]!.args.join(' ')).not.toMatch(/--output-schema|--json-schema/)
    expect(adapter.calls).toEqual([
      expect.objectContaining({ ok: false, outputSchema: 'rejected' }),
      expect.objectContaining({ ok: true }),
    ])
    expect(adapter.calls[1]!.outputSchema).toBeUndefined()
  })

  it('declares native structured output and sends no schema without a response format', async () => {
    const { runner, calls } = sequence([{ stdoutLines: codexAnswer('plain') }])
    const adapter = new CliLLMAdapter({ agent: 'codex', runner })
    expect(adapter.supportsNativeStructuredOutput()).toBe(true)
    await adapter.chat(userMessage('x'), { model: 'm' })
    expect(calls[0]!.args).not.toContain('--output-schema')
    expect(adapter.calls[0]!.outputSchema).toBeUndefined()
  })

  it('sends no schema on later calls once the CLI rejected one', async () => {
    const { runner, calls } = sequence([
      { exitCode: 1, stderr: 'Error: --json-schema is not a valid JSON Schema' },
      { stdoutLines: claudeResult({ result: '{"answer":"plain"}' }) },
    ])
    const adapter = new CliLLMAdapter({ agent: 'claude', runner })
    await adapter.chat(userMessage('x'), { model: 'm', responseFormat: FORMAT })
    await adapter.chat(userMessage('y'), { model: 'm', responseFormat: FORMAT })
    expect(calls.map((c) => c.args.includes('--json-schema'))).toEqual([true, false, false])
  })

  it('does not run again for a failure that has nothing to do with the schema', async () => {
    const { runner, calls } = sequence([{ exitCode: 1, stdoutLines: ['{"type":"error","message":"unexpected status 429 Too Many Requests"}'] }])
    const error = await failureOf(new CliLLMAdapter({ agent: 'codex', runner }).chat(userMessage('x'), { model: 'm', responseFormat: FORMAT }))
    expect(error.code).toBe('cli_rate_limited')
    expect(calls).toHaveLength(1)
  })

  it('reports the failure of the run without the schema when that fails too', async () => {
    const { runner, calls } = sequence([
      { exitCode: 1, stderr: 'Error: --json-schema is not a valid JSON Schema' },
      { exitCode: 1, stdoutLines: await fixtureLines('claude-signed-out.jsonl') },
    ])
    const error = await failureOf(new CliLLMAdapter({ agent: 'claude', runner }).chat(userMessage('x'), { model: 'm', responseFormat: FORMAT }))
    expect(error.code).toBe('cli_signed_out')
    expect(calls).toHaveLength(2)
  })
})

describe('CliLLMAdapter.chat', () => {
  it('returns the codex agent message and usage from a recorded transcript', async () => {
    const { runner, calls } = replay({ stdoutLines: await fixtureLines('codex-reply.jsonl') })
    const adapter = new CliLLMAdapter({ agent: 'codex', runner, executable: '/opt/bin/codex', timeoutMs: 5000 })
    const response = await adapter.chat(userMessage('Plan it.'), { model: 'coordinator', systemPrompt: 'You coordinate.' })
    expect(response.content).toEqual([
      { type: 'text', text: '[{"title":"A","description":"B","assignee":"codex","dependsOn":[]}]' },
    ])
    expect(response.usage).toEqual({ input_tokens: 26803, output_tokens: 24 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.executable).toBe('/opt/bin/codex')
    expect(calls[0]!.timeoutMs).toBe(5000)
    // codex has no system-prompt flag, so the system prompt leads the prompt on stdin.
    expect(calls[0]!.stdin).toBe('You coordinate.\n\n---\n\nPlan it.')
    expect(adapter.calls[0]).toMatchObject({ agent: 'codex', ok: true, usage: { input_tokens: 26803, output_tokens: 24 } })
  })

  it('returns the claude result text, usage including cache reads, and model', async () => {
    const lines = await fixtureLines('claude-reply.jsonl')
    let systemDuringCall = ''
    const calls: CliInvocation[] = []
    const runner: CliRunner = async (invocation) => {
      calls.push(invocation)
      systemDuringCall = await readFile(invocation.args[invocation.args.indexOf('--system-prompt-file') + 1]!, 'utf8')
      return { exitCode: 0, stdoutLines: lines, stderr: '', timedOut: false, aborted: false }
    }
    const cwd = await mkdtemp(join(tmpdir(), 'oma-coordinator-claude-'))
    try {
      const adapter = new CliLLMAdapter({ agent: 'claude', runner, cwd })
      const response = await adapter.chat(userMessage('Status?'), { model: 'coordinator', systemPrompt: 'You coordinate.\nLine two.' })
      expect(response.content).toEqual([{ type: 'text', text: '{"action":"answer","message":"Two worklines are running."}' }])
      expect(response.usage).toEqual({ input_tokens: 3212, output_tokens: 18 })
      expect(response.model).toBe('claude-opus-5-5')
      expect(calls[0]!.executable).toBe('claude')
      expect(calls[0]!.stdin).toBe('Status?')
      // The multi-line system prompt reaches claude through a file that is removed afterwards.
      expect(systemDuringCall).toBe('You coordinate.\nLine two.')
      expect(await readdir(cwd)).toEqual([])
      expect(JSON.stringify(adapter.calls)).not.toContain('You coordinate.')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('accepts a codex answer after a retry notice it recovered from', async () => {
    const { runner } = replay({
      stdoutLines: [
        '{"type":"turn.started"}',
        '{"type":"error","message":"Reconnecting... 1/5 (stream disconnected before completion)"}',
        '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"done"}}',
        '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}',
      ],
    })
    const response = await new CliLLMAdapter({ agent: 'codex', runner }).chat(userMessage('x'), { model: 'm' })
    expect(response.content).toEqual([{ type: 'text', text: 'done' }])
  })

  it('renders a multi-turn exchange as a transcript ending with the assistant turn', async () => {
    const { runner, calls } = replay({ stdoutLines: await fixtureLines('claude-reply.jsonl') })
    await new CliLLMAdapter({ agent: 'claude', runner }).chat([
      { role: 'user', content: [{ type: 'text', text: 'First question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'Second question' }] },
    ], { model: 'coordinator' })
    expect(calls[0]!.stdin).toBe([
      'Below is the conversation so far. Write the next assistant message only.',
      '',
      '### User\nFirst question',
      '### Assistant\nFirst answer',
      '### User\nSecond question',
      '',
      '### Assistant',
    ].join('\n'))
  })

  it('classifies a signed-out claude as cli_signed_out', async () => {
    const { runner } = replay({ exitCode: 1, stdoutLines: await fixtureLines('claude-signed-out.jsonl') })
    const error = await failureOf(new CliLLMAdapter({ agent: 'claude', runner }).chat(userMessage('x'), { model: 'm' }))
    expect(error.code).toBe('cli_signed_out')
    expect(error.category).toBe('signed_out')
    expect(error.details[0]).toContain('Not logged in')
  })

  it('classifies a codex 401 as cli_signed_out even when it exits 0', async () => {
    const { runner } = replay({ exitCode: 0, stdoutLines: await fixtureLines('codex-signed-out.jsonl') })
    const error = await failureOf(new CliLLMAdapter({ agent: 'codex', runner }).chat(userMessage('x'), { model: 'm' }))
    expect(error.code).toBe('cli_signed_out')
  })

  it.each([
    [{ spawnErrorCode: 'ENOENT', exitCode: null }, 'cli_not_installed'],
    [{ exitCode: 127 }, 'cli_not_installed'],
    [{ timedOut: true, exitCode: null }, 'cli_timeout'],
    [{ aborted: true, exitCode: null }, 'cancelled'],
    [{ exitCode: 2, stderr: 'error: unexpected argument' }, 'cli_failed'],
    [{ exitCode: 0, stderr: 'Reconnecting... 1/5 (stream disconnected before completion: Transport error: network error: error decoding response body)' }, 'cli_upstream'],
    [{ exitCode: 1, stdoutLines: ['{"type":"error","message":"unexpected status 429 Too Many Requests"}'] }, 'cli_rate_limited'],
    [{ exitCode: 1, stdoutLines: ['{"type":"turn.failed","error":{"message":"Quota exceeded. Check your plan and billing details."}}'] }, 'cli_quota_exhausted'],
    [{ exitCode: 1, stdoutLines: ['{"type":"turn.failed","error":{"message":"{\\"error\\":{\\"code\\":\\"model_not_found\\"}}"}}'] }, 'cli_bad_config'],
    [{ exitCode: 0, stdoutLines: [] }, 'cli_failed'],
  ] as const)('maps %o to %s', async (outcome, code) => {
    const { runner } = replay(outcome)
    const error = await failureOf(new CliLLMAdapter({ agent: 'codex', runner }).chat(userMessage('x'), { model: 'm' }))
    expect(error.code).toBe(code)
    // A `cli_*` code is `cli_` plus the shared failure category (`cli_failed` for `unknown`).
    if (error.category) expect(error.code).toBe(error.category === 'unknown' ? 'cli_failed' : `cli_${error.category}`)
  })

  it('refuses tool definitions instead of silently dropping them', async () => {
    const { runner, calls } = replay({})
    const adapter = new CliLLMAdapter({ agent: 'codex', runner })
    const error = await failureOf(adapter.chat(userMessage('x'), {
      model: 'm',
      tools: [{ name: 'bash', description: 'run', inputSchema: { type: 'object' } }],
    }))
    expect(error.message).toContain('bash')
    expect(calls).toHaveLength(0)
  })

  it('starts the CLI without the host Claude Code session variables', async () => {
    const { runner, calls } = replay({ stdoutLines: await fixtureLines('codex-reply.jsonl') })
    await new CliLLMAdapter({
      agent: 'codex',
      runner,
      env: { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'desktop', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/session', OPENAI_API_KEY: 'kept' },
    }).chat(userMessage('x'), { model: 'm' })
    expect(calls[0]!.env).toEqual({ PATH: '/bin', OPENAI_API_KEY: 'kept' })
  })
})

describe.skipIf(process.platform === 'win32')('CliLLMAdapter with a real process', () => {
  let dir: string
  let fakeCli: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'oma-coordinator-cli-'))
    fakeCli = join(dir, 'fake-cli.mjs')
    await copyFile(join(FIXTURES, 'fake-cli.mjs'), fakeCli)
    await chmod(fakeCli, 0o755)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const records = async (file: string) =>
    (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as {
      pid: number; args: string[]; stdin: string; cwd: string; claudecode: string | null; outputSchema: string | null
    })

  it('hands codex the output schema in a file that is gone after the call', async () => {
    const record = join(dir, 'calls.jsonl')
    const work = join(dir, 'work')
    const adapter = new CliLLMAdapter({
      agent: 'codex',
      executable: fakeCli,
      cwd: work,
      env: { ...process.env, FAKE_CLI_RECORD: record, FAKE_CLI_OUTPUT: join(FIXTURES, 'codex-reply.jsonl') },
    })
    await adapter.chat(userMessage('Plan it.'), { model: 'm', responseFormat: FORMAT })
    const [call] = await records(record)
    const at = call!.args.indexOf('--output-schema')
    expect(call!.args[at + 1]).toMatch(/schema-.*\.json$/)
    expect(call!.args.at(-1)).toBe('-')
    expect(JSON.parse(call!.outputSchema!)).toEqual(SCHEMA)
    expect(await readdir(work)).toEqual([])
  })

  it('writes the prompt to stdin, passes the arguments, and parses stdout', async () => {
    const record = join(dir, 'calls.jsonl')
    const adapter = new CliLLMAdapter({
      agent: 'codex',
      executable: fakeCli,
      effort: 'low',
      cwd: join(dir, 'work'),
      env: { ...process.env, CLAUDECODE: '1', FAKE_CLI_RECORD: record, FAKE_CLI_OUTPUT: join(FIXTURES, 'codex-reply.jsonl') },
    })
    const response = await adapter.chat(userMessage('Plan it.'), { model: 'm', systemPrompt: 'Sys' })
    expect(response.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"assignee":"codex"') })
    const [call] = await records(record)
    expect(call!.args).toEqual(adapter.codexArgs())
    expect(call!.stdin).toBe('Sys\n\n---\n\nPlan it.')
    expect(call!.cwd).toMatch(/work$/)
    expect(call!.claudecode).toBeNull()
  })

  it('reports a non-zero exit with its stderr', async () => {
    const adapter = new CliLLMAdapter({
      agent: 'claude',
      executable: fakeCli,
      env: { ...process.env, FAKE_CLI_EXIT: '3', FAKE_CLI_STDERR: 'boom' },
    })
    const error = await failureOf(adapter.chat(userMessage('x'), { model: 'm' }))
    expect(error.code).toBe('cli_failed')
    expect(error.message).toContain('exit code 3')
    expect(error.details).toEqual(['boom'])
  })

  it('reports a missing executable as cli_not_installed', async () => {
    const adapter = new CliLLMAdapter({ agent: 'codex', executable: join(dir, 'no-such-cli') })
    expect((await failureOf(adapter.chat(userMessage('x'), { model: 'm' }))).code).toBe('cli_not_installed')
  })

  it('kills a hung CLI on timeout', async () => {
    const record = join(dir, 'calls.jsonl')
    const adapter = new CliLLMAdapter({
      agent: 'codex',
      executable: fakeCli,
      // Long enough for node to start and write its record on a slow CI runner.
      timeoutMs: 4000,
      env: { ...process.env, FAKE_CLI_HANG: '1', FAKE_CLI_RECORD: record },
    })
    expect((await failureOf(adapter.chat(userMessage('x'), { model: 'm' }))).code).toBe('cli_timeout')
    const [call] = await records(record)
    expect(() => process.kill(call!.pid, 0)).toThrow()
  })

  it('times out even when the CLI exited but left a child holding its output open', async () => {
    const record = join(dir, 'calls.jsonl')
    const adapter = new CliLLMAdapter({
      agent: 'codex',
      executable: fakeCli,
      timeoutMs: 3000,
      env: { ...process.env, FAKE_CLI_ORPHAN: '1', FAKE_CLI_RECORD: record },
    })
    const started = Date.now()
    expect((await failureOf(adapter.chat(userMessage('x'), { model: 'm' }))).code).toBe('cli_timeout')
    expect(Date.now() - started).toBeLessThan(10_000)
    const orphan = (await readFile(record, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { orphan?: number }).find((r) => r.orphan)!.orphan!
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(() => process.kill(orphan, 0)).toThrow()
  })
})
