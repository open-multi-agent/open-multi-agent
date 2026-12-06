/**
 * Which model the coordinator runs on. The default is a local CLI agent on the
 * user's own sign-in. The fallback, for when no CLI agent can coordinate, is a
 * model API key the user enters for the coordinator only; it goes through
 * OMA's built-in providers.
 */
import { readFile } from 'node:fs/promises'
import { createAdapter, type LLMAdapter, type SupportedProvider } from '@open-multi-agent/core'
import { CliLLMAdapter } from './cli-adapter.js'
import { Coordinator, type CoordinatorAdapterFactory } from './coordinator.js'
import { coordinatorEffort, EFFORT_LEVELS, type CoordinatorCliAgent } from './effort.js'
import { CoordinatorError } from './errors.js'

export interface CliCoordinatorSettings {
  readonly kind: 'cli'
  readonly agent: CoordinatorCliAgent
  /** Executable path from agent detection; defaults to the command name on `PATH`. */
  readonly executable?: string
  readonly model?: string
  /** Explicit effort; defaults to one level below `workerEffort` (see `coordinatorEffort`). */
  readonly effort?: string
  /** Effort the worklines run at, which the coordinator steps down from. */
  readonly workerEffort?: string
}

export interface ApiCoordinatorSettings {
  readonly kind: 'api'
  readonly provider: SupportedProvider
  readonly model: string
  /** The key itself. Prefer `apiKeyEnv` so the settings file holds no secret. */
  readonly apiKey?: string
  /** Name of an environment variable that holds the key. */
  readonly apiKeyEnv?: string
  readonly baseURL?: string
}

export type CoordinatorSettings = CliCoordinatorSettings | ApiCoordinatorSettings

/** Used when the settings name no coordinator. */
export const DEFAULT_COORDINATOR_SETTINGS: CliCoordinatorSettings = { kind: 'cli', agent: 'codex' }

// Keyed by `SupportedProvider` so the compiler flags a provider core adds or drops.
const PROVIDERS: Record<SupportedProvider, true> = {
  anthropic: true, 'azure-openai': true, bedrock: true, copilot: true, deepseek: true, doubao: true,
  gemini: true, grok: true, hunyuan: true, mimo: true, minimax: true, nvidia: true, openai: true,
  qiniu: true, venice: true,
}
const API_PROVIDERS: readonly string[] = Object.keys(PROVIDERS)

function optionalString(record: Record<string, unknown>, key: string, problems: string[]): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push(`"${key}" must be a non-empty string`)
    return undefined
  }
  return value
}

/**
 * Check a `coordinator` settings value. `undefined` gives the default (Codex on
 * the CLI). Throws `CoordinatorError` `settings_invalid` naming each problem;
 * the message never includes an API key.
 */
export function parseCoordinatorSettings(value: unknown): CoordinatorSettings {
  if (value === undefined || value === null) return DEFAULT_COORDINATOR_SETTINGS
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new CoordinatorError('settings_invalid', 'Coordinator settings must be an object.')
  }
  const record = value as Record<string, unknown>
  const problems: string[] = []
  let settings: CoordinatorSettings | undefined
  if (record.kind === 'cli') {
    const agent = record.agent
    if (agent !== 'claude' && agent !== 'codex') problems.push('"agent" must be "claude" or "codex"')
    const executable = optionalString(record, 'executable', problems)
    const model = optionalString(record, 'model', problems)
    const effort = optionalString(record, 'effort', problems)
    const workerEffort = optionalString(record, 'workerEffort', problems)
    if ((agent === 'claude' || agent === 'codex') && effort !== undefined && !EFFORT_LEVELS[agent].includes(effort)) {
      problems.push(`"effort" must be one of ${EFFORT_LEVELS[agent].join(', ')} for ${agent}`)
    }
    settings = {
      kind: 'cli',
      agent: agent as CoordinatorCliAgent,
      ...(executable ? { executable } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(workerEffort ? { workerEffort } : {}),
    }
  } else if (record.kind === 'api') {
    const provider = record.provider
    if (typeof provider !== 'string' || !API_PROVIDERS.includes(provider)) {
      problems.push(`"provider" must be one of ${API_PROVIDERS.join(', ')}`)
    }
    const model = optionalString(record, 'model', problems)
    if (model === undefined && record.model === undefined) problems.push('"model" is required')
    const apiKey = optionalString(record, 'apiKey', problems)
    const apiKeyEnv = optionalString(record, 'apiKeyEnv', problems)
    const baseURL = optionalString(record, 'baseURL', problems)
    settings = {
      kind: 'api',
      provider: provider as SupportedProvider,
      model: model ?? '',
      ...(apiKey ? { apiKey } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(baseURL ? { baseURL } : {}),
    }
  } else {
    problems.push('"kind" must be "cli" or "api"')
  }
  if (problems.length > 0 || settings === undefined) {
    throw new CoordinatorError('settings_invalid', `Coordinator settings are invalid: ${problems[0]}.`, problems)
  }
  return settings
}

/**
 * Read the `coordinator` key of a JSON settings file. A missing file or key
 * gives the default.
 */
export async function loadCoordinatorSettings(settingsFile: string): Promise<CoordinatorSettings> {
  let text: string
  try {
    text = await readFile(settingsFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_COORDINATOR_SETTINGS
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CoordinatorError('settings_invalid', `${settingsFile} is not valid JSON.`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CoordinatorError('settings_invalid', `${settingsFile} does not hold a JSON object.`)
  }
  return parseCoordinatorSettings((parsed as Record<string, unknown>).coordinator)
}

export interface CoordinatorRuntimeOptions {
  /** Working directory for CLI calls; defaults to a scratch folder under the system temp directory. */
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
}

/** The adapter factory for these settings. The API key is read here, never stored elsewhere. */
export function coordinatorAdapterFactory(
  settings: CoordinatorSettings,
  options: CoordinatorRuntimeOptions = {},
): CoordinatorAdapterFactory {
  const env = options.env ?? process.env
  if (settings.kind === 'cli') {
    const effort = settings.effort ?? coordinatorEffort(settings.agent, settings.workerEffort, env)
    return ({ readDirs, outputSchema }) => new CliLLMAdapter({
      agent: settings.agent,
      effort,
      readDirs,
      ...(outputSchema ? { outputSchema } : {}),
      env,
      ...(settings.executable ? { executable: settings.executable } : {}),
      ...(settings.model ? { model: settings.model } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    })
  }
  const apiKey = settings.apiKey ?? (settings.apiKeyEnv ? env[settings.apiKeyEnv] : undefined)
  if (settings.apiKeyEnv && apiKey === undefined) {
    throw new CoordinatorError('settings_invalid', `The environment variable ${settings.apiKeyEnv} named for the coordinator API key is not set.`)
  }
  let adapter: Promise<LLMAdapter> | undefined
  const { provider, model } = settings
  const redact = (text: string) => (apiKey ? text.split(apiKey).join('[redacted]') : text)
  const wrap = (error: unknown): unknown => {
    if (error instanceof CoordinatorError) return error
    const name = (error as Error)?.name
    if (name === 'AbortError') return error
    const message = redact(error instanceof Error ? error.message : String(error)).slice(0, 500)
    return new CoordinatorError('api_failed', `The ${provider} coordinator call failed.`, [message])
  }
  const resolved = async (): Promise<LLMAdapter> => {
    adapter ??= createAdapter(provider, apiKey, settings.baseURL)
    try {
      return await adapter
    } catch (error) {
      // A failed setup (for example a missing provider SDK) is retried on the next call.
      adapter = undefined
      throw error
    }
  }
  // An API model cannot open local files, so `readDirs` does not apply. The output
  // schema does not apply either: the reply is parsed and checked as before.
  return () => ({
    name: `api:${provider}`,
    chat: async (messages, chatOptions) => {
      try {
        return await (await resolved()).chat(messages, { ...chatOptions, model })
      } catch (error) {
        throw wrap(error)
      }
    },
    stream: async function* (messages, streamOptions) {
      try {
        yield* (await resolved()).stream(messages, { ...streamOptions, model })
      } catch (error) {
        yield { type: 'error', data: wrap(error) as Error }
      }
    },
  })
}

/** A coordinator for these settings. */
export function createCoordinator(settings: CoordinatorSettings, options: CoordinatorRuntimeOptions = {}): Coordinator {
  return new Coordinator({ adapter: coordinatorAdapterFactory(settings, options) })
}
