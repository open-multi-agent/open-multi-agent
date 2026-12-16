/**
 * Starting and stopping agent processes.
 *
 * On POSIX an agent normally runs in its own process group so that stopping it
 * also stops what it started: `codex app-server` leaves `git` children behind
 * when it exits, and shells or MCP servers outlive their parent the same way.
 * A group is not enough on its own: Codex runs each shell command in a process
 * group of its own, and Windows has no process groups (`taskkill /T /F` walks
 * the tree instead). So the descendants of every running agent are also noted
 * from the process table shortly after it starts, every few seconds, and right
 * before it is stopped; whatever of them is still alive afterwards is killed,
 * even when its parent has exited and it is no longer in anyone's tree.
 *
 * Every process started here is tracked until it has exited and its group or
 * tree has been cleared, so {@link stopAllProcesses} and
 * {@link installProcessCleanup} can stop all of them when the host shuts down.
 */
import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createCommandInvocation, type CommandInvocation } from './third_party/open-design/command.js'

const IS_WINDOWS = process.platform === 'win32'

export interface StartProcessOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  /**
   * `'own'` (default) starts the process as the leader of a new process group,
   * so {@link stopProcessTree} reaches its descendants. `'inherit'` keeps it in
   * the caller's group, for a caller that is itself a group leader and cleans
   * its own group (see {@link killGroupMembers}). Ignored on Windows.
   */
  processGroup?: 'own' | 'inherit'
}

/** Read an environment variable the way the platform does (case-insensitive on Windows). */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name]
  const key = Object.keys(env).find((k) => k.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

/**
 * On Windows, Node finds only `.exe` and `.com` files on `PATH` when no shell
 * is used, but npm installs command-line tools as `.cmd` shims. A bare command
 * name is resolved through `PATH` and `PATHEXT` the way `cmd.exe` would; a
 * path, a name with an extension, or any name on another platform is returned
 * as given.
 */
export function resolveCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string {
  if (platform !== 'win32' || /[\\/]/.test(command) || path.win32.extname(command) !== '') return command
  const exts = (envValue(env, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const raw of (envValue(env, 'PATH', platform) ?? '').split(';')) {
    // Windows allows quoted PATH entries such as "C:\Program Files\nodejs".
    const dir = raw.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const ext of exts) {
      const candidate = path.win32.join(dir, command + ext.toLowerCase())
      if (exists(candidate)) return candidate
    }
  }
  return command
}

/**
 * The command, arguments, and spawn flag that start `command args` on this
 * platform. Windows `.cmd` and `.bat` shims run through `cmd.exe /d /s /c`
 * with every argument quoted so that neither spaces nor `%VAR%` in a prompt
 * or a path are reinterpreted; pass `windowsVerbatimArguments` on to `spawn`.
 * An argument with a line break or NUL, which `cmd.exe` cannot keep inside
 * one argument, throws instead. This is the one place agent commands are
 * prepared for Windows.
 */
export function commandInvocation(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CommandInvocation {
  return createCommandInvocation({ command: resolveCommand(command, env, platform), args, env, platform })
}

interface Tracked {
  readonly child: ChildProcessWithoutNullStreams
  readonly startedAt: number
  /** Leads its own process group (POSIX). */
  readonly ownGroup: boolean
  exited: boolean
  /** Descendants seen so far, by PID, with their creation time (ms since the epoch). */
  readonly descendants: Map<number, number>
  forgetTimer?: NodeJS.Timeout
}

/** Processes started here that have not been cleared yet, by PID. */
const tracked = new Map<number, Tracked>()
/** A tracked process that exited is forgotten after this long even if nobody clears it. */
const FORGET_AFTER_EXIT_MS = 60_000

/**
 * Start `command args` with piped stdio. Spawn failures arrive as the child's
 * `error` event; arguments that cannot be passed at all (see
 * `commandInvocation`) throw here, before anything starts.
 */
export function startProcess(
  command: string,
  args: readonly string[],
  options: StartProcessOptions,
): ChildProcessWithoutNullStreams {
  const invocation = commandInvocation(command, args, options.env)
  const ownGroup = !IS_WINDOWS && (options.processGroup ?? 'own') === 'own'
  const child = spawn(invocation.command, invocation.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: ownGroup,
    windowsHide: true,
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  })
  // Writes to a child that already exited must not crash the host.
  child.stdin.on('error', () => {})
  const pid = child.pid
  if (pid !== undefined) {
    const entry: Tracked = { child, startedAt: Date.now(), ownGroup, exited: false, descendants: new Map() }
    tracked.set(pid, entry)
    child.once('exit', () => {
      entry.exited = true
      entry.forgetTimer = setTimeout(() => forget(pid), FORGET_AFTER_EXIT_MS).unref()
    })
    treeWatcher.add()
  }
  return child
}

function forget(pid: number): void {
  const entry = tracked.get(pid)
  if (!entry) return
  if (entry.forgetTimer) clearTimeout(entry.forgetTimer)
  tracked.delete(pid)
  treeWatcher.remove()
}

/**
 * Resolves when the process itself has exited, or at once if it already has.
 * Its stdout and stderr may still hold unread output, and may stay open while
 * a descendant holds them; see {@link waitForOutput}.
 */
export function waitForExit(child: ChildProcessWithoutNullStreams): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    // A spawn failure emits `error` and never `exit`.
    child.once('error', () => resolve({ code: null, signal: null }))
  })
}

/**
 * After the process has exited, wait for its stdout and stderr to drain, at
 * most `timeoutMs`. A descendant that inherited the pipes (a backgrounded
 * command, an MCP server) can keep them open forever; past the timeout they
 * are destroyed so the caller never hangs.
 */
export async function waitForOutput(child: ChildProcessWithoutNullStreams, timeoutMs = 2000): Promise<void> {
  const streamsClosed = !child.stdout.readable && !child.stderr.readable
  if (streamsClosed) return
  const closed = await Promise.race([
    new Promise<boolean>((resolve) => child.once('close', () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs).unref()),
  ])
  if (!closed) {
    child.stdout.destroy()
    child.stderr.destroy()
  }
}

/**
 * After the process `pid` has exited, kill whatever it left behind: SIGKILL
 * to its process group when it led one, and every descendant noted while it
 * ran that is still alive with the same creation time. Nothing is signalled
 * through `pid` once another process has taken that PID. A process started
 * with `processGroup: 'inherit'` shares its caller's group, so only its
 * descendants are killed. Also stops tracking `pid`. Reads the process table
 * without blocking; resolves once the kills are sent.
 */
export async function clearProcessGroup(pid: number | undefined): Promise<void> {
  if (pid === undefined) return
  const entry = tracked.get(pid)
  const rows = entry || !IS_WINDOWS ? await queryProcessTable() : []
  if (!IS_WINDOWS && (entry?.ownGroup ?? true) && !pidReused(pid, entry, rows)) signalProcessGroup(pid, 'SIGKILL')
  if (entry) killDescendants(entry, rows)
  forget(pid)
}

/**
 * Whether `pid` now belongs to another process: it is alive in `rows` but
 * untracked, or with a creation time other than the tracked process's.
 */
function pidReused(pid: number, entry: Tracked | undefined, rows: readonly ProcessRow[]): boolean {
  const row = rows.find((r) => r.pid === pid)
  if (!row) return false
  return !entry || (row.created !== 0 && !sameProcess(row.created, entry.startedAt))
}

/** Send `signal` to the process group led by `pid`. Returns false when no such group exists. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (IS_WINDOWS) return false
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

/**
 * Stop a process and everything it started. Its descendants are noted first.
 * POSIX: SIGTERM to the group, then SIGKILL to the group after `graceMs`; a
 * process started with `processGroup: 'inherit'` is not a group leader, so
 * only the process itself is signalled. Windows: `taskkill /T /F`; console
 * programs there have no signal to exit cleanly on, so a graceful stop is the
 * driver's job (Codex: interrupting the turn) before calling this. Either
 * way, once the process is gone, {@link clearProcessGroup} kills what is left,
 * including descendants that had left the group or the tree.
 */
export async function stopProcessTree(
  child: ChildProcessWithoutNullStreams,
  options: { graceMs?: number } = {},
): Promise<void> {
  const pid = child.pid
  const exited = waitForExit(child)
  if (pid === undefined) return
  const running = child.exitCode === null && child.signalCode === null
  const entry = tracked.get(pid)
  if (running && entry) noteDescendants(entry, await queryProcessTable())
  if (IS_WINDOWS) {
    if (running) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    await Promise.race([exited, delay(5000)])
  } else {
    if (running) {
      if (!signalProcessGroup(pid, 'SIGTERM')) child.kill('SIGTERM')
      const timedOut = await Promise.race([
        exited.then(() => false),
        delay(options.graceMs ?? 2000).then(() => true),
      ])
      if (timedOut && !signalProcessGroup(pid, 'SIGKILL')) child.kill('SIGKILL')
    }
    await exited
  }
  await clearProcessGroup(pid)
}

/**
 * Stop every process started with {@link startProcess} that is still running,
 * and clear what exited ones left behind. For a host shutting down; resolves
 * once all of them are gone.
 */
export async function stopAllProcesses(options: { graceMs?: number } = {}): Promise<void> {
  await Promise.all([...tracked.entries()].map(async ([pid, entry]) => {
    if (entry.exited) await clearProcessGroup(pid)
    else await stopProcessTree(entry.child, options).catch(() => undefined)
  }))
}

/**
 * Kill every tracked process, its group or tree, and its noted descendants
 * at once, synchronously. Runs from the host's `exit` event, where nothing
 * asynchronous completes.
 */
export function killAllProcessesSync(): void {
  if (tracked.size === 0) return
  const rows = queryProcessTableSync()
  for (const [pid, entry] of tracked) {
    noteDescendants(entry, rows)
    if (IS_WINDOWS) {
      if (!entry.exited) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    } else if (entry.ownGroup) {
      if (!pidReused(pid, entry, rows)) signalProcessGroup(pid, 'SIGKILL')
    } else if (!entry.exited) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
    killDescendants(entry, rows)
  }
  for (const pid of [...tracked.keys()]) forget(pid)
}

let cleanupInstalled = false

/**
 * Make sure no agent outlives the host process: on `exit`, kill everything
 * still tracked. A host that handles SIGINT or SIGTERM itself should await
 * {@link stopAllProcesses} before exiting, which gives agents the grace
 * period; this hook is the last resort for any exit path. Idempotent.
 */
export function installProcessCleanup(): void {
  if (cleanupInstalled) return
  cleanupInstalled = true
  process.on('exit', killAllProcessesSync)
}

/** PIDs of the processes in group `pgid` (POSIX; empty on Windows). */
export function listProcessGroup(pgid: number): number[] {
  if (IS_WINDOWS) return []
  const out = spawnSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
  if (out.status !== 0) return []
  const pids: number[] = []
  for (const line of out.stdout.split('\n')) {
    const [pid, group] = line.trim().split(/\s+/).map(Number)
    if (group === pgid && Number.isInteger(pid)) pids.push(pid)
  }
  return pids
}

/**
 * SIGKILL every process in group `pgid` except `exceptPid`. A group leader
 * calls this with its own PID to clean up what its children left behind
 * without killing itself. Returns the PIDs it signalled.
 */
export function killGroupMembers(pgid: number, exceptPid: number = process.pid): number[] {
  const killed: number[] = []
  for (const pid of listProcessGroup(pgid)) {
    if (pid === exceptPid) continue
    try {
      process.kill(pid, 'SIGKILL')
      killed.push(pid)
    } catch {
      // already gone
    }
  }
  return killed
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

// ---------------------------------------------------------------------------
// Process tables and trees

/** One row of the process table. `created` is ms since the epoch (0 when unknown). */
export interface ProcessRow {
  pid: number
  parentPid: number
  created: number
}

/** Creation times read at different moments, or rounded to the second by `ps`, may differ by this much. */
const CREATED_TOLERANCE_MS = 2000

const PS_ARGS = ['-A', '-o', 'pid=,ppid=,etime=']

/** `ps` elapsed time, `[[dd-]hh:]mm:ss`, in ms. */
function parseElapsed(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text)
  if (!match) return undefined
  const [, days, hours, minutes, seconds] = match
  return (((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
}

/** Parse `ps -A -o pid=,ppid=,etime=` output; `now` turns elapsed time into a creation time. */
export function parsePsRows(text: string, now: number = Date.now()): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of text.split('\n')) {
    const [pid, parentPid, elapsed] = line.trim().split(/\s+/)
    const ms = elapsed === undefined ? undefined : parseElapsed(elapsed)
    if (!/^\d+$/.test(pid ?? '') || !/^\d+$/.test(parentPid ?? '') || ms === undefined) continue
    rows.push({ pid: Number(pid), parentPid: Number(parentPid), created: now - ms })
  }
  return rows
}

const WINDOWS_PROCESS_QUERY = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToFileTimeUtc() } else { 0 })" }',
]

/** Windows FILETIME (100 ns ticks since 1601) to ms since the epoch. */
const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000

/** Parse the `pid parentPid filetime` lines {@link WINDOWS_PROCESS_QUERY} prints. */
export function parseWindowsProcessRows(text: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of text.split(/\r?\n/)) {
    const [pid, parentPid, filetime] = line.trim().split(/\s+/).map(Number)
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) continue
    rows.push({ pid, parentPid, created: filetime > 0 ? Math.floor(filetime / 10_000) - FILETIME_EPOCH_OFFSET_MS : 0 })
  }
  return rows
}

function queryProcessTableSync(): ProcessRow[] {
  if (IS_WINDOWS) {
    const out = spawnSync('powershell.exe', WINDOWS_PROCESS_QUERY, { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    return out.status === 0 ? parseWindowsProcessRows(out.stdout) : []
  }
  const out = spawnSync('ps', PS_ARGS, { encoding: 'utf8', timeout: 15_000 })
  return out.status === 0 ? parsePsRows(out.stdout) : []
}

function queryProcessTable(): Promise<ProcessRow[]> {
  const [command, args] = IS_WINDOWS ? ['powershell.exe', WINDOWS_PROCESS_QUERY] : ['ps', PS_ARGS]
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', windowsHide: true, timeout: 15_000 }, (error, stdout) => {
      if (error) resolve([])
      else resolve(IS_WINDOWS ? parseWindowsProcessRows(stdout) : parsePsRows(stdout))
    })
  })
}

const sameProcess = (a: number, b: number) => Math.abs(a - b) <= CREATED_TOLERANCE_MS

/**
 * The descendants of `rootPid` in `rows`, starting from the root and from
 * `known` (descendants seen earlier, so children of a parent that has exited
 * since are still reached). A process created before `since` is not a
 * descendant, and a known PID whose creation time changed is another process:
 * in both cases the PID was reused.
 */
export function processTreeDescendants(
  rows: readonly ProcessRow[],
  rootPid: number,
  since: number,
  known: ReadonlyMap<number, number> = new Map(),
): Map<number, number> {
  const alive = new Map(rows.map((r) => [r.pid, r]))
  const found = new Map<number, number>()
  // A root that is alive but was created at another time is a reused PID: its children are not ours.
  const root = alive.get(rootPid)
  const rootIsOurs = !root || root.created === 0 || sameProcess(root.created, since)
  const parents = new Set<number>(rootIsOurs ? [rootPid] : [])
  for (const [pid, created] of known) {
    const row = alive.get(pid)
    if (row && sameProcess(row.created, created)) found.set(pid, created)
    // A known PID that has exited can still be the recorded parent of an orphan.
    if (!row) parents.add(pid)
    else if (found.has(pid)) parents.add(pid)
  }
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (row.pid === rootPid || found.has(row.pid) || !parents.has(row.parentPid)) continue
      if (row.created !== 0 && row.created < since - CREATED_TOLERANCE_MS) continue
      found.set(row.pid, row.created)
      parents.add(row.pid)
      grew = true
    }
  }
  return found
}

function noteDescendants(entry: Tracked, rows: readonly ProcessRow[]): void {
  const pid = entry.child.pid
  if (pid === undefined || rows.length === 0) return
  for (const [child, created] of processTreeDescendants(rows, pid, entry.startedAt, entry.descendants)) {
    if (!entry.descendants.has(child)) entry.descendants.set(child, created)
  }
}

function killDescendants(entry: Tracked, rows: readonly ProcessRow[]): void {
  noteDescendants(entry, rows)
  const alive = new Map(rows.map((r) => [r.pid, r.created]))
  for (const [pid, created] of entry.descendants) {
    const now = alive.get(pid)
    if (now === undefined || !sameProcess(now, created) || pid === process.pid) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

/**
 * Notes the descendants of every running tracked process shortly after it
 * starts and then every few seconds, so that a descendant whose parent exits
 * first can still be found by {@link clearProcessGroup}.
 */
const treeWatcher = (() => {
  const FIRST_LOOK_MS = 500
  const INTERVAL_MS = 5000
  let users = 0
  let timer: NodeJS.Timeout | undefined
  let busy = false
  // A start that arrives while a look is running asks for the next look soon,
  // instead of starting a second chain of timers.
  let lookSoon = false
  const look = async () => {
    busy = true
    try {
      const running = [...tracked.values()].filter((e) => !e.exited)
      if (running.length === 0) return
      const rows = await queryProcessTable()
      for (const entry of running) noteDescendants(entry, rows)
    } finally {
      busy = false
    }
  }
  const schedule = (ms: number) => {
    timer = setTimeout(() => {
      timer = undefined
      void look().finally(() => {
        const next = lookSoon ? FIRST_LOOK_MS : INTERVAL_MS
        lookSoon = false
        if (users > 0) schedule(next)
      })
    }, ms).unref()
  }
  return {
    add() {
      users++
      if (busy) {
        lookSoon = true
        return
      }
      if (timer) clearTimeout(timer)
      schedule(FIRST_LOOK_MS)
    },
    remove() {
      users = Math.max(0, users - 1)
      if (users === 0 && timer) {
        clearTimeout(timer)
        timer = undefined
      }
    },
  }
})()
