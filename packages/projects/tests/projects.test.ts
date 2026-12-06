import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  defaultProjectsRoot,
  folderNameFor,
  ProjectFormatError,
  ProjectInputError,
  ProjectStore,
} from '../src/index.js'

let root: string
let store: ProjectStore

beforeEach(async () => {
  // A space and non-ASCII characters in the path, like "~/OMA Projects/竞品调研".
  root = join(await mkdtemp(join(tmpdir(), 'oma-projects-')), 'OMA Projects 测试')
  store = new ProjectStore(root)
})

afterEach(async () => {
  await rm(join(root, '..'), { recursive: true, force: true })
})

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'))

describe('ProjectStore.create', () => {
  it('writes every file of the project folder layout', async () => {
    const created = await store.create({
      name: '竞品调研',
      goal: 'Compare three agent frameworks',
      instructions: '# Rules\n\nCite every claim.\n',
    })

    expect(created.folderName).toBe('竞品调研')
    expect(created.dir).toBe(join(root, '竞品调研'))
    expect((await readdir(created.dir)).sort()).toEqual(
      ['.oma', 'instructions.md', 'memory', 'outputs', 'plan.json', 'project.json'].sort(),
    )
    expect((await stat(join(created.dir, '.oma'))).isDirectory()).toBe(true)
    expect(await readdir(join(created.dir, 'outputs'))).toEqual([])
    expect(await readFile(join(created.dir, 'memory', 'MEMORY.md'), 'utf8')).toBe('')
    expect(await readFile(join(created.dir, 'instructions.md'), 'utf8')).toBe('# Rules\n\nCite every claim.\n')

    const project = await readJson(join(created.dir, 'project.json'))
    expect(project).toEqual(created.project)
    expect(created.project).toMatchObject({
      schemaVersion: 1,
      name: '竞品调研',
      goal: 'Compare three agent frameworks',
    })
    expect(created.project.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(created.project.createdAt).toBe(created.project.updatedAt)
    expect(Number.isNaN(Date.parse(created.project.createdAt))).toBe(false)

    // plan.json is an OMA PlanArtifact with no worklines yet.
    expect(await readJson(join(created.dir, 'plan.json'))).toEqual({
      version: 1,
      goal: 'Compare three agent frameworks',
      tasks: [],
    })
  })

  it('reads back exactly what it created', async () => {
    const created = await store.create({ name: 'Launch plan', goal: 'Ship it', instructions: 'Be brief.' })
    expect(await store.read(created.project.id)).toEqual(created)
  })

  it('omits the plan goal and defaults empty goal and instructions', async () => {
    const created = await store.create({ name: 'Blank' })
    expect(created.project.goal).toBe('')
    expect(created.instructions).toBe('')
    expect(await readJson(join(created.dir, 'plan.json'))).toEqual({ version: 1, tasks: [] })
  })

  it('gives a second project with the same name its own folder', async () => {
    const first = await store.create({ name: 'Report' })
    const second = await store.create({ name: 'Report' })
    expect(first.folderName).toBe('Report')
    expect(second.folderName).toBe('Report 2')
    expect(second.project.id).not.toBe(first.project.id)
    expect(await store.read(first.project.id)).toEqual(first)
  })

  it('trims the name and rejects input that cannot become a project', async () => {
    expect((await store.create({ name: '  Spaced  ' })).project.name).toBe('Spaced')
    await expect(store.create({ name: '   ' })).rejects.toBeInstanceOf(ProjectInputError)
    await expect(store.create(null as never)).rejects.toBeInstanceOf(ProjectInputError)
    await expect(store.create({ name: 'x', goal: 42 } as never)).rejects.toBeInstanceOf(ProjectInputError)
    await expect(store.create({ name: 'x', goal: 'g'.repeat(8_001) })).rejects.toThrow(/limit is 8000/)
    await expect(store.create({ name: 'x', instructions: 'i'.repeat(16_001) })).rejects.toThrow(/limit is 16000/)
    // Limits count characters, not UTF-16 code units: 8,000 emoji fit.
    await expect(store.create({ name: 'emoji', goal: '🙂'.repeat(8_000) })).resolves.toBeDefined()
  })
})

describe('ProjectStore.list and read', () => {
  it('lists projects newest first with their folders', async () => {
    const older = await store.create({ name: 'Older' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const newer = await store.create({ name: 'Newer' })
    const { projects, unreadable } = await store.list()
    expect(projects.map((p) => p.id)).toEqual([newer.project.id, older.project.id])
    expect(projects[0]).toEqual({ ...newer.project, folderName: 'Newer', dir: newer.dir })
    expect(unreadable).toEqual([])
  })

  it('returns an empty list before the root folder exists', async () => {
    expect(await store.list()).toEqual({ projects: [], unreadable: [] })
    expect(await store.read('00000000-0000-4000-8000-000000000000')).toBeUndefined()
  })

  it('skips folders without project.json and reports unreadable ones', async () => {
    const kept = await store.create({ name: 'Kept' })
    await mkdir(join(root, 'Just a folder'))
    await mkdir(join(root, '.hidden'))
    await writeFile(join(root, '.hidden', 'project.json'), '{}')
    await mkdir(join(root, 'Broken'))
    await writeFile(join(root, 'Broken', 'project.json'), '{ not json')
    await mkdir(join(root, 'Future'))
    await writeFile(join(root, 'Future', 'project.json'), JSON.stringify({ ...kept.project, schemaVersion: 2 }))

    const { projects, unreadable } = await store.list()
    expect(projects.map((p) => p.folderName)).toEqual(['Kept'])
    expect([...unreadable].sort()).toEqual(['Broken', 'Future'])
  })

  it('returns undefined for an unknown or malformed id', async () => {
    await store.create({ name: 'Only' })
    expect(await store.read('00000000-0000-4000-8000-000000000000')).toBeUndefined()
    expect(await store.read('../Only')).toBeUndefined()
  })

  it('raises ProjectFormatError when plan.json is corrupt', async () => {
    const created = await store.create({ name: 'Corrupt plan' })
    await writeFile(join(created.dir, 'plan.json'), '{"version":2,"tasks":[]}')
    await expect(store.read(created.project.id)).rejects.toBeInstanceOf(ProjectFormatError)
    await writeFile(join(created.dir, 'plan.json'), 'not json')
    await expect(store.read(created.project.id)).rejects.toBeInstanceOf(ProjectFormatError)
  })
})

describe('workline output folders', () => {
  it('creates outputs/<workline>/ and reads it back as an output', async () => {
    const created = await store.create({ name: 'With outputs' })
    const dir = await store.ensureOutputDir(created.project.id, 'market-scan')
    expect(dir).toBe(join(created.dir, 'outputs', 'market-scan'))
    expect((await stat(dir)).isDirectory()).toBe(true)
    await store.ensureOutputDir(created.project.id, 'brief_v2')
    expect((await store.read(created.project.id))?.outputs).toEqual(['brief_v2', 'market-scan'])
  })

  it('rejects workline ids that are not a single safe folder name', async () => {
    const created = await store.create({ name: 'Guarded' })
    for (const bad of ['../escape', 'a/b', 'a\\b', '.hidden', 'trailing.', 'CON', '', 'x'.repeat(101)]) {
      await expect(store.ensureOutputDir(created.project.id, bad), bad).rejects.toBeInstanceOf(ProjectInputError)
    }
    expect(await readdir(join(created.dir, 'outputs'))).toEqual([])
  })
})

describe('folderNameFor', () => {
  it('keeps ordinary names, including spaces and Chinese', () => {
    expect(folderNameFor('Q4 竞品调研')).toBe('Q4 竞品调研')
  })

  it('replaces characters Windows forbids and collapses whitespace', () => {
    expect(folderNameFor('a/b\\c:d*e?f"g<h>i|j')).toBe('a-b-c-d-e-f-g-h-i-j')
    expect(folderNameFor('tab\there\nnewline')).toBe('tab here newline')
  })

  it('never produces a hidden, empty, trailing-dot, or reserved folder name', () => {
    expect(folderNameFor('..secret')).toBe('secret')
    expect(folderNameFor(' . ')).toBe('project')
    expect(folderNameFor('notes...')).toBe('notes')
    expect(folderNameFor('CON')).toBe('_CON')
    expect(folderNameFor('lpt1.txt')).toBe('_lpt1.txt')
  })

  it('truncates by characters, not UTF-16 code units', () => {
    const folder = folderNameFor('😀'.repeat(100))
    expect([...folder]).toHaveLength(80)
    expect(folder.endsWith('\uD83D')).toBe(false)
  })
})

describe('defaultProjectsRoot', () => {
  it('is "OMA Projects" in the home folder', () => {
    expect(defaultProjectsRoot()).toBe(join(homedir(), 'OMA Projects'))
  })
})
