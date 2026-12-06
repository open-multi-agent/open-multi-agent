import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CliLLMAdapter,
  codexConfiguredEffort,
  coordinatorAdapterFactory,
  coordinatorEffort,
  CoordinatorError,
  DEFAULT_COORDINATOR_SETTINGS,
  loadCoordinatorSettings,
  parseCoordinatorSettings,
} from '../src/index.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma-coordinator-settings-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function settingsError(value: unknown): CoordinatorError {
  try {
    parseCoordinatorSettings(value)
  } catch (error) {
    expect(error).toBeInstanceOf(CoordinatorError)
    expect((error as CoordinatorError).code).toBe('settings_invalid')
    return error as CoordinatorError
  }
  throw new Error('expected settings_invalid')
}

describe('coordinatorEffort', () => {
  it.each([
    ['codex', 'xhigh', 'high'],
    ['codex', 'high', 'medium'],
    ['codex', 'medium', 'low'],
    ['codex', 'low', 'low'],
    ['codex', 'minimal', 'low'],
    ['claude', 'max', 'xhigh'],
    ['claude', 'high', 'medium'],
    ['claude', 'low', 'low'],
    ['claude', 'turbo', 'medium'],
  ] as const)('%s at worker effort %s coordinates at %s', (agent, worker, expected) => {
    expect(coordinatorEffort(agent, worker, { CODEX_HOME: join(dir, 'none') })).toBe(expected)
  })

  it('steps down from the top-level Codex config value and ignores profile values', async () => {
    await writeFile(join(dir, 'config.toml'), 'model = "gpt-5.5"\nmodel_reasoning_effort = "xhigh"\n\n[profiles.fast]\nmodel_reasoning_effort = "low"\n')
    expect(codexConfiguredEffort({ CODEX_HOME: dir })).toBe('xhigh')
    expect(coordinatorEffort('codex', undefined, { CODEX_HOME: dir })).toBe('high')
  })

  it('ignores a worker level from the other CLI\'s ladder', () => {
    const env = { CODEX_HOME: join(dir, 'none') }
    expect(coordinatorEffort('codex', 'max', env)).toBe('low')
    expect(coordinatorEffort('claude', 'minimal', env)).toBe('medium')
  })

  it('falls back to the CLI defaults when nothing is configured', () => {
    const env = { CODEX_HOME: join(dir, 'none') }
    expect(codexConfiguredEffort(env)).toBeUndefined()
    expect(coordinatorEffort('codex', undefined, env)).toBe('low')
    expect(coordinatorEffort('claude', undefined, env)).toBe('medium')
  })
})

describe('parseCoordinatorSettings', () => {
  it('defaults to Codex on the CLI', () => {
    expect(parseCoordinatorSettings(undefined)).toEqual({ kind: 'cli', agent: 'codex' })
    expect(DEFAULT_COORDINATOR_SETTINGS).toEqual({ kind: 'cli', agent: 'codex' })
  })

  it('accepts a CLI coordinator with an executable from detection', () => {
    expect(parseCoordinatorSettings({ kind: 'cli', agent: 'claude', executable: '/opt/homebrew/bin/claude', workerEffort: 'high' })).toEqual({
      kind: 'cli', agent: 'claude', executable: '/opt/homebrew/bin/claude', workerEffort: 'high',
    })
  })

  it('accepts the API-key fallback', () => {
    expect(parseCoordinatorSettings({ kind: 'api', provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'OMA_COORDINATOR_KEY' })).toEqual({
      kind: 'api', provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'OMA_COORDINATOR_KEY',
    })
  })

  it('names every problem', () => {
    expect(settingsError({ kind: 'cli', agent: 'dsh', effort: 3 }).details).toEqual([
      '"agent" must be "claude" or "codex"',
      '"effort" must be a non-empty string',
    ])
    expect(settingsError({ kind: 'cli', agent: 'codex', effort: 'max' }).details).toEqual([
      '"effort" must be one of minimal, low, medium, high, xhigh for codex',
    ])
    expect(settingsError({ kind: 'api', provider: 'acme' }).details).toEqual([
      expect.stringMatching(/^"provider" must be one of anthropic, /),
      '"model" is required',
    ])
    expect(settingsError({ kind: 'local' }).message).toBe('Coordinator settings are invalid: "kind" must be "cli" or "api".')
    expect(settingsError([]).message).toBe('Coordinator settings must be an object.')
  })

  it('never puts the API key into an error', () => {
    const error = settingsError({ kind: 'api', provider: 'acme', model: 'm', apiKey: 'sk-secret-value' })
    expect(JSON.stringify([error.message, error.details])).not.toContain('sk-secret-value')
  })
})

describe('loadCoordinatorSettings', () => {
  it('reads the coordinator key of a settings file', async () => {
    const file = join(dir, 'settings.json')
    await writeFile(file, JSON.stringify({ theme: 'dark', coordinator: { kind: 'cli', agent: 'claude' } }))
    expect(await loadCoordinatorSettings(file)).toEqual({ kind: 'cli', agent: 'claude' })
  })

  it('gives the default for a missing file or key', async () => {
    expect(await loadCoordinatorSettings(join(dir, 'missing.json'))).toEqual(DEFAULT_COORDINATOR_SETTINGS)
    const file = join(dir, 'settings.json')
    await writeFile(file, '{}')
    expect(await loadCoordinatorSettings(file)).toEqual(DEFAULT_COORDINATOR_SETTINGS)
  })

  it('rejects a file that is not JSON', async () => {
    const file = join(dir, 'settings.json')
    await writeFile(file, '{ coordinator: ')
    await expect(loadCoordinatorSettings(file)).rejects.toMatchObject({ name: 'CoordinatorError', code: 'settings_invalid' })
  })
})

describe('coordinatorAdapterFactory', () => {
  it('builds a CLI adapter one effort level below the workers, with the call\'s read folders', () => {
    const factory = coordinatorAdapterFactory(
      { kind: 'cli', agent: 'codex', workerEffort: 'high', executable: '/usr/local/bin/codex' },
      { env: { CODEX_HOME: join(dir, 'none') } },
    )
    const adapter = factory({ readDirs: ['/p/materials'] })
    expect(adapter).toBeInstanceOf(CliLLMAdapter)
    expect((adapter as CliLLMAdapter).codexArgs()).toContain('model_reasoning_effort="medium"')
    expect((adapter as CliLLMAdapter).claudeArgs()).toContain('/p/materials')
  })

  it('builds CLI adapters that take a response format and API adapters that do not', () => {
    const cli = coordinatorAdapterFactory({ kind: 'cli', agent: 'codex' }, { env: { CODEX_HOME: join(dir, 'none') } })({ readDirs: [] })
    expect(cli.supportsNativeStructuredOutput?.('coordinator')).toBe(true)
    const api = coordinatorAdapterFactory({ kind: 'api', provider: 'openai', model: 'gpt-5.5', apiKeyEnv: 'OMA_TEST_KEY' }, { env: { OMA_TEST_KEY: 'sk-test' } })({ readDirs: [] })
    expect(api.supportsNativeStructuredOutput).toBeUndefined()
  })

  it('keeps an explicit effort', () => {
    const adapter = coordinatorAdapterFactory({ kind: 'cli', agent: 'claude', effort: 'xhigh' })({ readDirs: [] }) as CliLLMAdapter
    expect(adapter.claudeArgs()).toEqual(expect.arrayContaining(['--effort', 'xhigh']))
  })

  it('requires the named API key variable to be set', () => {
    expect(() => coordinatorAdapterFactory(
      { kind: 'api', provider: 'openai', model: 'gpt-5.5', apiKeyEnv: 'OMA_TEST_UNSET_KEY' },
      { env: {} },
    )).toThrow(expect.objectContaining({ code: 'settings_invalid' }))
  })

  it('reports an API failure as api_failed without the key', async () => {
    const adapter = coordinatorAdapterFactory(
      { kind: 'api', provider: 'openai', model: 'gpt-5.5', apiKeyEnv: 'OMA_TEST_KEY', baseURL: 'http://127.0.0.1:9/v1' },
      { env: { OMA_TEST_KEY: 'sk-test-0123456789' } },
    )({ readDirs: [] })
    const error = await adapter.chat([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], { model: 'ignored' }).then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(CoordinatorError)
    expect((error as CoordinatorError).code).toBe('api_failed')
    expect((error as CoordinatorError).message).toBe('The openai coordinator call failed.')
    expect(JSON.stringify((error as CoordinatorError).details)).not.toContain('sk-test-0123456789')
  }, 30_000)

  it('builds an API adapter named after its provider', () => {
    const adapter = coordinatorAdapterFactory(
      { kind: 'api', provider: 'openai', model: 'gpt-5.5', apiKeyEnv: 'OMA_TEST_KEY' },
      { env: { OMA_TEST_KEY: 'sk-test' } },
    )({ readDirs: [] })
    expect(adapter.name).toBe('api:openai')
  })
})
