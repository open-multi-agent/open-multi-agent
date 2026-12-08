import { mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCKED_RENAME_RETRY_MS, StateWriter, writeAtomic } from '../src/runs/store.js'
import { readRunState, type RunStateFile } from '../src/index.js'

// Errors the next rename calls throw instead of renaming, in order; empty means rename for real.
const renameErrors = vi.hoisted(() => [] as NodeJS.ErrnoException[])

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: vi.fn(async (from: string, to: string) => {
      const error = renameErrors.shift()
      if (error) throw error
      return actual.rename(from, to)
    }),
  }
})

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: rename`), { code, syscall: 'rename' })
}

function state(startedAt: string): RunStateFile {
  return { schemaVersion: 1, startedAt, paused: false, worklines: {} }
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma-store-'))
  renameErrors.length = 0
  vi.mocked(rename).mockClear()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('writeAtomic', () => {
  it('replaces a file another handle has open once the handle closes, and leaves no temporary file', async () => {
    // On Windows the rename fails with EPERM while the handle is open; elsewhere it succeeds at once.
    const file = join(dir, 'state.json')
    await writeFile(file, 'old\n')
    const handle = await open(file, 'r')
    const write = writeAtomic(file, 'new\n')
    await new Promise((resolve) => setTimeout(resolve, 100))
    await handle.close()
    await write
    expect(await readFile(file, 'utf8')).toBe('new\n')
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it('retries a rename refused with EPERM, EACCES, or EBUSY until it lands', async () => {
    const file = join(dir, 'state.json')
    renameErrors.push(errno('EPERM'), errno('EACCES'), errno('EBUSY'))
    await writeAtomic(file, 'new\n')
    expect(rename).toHaveBeenCalledTimes(4)
    expect(await readFile(file, 'utf8')).toBe('new\n')
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it('fails at once on other errors, and removes its temporary file', async () => {
    const file = join(dir, 'state.json')
    await writeFile(file, 'old\n')
    renameErrors.push(errno('EIO'), errno('EIO'))
    await expect(writeAtomic(file, 'new\n')).rejects.toMatchObject({ code: 'EIO' })
    expect(rename).toHaveBeenCalledTimes(1)
    expect(await readFile(file, 'utf8')).toBe('old\n')
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it('gives up on a file that stays locked, and removes its temporary file', async () => {
    const file = join(dir, 'state.json')
    await writeFile(file, 'old\n')
    for (let i = 0; i < 20; i++) renameErrors.push(errno('EPERM'))
    // Every look at the clock is a full retry window later, so the deadline passes after a refusal or two.
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += LOCKED_RENAME_RETRY_MS))
    try {
      await expect(writeAtomic(file, 'new\n')).rejects.toMatchObject({ code: 'EPERM' })
    } finally {
      clock.mockRestore()
    }
    expect(vi.mocked(rename).mock.calls.length).toBeLessThan(3)
    expect(await readFile(file, 'utf8')).toBe('old\n')
    expect(await readdir(dir)).toEqual(['state.json'])
  })
})

describe('StateWriter', () => {
  it('still writes a save made while a failing write was in flight', async () => {
    let current = state('first')
    const writer = new StateWriter(dir, () => current)
    renameErrors.push(errno('EIO'))
    const first = writer.save()
    current = state('second')
    const second = writer.save()
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    expect(await readRunState(dir)).toMatchObject({ startedAt: 'second' })
  })

  it('rejects when the last write fails, and writes again on the next save', async () => {
    const writer = new StateWriter(dir, () => state('only'))
    renameErrors.push(errno('EIO'))
    await expect(writer.save()).rejects.toMatchObject({ code: 'EIO' })
    expect(await readRunState(dir)).toBeUndefined()
    await writer.save()
    expect(await readRunState(dir)).toMatchObject({ startedAt: 'only' })
  })
})
