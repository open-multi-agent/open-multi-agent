/**
 * `glob`, and `grep` without ripgrep, when the run is aborted while they search:
 * part of a result reads like all of it, so they return everything or an error.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ToolResult, ToolUseContext } from '../src/types.js'

// No `rg` on this machine.
vi.mock('child_process', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    spawn: () => {
      const child = new EventEmitter()
      setImmediate(() => child.emit('error', new Error('spawn rg ENOENT')))
      return child
    },
  }
})

const { globTool } = await import('../src/tool/built-in/glob.js')
const { grepTool } = await import('../src/tool/built-in/grep.js')

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma-interrupted-'))
  for (const folder of ['a', 'b', 'c']) {
    await mkdir(join(dir, folder))
    for (const name of ['1.txt', '2.txt']) await writeFile(join(dir, folder, name), 'needle\n')
  }
})

afterAll(() => rm(dir, { recursive: true, force: true }))

/** A signal that aborts the `n`-th time the tool looks at it, and how often that was. */
function abortingAt(n: number): { readonly signal: AbortSignal; readonly looks: () => number } {
  const { signal } = new AbortController()
  let looks = 0
  Object.defineProperty(signal, 'aborted', { get: () => ++looks >= n })
  return { signal, looks: () => looks }
}

describe.each([
  ['glob', (context: ToolUseContext) => globTool.execute({}, context), 6],
  ['glob with maxFiles', (context: ToolUseContext) => globTool.execute({ maxFiles: 3 }, context), 3],
  ['grep', (context: ToolUseContext) => grepTool.execute({ pattern: 'needle' }, context), 6],
  ['grep with maxResults', (context: ToolUseContext) => grepTool.execute({ pattern: 'needle', maxResults: 3 }, context), 3],
  ['grep in one file', (context: ToolUseContext) => grepTool.execute({ pattern: 'needle', path: join(dir, 'a', '1.txt') }, context), 1],
] as const)('%s', (_name, search, found) => {
  const run = (abortSignal: AbortSignal): Promise<ToolResult> =>
    search({ agent: { name: 'a', role: 'r', model: 'm' }, cwd: dir, abortSignal })

  it('returns all of it or an error, whenever the run is aborted', async () => {
    const never = abortingAt(Infinity)
    const all = await run(never.signal)
    expect(all.isError).toBe(false)
    expect(all.data.match(/\.txt/g)).toHaveLength(found)
    expect(never.looks()).toBeGreaterThan(0)

    for (let n = 1; n <= never.looks(); n++) {
      expect(await run(abortingAt(n).signal), `aborted at look ${n} of ${never.looks()}`)
        .toEqual({ data: expect.stringContaining('interrupted before it had looked at every file'), isError: true })
    }
    // Too late to matter.
    expect(await run(abortingAt(never.looks() + 1).signal)).toEqual(all)
  })
})
