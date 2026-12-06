/**
 * One-shot CLI calls for the coordinator: start the executable, write the
 * prompt to stdin, collect stdout lines, and stop the whole process tree on
 * timeout or abort. Process groups and stopping come from `src/proc.ts`; the
 * caller cleans the environment with `cleanAgentEnv` from `src/env.ts`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { clearProcessGroup, startProcess, stopProcessTree } from '../proc.js'

const IS_WINDOWS = process.platform === 'win32'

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

/** Quote one argument for `cmd.exe /d /s /c "..."`, neutralising `%VAR%` expansion. */
export function quoteForCmd(arg: string): string {
  return `"${arg.replace(/"/g, '""').replace(/%/g, '"^%"')}"`
}

/**
 * On Windows, Node finds only `.exe` and `.com` on `PATH` without a shell, but
 * npm installs CLIs as `.cmd` shims. Resolve a bare name through `PATH` and
 * `PATHEXT` the way a shell would. Elsewhere the name is used as given.
 */
export function resolveExecutable(executable: string, env: NodeJS.ProcessEnv): string {
  if (!IS_WINDOWS || /[\\/]/.test(executable) || extname(executable) !== '') return executable
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  const exts = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of (env[pathKey] ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, executable + ext.toLowerCase())
      if (existsSync(candidate)) return candidate
    }
  }
  return executable
}

function start(invocation: CliInvocation): ChildProcessWithoutNullStreams {
  const { args, cwd, env } = invocation
  const executable = resolveExecutable(invocation.executable, env)
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(executable)) {
    // Node refuses to start batch shims (how npm installs CLIs on Windows) without a shell.
    const line = [executable, ...args].map(quoteForCmd).join(' ')
    const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      cwd, env, windowsVerbatimArguments: true, windowsHide: true,
    })
    child.stdin.on('error', () => {})
    return child
  }
  return startProcess(executable, args, { cwd, env })
}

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
      child = start(invocation)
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
      clearProcessGroup(child.pid)
      resolve({ exitCode, stdoutLines, stderr, timedOut, aborted, ...(spawnErrorCode ? { spawnErrorCode } : {}) })
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnErrorCode = error.code ?? 'ERROR'
      if (child.pid === undefined) finish(null)
    })
    child.once('close', (code) => finish(code))
  })
