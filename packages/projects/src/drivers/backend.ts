/**
 * Puts a workline driver into an OMA task graph.
 *
 * OMA's `process` backend starts one command per task, sends the task prompt
 * on stdin, takes stdout as the task output, and fails the task on a non-zero
 * exit. {@link worklineBackend} returns such a backend whose command is the
 * workline runner (`runner.ts`): it runs the agent through its driver, appends
 * every event to `eventsFile` as it happens, and delivers interjections that
 * {@link interjectWorkline} appends to `inboxFile`. Stopping the OMA run kills
 * the runner's process group, which holds the agent and everything it started.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ProcessAgentBackendConfig } from '@open-multi-agent/core'
import type { LocalWorklineAgentId, WorklineEventRecord } from './events.js'

export interface WorklineBackendOptions {
  agent: LocalWorklineAgentId
  /** Working directory the agent reads and edits. Absolute. */
  cwd: string
  /** JSON Lines file each {@link WorklineEventRecord} is appended to; created if missing. Absolute. */
  eventsFile: string
  /** JSON Lines file polled for interjections; see {@link interjectWorkline}. Absolute. */
  inboxFile?: string
  /** Executable to start; defaults to the command name on `PATH`. */
  executable?: string
  effort?: string
  model?: string
  /** Extra environment for the agent. */
  env?: Readonly<Record<string, string>>
  /**
   * Compare the working directory before and after (default `true`). Folders
   * holding `eventsFile` and `inboxFile` inside `cwd` are always skipped.
   */
  trackFiles?: boolean | { ignore?: readonly string[] }
  /** Passed to the process backend: cap on stdout plus stderr bytes. */
  maxOutputBytes?: number
  /** See `StartWorklineOptions.stallAfterMs`. */
  stallAfterMs?: number
}

/**
 * Runner arguments; shared with `runner.ts`, which parses them. Paths must be
 * absolute so the runner and the host that reads events or writes
 * interjections cannot resolve them against different directories.
 */
export function worklineRunnerArgs(options: WorklineBackendOptions): string[] {
  for (const [name, value] of [['cwd', options.cwd], ['eventsFile', options.eventsFile], ['inboxFile', options.inboxFile]] as const) {
    if (value !== undefined && !path.isAbsolute(value)) throw new RangeError(`worklineBackend: ${name} must be an absolute path, got "${value}"`)
  }
  const args = ['--agent', options.agent, '--events', options.eventsFile]
  if (options.inboxFile) args.push('--inbox', options.inboxFile)
  if (options.executable) args.push('--executable', options.executable)
  if (options.effort) args.push('--effort', options.effort)
  if (options.model) args.push('--model', options.model)
  if (options.trackFiles === false) {
    args.push('--no-track-files')
  } else {
    const ignore = new Set<string>(typeof options.trackFiles === 'object' ? options.trackFiles.ignore ?? [] : [])
    for (const file of [options.eventsFile, options.inboxFile]) {
      if (!file) continue
      const rel = path.relative(options.cwd, path.dirname(path.resolve(options.cwd, file)))
      if (rel === '') ignore.add(path.relative(options.cwd, path.resolve(options.cwd, file)).replace(/\\/g, '/'))
      else if (!rel.startsWith('..') && !path.isAbsolute(rel)) ignore.add(rel.replace(/\\/g, '/'))
    }
    for (const entry of ignore) args.push('--ignore', entry)
  }
  if (options.stallAfterMs !== undefined) args.push('--stall-after-ms', String(options.stallAfterMs))
  // The process backend merges `env` into the host environment; naming these
  // keys tells the runner they were set on purpose and must survive cleaning.
  for (const key of Object.keys(options.env ?? {})) args.push('--keep-env', key)
  return args
}

/**
 * How to start the runner: the built `runner.js`, or, when running from
 * source, `runner.ts` with tsx's loader in the same Node process. (tsx's own
 * CLI would start a second process, and the runner would then not lead the
 * process group that OMA kills on stop.)
 */
export function worklineRunnerCommand(): { command: string; args: string[] } {
  const here = fileURLToPath(import.meta.url)
  const dir = path.dirname(here)
  if (here.endsWith('.ts')) {
    const tsxCli = createRequire(import.meta.url).resolve('tsx/cli')
    const loader = pathToFileURL(path.join(path.dirname(tsxCli), 'loader.mjs')).href
    return { command: process.execPath, args: ['--import', loader, path.join(dir, 'runner.ts')] }
  }
  return { command: process.execPath, args: [path.join(dir, 'runner.js')] }
}

/** An OMA `process` backend that runs one workline on `options.agent`. */
export function worklineBackend(options: WorklineBackendOptions): ProcessAgentBackendConfig {
  const runner = worklineRunnerCommand()
  return {
    kind: 'process',
    command: runner.command,
    args: [...runner.args, ...worklineRunnerArgs(options)],
    cwd: options.cwd,
    input: 'stdin',
    ...(options.env ? { env: { ...options.env } } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
  }
}

/**
 * Queue a user message for the workline whose runner polls `inboxFile`. A
 * `user_message` event in the events file confirms delivery; a message that
 * arrives after the run has finished is dropped.
 */
export async function interjectWorkline(inboxFile: string, text: string): Promise<void> {
  if (!text.trim()) throw new RangeError('An interjection needs text')
  await mkdir(path.dirname(inboxFile), { recursive: true })
  await appendFile(inboxFile, `${JSON.stringify({ text, at: Date.now() })}\n`)
}

/** Parse an events file written by the runner. Lines that are incomplete or not JSON are skipped. */
export function parseWorklineEvents(text: string): WorklineEventRecord[] {
  const events: WorklineEventRecord[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line) as WorklineEventRecord
      if (value && typeof value === 'object' && typeof value.type === 'string') events.push(value)
    } catch {
      // a line still being written
    }
  }
  return events
}

export async function readWorklineEvents(eventsFile: string): Promise<WorklineEventRecord[]> {
  try {
    return parseWorklineEvents(await readFile(eventsFile, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}
