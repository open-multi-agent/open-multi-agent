/**
 * Project memory: facts worth keeping for the whole project, one Markdown
 * file per entry in the project's `memory/` folder, with `MEMORY.md` as the
 * index. It implements OMA's `MemoryStore`, so the same folder can back an
 * OMA team's shared memory, and workline agents read and add entries as plain
 * files. The index is rebuilt from the files, so it never drifts from them.
 */
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MemoryEntry, MemoryStore } from '@open-multi-agent/core'
import { MEMORY_DIR, MEMORY_INDEX_FILE } from '../projects.js'
import { RunInputError, writeAtomic } from './store.js'

const MAX_ENTRY_CHARS = 20_000
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

export interface MemoryFile {
  /** File name without `.md`; also the entry's key. */
  readonly name: string
  readonly text: string
  readonly updatedAt: string
}

/** Turn any key into a file name that is valid on every platform. */
export function memoryName(key: string): string {
  const name = key
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-.]+$/g, '')
    .slice(0, 80)
  return NAME.test(name) && name.toUpperCase() !== 'MEMORY' && !WINDOWS_RESERVED_NAME.test(name) ? name : `entry-${hash(key)}`
}

export class ProjectMemory implements MemoryStore {
  readonly dir: string

  constructor(projectDir: string) {
    this.dir = join(projectDir, MEMORY_DIR)
  }

  async files(): Promise<MemoryFile[]> {
    let names: string[]
    try {
      names = (await readdir(this.dir)).filter((f) => f.endsWith('.md') && f !== MEMORY_INDEX_FILE)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const files: MemoryFile[] = []
    for (const file of names.sort()) {
      const path = join(this.dir, file)
      try {
        const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)])
        if (info.isFile()) files.push({ name: file.slice(0, -3), text, updatedAt: info.mtime.toISOString() })
      } catch {
        // removed meanwhile
      }
    }
    return files
  }

  /** Add or replace one entry and rebuild the index. */
  async add(input: { name?: unknown; text?: unknown }): Promise<MemoryFile> {
    if (typeof input.text !== 'string' || !input.text.trim()) throw new RunInputError('"text" must be a non-empty string.')
    if (input.text.length > MAX_ENTRY_CHARS) throw new RunInputError(`"text" is longer than ${MAX_ENTRY_CHARS} characters.`)
    if (input.name !== undefined && typeof input.name !== 'string') throw new RunInputError('"name" must be a string.')
    const name = memoryName(input.name?.trim() || firstWords(input.text))
    await this.set(name, input.text)
    return (await this.files()).find((f) => f.name === name) as MemoryFile
  }

  /** Remove one entry by name and rebuild the index. Missing entries are not an error. */
  async remove(name: string): Promise<void> {
    if (!NAME.test(name)) throw new RunInputError(`"${name}" is not a memory entry name.`, 'not_found')
    await rm(join(this.dir, `${name}.md`), { force: true })
    await this.rebuildIndex()
  }

  /** Write `MEMORY.md`: one line per entry with its first line as the summary. */
  async rebuildIndex(): Promise<string> {
    const lines = (await this.files()).map((f) => `- [${f.name}](${f.name}.md) — ${summaryLine(f.text)}`)
    const text = lines.length > 0 ? `${lines.join('\n')}\n` : ''
    await writeAtomic(join(this.dir, MEMORY_INDEX_FILE), text)
    return text
  }

  async index(): Promise<string> {
    try {
      return await readFile(join(this.dir, MEMORY_INDEX_FILE), 'utf8')
    } catch {
      return ''
    }
  }

  // MemoryStore

  async get(key: string): Promise<MemoryEntry | null> {
    const name = memoryName(key)
    const file = (await this.files()).find((f) => f.name === name)
    return file ? { key, value: file.text, createdAt: new Date(file.updatedAt) } : null
  }

  async set(key: string, value: string): Promise<void> {
    const name = memoryName(key)
    await writeAtomic(join(this.dir, `${name}.md`), value.endsWith('\n') ? value : `${value}\n`)
    await this.rebuildIndex()
  }

  async list(): Promise<MemoryEntry[]> {
    return (await this.files()).map((f) => ({ key: f.name, value: f.text, createdAt: new Date(f.updatedAt) }))
  }

  async delete(key: string): Promise<void> {
    await rm(join(this.dir, `${memoryName(key)}.md`), { force: true })
    await this.rebuildIndex()
  }

  async clear(): Promise<void> {
    for (const f of await this.files()) await rm(join(this.dir, `${f.name}.md`), { force: true })
    await writeFile(join(this.dir, MEMORY_INDEX_FILE), '')
  }
}

function summaryLine(text: string): string {
  const line = text.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? ''
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

function firstWords(text: string): string {
  return summaryLine(text).split(/\s+/).slice(0, 6).join('-')
}

function hash(text: string): string {
  let h = 0
  for (const ch of text) h = (Math.imul(h, 31) + (ch.codePointAt(0) ?? 0)) >>> 0
  return h.toString(36)
}
