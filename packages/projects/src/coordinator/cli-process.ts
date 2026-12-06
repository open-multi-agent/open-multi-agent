/**
 * One-shot CLI calls for the coordinator: start the executable, write the
 * prompt to stdin, collect stdout lines, and stop the whole process tree on
 * timeout or abort. Starting (including Windows `.cmd` shims), process groups,
 * and stopping come from `src/proc.ts`; the caller cleans the environment with
 * `cleanAgentEnv` from `src/env.ts`.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { clearProcessGroup, startProcess, stopProcessTree } from '../proc.js'

export interface CliInvocation {
  /** Executable path, or a bare command name looked up on `PATH`. */
  readonly executable: string
  readonly args: readonly string[]
  readonly stdin: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export interface CliOutcome {
  readonly exitCode: number | null
  readonly stdoutLines: readonly string[]
  /** The last 8 KiB of stderr. */
  readonly stderr: string
  /** `ENOENT`, `EACCES`, ... when the process could not be started. */
  readonly spawnErrorCode?: string
  readonly timedOut: boolean
  readonly aborted: boolean
}

/** Runs one CLI call. Tests replace it to feed recorded CLI output. */
export type CliRunner = (invocation: CliInvocation) => Promise<CliOutcome>

/**
 * Stop the CLI and everything it started. This also runs after the leader has
 * exited, since a child it left behind can still hold stdout open and keep the
 * call from finishing.
 */
function killTree(child: ChildProcessWithoutNullStreams): void {
  void stopProcessTree(child, { graceMs: 1000 })
}

export const runCliOnce: CliRunner = (invocation) =>
  new Promise((resolve) => {
    if (invocation.signal?.aborted) {
      resolve({ exitCode: null, stdoutLines: [], stderr: '', timedOut: false, aborted: true })
      return
    }
    let child: ChildProcessWithoutNullStreams
    try {
      child = startProcess(invocation.executable, invocation.args, { cwd: invocation.cwd, env: invocation.env })
    } catch (error) {
      resolve({ exitCode: null, stdoutLines: [], stderr: String((error as Error).message ?? error), spawnErrorCode: (error as NodeJS.ErrnoException).code ?? 'ERR_SPAWN', timedOut: false, aborted: false })
      return
    }
    const stdoutLines: string[] = []
    let stderr = ''
    let timedOut = false
    let aborted = false
    let spawnErrorCode: string | undefined
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8192)
    })
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => stdoutLines.push(line))
    child.stdin.end(invocation.stdin)
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, invocation.timeoutMs)
    const onAbort = () => {
      aborted = true
      killTree(child)
    }
    invocation.signal?.addEventListener('abort', onAbort, { once: true })
    let finished = false
    const finish = (exitCode: number | null) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      invocation.signal?.removeEventListener('abort', onAbort)
      // The leader is gone; stop anything it left in its group.
      void clearProcessGroup(child.pid).catch(() => undefined).then(() => {
        resolve({ exitCode, stdoutLines, stderr, timedOut, aborted, ...(spawnErrorCode ? { spawnErrorCode } : {}) })
      })
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnErrorCode = error.code ?? 'ERROR'
      if (child.pid === undefined) finish(null)
    })
    child.once('close', (code) => finish(code))
  })
