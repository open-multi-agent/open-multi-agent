import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SPIKE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Evidence lands here (gitignored). */
export const RESULTS_DIR = path.join(SPIKE_ROOT, 'results')
/** Agents work outside the repository so they do not pick up its CLAUDE.md / AGENTS.md. */
export const WORK_ROOT = process.env.OMA_SPIKE_WORKDIR ?? path.join(tmpdir(), 'oma-spike-runs')

export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

export function workDir(...parts: string[]): string {
  const dir = path.join(WORK_ROOT, ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Replace the home directory in evidence so results can be shared. */
export function redactPaths<T>(value: T): T {
  const home = homedir()
  return JSON.parse(JSON.stringify(value).split(home).join('~')) as T
}

export function writeResult(name: string, data: unknown): string {
  mkdirSync(RESULTS_DIR, { recursive: true })
  const file = path.join(RESULTS_DIR, `${name}.json`)
  writeFileSync(file, JSON.stringify(redactPaths(data), null, 2))
  return file
}

export function verdict(pass: boolean | 'partial'): string {
  return pass === true ? 'PASS' : pass === 'partial' ? 'PARTIAL' : 'FAIL'
}
