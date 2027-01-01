/**
 * Shared recursive directory walk for built-in file tools.
 *
 * Used by {@link grepTool} and {@link globTool} so glob filtering and skip
 * rules stay consistent.
 */

import { lstat, readdir } from 'fs/promises'
import { join, relative, sep } from 'path'
import type { ToolResult } from '../../types.js'

/** Directories that are almost never useful to traverse for code search. */
export const SKIP_DIRS = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.next',
  'dist',
  'build',
])

export interface CollectFilesOptions {
  /** When set, stop collecting once this many paths are gathered. */
  readonly maxFiles?: number
  /**
   * Directory that a glob containing `/` is matched relative to, like the
   * working directory ripgrep resolves `--glob` against. Defaults to `dir`.
   */
  readonly globBase?: string
}

/**
 * Recursively walk `dir` and return file paths, honouring {@link SKIP_DIRS}
 * and an optional filename glob pattern. Returns nothing when `signal` aborted
 * before everything had been looked at.
 */
export async function collectFiles(
  dir: string,
  glob: string | undefined,
  signal: AbortSignal | undefined,
  options?: CollectFilesOptions,
): Promise<string[] | undefined> {
  const results: string[] = []
  const finished = await walk(dir, glob, options?.globBase ?? dir, results, signal, options?.maxFiles)
  return finished ? results : undefined
}

/**
 * What a search returns when it was aborted before it had finished. Not what it
 * had found by then: nothing would tell that from a full result.
 */
export function interruptedSearch(): ToolResult {
  return {
    data: 'The search was interrupted before it had looked at every file, so it has no result.',
    isError: true,
  }
}

/** Returns false when it was aborted with something left to look at. */
async function walk(
  dir: string,
  glob: string | undefined,
  globBase: string,
  results: string[],
  signal: AbortSignal | undefined,
  maxFiles: number | undefined,
): Promise<boolean> {
  if (maxFiles !== undefined && results.length >= maxFiles) return true
  if (signal?.aborted === true) return false

  let entryNames: string[]
  try {
    entryNames = await readdir(dir, { encoding: 'utf8' })
  } catch {
    return true
  }

  for (const entryName of entryNames) {
    if (maxFiles !== undefined && results.length >= maxFiles) return true
    if (signal !== undefined && signal.aborted) return false

    const fullPath = join(dir, entryName)

    let entryInfo: Awaited<ReturnType<typeof lstat>>
    try {
      entryInfo = await lstat(fullPath)
    } catch {
      continue
    }

    if (entryInfo.isSymbolicLink()) {
      continue
    } else if (entryInfo.isDirectory()) {
      if (!SKIP_DIRS.has(entryName)) {
        if (!await walk(fullPath, glob, globBase, results, signal, maxFiles)) return false
      }
    } else if (entryInfo.isFile()) {
      if (glob === undefined || matchesGlob(relative(globBase, fullPath), glob)) {
        results.push(fullPath)
      }
    }
  }
  return true
}
/**
 * Match a file path against a glob the way ripgrep's `--glob` does for the
 * common forms: a glob without `/` matches the file name at any depth, and a
 * glob with `/` matches the whole path relative to the walk's base directory.
 * `*` and `?` stay within one path segment, `**` spans directories, and
 * `{a,b}` matches either alternative. Matching ignores case.
 */
export function matchesGlob(path: string, glob: string): boolean {
  const segments = path.split(sep).join('/')
  const anchored = glob.includes('/')
  const pattern = glob.startsWith('/') ? glob.slice(1) : glob
  const subject = anchored ? segments : segments.slice(segments.lastIndexOf('/') + 1)
  return new RegExp(`^${globToRegExpSource(pattern)}$`, 'i').test(subject)
}

function globToRegExpSource(glob: string): string {
  // Only treat braces as alternation when every `{` has a matching `}`;
  // otherwise they are literal characters, as before.
  let balance = 0
  for (const ch of glob) {
    if (ch === '{') balance++
    else if (ch === '}' && --balance < 0) break
  }
  const alternation = balance === 0

  let source = ''
  let braceDepth = 0
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          i++
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else if (alternation && ch === '{') {
      braceDepth++
      source += '(?:'
    } else if (alternation && ch === '}') {
      braceDepth--
      source += ')'
    } else if (alternation && ch === ',' && braceDepth > 0) {
      source += '|'
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return source
}
