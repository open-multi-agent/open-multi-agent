import { copyFile, chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CliLLMAdapter,
  cleanCliEnv,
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
  it('runs claude -p with text-only tools, per-call effort, and the system prompt as a flag', () => {
    const adapter = new CliLLMAdapter({ agent: 'claude', effort: 'medium', model: 'opus' })
    expect(adapter.claudeArgs('You coordinate.')).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence',
      '--system-prompt', 'You coordinate.', '--effort', 'medium', '--model', 'opus',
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
    const { runner, calls } = replay({ stdoutLines: await fixtureLines('claude-reply.jsonl') })
    const adapter = new CliLLMAdapter({ agent: 'claude', runner })
    const response = await adapter.chat(userMessage('Status?'), { model: 'coordinator', systemPrompt: 'You coordinate.' })
    expect(response.content).toEqual([{ type: 'text', text: '{"action":"answer","message":"Two worklines are running."}' }])
    expect(response.usage).toEqual({ input_tokens: 3212, output_tokens: 18 })
    expect(response.model).toBe('claude-opus-5-5')
    expect(calls[0]!.executable).toBe('claude')
    expect(calls[0]!.stdin).toBe('Status?')
    // The logged arguments never carry the system prompt itself.
    expect(adapter.calls[0]!.args).toContain('<15 chars>')
    expect(adapter.calls[0]!.args).not.toContain('You coordinate.')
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
    [{ exitCode: 0, stdoutLines: [] }, 'cli_failed'],
  ] as const)('maps %o to %s', async (outcome, code) => {
    const { runner } = replay(outcome)
    const error = await failureOf(new CliLLMAdapter({ agent: 'codex', runner }).chat(userMessage('x'), { model: 'm' }))
    expect(error.code).toBe(code)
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

describe('cleanCliEnv', () => {
  it('keeps a user gateway ANTHROPIC_BASE_URL outside a host session', () => {
    expect(cleanCliEnv({ ANTHROPIC_BASE_URL: 'https://gateway.example', HOME: '/h' })).toEqual({
      ANTHROPIC_BASE_URL: 'https://gateway.example',
      HOME: '/h',
    })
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
      pid: number; args: string[]; stdin: string; cwd: string; claudecode: string | null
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
      timeoutMs: 500,
      env: { ...process.env, FAKE_CLI_HANG: '1', FAKE_CLI_RECORD: record },
    })
    expect((await failureOf(adapter.chat(userMessage('x'), { model: 'm' }))).code).toBe('cli_timeout')
    const [call] = await records(record)
    expect(() => process.kill(call!.pid, 0)).toThrow()
  })
})
