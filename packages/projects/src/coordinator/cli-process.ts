/**
 * One-shot CLI calls for the coordinator: start the executable with a clean
 * environment, write the prompt to stdin, collect stdout lines, and stop the
 * whole process tree on timeout or abort.
 *
 * The shared process and environment helpers for worklines live in
 * `src/proc.ts` and `src/env.ts`; once they exist this file should call them
 * instead of keeping its own copy.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'
import { createInterface } from 'node:readline'

const IS_WINDOWS = process.platform === 'win32'

/**
 * Variables a host Claude Code session exports to its children. A child
 * `claude` that inherits them stops reading the user's own sign-in and reports
 * "Not logged in", so coordinator calls start without them.
 */
const HOST_SESSION_VARIABLES = [
  /^CLAUDECODE$/,
  /^CLAUDE_CODE_/,
  /^CLAUDE_AGENT_SDK_/,
  /^CLAUDE_EFFORT$/,
  /^CLAUDE_PID$/,
  /^CLAUDE_PREVIEW_/,
]

/** User configuration that shares the `CLAUDE_CODE_` prefix and is kept even inside a host session. */
const USER_SETTINGS = new Set(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_GIT_BASH_PATH'])

/**
 * `base` without the variables of a host Claude Code session. Outside a host
 * session nothing is removed, so a user's own `CLAUDE_CODE_*` settings reach
 * the CLI.
 */
export function cleanCliEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const insideHostSession = base.CLAUDECODE === '1' || base.CLAUDE_CODE_ENTRYPOINT !== undefined
  if (!insideHostSession) return { ...base }
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (!USER_SETTINGS.has(key) && HOST_SESSION_VARIABLES.some((pattern) => pattern.test(key))) continue
    // Inside a host session this is the session's own proxy.
    if (key === 'ANTHROPIC_BASE_URL') continue
    env[key] = value
  }
  return env
}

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

function start(invocation: CliInvocation): ChildProcess {
  const { args, cwd, env } = invocation
  const executable = resolveExecutable(invocation.executable, env)
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(executable)) {
    // Node refuses to start batch shims (how npm installs CLIs on Windows) without a shell.
    const line = [executable, ...args].map(quoteForCmd).join(' ')
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      cwd, env, windowsVerbatimArguments: true, windowsHide: true,
    })
  }
  // Its own process group on POSIX, so the whole tree can be stopped at once.
  return spawn(executable, [...args], { cwd, env, detached: !IS_WINDOWS, windowsHide: true })
}

/**
 * Stop the CLI and everything it started. This also runs after the leader has
 * exited, since a child it left behind can still hold stdout open and keep the
 * call from finishing.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  if (IS_WINDOWS) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

export const runCliOnce: CliRunner = (invocation) =>
  new Promise((resolve) => {
    if (invocation.signal?.aborted) {
      resolve({ exitCode: null, stdoutLines: [], stderr: '', timedOut: false, aborted: true })
      return
    }
    let child: ChildProcess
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
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8192)
    })
    if (child.stdout) createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => stdoutLines.push(line))
    child.stdin?.on('error', () => {
      // The CLI exited before reading its prompt; the exit code says why.
    })
    child.stdin?.end(invocation.stdin)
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
      if (!IS_WINDOWS && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // group already empty
        }
      }
      resolve({ exitCode, stdoutLines, stderr, timedOut, aborted, ...(spawnErrorCode ? { spawnErrorCode } : {}) })
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnErrorCode = error.code ?? 'ERROR'
      if (child.pid === undefined) finish(null)
    })
    child.once('close', (code) => finish(code))
  })
