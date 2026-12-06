/**
 * Starting and stopping agent processes.
 *
 * On POSIX an agent normally runs in its own process group so that stopping it
 * also stops what it started: `codex app-server` leaves `git` children behind
 * when it exits, and shells or MCP servers outlive their parent the same way.
 * Windows has no process groups; `taskkill /T /F` walks the tree instead.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'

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

/** Start `command args` with piped stdio. Spawn failures arrive as the child's `error` event. */
export function startProcess(
  command: string,
  args: readonly string[],
  options: StartProcessOptions,
): ChildProcessWithoutNullStreams {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: !IS_WINDOWS && (options.processGroup ?? 'own') === 'own',
    windowsHide: true,
  })
  // Writes to a child that already exited must not crash the host.
  child.stdin.on('error', () => {})
  return child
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
 * After the process `pid` has exited, SIGKILL whatever it left in its group.
 * Checks that the group still has members first, so a PID reused by an
 * unrelated new group is not signalled when the group is already empty.
 */
export function clearProcessGroup(pid: number | undefined): void {
  if (pid === undefined || IS_WINDOWS) return
  if (listProcessGroup(pid).length > 0) signalProcessGroup(pid, 'SIGKILL')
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
 * Stop a process and everything it started. POSIX: SIGTERM to the group, then
 * SIGKILL to the group after `graceMs`, and a final SIGKILL to the group once
 * the leader is gone so nothing it left behind survives. A process started with
 * `processGroup: 'inherit'` is not a group leader, so only the process itself is
 * signalled. Windows: `taskkill /T /F`.
 */
export async function stopProcessTree(
  child: ChildProcessWithoutNullStreams,
  options: { graceMs?: number } = {},
): Promise<void> {
  const pid = child.pid
  const exited = waitForExit(child)
  if (pid === undefined) return
  const running = child.exitCode === null && child.signalCode === null
  if (IS_WINDOWS) {
    if (running) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    await exited
    return
  }
  if (running) {
    if (!signalProcessGroup(pid, 'SIGTERM')) child.kill('SIGTERM')
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), options.graceMs ?? 2000).unref()),
    ])
    if (timedOut && !signalProcessGroup(pid, 'SIGKILL')) child.kill('SIGKILL')
  }
  await exited
  clearProcessGroup(pid)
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
