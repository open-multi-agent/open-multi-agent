/**
 * Short-lived agent commands: version, login status, and the connection test.
 * Each runs with a hard timeout and a cleaned environment, and its whole
 * process tree is stopped if it overruns.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { cleanAgentEnv } from '../env.js'
import { createCommandInvocation, type CommandInvocation } from '../third_party/open-design/command.js'
import { readEnv, searchDirs, type AgentExecutable, type DiscoveryOptions } from './discovery.js'

/**
 * How to spawn an agent executable with these arguments. Windows `.cmd` shims
 * go through `cmd.exe` with quoting that also stops `%VAR%` expansion; pass
 * `windowsVerbatimArguments` on to `spawn` when it is set.
 */
export function agentInvocation(
  executable: Pick<AgentExecutable, 'path'>,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CommandInvocation {
  return createCommandInvocation({ command: executable.path, args, env, platform })
}

/**
 * Environment to start an agent with: the host Claude Code session's
 * variables removed (see `cleanAgentEnv`), and PATH extended with the
 * executable's own folder and the well-known toolchain folders. An npm-installed
 * CLI starts with `#!/usr/bin/env node`; under the short PATH an app gets from
 * Finder, `node` is only found next to the CLI (nvm, fnm) or in Homebrew.
 */
export function agentEnv(
  executable: Pick<AgentExecutable, 'path'>,
  base: NodeJS.ProcessEnv = process.env,
  options: Omit<DiscoveryOptions, 'env'> = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const p = platform === 'win32' ? path.win32 : path.posix
  const env = cleanAgentEnv(base).env
  const pathKey = platform === 'win32' ? (Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path') : 'PATH'
  const current = readEnv(env, 'PATH', platform) ?? ''
  const toolDirs = searchDirs({ ...options, env: base, platform }).map((d) => d.dir)
  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [p.dirname(executable.path), ...current.split(p.delimiter), ...toolDirs]) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir
    if (!dir || seen.has(key)) continue
    seen.add(key)
    merged.push(dir)
  }
  env[pathKey] = merged.join(p.delimiter)
  return env
}

export interface ProbeOptions {
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  /** Defaults to the home directory, so the agent does not pick up a project's settings. */
  readonly cwd?: string
  /** Written to stdin, which is then closed. Without it stdin is closed at once. */
  readonly stdin?: string
  /** Called once the process is started, before any output. */
  readonly onSpawn?: (child: ChildProcess) => void
  /** Called with each complete, non-empty stdout line, for protocols that answer line by line. */
  readonly onStdoutLine?: (line: string) => void
  /** Leave stdin open for a protocol; the caller ends it. */
  readonly keepStdinOpen?: boolean
}

export interface ProbeResult {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  /** Set when the OS refused to start the file (`ENOENT`, `EACCES`). */
  readonly spawnErrorCode?: string
  readonly timedOut: boolean
  readonly durationMs: number
}

const MAX_OUTPUT_CHARS = 256 * 1024
const SETTLE_GRACE_MS = 3000

/** Run one command to completion or timeout. Never rejects. */
export function runProbe(executable: Pick<AgentExecutable, 'path'>, args: readonly string[], options: ProbeOptions): Promise<ProbeResult> {
  const started = Date.now()
  const invocation = agentInvocation(executable, args, options.env)
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: options.cwd ?? homedir(),
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Own process group on POSIX, so a timeout can stop everything the agent started.
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      })
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        spawnErrorCode: (error as NodeJS.ErrnoException).code ?? 'ESPAWN',
        timedOut: false,
        durationMs: Date.now() - started,
      })
      return
    }
    let stdout = ''
    let stderr = ''
    let pendingLine = ''
    let spawnErrorCode: string | undefined
    let timedOut = false
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk
      if (!options.onStdoutLine) return
      pendingLine += chunk
      let index: number
      while ((index = pendingLine.indexOf('\n')) >= 0) {
        const line = pendingLine.slice(0, index).replace(/\r$/, '')
        pendingLine = pendingLine.slice(index + 1)
        if (line.trim()) options.onStdoutLine(line)
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk
    })
    // A closed pipe after the agent exits is not an error worth surfacing.
    child.stdin?.on('error', () => {})
    let settled = false
    const settle = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Anything the agent left running in its group goes with it.
      stopProcessTree(child, { onlyIfRunning: true })
      resolve({
        exitCode,
        signal,
        stdout,
        stderr,
        ...(spawnErrorCode ? { spawnErrorCode } : {}),
        timedOut,
        durationMs: Date.now() - started,
      })
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnErrorCode = error.code ?? 'ESPAWN'
      // 'close' normally follows a spawn error, but is not guaranteed to.
      setTimeout(() => settle(null, null), 200)
    })
    if (options.stdin !== undefined) child.stdin?.write(options.stdin)
    if (!options.keepStdinOpen) child.stdin?.end()
    options.onSpawn?.(child)
    // 'close' waits for every process holding the output pipes, and a
    // grandchild the agent left behind can hold them forever. Settle anyway
    // a short while after the agent itself exits or is killed.
    const settleSoon = () =>
      setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        settle(child.exitCode, child.signalCode)
      }, SETTLE_GRACE_MS)
    const timer = setTimeout(() => {
      timedOut = true
      stopProcessTree(child)
      settleSoon()
    }, options.timeoutMs)
    child.once('exit', () => settleSoon())
    child.once('close', (exitCode, signal) => settle(exitCode, signal))
  })
}

/** Kill an agent process and everything it started: its process group on POSIX, its tree on Windows. */
export function stopProcessTree(child: ChildProcess, options: { onlyIfRunning?: boolean } = {}): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    // taskkill is slow to start; skip it after a clean exit. It fails harmlessly when the tree is gone.
    if (options.onlyIfRunning && (child.exitCode !== null || child.signalCode !== null)) return
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // The group is already gone.
  }
}

/** First `x.y.z` (with any pre-release suffix) in a version command's output, else its first line. */
export function parseVersion(output: string): string | null {
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(output)
  if (match) return match[1]
  const first = output.trim().split(/\r?\n/)[0]?.trim()
  return first ? first.slice(0, 80) : null
}
