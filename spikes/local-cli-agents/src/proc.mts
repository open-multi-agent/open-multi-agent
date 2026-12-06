/**
 * Process plumbing for local CLI agents: find the executable the way a GUI app
 * must (its PATH is short), start it in its own process group, and stop the
 * whole tree. Windows `.cmd` shims are started through `cmd.exe` with explicit
 * quoting because Node refuses to spawn them directly without a shell.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const IS_WIN = process.platform === 'win32'

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** Directories a GUI-launched process does not get on PATH but users install CLIs into. */
export function extraToolDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir()
  const dirs: string[] = []
  if (IS_WIN) {
    if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'))
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Programs', 'claude'))
    dirs.push(path.join(home, 'scoop', 'shims'), path.join(home, '.local', 'bin'))
  } else {
    dirs.push(
      path.join(home, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.volta', 'bin'),
    )
    // fnm and nvm keep one bin directory per installed Node version.
    for (const root of [
      path.join(home, '.local', 'share', 'fnm', 'node-versions'),
      path.join(home, '.nvm', 'versions', 'node'),
    ]) {
      if (!existsSync(root)) continue
      for (const v of readdirSync(root)) {
        const fnmBin = path.join(root, v, 'installation', 'bin')
        const nvmBin = path.join(root, v, 'bin')
        dirs.push(existsSync(fnmBin) ? fnmBin : nvmBin)
      }
    }
  }
  return dirs
}

export interface ResolvedBin {
  path: string
  source: 'env-override' | 'PATH' | 'tool-dir'
  /** Windows batch shim that has to go through cmd.exe. */
  viaCmd: boolean
}

/** `CLAUDE_BIN` style override, then PATH, then the extra tool directories. */
export function resolveBin(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  overrideVar = `${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BIN`,
): ResolvedBin | null {
  const override = env[overrideVar]
  if (override && isFile(override)) {
    return { path: override, source: 'env-override', viaCmd: /\.(cmd|bat)$/i.test(override) }
  }
  const exts = IS_WIN
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())
    : ['']
  // Windows names the variable `Path`; look it up case-insensitively.
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const pathDirs = (env[pathKey] ?? '').split(path.delimiter).filter(Boolean)
  const search: Array<[string, ResolvedBin['source']]> = [
    ...pathDirs.map((d) => [d, 'PATH'] as [string, ResolvedBin['source']]),
    ...extraToolDirs(env).map((d) => [d, 'tool-dir'] as [string, ResolvedBin['source']]),
  ]
  for (const [dir, source] of search) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext)
      if (isFile(candidate)) {
        return { path: candidate, source, viaCmd: IS_WIN && /\.(cmd|bat)$/i.test(candidate) }
      }
    }
  }
  return null
}

/** Quote one argument for `cmd.exe /d /s /c "..."`, neutralising `%VAR%` expansion. */
export function quoteForCmd(arg: string): string {
  const escaped = arg.replace(/"/g, '""').replace(/%/g, '"^%"')
  return `"${escaped}"`
}

export interface StartOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  stdio?: SpawnOptions['stdio']
}

/** Start `bin args` in its own process group (POSIX) so the tree can be stopped as one. */
export function startAgentProcess(bin: ResolvedBin, args: string[], opts: StartOptions): ChildProcess {
  const stdio = opts.stdio ?? ['pipe', 'pipe', 'pipe']
  if (bin.viaCmd) {
    const line = [bin.path, ...args].map(quoteForCmd).join(' ')
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      cwd: opts.cwd,
      env: opts.env,
      stdio,
      windowsVerbatimArguments: true,
      windowsHide: true,
    })
  }
  return spawn(bin.path, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio,
    detached: !IS_WIN,
    windowsHide: true,
  })
}

/** PIDs in the child's process group (POSIX) or tree (Windows). */
export function listTree(child: ChildProcess): number[] {
  const pid = child.pid
  if (pid === undefined) return []
  if (IS_WIN) {
    const out = spawnSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', windowsHide: true })
    try {
      const rows = JSON.parse(out.stdout) as Array<{ ProcessId: number; ParentProcessId: number }>
      const tree = new Set([pid])
      let grew = true
      while (grew) {
        grew = false
        for (const r of rows) {
          if (tree.has(r.ParentProcessId) && !tree.has(r.ProcessId)) {
            tree.add(r.ProcessId)
            grew = true
          }
        }
      }
      return [...tree].filter((p) => rows.some((r) => r.ProcessId === p))
    } catch {
      return []
    }
  }
  const out = spawnSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
  return out.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter(([p, g]) => g === pid && Number.isFinite(p))
    .map(([p]) => p)
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Stop the whole tree: SIGTERM to the group, then SIGKILL after `graceMs`.
 * Windows has no process groups; taskkill walks the tree instead.
 */
export async function stopTree(child: ChildProcess, graceMs = 3000): Promise<{ graceful: boolean }> {
  const pid = child.pid
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return { graceful: true }
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(pid), '/T'], { windowsHide: true })
  } else {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  }
  const timer = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), graceMs))
  const first = await Promise.race([exited.then(() => 'exited' as const), timer])
  if (first === 'exited') {
    // The leader exited; make sure no stragglers stay in its group.
    if (!IS_WIN) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // group already empty
      }
    }
    return { graceful: true }
  }
  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
  } else {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))])
  return { graceful: false }
}

/** After the leader exits, kill anything it left in its process group (MCP servers, shells). */
export function sweepGroup(pid: number | undefined): void {
  if (pid === undefined || IS_WIN) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // group already empty
  }
}

/** Command names for a set of PIDs (evidence for what an agent left behind). */
export function describePids(pids: number[]): Record<number, string> {
  if (pids.length === 0 || IS_WIN) return {}
  const out = spawnSync('ps', ['-o', 'pid=,comm=', '-p', pids.join(',')], { encoding: 'utf8' })
  const map: Record<number, string> = {}
  for (const line of out.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (m) map[Number(m[1])] = path.basename(m[2].trim())
  }
  return map
}

/**
 * Called once the agent's leader process has exited: record what the agent
 * left running in its tree, then sweep the group and confirm nothing survives.
 */
export async function finishTree(
  leaderPid: number | undefined,
  treePids: Iterable<number>,
): Promise<{ leftoverBeforeSweep: Record<number, string>; leftoverAfterSweep: number[] }> {
  const others = [...treePids].filter((p) => p !== leaderPid)
  // Give processes that are exiting on their own a moment to go.
  await new Promise((r) => setTimeout(r, 300))
  const before = others.filter(isAlive)
  const leftoverBeforeSweep = describePids(before)
  sweepGroup(leaderPid)
  await new Promise((r) => setTimeout(r, 300))
  return { leftoverBeforeSweep, leftoverAfterSweep: others.filter(isAlive) }
}

/** Run a short probe command (version, login status) with a hard timeout. */
export function probe(
  bin: ResolvedBin,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): { code: number | null; stdout: string; stderr: string; error?: string } {
  const [cmd, cmdArgs, extra] = bin.viaCmd
    ? [
        process.env.ComSpec ?? 'cmd.exe',
        ['/d', '/s', '/c', `"${[bin.path, ...args].map(quoteForCmd).join(' ')}"`],
        { windowsVerbatimArguments: true },
      ]
    : [bin.path, args, {}]
  const r = spawnSync(cmd, cmdArgs, {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    cwd: homedir(),
    ...extra,
  })
  return {
    code: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    ...(r.error ? { error: r.error.message } : {}),
  }
}
