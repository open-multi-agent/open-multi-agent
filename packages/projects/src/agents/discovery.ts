/**
 * Find an agent's executable without asking the user for a path.
 *
 * An app started from Finder, the Dock, or the Start menu gets a short PATH
 * that misses where people install CLIs (Homebrew, `~/.local/bin`, nvm, fnm,
 * `%APPDATA%\npm`, scoop). The search order is:
 *
 * 1. the agent's override variable (`CLAUDE_BIN`, `CODEX_BIN`, `DSH_BIN`),
 * 2. every directory on PATH,
 * 3. the well-known user toolchain directories from Open Design's list.
 *
 * Nothing here spawns a process; checking that the file runs is the version
 * probe's job.
 */
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { nodeToolchainFs, wellKnownUserToolchainBins, type ToolchainFs } from '../third_party/open-design/toolchain.js'
import { AGENTS, type AgentId } from './catalog.js'

export type ExecutableSource = 'env' | 'path' | 'tool-dir'

export interface AgentExecutable {
  /** Absolute path of the file to start. */
  readonly path: string
  /** Where it was found: the override variable, PATH, or a well-known toolchain directory. */
  readonly source: ExecutableSource
  /** A Windows `.cmd` or `.bat` shim, which has to be started through `cmd.exe`; see `agentInvocation`. */
  readonly viaCmd: boolean
}

/** File system reads discovery needs; tests substitute a fake tree. */
export interface DiscoveryFs extends ToolchainFs {
  /** Whether `p` is a regular file this platform can execute. */
  isExecutableFile(p: string, platform: NodeJS.Platform, pathExt: readonly string[]): boolean
}

export const nodeDiscoveryFs: DiscoveryFs = {
  ...nodeToolchainFs,
  isExecutableFile(p, platform, pathExt) {
    try {
      if (!statSync(p).isFile()) return false
      if (platform === 'win32') return pathExt.includes(path.win32.extname(p).toLowerCase())
      accessSync(p, constants.X_OK)
      return true
    } catch {
      return false
    }
  },
}

export interface DiscoveryOptions {
  /** Environment to read PATH and overrides from. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Defaults to `os.homedir()`. */
  readonly home?: string
  readonly fs?: DiscoveryFs
}

export interface SearchDir {
  readonly dir: string
  readonly source: 'path' | 'tool-dir'
}

export interface DiscoveryResult {
  readonly executable: AgentExecutable | null
  /** Set when the override variable is present but does not name an executable file, so it was skipped. */
  readonly ignoredOverride?: { readonly variable: string; readonly value: string }
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

/** Read an environment variable the way the platform does: case-insensitively on Windows. */
export function readEnv(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return env[name]
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase())
  return key === undefined ? undefined : env[key]
}

/** Executable extensions to try on Windows, lowercased, from PATHEXT. */
function pathExtensions(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return ['']
  return (readEnv(env, 'PATHEXT', platform) || DEFAULT_PATHEXT)
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.'))
}

/** Directories searched after the override, in order and without duplicates. */
export function searchDirs(options: DiscoveryOptions = {}): SearchDir[] {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const p = platform === 'win32' ? path.win32 : path.posix
  const pathDirs = (readEnv(env, 'PATH', platform) ?? '').split(p.delimiter)
  const toolDirs = wellKnownUserToolchainBins({
    home: options.home ?? homedir(),
    env: windowsAwareEnv(env, platform),
    platform,
    fs: options.fs ?? nodeDiscoveryFs,
  })
  const seen = new Set<string>()
  const out: SearchDir[] = []
  const add = (dir: string, source: SearchDir['source']) => {
    // Windows allows quoted PATH entries such as "C:\Program Files\nodejs".
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1')
    // Relative PATH entries depend on the working directory; skip them.
    if (!trimmed || !p.isAbsolute(trimmed)) return
    const key = platform === 'win32' ? p.normalize(trimmed).toLowerCase() : p.normalize(trimmed)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ dir: trimmed, source })
  }
  for (const dir of pathDirs) add(dir, 'path')
  for (const dir of toolDirs) add(dir, 'tool-dir')
  return out
}

/** Find one agent's executable. */
export function findExecutable(id: AgentId, options: DiscoveryOptions = {}): DiscoveryResult {
  const definition = AGENTS[id]
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const fs = options.fs ?? nodeDiscoveryFs
  const home = options.home ?? homedir()
  const p = platform === 'win32' ? path.win32 : path.posix
  const exts = pathExtensions(env, platform)
  const isShim = (file: string) => platform === 'win32' && /\.(cmd|bat)$/i.test(file)

  let ignoredOverride: DiscoveryResult['ignoredOverride']
  const override = readEnv(env, definition.overrideEnv, platform)?.trim()
  if (override) {
    const expanded = override === '~' ? home : /^~[/\\]/.test(override) ? p.join(home, override.slice(2)) : override
    if (p.isAbsolute(expanded) && fs.isExecutableFile(expanded, platform, exts)) {
      return { executable: { path: expanded, source: 'env', viaCmd: isShim(expanded) } }
    }
    ignoredOverride = { variable: definition.overrideEnv, value: override }
  }

  for (const { dir, source } of searchDirs({ ...options, env, platform, home, fs })) {
    for (const ext of exts) {
      const candidate = p.join(dir, definition.command + ext)
      if (fs.isExecutableFile(candidate, platform, exts)) {
        return { executable: { path: candidate, source, viaCmd: isShim(candidate) }, ...(ignoredOverride ? { ignoredOverride } : {}) }
      }
    }
  }
  return { executable: null, ...(ignoredOverride ? { ignoredOverride } : {}) }
}

/**
 * The toolchain list reads APPDATA, LOCALAPPDATA, FNM_DIR and npm's prefix by
 * exact name. A copied environment loses Windows' case-insensitive lookup, so
 * restore the canonical names.
 */
function windowsAwareEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env
  const out: NodeJS.ProcessEnv = { ...env }
  for (const name of ['APPDATA', 'LOCALAPPDATA', 'FNM_DIR', 'NPM_CONFIG_PREFIX', 'MISE_DATA_DIR', 'VP_HOME']) {
    const value = readEnv(env, name, platform)
    if (value !== undefined) out[name] = value
  }
  return out
}
