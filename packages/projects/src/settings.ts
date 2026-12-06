/**
 * App-level settings: choices that belong to this computer's workbench rather
 * than to one project, such as the default agent. One JSON file in the
 * platform's per-user app-data folder, away from the projects folder so that
 * copying or syncing projects does not carry one machine's agent choice to
 * another.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { isAgentId, type AgentId } from './agents/catalog.js'

export const SETTINGS_SCHEMA_VERSION = 1
export const SETTINGS_FILE = 'settings.json'

export interface AppSettings {
  readonly schemaVersion: number
  /** Agent the person picked as default, or null to pick the first ready one. */
  readonly defaultAgent: AgentId | null
}

const DEFAULTS: AppSettings = { schemaVersion: SETTINGS_SCHEMA_VERSION, defaultAgent: null }

/**
 * Folder for app-level files. `OMA_PROJECTS_CONFIG_DIR` overrides it; otherwise
 * `~/Library/Application Support/OMA Projects` on macOS, `%APPDATA%\OMA Projects`
 * on Windows, and `$XDG_CONFIG_HOME/oma-projects` (default `~/.config`) elsewhere.
 */
export function defaultConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env.OMA_PROJECTS_CONFIG_DIR?.trim()
  if (override) return override
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'OMA Projects')
  if (platform === 'win32') {
    return path.win32.join(env.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming'), 'OMA Projects')
  }
  return path.posix.join(env.XDG_CONFIG_HOME?.trim() || path.posix.join(home, '.config'), 'oma-projects')
}

/** Reads and writes the settings file. Unknown fields in the file are kept on write. */
export class SettingsStore {
  constructor(readonly file: string) {}

  /** Current settings. A missing or unreadable file reads as the defaults. */
  async read(): Promise<AppSettings> {
    const raw = await this.readRaw()
    return { schemaVersion: SETTINGS_SCHEMA_VERSION, defaultAgent: isAgentId(raw.defaultAgent) ? raw.defaultAgent : DEFAULTS.defaultAgent }
  }

  /** Merge `patch` into the file and return the result. */
  async update(patch: Partial<Omit<AppSettings, 'schemaVersion'>>): Promise<AppSettings> {
    const raw = await this.readRaw()
    const next = { ...raw, ...patch, schemaVersion: SETTINGS_SCHEMA_VERSION }
    await mkdir(path.dirname(this.file), { recursive: true })
    // Write then rename, so a crash never leaves half a file.
    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await rename(temporary, this.file)
    return this.read()
  }

  private async readRaw(): Promise<Record<string, unknown>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
}
