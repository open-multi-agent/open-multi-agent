import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { DatabaseSync, DatabaseSyncOptions } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { APPLICATION_ID, FORMATS } from '../src/session/sqlite-format.js'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import type { NewEntry, SessionChange } from '../src/session/store.js'
import { AWKWARD } from './helpers/session-store-contract.js'
import { LATER_FORMATS, applied, history, tally } from './helpers/session-store-kit.js'

// Vitest 2 cannot import `node:sqlite`, so it is taken the way the store takes it.
const sqlite = process.getBuiltinModule('node:sqlite')
const NEWER = [...FORMATS, ...LATER_FORMATS]
const windows = process.platform === 'win32'

let dir: string
let file: string
const children = new Set<ChildProcess>()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oma-session-sqlite-'))
  file = join(dir, 'oma.db')
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const child of children) await kill(child)
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// In one process, unlike the `tsx` command: a kill has to hit the one with the lock.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const fixture = fileURLToPath(new URL('./fixtures/session-store-child.ts', import.meta.url))

function run(...args: string[]): ChildProcess {
  const child = spawn(process.execPath, ['--import', tsx, fixture, ...args], { stdio: 'pipe' })
  child.setMaxListeners(0)
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, 'exit')
  child.kill('SIGKILL')
  await exit
}

async function line(child: ChildProcess): Promise<string> {
  const [chunk] = await Promise.race([
    once(child.stdout!, 'data'),
    once(child, 'exit').then(() => { throw new Error('the child is gone') }),
  ]) as [Buffer]
  return chunk.toString().trim()
}

async function finish(child: ChildProcess): Promise<{ out: string; err: string; signal: string | null }> {
  let out = ''
  let err = ''
  child.stdout!.on('data', (chunk) => { out += String(chunk) })
  child.stderr!.on('data', (chunk) => { err += String(chunk) })
  const [code, signal] = await once(child, 'close') as [number | null, string | null]
  // On Windows a program that kills itself ends with 1, as one that fails does, but without a word.
  const killed = windows && code === 1 && !/^Node\.js v/m.test(err)
  return { out: out.trim(), err: err.trim(), signal: killed ? 'SIGKILL' : signal }
}

const note = (words: string): SessionChange => ({ session: 'a', entries: [{ kind: 'note', words }] })

const words = async (store: SqliteSessionStore): Promise<unknown[]> =>
  (await history(store, 'a')).map((entry) => entry.words)

/** Every file there is, by content. Never while this process has one of them open: that drops its lock. */
const contents = (folder = dir): Record<string, string> => Object.fromEntries(
  readdirSync(folder).filter((name) => statSync(join(folder, name)).isFile())
    .map((name) => [name, createHash('sha256').update(readFileSync(join(folder, name))).digest('hex')]),
)

/** The connection of the store that is opened next, and a hook to run before each statement. */
function intercept(before: (db: DatabaseSync, sql: string) => void = () => {}): () => DatabaseSync {
  const { exec } = sqlite.DatabaseSync.prototype
  let connection: DatabaseSync | undefined
  vi.spyOn(sqlite.DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    connection = this
    before(this, sql)
    return exec.call(this, sql)
  })
  return () => connection!
}

/** Before 22.15 Node took a URL for the name of a file, and found no such file. */
function withoutUrls(): void {
  class WithoutUrls extends sqlite.DatabaseSync {
    constructor(path: string, options: DatabaseSyncOptions = {}) {
      if (path.startsWith('file:')) throw new Error('unable to open database file')
      super(path, options)
    }
  }
  vi.spyOn(process, 'getBuiltinModule').mockReturnValue({ ...sqlite, DatabaseSync: WithoutUrls } as never)
}

const pragma = (db: DatabaseSync, name: string): unknown =>
  Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]

/** A database as its program left it when it was killed: new things still in the log beside it. */
function killedForeign(target: string, statements: string): void {
  const source = `${target}.source`
  const db = new sqlite.DatabaseSync(source)
  db.exec(`PRAGMA journal_mode = WAL; ${statements}`)
  copyFileSync(source, target)
  copyFileSync(`${source}-wal`, `${target}-wal`)
  db.close()
  rmSync(source)
}

// ---------------------------------------------------------------------------

describe('one program at a time', () => {
  it('refuses another program, and lets it in as soon as the first is killed', async () => {
    const first = run('hold', file)
    expect(await line(first)).toBe('open')

    const refusal = await SqliteSessionStore.open(file).catch((error: unknown) => error)
    expect(refusal).toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_IN_USE' })
    expect((refusal as Error).message).toContain('open in another program')
    expect((refusal as Error).message).toContain('not damaged')

    // The first one has not noticed anything.
    first.stdin!.write('go on\n')
    expect(await line(first)).toBe('committed')

    await kill(first)
    const second = await SqliteSessionStore.open(file)
    expect(await history(second, 'held')).toHaveLength(1)
    await second.close()
  }, 20_000)

  it('lets the next one in while the last is still being killed', async () => {
    for (let i = 1; i <= 3; i++) {
      const last = run('hold', file)
      expect(await line(last)).toBe('open')
      last.stdin!.write('go on\n')
      expect(await line(last)).toBe('committed')
      last.kill('SIGKILL')
      const next = await SqliteSessionStore.open(file)
      expect(await history(next, 'held')).toHaveLength(i)
      await next.close()
      await kill(last)
    }
  }, 20_000)

  it('waits for one that is about to let go, and not for long when it does not', async () => {
    const first = await SqliteSessionStore.open(file)
    // Longer than it takes a system to clear away a program of several gigabytes.
    setTimeout(() => void first.close(), 300)
    const second = await SqliteSessionStore.open(file)
    const start = performance.now()
    await expect(SqliteSessionStore.open(file)).rejects.toMatchObject({ code: 'SESSION_STORE_IN_USE' })
    expect(performance.now() - start).toBeLessThan(2_000)
    await second.close()
  }, 20_000)

  it.runIf(windows)('waits for a program that shares the file with nobody, as one that copies it may', async () => {
    await (await SqliteSessionStore.open(file)).close()
    const sharingNothing = 0x10000000 // UV_FS_O_EXLOCK, which Node hands on to libuv but has no name for.
    const descriptor = openSync(file, constants.O_RDWR | sharingNothing)
    await expect(SqliteSessionStore.open(file)).rejects.toMatchObject({ code: 'SESSION_STORE_IN_USE' })
    setTimeout(() => closeSync(descriptor), 100)
    await (await SqliteSessionStore.open(file)).close()
  }, 20_000)

  it('refuses a second time in the same program, and keeps the lock through that', async () => {
    const first = await SqliteSessionStore.open(file)
    await first.commit([note('one')])
    await expect(SqliteSessionStore.open(file)).rejects.toMatchObject({ code: 'SESSION_STORE_IN_USE' })
    await expect(SqliteSessionStore.open(file)).rejects.toMatchObject({ code: 'SESSION_STORE_IN_USE' })
    await first.commit([note('two')])

    // Looking at the file must not have given the lock away, as closing any descriptor of it would.
    expect((await finish(run('try', file))).out).toBe('SESSION_STORE_IN_USE')

    await first.close()
    expect((await finish(run('try', file))).out).toBe('opened')
    const again = await SqliteSessionStore.open(file)
    expect(await words(again)).toEqual(['one', 'two'])
    await again.close()
  }, 20_000)

  it('lets one in, and only one, when several open it at the same moment', async () => {
    const racers = Array.from({ length: 4 }, () => run('race'))
    await Promise.all(racers.map(line))
    // Each file twice: when there is none yet, and when it is there and nobody has it.
    for (let round = 0; round < 10; round++) {
      const path = join(dir, `${round}.db`)
      if (round % 2) copyFileSync(join(dir, `${round - 1}.db`), path)
      const answers = Promise.all(racers.map(line))
      for (const racer of racers) racer.stdin!.write(`${path}\n`)
      expect((await answers).sort(), path)
        .toEqual([...Array.from({ length: 3 }, () => 'SESSION_STORE_IN_USE'), 'opened'])
    }
  }, 20_000)
})

describe('killed at any moment', () => {
  // OMA_SESSION_STORE_KILLS=400 npx vitest run tests/session-store-sqlite.test.ts -t 'killed at any moment'
  const kills = Number(process.env['OMA_SESSION_STORE_KILLS'] ?? 16)
  const lanes = 4

  it(`has every commit that returned, and no half of one, after ${kills} kills`, async () => {
    let total = 0
    let reported = 0
    let unreported = 0
    let empty = 0
    await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
      const mine = join(dir, `${lane}.db`)
      const report = join(dir, `${lane}.txt`)
      writeFileSync(report, '')
      let previous = 0
      for (let i = lane; i < kills; i += lanes) {
        const child = run('write', mine, report)
        expect(await line(child)).toBe('starting')
        // From here it opens the file, recovers what the last kill left, and commits.
        // Every other kill waits for a commit, however slow the machine is.
        if (i % (2 * lanes) < lanes) {
          const { size } = statSync(report)
          while (statSync(report).size === size && child.exitCode === null) await sleep(1)
        }
        await sleep(Math.random() * 60)
        expect(child.exitCode).toBeNull()
        await kill(child)

        const lines = readFileSync(report, 'utf8').split('\n')
        expect(lines.pop()).toBe('')
        const store = await SqliteSessionStore.open(mine)
        const { counter, numbers } = await tally(store)
        await store.close()
        // All it reported, under the same numbers, and at most the one it had no time to report.
        for (const told of lines) expect(numbers[Number(told.split(' ')[0]) - 1]).toBe(told)
        const last = Number(lines.at(-1)?.split(' ')[0] ?? 0)
        expect(counter).toBeGreaterThanOrEqual(last)
        const ids = numbers.map((numbered) => Number(numbered.split(' ')[1]))
        expect(ids.every((id, n) => n === 0 || id > ids[n - 1]!)).toBe(true)
        unreported += counter - previous - lines.filter((told) => Number(told.split(' ')[0]) > previous).length
        if (counter === previous) empty++
        previous = counter
        total++
      }
      reported += readFileSync(report, 'utf8').split('\n').length - 1
    }))
    expect(total).toBe(kills)
    expect(reported).toBeGreaterThan(0)
    // One kill can hide the report of one commit, not of two.
    expect(unreported).toBeLessThanOrEqual(kills)
    if (process.env['OMA_SESSION_STORE_KILLS']) {
      console.log(`${kills} kills: ${reported} commits reported, all there; ${unreported} there `
        + `that were killed before they could report; ${empty} kills before the first commit`)
    }
  }, 30_000 + kills * 1_000)
})

describe('killed while the log is being moved into the file', () => {
  /**
   * The file with its first page moved and the rest still to come, which is how
   * that starts: the header counts pages the file does not have yet.
   */
  const interrupted = async (formats: typeof FORMATS): Promise<string> => {
    const store = await SqliteSessionStore.open(file, formats)
    for (let i = 0; i < 20; i++) await store.commit([note(`${i} `.repeat(5_000))])
    const target = join(dir, 'interrupted.db')
    const [before, log] = [readFileSync(file), readFileSync(`${file}-wal`)]
    await store.close()
    const after = readFileSync(file)
    expect(after.length).toBeGreaterThan(before.length)
    writeFileSync(target, Buffer.concat([after.subarray(0, 4096), before.subarray(4096)]))
    writeFileSync(`${target}-wal`, log)
    return target
  }

  it('opens the file with everything in it', async () => {
    const store = await SqliteSessionStore.open(await interrupted(FORMATS))
    expect(await words(store)).toEqual(Array.from({ length: 20 }, (_, i) => `${i} `.repeat(5_000)))
    await store.close()
  })

  it('still sees that a file is newer, and leaves it alone', async () => {
    const target = await interrupted(NEWER)
    const before = contents()
    await expect(SqliteSessionStore.open(target)).rejects.toMatchObject({ code: 'SESSION_STORE_TOO_NEW' })
    expect(contents()).toEqual(before)
  })
})

describe('a commit that has to last', () => {
  it('syncs the log all the way to the disk, and the others do not', async () => {
    const commits: unknown[] = []
    const connection = intercept((db, sql) => {
      if (sql === 'COMMIT') commits.push(pragma(db, 'synchronous'))
    })
    const store = await SqliteSessionStore.open(file)
    // macOS: a sync that stops at the cache of the drive is not one.
    expect(pragma(connection(), 'fullfsync')).toBe(1)
    expect(pragma(connection(), 'checkpoint_fullfsync')).toBe(1)
    expect(pragma(connection(), 'journal_mode')).toBe('wal')

    commits.length = 0
    await store.commit([note('one')])
    await store.commit([note('two')], { flush: true })
    await store.commit([note('three')])
    const [normal, full] = [1, 2]
    expect(commits).toEqual([normal, full, normal])
    await store.close()
  })

  it('writes to the log even when there is nothing to store, so that there is a sync', async () => {
    const store = await SqliteSessionStore.open(file)
    await store.commit([{ ...note('one'), claim: 'm-1' }])
    const size = (): number => statSync(`${file}-wal`).size
    let before = size()
    await store.commit([{ session: 'a', claim: 'm-1' }])
    expect(size()).toBe(before)
    expect((await store.commit([{ session: 'a', claim: 'm-1' }], { flush: true })).applied).toBe(false)
    expect(size()).toBeGreaterThan(before)
    before = size()
    await store.commit([], { flush: true })
    expect(size()).toBeGreaterThan(before)
    await store.close()
  })
})

describe('when it cannot be stored', () => {
  it('says that the disk is full, writes nothing of that commit, and goes on when there is room', async () => {
    const connection = intercept()
    const store = await SqliteSessionStore.open(file)
    const first = applied(await store.commit([{ ...note('kept'), claim: 'm-1' }], { flush: true }))
    const before = await store.load('a')

    connection().exec(`PRAGMA max_page_count = ${String(pragma(connection(), 'page_count'))}`)
    for (const flush of [true, false]) {
      await expect(store.commit([
        { ...note('small'), claim: 'm-2', state: { crashes: 4 } },
        { session: 'b', entries: [{ kind: 'note', words: 'x'.repeat(100_000) }] },
      ], { flush })).rejects.toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_FULL' })
    }
    expect(await store.load('a')).toEqual(before)
    expect(await store.load('b')).toBeUndefined()
    expect(await words(store)).toEqual(['kept'])
    expect(await store.receipt('a', 'm-2')).toBeUndefined()

    connection().exec('PRAGMA max_page_count = 1000000')
    const next = applied(await store.commit([note('after')]))
    expect(next.entries[0]).toBeGreaterThan(first.entries[0]!)
    await store.close()

    const again = await SqliteSessionStore.open(file)
    expect(await words(again)).toEqual(['kept', 'after'])
    await again.close()
  })

  it('writes nothing more after the disk failed, until it is opened again', async () => {
    let fail = false
    const attempts: string[] = []
    intercept((_, sql) => {
      if (fail) attempts.push(sql)
      if (fail && sql === 'COMMIT') {
        throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 1034 })
      }
    })
    const store = await SqliteSessionStore.open(file)
    await store.commit([note('kept')])
    fail = true
    await expect(store.commit([note('lost')], { flush: true })).rejects.toMatchObject({ code: 'SESSION_STORE_IO' })
    fail = false
    attempts.length = 0
    await expect(store.commit([note('refused')])).rejects.toMatchObject({ code: 'SESSION_STORE_IO' })
    expect(attempts).toEqual([])
    expect(await words(store)).toEqual(['kept'])
    await store.close()

    const again = await SqliteSessionStore.open(file)
    await again.commit([note('after')])
    expect(await words(again)).toEqual(['kept', 'after'])
    await again.close()
  })

  // A superuser may write anywhere, and Windows has no such folders.
  const restricted = process.platform !== 'win32' && process.getuid?.() !== 0

  it.runIf(restricted)('says when the file or the folder is read-only', async () => {
    const folder = join(dir, 'folder')
    const inside = join(folder, 'oma.db')
    const store = await SqliteSessionStore.open(inside)
    await store.commit([note('kept')])
    await store.close()
    const before = contents(folder)

    const noAccess = { name: 'SessionStoreError', code: 'SESSION_STORE_NO_ACCESS' }
    chmodSync(inside, 0o400)
    await expect(SqliteSessionStore.open(inside)).rejects.toMatchObject(noAccess)
    chmodSync(inside, 0o600)
    chmodSync(folder, 0o500)
    await expect(SqliteSessionStore.open(inside)).rejects.toMatchObject(noAccess)
    await expect(SqliteSessionStore.open(join(folder, 'new.db'))).rejects.toMatchObject(noAccess)
    chmodSync(folder, 0o700)
    expect(contents(folder)).toEqual(before)

    const again = await SqliteSessionStore.open(inside)
    expect(await words(again)).toEqual(['kept'])
    await again.close()
  })

  it.runIf(windows)('says when Windows does not allow it', async () => {
    const folder = join(dir, 'folder')
    const inside = join(folder, 'oma.db')
    const store = await SqliteSessionStore.open(inside)
    await store.commit([note('kept')])
    await store.close()
    const before = contents(folder)

    const noAccess = { name: 'SessionStoreError', code: 'SESSION_STORE_NO_ACCESS' }
    chmodSync(inside, 0o400)
    await expect(SqliteSessionStore.open(inside)).rejects.toMatchObject(noAccess)
    chmodSync(inside, 0o600)
    const everyone = '*S-1-1-0' // Its name depends on the language.
    for (const [path, rights] of [[inside, 'WD,AD'], [inside, 'RD'], [folder, 'WD,AD']] as const) {
      execFileSync('icacls', [path, '/deny', `${everyone}:(${rights})`])
      await expect(SqliteSessionStore.open(inside), `${path} ${rights}`).rejects.toMatchObject(noAccess)
      if (path === folder) {
        await expect(SqliteSessionStore.open(join(folder, 'new.db'))).rejects.toMatchObject(noAccess)
        await expect(SqliteSessionStore.open(join(folder, 'new', 'oma.db'))).rejects.toMatchObject(noAccess)
      }
      execFileSync('icacls', [path, '/remove:d', everyone])
    }
    expect(contents(folder)).toEqual(before)

    const again = await SqliteSessionStore.open(inside)
    expect(await words(again)).toEqual(['kept'])
    await again.close()
  }, 20_000)

  it('says when there can be no such file', async () => {
    writeFileSync(join(dir, 'plain'), 'x')
    mkdirSync(join(dir, 'folder'))
    for (const path of [join(dir, 'plain', 'oma.db'), join(dir, 'folder')]) {
      await expect(SqliteSessionStore.open(path))
        .rejects.toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_NO_ACCESS' })
    }
  })

  it('says when the file is damaged', async () => {
    const store = await SqliteSessionStore.open(file)
    for (let i = 0; i < 50; i++) await store.commit([note(`${i} `.repeat(500))])
    await store.close()
    const whole = readFileSync(file)
    const use = async (): Promise<void> => {
      const damaged = await SqliteSessionStore.open(file)
      try {
        await damaged.load('a')
        await history(damaged, 'a')
      } finally {
        await damaged.close()
      }
    }
    const corrupt = { name: 'SessionStoreError', code: 'SESSION_STORE_CORRUPT' }

    // Everything but the first page, and then only its end.
    writeFileSync(file, Buffer.concat([whole.subarray(0, 4096), Buffer.alloc(whole.length - 4096, 0x5a)]))
    await expect(use()).rejects.toMatchObject(corrupt)
    writeFileSync(file, whole.subarray(0, whole.length / 2))
    await expect(use()).rejects.toMatchObject(corrupt)
    writeFileSync(file, whole)
    await use()

    const db = new sqlite.DatabaseSync(file)
    db.exec(`INSERT INTO list_item VALUES (1, 'context', 0, '{"role":')`)
    db.close()
    await expect(use()).rejects.toMatchObject(corrupt)
  })
})

describe('wherever the file is', () => {
  const use = async (path: string): Promise<void> => {
    const store = await SqliteSessionStore.open(path)
    await store.commit([note('kept')], { flush: true })
    await expect(SqliteSessionStore.open(path)).rejects.toMatchObject({ code: 'SESSION_STORE_IN_USE' })
    await store.close()
    const again = await SqliteSessionStore.open(path)
    expect(await words(again)).toEqual(['kept'])
    await again.close()
    expect(readdirSync(dirname(path)).filter((name) => name.startsWith(basename(path)))).toEqual([basename(path)])
  }

  it('takes a path longer than Windows does by default', async () => {
    const long = join(dir, 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(60), 'oma.db')
    expect(long.length).toBeGreaterThan(260)
    await use(long)
  }, 20_000)

  // Every Windows shares its drives with its administrators.
  const shared = windows ? `\\\\localhost\\${tmpdir().replace(':', '$')}` : ''

  it.runIf(existsSync(shared))('takes a path on a server', async () => {
    await use(join(shared, basename(dir), 'oma.db'))
  }, 20_000)

  it.runIf(windows)('takes the root of a drive', async (context) => {
    const path = join(parse(dir).root, `${basename(dir)}.db`)
    try {
      writeFileSync(path, '')
    } catch {
      context.skip() // Not everybody may write there.
    }
    try {
      await use(path)
    } finally {
      rmSync(path)
    }
  }, 20_000)
})

describe('files of other versions, and of others', () => {
  const big: NewEntry[] = Array.from({ length: 80 }, (_, i) =>
    ({ kind: 'said', words: `${i} `.repeat(20_000), data: { i }, ...(i % 3 ? {} : { step: 's' }) }))

  const firstFormat = async (): Promise<unknown> => {
    const store = await SqliteSessionStore.open(file)
    await store.commit([
      { session: 'a', claim: 'm-1', entries: big, enqueue: [{ kind: 'said', words: 'x' }], state: { crashes: 2 } },
      ...AWKWARD.map((session) => ({ session, parent: 'a', entries: [{ kind: 'note' as const, words: session }] })),
    ])
    const all = await dump(store)
    await store.close()
    return all
  }
  const dump = async (store: SqliteSessionStore): Promise<unknown> => Promise.all(
    (await store.sessions()).map(async ({ name }) => [await store.load(name), await history(store, name)]))
  const version = (path = file): unknown => {
    const db = new sqlite.DatabaseSync(path, { readOnly: true })
    try {
      return pragma(db, 'user_version')
    } finally {
      db.close()
    }
  }

  it('makes a file that says what it is, and that only its owner can read', async () => {
    const nested = join(dir, 'not there yet', '100% #1 合同 %20', 'oma.db')
    await (await SqliteSessionStore.open(nested)).close()
    const store = await SqliteSessionStore.open(nested)
    await store.commit([note('x')])
    if (process.platform !== 'win32') {
      for (const name of readdirSync(dirname(nested))) {
        expect(statSync(join(dirname(nested), name)).mode & 0o777, name).toBe(0o600)
      }
    }
    await store.close()
    expect(readdirSync(dirname(nested))).toEqual([basename(nested)])
    expect(readFileSync(nested).readUInt32BE(68)).toBe(APPLICATION_ID)
    expect(readFileSync(nested).readUInt32BE(60)).toBe(FORMATS.length)
  })

  it('brings an old file up to date without losing anything, and never goes back', async () => {
    const before = await firstFormat()
    expect(version()).toBe(1)
    const upgraded = await SqliteSessionStore.open(file, NEWER)
    expect(await dump(upgraded)).toEqual(before)
    applied(await upgraded.commit([note('after')]))
    await upgraded.close()
    expect(version()).toBe(3)

    const again = await SqliteSessionStore.open(file, NEWER)
    expect(await words(again)).toHaveLength(big.length + 1)
    await again.close()
  })

  it.each([[2, 1], [3, 2]])('goes on with an upgrade that was killed in step %i', async (step, reached) => {
    const before = await firstFormat()
    expect((await finish(run('upgrade', file, String(step)))).signal).toBe('SIGKILL')
    expect(existsSync(`${file}-journal`)).toBe(true)

    // As far as it got, it is a whole file of that format.
    const partial = await SqliteSessionStore.open(file, NEWER.slice(0, reached))
    expect(await dump(partial)).toEqual(before)
    await partial.close()
    expect(version()).toBe(reached)

    // And once more, this time straight from what the kill left.
    expect((await finish(run('upgrade', file, String(step)))).signal).toBe('SIGKILL')
    const upgraded = await SqliteSessionStore.open(file, NEWER)
    expect(await dump(upgraded)).toEqual(before)
    await upgraded.close()
    expect(version()).toBe(3)
  }, 20_000)

  it('does not touch a file that is newer than itself', async () => {
    // Small, so that nothing has moved from the log into the file yet.
    await (await SqliteSessionStore.open(file)).close()
    const open = await SqliteSessionStore.open(file, NEWER)
    await open.commit([note('only in the log')])
    // As a kill right after the upgrade leaves it, with the log still beside it.
    const killed = join(dir, 'killed.db')
    copyFileSync(file, killed)
    copyFileSync(`${file}-wal`, `${killed}-wal`)
    await open.close()

    const before = contents()
    for (const path of [file, killed]) {
      const error = await SqliteSessionStore.open(path).catch((e: unknown) => e)
      expect(error).toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_TOO_NEW' })
      expect((error as Error).message).toContain('format 3')
      expect((error as Error).message).toContain('format 1')
    }
    expect(contents()).toEqual(before)
    const again = await SqliteSessionStore.open(killed, NEWER)
    expect((await words(again)).at(-1)).toBe('only in the log')
    await again.close()
  })

  it('does not touch a file that is not its own', async () => {
    const others: Record<string, () => void> = {
      'other.db': () => {
        const db = new sqlite.DatabaseSync(join(dir, 'other.db'))
        db.exec('CREATE TABLE session (id INTEGER PRIMARY KEY); PRAGMA user_version = 1')
        db.close()
      },
      'killed.db': () => killedForeign(join(dir, 'killed.db'), 'CREATE TABLE t (x); INSERT INTO t VALUES (1)'),
      'marked.db': () => {
        const db = new sqlite.DatabaseSync(join(dir, 'marked.db'))
        db.exec('PRAGMA application_id = 12345; CREATE TABLE t (x)')
        db.close()
      },
      'text.db': () => writeFileSync(join(dir, 'text.db'), 'Dear diary,\n'.repeat(1_000)),
      'short.db': () => writeFileSync(join(dir, 'short.db'), 'x'),
      'zeros.db': () => writeFileSync(join(dir, 'zeros.db'), Buffer.alloc(8192)),
    }
    for (const make of Object.values(others)) make()
    const before = contents()
    for (const name of Object.keys(others)) {
      await expect(SqliteSessionStore.open(join(dir, name)), name)
        .rejects.toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_NOT_A_STORE' })
    }
    expect(contents()).toEqual(before)
  })

  it('looks at a file just as carefully on a Node before 22.15', async () => {
    withoutUrls()
    const store = await SqliteSessionStore.open(file)
    await store.commit([note('kept')])
    // In use, which must not cost the one that has it its lock.
    await expect(SqliteSessionStore.open(file)).rejects.toMatchObject({ code: 'SESSION_STORE_IN_USE' })
    expect((await finish(run('try', file))).out).toBe('SESSION_STORE_IN_USE')
    await store.close()

    // Newer, and somebody else's with a log that a kill has left.
    await (await SqliteSessionStore.open(file, NEWER)).close()
    expect(readdirSync(dir)).toEqual([basename(file)])
    killedForeign(join(dir, 'killed.db'), 'CREATE TABLE t (x); INSERT INTO t VALUES (1)')
    const before = contents()
    await expect(SqliteSessionStore.open(file)).rejects.toMatchObject({ code: 'SESSION_STORE_TOO_NEW' })
    await expect(SqliteSessionStore.open(join(dir, 'killed.db')))
      .rejects.toMatchObject({ code: 'SESSION_STORE_NOT_A_STORE' })
    expect(contents()).toEqual(before)
    const again = await SqliteSessionStore.open(file, NEWER)
    expect(await words(again)).toEqual(['kept'])
    await again.close()
  }, 20_000)

  it('starts afresh in an empty file', async () => {
    writeFileSync(file, '')
    const store = await SqliteSessionStore.open(file)
    await store.commit([note('x')])
    expect(await words(store)).toEqual(['x'])
    await store.close()
  })

  it('refuses to change or remove history, even from inside', async () => {
    const connection = intercept()
    const store = await SqliteSessionStore.open(file)
    await store.commit([note('x')])
    expect(() => connection().exec("UPDATE entry SET words = '1'")).toThrow('only ever added to')
    expect(() => connection().exec('DELETE FROM entry')).toThrow('only ever added to')
    expect(await words(store)).toEqual(['x'])
    await store.close()
  })

  it('and what somebody was asked, or has answered', async () => {
    const connection = intercept()
    const store = await SqliteSessionStore.open(file)
    await store.commit([{
      session: 'a',
      newAsks: [{ id: '1', tool: 'send', plan: { to: 'lin' }, round: 1, own: false, at: 5 }],
      asks: [{ id: '1', state: 'doing', answer: { kind: 'approved', at: 6, by: { id: 'u-1' } } }],
    }])
    const before = await store.ask('1')
    for (const column of ['number', 'id', 'session', 'at', 'about']) {
      expect(() => connection().exec(`UPDATE ask SET ${column} = ${column}`), column).toThrow('what somebody was asked never changes')
    }
    expect(() => connection().exec('DELETE FROM ask')).toThrow('what somebody was asked stays on record')
    expect(() => connection().exec("UPDATE ask_answer SET who = NULL")).toThrow('answers are only ever added to')
    expect(() => connection().exec('DELETE FROM ask_answer')).toThrow('answers are only ever added to')
    expect(await store.ask('1')).toEqual(before)
    await store.close()
  })
})

describe('only those who name a file need SQLite', () => {
  it('is not loaded for sessions in memory', async () => {
    const [memory, onDisk] = await Promise.all([finish(run('memory')), finish(run('sqlite', file))])
    const items = [{ id: 1, at: expect.any(Number), kind: 'said', words: 'hello' }]
    expect(JSON.parse(memory.out)).toEqual({ items, sqlite: [] })
    // Only what SQLite says: Node 26 also warns about how `tsx` hooks itself in.
    expect(memory.err).not.toMatch(/sqlite|ExperimentalWarning/i)
    // The same question, where the answer is yes.
    expect(JSON.parse(onDisk.out)).toEqual({ items, sqlite: expect.arrayContaining([expect.stringMatching(/sqlite/)]) })
  }, 20_000)

  it('explains itself on a Node without it, where memory still works', async () => {
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined as never)
    const error = await SqliteSessionStore.open(file).catch((e: unknown) => e)
    expect(error).toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_UNSUPPORTED' })
    expect((error as Error).message).toContain('22.13')
    expect((error as Error).message).toContain(process.version)
    expect(readdirSync(dir)).toEqual([])

    const memory = new MemorySessionStore()
    expect((await memory.commit([note('x')])).applied).toBe(true)
  })
})

describe('a long session', () => {
  it('writes as much for a step after 5,000 entries as after 10', async () => {
    const usage = { input_tokens: 1, output_tokens: 1 }
    let n = 0
    let store = await SqliteSessionStore.open(file)
    /** A tool call and its result: one entry, two messages, and where the loop is. */
    const step = async (): Promise<void> => {
      const call = { type: 'tool_use', id: `c-${n}`, name: 'read', input: { path: `file-${n}` } } as const
      const output = `line of file ${n}\n`.repeat(40)
      const messages = [
        { role: 'assistant' as const, content: [call] },
        { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: call.id, content: output }] },
      ]
      await store.commit([{
        session: 'a',
        state: { spent: usage },
        entries: [{ kind: 'tool', words: output, data: { n }, detail: { call } }],
        context: { from: 2 * n, items: messages },
        loop: {
          state: { taskId: 't', assignee: 'a', phase: 'awaiting_model', turns: n, tokenUsage: usage },
          messages: { from: 2 * n, items: messages },
          toolCalls: { from: n, items: [{ toolName: 'read', input: call.input, output, duration: 1 }] },
        },
      }])
      n++
    }
    /** What ten steps add to a log that has just been started, per step. */
    const measure = async (): Promise<number> => {
      await store.close()
      store = await SqliteSessionStore.open(file)
      const before = statSync(`${file}-wal`).size
      for (let i = 0; i < 10; i++) await step()
      return (statSync(`${file}-wal`).size - before) / 10
    }

    await step()
    const early = await measure()
    while (n < 5_000) await step()
    const late = await measure()
    expect((await store.entries('a', { limit: 1 })).items[0]!.data).toEqual({ n: 5_009 })
    await store.close()
    if (process.env['OMA_SESSION_STORE_KILLS']) {
      console.log(`bytes written per step: ${early} after 10 entries, ${late} after 5,000`)
    }
    expect(late).toBeLessThan(early * 2)
  }, 60_000)
})
