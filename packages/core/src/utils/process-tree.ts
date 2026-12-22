import { spawn, type ChildProcess } from 'node:child_process'

const DEFAULT_KILL_WAIT_MS = 1_000
const TASKKILL_TIMEOUT_MS = 2_000

/**
 * Kill a child process and its descendants.
 *
 * POSIX: callers must spawn the child with `detached: true`, which creates a
 * process group. Sending SIGKILL to `-pid` terminates every process in it.
 *
 * Windows: `taskkill /T /F` terminates the process tree. It can hang (seen while
 * the WMI service was suspended), so after a deadline only the direct child is
 * killed; its descendants may survive.
 */
export function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    child.kill('SIGKILL')
    return
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
    })
    const deadline = setTimeout(() => {
      child.kill('SIGKILL')
      // Surviving descendants may have inherited these pipes, which would
      // otherwise hold back the child's `close` event.
      child.stdout?.destroy()
      child.stderr?.destroy()
      killer.kill('SIGKILL')
      killer.unref()
    }, TASKKILL_TIMEOUT_MS)
    killer.on('error', () => {
      clearTimeout(deadline)
      child.kill('SIGKILL')
    })
    killer.on('exit', (code) => {
      clearTimeout(deadline)
      if (code !== 0) child.kill('SIGKILL')
    })
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

export async function killProcessTreeAndWait(
  child: ChildProcess,
  exit: Promise<unknown>,
  waitMs = DEFAULT_KILL_WAIT_MS,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  killProcessTree(child)
  // Leave room for the taskkill deadline so its fallback runs before we return.
  const limitMs = process.platform === 'win32' ? TASKKILL_TIMEOUT_MS + waitMs : waitMs
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    exit.catch(() => undefined),
    new Promise(resolve => { timer = setTimeout(resolve, limitMs) }),
  ])
  clearTimeout(timer)
}
