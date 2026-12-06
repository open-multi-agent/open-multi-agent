// Ported from nexu-io/open-design packages/platform/src/toolchain.ts at de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf.
// Copyright 2026 Open Design contributors. Licensed under the Apache License, Version 2.0; see LICENSE in this folder.
// Modified by the OMA Projects authors: platform and file system are injectable so Windows paths can be tested on any OS.
/**
 * @module toolchain
 *
 * User-level toolchain bin discovery. Single source of truth for the CLI
 * install locations a GUI-launched daemon must search even under a stripped
 * PATH — npm/pnpm/bun/cargo/deno/go/pyenv prefixes, version-manager shims
 * (asdf, volta, mise, nvm, fnm), and per-version Node install roots. Pure path
 * assembly plus best-effort directory probing; no process, command, or proxy
 * concerns.
 */
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** The two file system reads this module needs; tests substitute a fake tree. */
export interface ToolchainFs {
  /** Whether a path exists. */
  exists(p: string): boolean
  /** Names of the directories (or links to directories) directly inside `p`; empty when `p` cannot be read. */
  listDirs(p: string): string[]
}

export const nodeToolchainFs: ToolchainFs = {
  exists: (p) => existsSync(p),
  listDirs: (p) => {
    try {
      return readdirSync(p, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map((entry) => entry.name)
    } catch {
      return []
    }
  },
}

export type WellKnownUserToolchainOptions = {
  // Override homedir() so callers in sandboxed tests or namespaced launches
  // can substitute a fixture directory. Falls back to os.homedir().
  home?: string
  // Include /opt/homebrew/bin and /usr/local/bin in the result. Defaults to
  // true on POSIX so GUI-launched processes (which inherit a minimal PATH
  // from launchd / desktop launchers) still see Homebrew-installed CLIs;
  // defaults to false on Windows because those paths are POSIX-only.
  includeSystemBins?: boolean
  // Read $NPM_CONFIG_PREFIX / $npm_config_prefix from this map and append
  // `<prefix>/bin` if defined. Defaults to process.env so user-customised
  // npm prefixes are picked up automatically. Pass an empty object to
  // suppress lookup (useful in tests).
  env?: NodeJS.ProcessEnv
  // OMA Projects: the platform whose paths to build. Defaults to process.platform.
  platform?: NodeJS.Platform
  // OMA Projects: file system reads. Defaults to the real file system.
  fs?: ToolchainFs
}

/** @internal Resolve a possibly `~`-prefixed or absolute path against `home`, or `null` when it is neither. */
function resolveUserScopedHome(raw: string | undefined, home: string, p: path.PlatformPath): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (value.length === 0) return null
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return p.join(home, value.slice(2))
  }
  return p.isAbsolute(value) ? value : null
}

// Single source of truth for "user-level CLI install locations the daemon
// must search even when launched with a minimal PATH". GUI launchers
// (macOS .app bundles, Linux .desktop files) typically inherit a stripped
// PATH from launchd / the desktop session and do not read interactive
// shell rc files, so without this list any CLI installed under the user's
// own toolchain (`npm i -g`, `pnpm self-install`, `cargo install`, asdf,
// nvm, fnm, mise, ...) is silently undetected.
/**
 * Assemble the ordered list of user-level toolchain bin directories to prepend
 * to PATH so a GUI-launched daemon can find CLIs installed under the user's own
 * toolchain even when it inherits a stripped PATH. Entries are search-path
 * candidates (existence is not required) except version-manager install roots,
 * which are probed and version-sorted.
 *
 * @param options - Optional `home`, `includeSystemBins`, `env`, `platform`, and `fs` overrides (all default to real values).
 * @returns The ordered list of candidate bin directories, most-specific first.
 */
export function wellKnownUserToolchainBins(options: WellKnownUserToolchainOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const isWindows = platform === 'win32'
  const p = isWindows ? path.win32 : path.posix
  const fs = options.fs ?? nodeToolchainFs
  const home = options.home ?? homedir()
  const includeSystemBins = options.includeSystemBins ?? !isWindows
  const env = options.env ?? process.env
  const join = p.join
  const dirs: string[] = []
  // Vite+ global installs expose CLI shims from VP_HOME/bin (default
  // ~/.vite-plus/bin). An explicit VP_HOME is the most specific signal for
  // vp-managed shims, so it wins over other global package-manager prefixes
  // when a CLI name exists in multiple stores.
  const vpHome = resolveUserScopedHome(env.VP_HOME, home, p)
  if (vpHome) {
    dirs.push(join(vpHome, 'bin'))
  }
  // The user's *explicit* npm prefix outranks every conventional
  // location below — including `~/.local/bin`. The env var is the
  // user's current npm configuration, so a binary installed via
  // `npm i -g` today lives at `<prefix>/bin`. Conventional locations
  // (`~/.local/bin`, `~/.npm-global`, `~/.npm-packages`) routinely
  // hold *stale* installs from an older prefix the user has since
  // rewritten. Putting the env-driven prefix first matches npm's own
  // resolution order (env > .npmrc > default). Trim before
  // length-checking so whitespace-only values do not produce a
  // `/bin`-suffixed garbage entry.
  const npmPrefixRaw = env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix
  if (typeof npmPrefixRaw === 'string') {
    const npmPrefix = npmPrefixRaw.trim()
    if (npmPrefix.length > 0) {
      // Unix: npm global binaries live in <prefix>/bin.
      dirs.push(join(npmPrefix, 'bin'))
      // Windows: npm installs global binaries directly into the prefix root
      // (there is no /bin subdirectory), so add the root as well.
      if (isWindows) {
        dirs.push(npmPrefix)
      }
    }
  }
  // Windows: %APPDATA%\npm is npm's default global prefix. NPM_CONFIG_PREFIX /
  // npm_config_prefix are npm-internal vars that are usually absent in GUI
  // child-process environments, so the block above no-ops for most Windows
  // users. Add the default location unconditionally.
  if (isWindows) {
    dirs.push(join(home, 'AppData', 'Roaming', 'npm'))
  }
  dirs.push(
    join(home, '.local', 'bin'),
    join(home, '.vite-plus', 'bin'),
    join(home, '.kimi-code', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.grok', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, 'Library', 'pnpm'),
    join(home, '.cargo', 'bin'),
    // Common user-level npm prefixes for sudo-free global installs.
    join(home, '.npm-global', 'bin'),
    join(home, '.npm-packages', 'bin'),
    // Other common user-level toolchains: Deno's install root, Go's default
    // GOBIN, and pyenv's shim dir. A missing dir contributes nothing.
    join(home, '.deno', 'bin'),
    join(home, 'go', 'bin'),
    join(home, '.pyenv', 'shims'),
  )

  // Windows-only user install roots that GUI launches miss. Scoop drops
  // shims under ~/scoop/shims, and npm's global prefix on Windows defaults
  // to %APPDATA%\npm rather than a `bin` subdir.
  if (isWindows) {
    dirs.push(join(home, 'scoop', 'shims'))
    const appData = typeof env.APPDATA === 'string' ? env.APPDATA.trim() : ''
    if (appData.length > 0) {
      dirs.push(join(appData, 'npm'))
    }
  }

  // Mise shims. Respect MISE_DATA_DIR (the official way to relocate the whole
  // mise tree); fall back to the legacy ~/.mise/shims only without it.
  const miseDataOverride = resolveUserScopedHome(env.MISE_DATA_DIR, home, p)
  const miseData = miseDataOverride || join(home, '.local', 'share', 'mise')
  dirs.push(join(miseData, 'shims'))

  if (!miseDataOverride) {
    dirs.push(join(home, '.mise', 'shims'))
  }

  // Nix user profile: home-relative, always safe to include.
  dirs.push(join(home, '.nix-profile', 'bin'))

  // Host-absolute system paths only when includeSystemBins is true.
  if (includeSystemBins) {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin')
    dirs.push('/run/current-system/sw/bin')
    dirs.push('/nix/var/nix/profiles/default/bin')
  }
  // Per-version Node toolchains: scan the install root and surface every
  // version directory's bin folder, newest first.
  const miseInstalls = join(miseData, 'installs')
  dirs.push(...existingChildBinDirs(fs, join, join(miseInstalls, 'npm-openai-codex'), ['bin']))
  const nodeInstallRoots: Array<{ root: string; segments: string[] }> = [
    { root: join(miseInstalls, 'node'), segments: ['bin'] },
    { root: join(home, '.nvm', 'versions', 'node'), segments: ['bin'] },
    { root: join(home, '.local', 'share', 'fnm', 'node-versions'), segments: ['installation', 'bin'] },
    { root: join(home, '.fnm', 'node-versions'), segments: ['installation', 'bin'] },
  ]
  // Windows fnm keeps Node installs under <fnm-root>\node-versions\<ver>\
  // installation, with node.exe — and any `npm i -g`'d CLI shim such as
  // codex.cmd — directly in `installation` (no POSIX-style `bin` subdir).
  // The fnm root is %APPDATA%\fnm or %LOCALAPPDATA%\fnm depending on the
  // install, and `FNM_DIR` overrides both.
  if (isWindows) {
    const fnmDirOverride = typeof env.FNM_DIR === 'string' ? env.FNM_DIR.trim() : ''
    const fnmRoots: string[] = []
    if (fnmDirOverride.length > 0) {
      fnmRoots.push(fnmDirOverride)
    } else {
      for (const base of [env.LOCALAPPDATA, env.APPDATA]) {
        const trimmed = typeof base === 'string' ? base.trim() : ''
        if (trimmed.length > 0) fnmRoots.push(join(trimmed, 'fnm'))
      }
    }
    for (const fnmRoot of fnmRoots) {
      nodeInstallRoots.push({ root: join(fnmRoot, 'node-versions'), segments: ['installation'] })
    }
  }
  for (const installRoot of nodeInstallRoots) {
    dirs.push(...existingChildBinDirs(fs, join, installRoot.root, installRoot.segments))
  }
  return dirs
}

/** @internal List existing `<root>/<versionDir>/<...segments>` directories, version-sorted, newest first. */
function existingChildBinDirs(
  fs: ToolchainFs,
  join: (...parts: string[]) => string,
  root: string,
  segments: string[],
): string[] {
  const out: string[] = []
  for (const name of [...fs.listDirs(root)].sort(compareVersionLikeDirNames)) {
    const candidate = join(root, name, ...segments)
    if (fs.exists(candidate)) out.push(candidate)
  }
  return out
}

type SemverParts = [major: number, minor: number, patch: number]

/** @internal Compare two version-like directory names descending; semver-parseable names precede non-parseable ones. */
function compareVersionLikeDirNames(left: string, right: string): number {
  const leftSemver = parseVersionLikeDirName(left)
  const rightSemver = parseVersionLikeDirName(right)
  if (leftSemver && rightSemver) {
    for (let index = 0; index < leftSemver.length; index += 1) {
      const difference = rightSemver[index] - leftSemver[index]
      if (difference !== 0) return difference
    }
  } else if (leftSemver) {
    return -1
  } else if (rightSemver) {
    return 1
  }
  return left.localeCompare(right)
}

/** @internal Parse a `vX.Y.Z` / `X.Y.Z` directory name into its numeric parts, or `null` when it does not match. */
function parseVersionLikeDirName(name: string): SemverParts | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(name)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}
