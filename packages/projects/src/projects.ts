import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PlanArtifact } from '@open-multi-agent/core'

/**
 * One project is one folder the user can see and back up:
 *
 *   <projects root>/<folder>/
 *     project.json      name, goal, and the fields below
 *     plan.json         workline plan, an OMA PlanArtifact
 *     instructions.md   project instructions
 *     memory/MEMORY.md  project memory index
 *     outputs/<workline id>/
 *     .oma/             run records, checkpoints, logs
 */
export const PROJECT_FILE = 'project.json'
export const PLAN_FILE = 'plan.json'
export const INSTRUCTIONS_FILE = 'instructions.md'
export const MEMORY_DIR = 'memory'
export const MEMORY_INDEX_FILE = 'MEMORY.md'
export const OUTPUTS_DIR = 'outputs'
export const STATE_DIR = '.oma'

export const PROJECT_SCHEMA_VERSION = 1
export const MAX_NAME_LENGTH = 200
export const MAX_GOAL_LENGTH = 8_000
export const MAX_INSTRUCTIONS_LENGTH = 16_000
const MAX_FOLDER_NAME_LENGTH = 80
const MAX_FOLDER_SUFFIX = 999

/** Contents of `project.json`. */
export interface ProjectFile {
  readonly schemaVersion: typeof PROJECT_SCHEMA_VERSION
  readonly id: string
  readonly name: string
  readonly goal: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface CreateProjectInput {
  readonly name: string
  readonly goal?: string
  readonly instructions?: string
}

/** A project as listed: its `project.json` plus where it lives. */
export interface ProjectSummary extends ProjectFile {
  readonly folderName: string
  readonly dir: string
}

/** Everything a project folder holds, read back from disk. */
export interface ProjectSnapshot {
  readonly dir: string
  readonly folderName: string
  readonly project: ProjectFile
  readonly plan: PlanArtifact
  readonly instructions: string
  readonly memoryIndex: string
  /** Workline ids that have an `outputs/<id>/` folder, sorted. */
  readonly outputs: readonly string[]
}

export interface ProjectList {
  readonly projects: readonly ProjectSummary[]
  /** Folders whose `project.json` exists but cannot be read as a project. */
  readonly unreadable: readonly string[]
}

/** The caller sent input that cannot become a project. */
export class ProjectInputError extends Error {
  override readonly name = 'ProjectInputError'
}

/** A file in a project folder exists but does not hold what it should. */
export class ProjectFormatError extends Error {
  override readonly name = 'ProjectFormatError'
}

/** `~/OMA Projects`, where projects live unless the caller picks another root. */
export function defaultProjectsRoot(): string {
  return join(homedir(), 'OMA Projects')
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const WORKLINE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

/**
 * Turn a display name into a folder name that is valid on macOS, Windows, and
 * Linux. Characters Windows forbids become `-`, leading dots are dropped so the
 * folder is never hidden, and trailing dots and spaces (which Windows strips
 * silently) are removed.
 */
export function folderNameFor(name: string): string {
  let folder = name
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-')
    .replace(/^[.\s]+/, '')
  folder = [...folder].slice(0, MAX_FOLDER_NAME_LENGTH).join('').replace(/[.\s]+$/, '')
  if (folder === '') folder = 'project'
  if (WINDOWS_RESERVED_NAME.test(folder)) folder = `_${folder}`
  return folder
}

/** Reads and writes project folders under one root directory. */
export class ProjectStore {
  constructor(readonly root: string) {}

  /** Create a project folder with every file in place, and return it as read back. */
  async create(input: CreateProjectInput): Promise<ProjectSnapshot> {
    const { name, goal, instructions } = validateCreateInput(input)
    await mkdir(this.root, { recursive: true })
    const { dir, folderName } = await this.claimFolder(folderNameFor(name))

    const now = new Date().toISOString()
    const project: ProjectFile = {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: randomUUID(),
      name,
      goal,
      createdAt: now,
      updatedAt: now,
    }
    const plan: PlanArtifact = goal === '' ? { version: 1, tasks: [] } : { version: 1, goal, tasks: [] }

    try {
      await writeFile(join(dir, PLAN_FILE), toJson(plan), { flag: 'wx' })
      await writeFile(join(dir, INSTRUCTIONS_FILE), instructions, { flag: 'wx' })
      await mkdir(join(dir, MEMORY_DIR))
      await writeFile(join(dir, MEMORY_DIR, MEMORY_INDEX_FILE), '', { flag: 'wx' })
      await mkdir(join(dir, OUTPUTS_DIR))
      await mkdir(join(dir, STATE_DIR))
      // Written last: a folder with project.json is a complete project.
      await writeFile(join(dir, PROJECT_FILE), toJson(project), { flag: 'wx' })
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
    return { dir, folderName, project, plan, instructions, memoryIndex: '', outputs: [] }
  }

  /** Every project under the root, newest first. */
  async list(): Promise<ProjectList> {
    const projects: ProjectSummary[] = []
    const unreadable: string[] = []
    for (const folderName of await this.projectFolders()) {
      const dir = join(this.root, folderName)
      const text = await readOptional(join(dir, PROJECT_FILE))
      if (text === undefined) continue
      try {
        projects.push({ ...parseProjectFile(text), folderName, dir })
      } catch {
        unreadable.push(folderName)
      }
    }
    projects.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    return { projects, unreadable }
  }

  /** Read one project back from disk, or `undefined` when no project has this id. */
  async read(id: string): Promise<ProjectSnapshot | undefined> {
    const found = await this.find(id)
    if (found === undefined) return undefined
    const { dir, folderName, project } = found
    const plan = parsePlanFile(await readFile(join(dir, PLAN_FILE), 'utf8'))
    const instructions = await readFile(join(dir, INSTRUCTIONS_FILE), 'utf8')
    const memoryIndex = await readFile(join(dir, MEMORY_DIR, MEMORY_INDEX_FILE), 'utf8')
    const outputs = (await readdir(join(dir, OUTPUTS_DIR), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    return { dir, folderName, project, plan, instructions, memoryIndex, outputs }
  }

  /** Create `outputs/<worklineId>/` in a project and return its path. */
  async ensureOutputDir(id: string, worklineId: string): Promise<string> {
    if (!WORKLINE_ID.test(worklineId) || worklineId.endsWith('.') || WINDOWS_RESERVED_NAME.test(worklineId)) {
      throw new ProjectInputError(`"${worklineId}" cannot be used as a workline output folder name.`)
    }
    const found = await this.find(id)
    if (found === undefined) throw new ProjectInputError(`No project has id "${id}".`)
    const dir = join(found.dir, OUTPUTS_DIR, worklineId)
    await mkdir(dir, { recursive: true })
    return dir
  }

  private async find(id: string): Promise<{ dir: string; folderName: string; project: ProjectFile } | undefined> {
    if (!UUID.test(id)) return undefined
    for (const folderName of await this.projectFolders()) {
      const dir = join(this.root, folderName)
      const text = await readOptional(join(dir, PROJECT_FILE))
      if (text === undefined) continue
      let project: ProjectFile
      try {
        project = parseProjectFile(text)
      } catch {
        continue
      }
      if (project.id === id) return { dir, folderName, project }
    }
    return undefined
  }

  private async projectFolders(): Promise<string[]> {
    let entries
    try {
      entries = await readdir(this.root, { withFileTypes: true })
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return []
      throw error
    }
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name)
  }

  /**
   * Create the project folder exclusively. An existing folder of the same name
   * (compared the way the file system compares, so case-insensitively on macOS
   * and Windows) moves on to "<name> 2", "<name> 3", and so on.
   */
  private async claimFolder(base: string): Promise<{ dir: string; folderName: string }> {
    for (let n = 1; n <= MAX_FOLDER_SUFFIX; n += 1) {
      const folderName = n === 1 ? base : `${base} ${n}`
      const dir = join(this.root, folderName)
      try {
        await mkdir(dir)
        return { dir, folderName }
      } catch (error) {
        if (!isErrnoCode(error, 'EEXIST')) throw error
      }
    }
    throw new ProjectInputError(`Too many projects are already named "${base}".`)
  }
}

function validateCreateInput(input: unknown): { name: string; goal: string; instructions: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProjectInputError('Project input must be an object.')
  }
  const { name, goal = '', instructions = '' } = input as Record<string, unknown>
  if (typeof name !== 'string' || name.trim() === '') throw new ProjectInputError('"name" must be a non-empty string.')
  if (typeof goal !== 'string') throw new ProjectInputError('"goal" must be a string.')
  if (typeof instructions !== 'string') throw new ProjectInputError('"instructions" must be a string.')
  const trimmedName = name.trim()
  checkLength('name', trimmedName, MAX_NAME_LENGTH)
  checkLength('goal', goal, MAX_GOAL_LENGTH)
  checkLength('instructions', instructions, MAX_INSTRUCTIONS_LENGTH)
  return { name: trimmedName, goal, instructions }
}

function checkLength(field: string, value: string, max: number): void {
  const length = [...value].length
  if (length > max) throw new ProjectInputError(`"${field}" is ${length} characters; the limit is ${max}.`)
}

function parseProjectFile(text: string): ProjectFile {
  const value = parseJson(PROJECT_FILE, text)
  if (typeof value !== 'object' || value === null) throw new ProjectFormatError(`${PROJECT_FILE} is not an object.`)
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    throw new ProjectFormatError(`${PROJECT_FILE} has schemaVersion ${String(record.schemaVersion)}; expected ${PROJECT_SCHEMA_VERSION}.`)
  }
  for (const field of ['id', 'name', 'goal', 'createdAt', 'updatedAt'] as const) {
    if (typeof record[field] !== 'string') throw new ProjectFormatError(`${PROJECT_FILE} field "${field}" is not a string.`)
  }
  if (!UUID.test(record.id as string)) throw new ProjectFormatError(`${PROJECT_FILE} field "id" is not a UUID.`)
  return value as ProjectFile
}

function parsePlanFile(text: string): PlanArtifact {
  const value = parseJson(PLAN_FILE, text)
  const record = value as Record<string, unknown> | null
  if (typeof value !== 'object' || record === null || record.version !== 1 || !Array.isArray(record.tasks)) {
    throw new ProjectFormatError(`${PLAN_FILE} is not a version 1 plan artifact.`)
  }
  return value as PlanArtifact
}

function parseJson(file: string, text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new ProjectFormatError(`${file} is not valid JSON.`)
  }
}

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) return undefined
    throw error
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code
}
