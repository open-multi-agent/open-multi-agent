/**
 * "Which files did this run change", answered from the working directory
 * itself. Agents' own edit events miss edits made through shell commands
 * (Codex reports `fileChange` only for `apply_patch`), so the complete list
 * comes from comparing the directory before and after.
 */
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { WorklineFileChange } from './events.js'

/** Directory names never walked: version control and dependency trees. */
export const DEFAULT_IGNORED_DIRS: readonly string[] = ['.git', 'node_modules']

/** Stop walking after this many entries; a workline folder is far smaller. */
const MAX_ENTRIES = 50_000

export interface WorkspaceSnapshot {
  /** Relative path (`/` separators) to a size and modification time fingerprint. */
  files: Map<string, string>
  /** True when the walk stopped at the entry limit, so the comparison is partial. */
  truncated: boolean
}

export interface SnapshotOptions {
  /** Relative paths (`/` separators) to skip, in addition to {@link DEFAULT_IGNORED_DIRS} by name. */
  ignore?: readonly string[]
}

export async function snapshotWorkspace(root: string, options: SnapshotOptions = {}): Promise<WorkspaceSnapshot> {
  const ignore = new Set((options.ignore ?? []).map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '')))
  const files = new Map<string, string>()
  let truncated = false
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.size >= MAX_ENTRIES) {
        truncated = true
        return
      }
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (ignore.has(relPath)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.includes(entry.name)) continue
        await walk(full, relPath)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        try {
          const st = await lstat(full)
          files.set(relPath, `${st.size}:${st.mtimeMs}`)
        } catch {
          // removed while walking
        }
      }
    }
  }
  await walk(root, '')
  return { files, truncated }
}

/** Files added, modified, or deleted between two snapshots, sorted by path. */
export function diffWorkspace(before: WorkspaceSnapshot, after: WorkspaceSnapshot): WorklineFileChange[] {
  const changes: WorklineFileChange[] = []
  for (const [file, fingerprint] of after.files) {
    const old = before.files.get(file)
    if (old === undefined) changes.push({ path: file, kind: 'added' })
    else if (old !== fingerprint) changes.push({ path: file, kind: 'modified' })
  }
  for (const file of before.files.keys()) {
    if (!after.files.has(file)) changes.push({ path: file, kind: 'deleted' })
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** `file` relative to `cwd` with `/` separators; paths outside `cwd` stay absolute. */
export function relativeToCwd(cwd: string, file: string): string {
  const absolute = path.resolve(cwd, file)
  const rel = path.relative(cwd, absolute)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return absolute.replace(/\\/g, '/')
  return rel.replace(/\\/g, '/')
}
