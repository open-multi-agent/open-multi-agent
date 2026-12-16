/**
 * What a project's run keeps on disk, all under its `.oma/` folder:
 *
 *   .oma/run-settings.json           parallel limit, workspace, materials, template
 *   .oma/runs/state.json             every workline's state; rewritten atomically
 *   .oma/runs/<workline>/<n>.jsonl   events of attempt n, one WorklineEventRecord per line
 *   .oma/runs/<workline>/<n>.prompt.md  the exact prompt attempt n started with
 *   .oma/activity.jsonl              the coordinator conversation's event lines
 *
 * Reading back after a restart needs nothing else.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { STATE_DIR } from '../projects.js'
import type { ActivityEntry, ActivityRecord, RunSettings, RunStateFile, WorkspaceSettings } from './types.js'

export const RUN_SETTINGS_FILE = 'run-settings.json'
export const RUNS_DIR = 'runs'
export const RUN_STATE_FILE = 'state.json'
export const ACTIVITY_FILE = 'activity.jsonl'
export const WORKTREES_DIR = 'worktrees'

export const DEFAULT_MAX_PARALLEL = 3
export const MAX_PARALLEL_LIMIT = 16
const MAX_MATERIALS = 200

export const DEFAULT_RUN_SETTINGS: RunSettings = { maxParallel: DEFAULT_MAX_PARALLEL, workspace: { kind: 'folder' }, materials: [] }

/** The caller asked for something a run cannot do: bad input, or an action that does not fit the current state. */
export class RunInputError extends Error {
  override readonly name = 'RunInputError'
  constructor(
    message: string,
    /** `invalid_input`, `not_found`, or `conflict` (the action does not fit the current state). */
    readonly code: 'invalid_input' | 'not_found' | 'conflict' = 'invalid_input',
  ) {
    super(message)
  }
}

export function runsDir(projectDir: string): string {
  return join(projectDir, STATE_DIR, RUNS_DIR)
}

export function worklineRunDir(projectDir: string, worklineId: string): string {
  return join(runsDir(projectDir), worklineId)
}

export function eventsFile(projectDir: string, worklineId: string, attempt: number): string {
  return join(worklineRunDir(projectDir, worklineId), `${attempt}.jsonl`)
}

export function promptFile(projectDir: string, worklineId: string, attempt: number): string {
  return join(worklineRunDir(projectDir, worklineId), `${attempt}.prompt.md`)
}

export function worktreePath(projectDir: string, worklineId: string): string {
  return join(projectDir, STATE_DIR, WORKTREES_DIR, worklineId)
}

/**
 * Check a settings change and merge it over `current`. Throws `RunInputError`
 * naming the first bad field.
 */
export function mergeRunSettings(current: RunSettings, change: unknown): RunSettings {
  if (typeof change !== 'object' || change === null || Array.isArray(change)) throw new RunInputError('Run settings must be an object.')
  const input = change as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (!['maxParallel', 'workspace', 'materials', 'templateId'].includes(key)) throw new RunInputError(`Unknown run setting "${key}".`)
  }
  let { maxParallel, workspace, materials, templateId } = current
  if (input.maxParallel !== undefined) {
    const n = input.maxParallel
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_PARALLEL_LIMIT) {
      throw new RunInputError(`"maxParallel" must be a whole number from 1 to ${MAX_PARALLEL_LIMIT}.`)
    }
    maxParallel = n
  }
  if (input.workspace !== undefined) workspace = parseWorkspace(input.workspace)
  if (input.materials !== undefined) {
    const list = input.materials
    if (!Array.isArray(list) || list.length > MAX_MATERIALS || !list.every(isPlainAbsolutePath)) {
      throw new RunInputError(`"materials" must be a list of up to ${MAX_MATERIALS} absolute paths without line breaks.`)
    }
    materials = [...new Set(list as string[])]
  }
  if (input.templateId !== undefined) {
    if (input.templateId !== null && (typeof input.templateId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.templateId))) {
      throw new RunInputError('"templateId" must be a template id or null.')
    }
    templateId = input.templateId ?? undefined
  }
  return { maxParallel, workspace, materials, ...(templateId ? { templateId } : {}) }
}

function parseWorkspace(value: unknown): WorkspaceSettings {
  const w = value as Record<string, unknown> | null
  if (typeof w === 'object' && w !== null && w.kind === 'folder') return { kind: 'folder' }
  if (typeof w === 'object' && w !== null && w.kind === 'git' && isPlainAbsolutePath(w.repo)) {
    return { kind: 'git', repo: w.repo }
  }
  throw new RunInputError('"workspace" must be { "kind": "folder" } or { "kind": "git", "repo": <absolute path> }.')
}

/**
 * An absolute path with no line break or NUL. Paths reach agent command lines
 * (`--add-dir`), where Windows `cmd.exe` cannot carry a line break, and the
 * coordinator's prompt, one path per line.
 */
function isPlainAbsolutePath(p: unknown): p is string {
  return typeof p === 'string' && isAbsolute(p) && !/[\r\n\0]/.test(p)
}

export async function readRunSettings(projectDir: string): Promise<RunSettings> {
  const text = await readOptional(join(projectDir, STATE_DIR, RUN_SETTINGS_FILE))
  if (text === undefined) return DEFAULT_RUN_SETTINGS
  try {
    return mergeRunSettings(DEFAULT_RUN_SETTINGS, JSON.parse(text))
  } catch {
    // A hand-edited file that no longer parses falls back to the defaults rather than blocking the project.
    return DEFAULT_RUN_SETTINGS
  }
}

export async function writeRunSettings(projectDir: string, settings: RunSettings): Promise<void> {
  await writeAtomic(join(projectDir, STATE_DIR, RUN_SETTINGS_FILE), `${JSON.stringify(settings, null, 2)}\n`)
}

export async function readRunState(projectDir: string): Promise<RunStateFile | undefined> {
  const text = await readOptional(join(runsDir(projectDir), RUN_STATE_FILE))
  if (text === undefined) return undefined
  const value = JSON.parse(text) as RunStateFile
  if (value?.schemaVersion !== 1 || typeof value.worklines !== 'object' || value.worklines === null) {
    throw new Error(`${RUN_STATE_FILE} is not a version 1 run state.`)
  }
  return value
}

/**
 * Writes the run state, one write at a time and always the latest: a call
 * made while a write is in flight is folded into one more write after it,
 * which still happens when the write in flight fails. The returned promise
 * rejects only when the last write fails.
 */
export class StateWriter {
  private writing: Promise<void> | undefined
  private pending = false

  constructor(
    private readonly projectDir: string,
    private readonly snapshot: () => RunStateFile,
  ) {}

  save(): Promise<void> {
    if (this.writing) {
      this.pending = true
      return this.writing
    }
    this.writing = (async () => {
      try {
        let failure: { error: unknown } | undefined
        do {
          this.pending = false
          try {
            await writeAtomic(join(runsDir(this.projectDir), RUN_STATE_FILE), `${JSON.stringify(this.snapshot(), null, 2)}\n`)
            failure = undefined
          } catch (error) {
            failure = { error }
          }
        } while (this.pending)
        if (failure) throw failure.error
      } finally {
        this.writing = undefined
      }
    })()
    return this.writing
  }
}

/** Append one line to a JSON Lines file, synchronously so lines from one process never interleave. */
export function appendJsonLine(file: string, value: unknown, dirReady: Set<string>): void {
  const dir = dirname(file)
  if (!dirReady.has(dir)) {
    mkdirSync(dir, { recursive: true })
    dirReady.add(dir)
  }
  appendFileSync(file, `${JSON.stringify(value)}\n`)
}

export async function readActivity(projectDir: string): Promise<ActivityRecord[]> {
  const text = await readOptional(join(projectDir, STATE_DIR, ACTIVITY_FILE))
  if (text === undefined) return []
  const records: ActivityRecord[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      records.push({ ...(JSON.parse(line) as ActivityEntry), seq: records.length })
    } catch {
      // a line cut short by a crash
    }
  }
  return records
}

export function activityFile(projectDir: string): string {
  return join(projectDir, STATE_DIR, ACTIVITY_FILE)
}

/**
 * Windows refuses to replace a file that another handle has open (a reader,
 * an antivirus scan, the search indexer, a sync client) with one of these
 * codes. Such holds are brief, so the rename is tried again until this many
 * milliseconds have passed. Elsewhere these codes do not occur once the
 * temporary file was written in the same folder, so retrying costs nothing.
 */
const LOCKED_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
export const LOCKED_RENAME_RETRY_MS = 5_000

/** Write `text` to a temporary file next to `path`, then rename it over `path`, so a crash never leaves half a file. */
export async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temp, text)
  const deadline = Date.now() + LOCKED_RENAME_RETRY_MS
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(temp, path)
      return
    } catch (error) {
      if (!LOCKED_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? '') || Date.now() >= deadline) {
        await rm(temp, { force: true }).catch(() => {})
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(10 * attempt, 100)))
    }
  }
}

export async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}
