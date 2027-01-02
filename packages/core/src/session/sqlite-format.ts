/**
 * @fileoverview The file of a {@link SqliteSessionStore}: recognising it,
 * locking it, and bringing an old one up to date.
 */

import {
  accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readSync, statSync,
} from 'node:fs'
import { dirname, toNamespacedPath } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { SessionStoreError, type SessionStoreErrorCode } from './store.js'

type Sqlite = typeof import('node:sqlite')

/** `OMAs`, in the field SQLite reserves for telling one program's files from another's. */
export const APPLICATION_ID = 0x4f4d4173

/** For a query to use the index of open asks, it has to say so in the same words. */
export const OPEN_ASK = "state IN ('waiting', 'doing', 'unsure')"

/**
 * Step `n` turns format `n` into format `n + 1`; the first one starts from an
 * empty file. A format that has been released is never edited: what comes next
 * is another step, and it only adds. `tests/fixtures/` has a file of each that every
 * later version has to read.
 */
export const FORMATS: readonly ((db: DatabaseSync) => void)[] = [
  (db) => db.exec(`
    CREATE TABLE session (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      parent INTEGER REFERENCES session(id),
      created_at INTEGER NOT NULL,
      stopped INTEGER NOT NULL,
      closed_cleanly INTEGER NOT NULL,
      crashes INTEGER NOT NULL,
      error TEXT,
      spent TEXT NOT NULL,
      budget REAL,
      work TEXT,
      called_off TEXT
    ) STRICT;
    CREATE INDEX session_parent ON session(parent);

    CREATE TABLE entry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session INTEGER NOT NULL REFERENCES session(id),
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      step TEXT,
      key TEXT,
      words TEXT,
      data TEXT,
      detail TEXT
    ) STRICT;
    CREATE INDEX entry_session ON entry(session);
    CREATE TRIGGER entry_is_never_changed BEFORE UPDATE ON entry
      BEGIN SELECT RAISE(ABORT, 'history is only ever added to'); END;
    CREATE TRIGGER entry_is_never_removed BEFORE DELETE ON entry
      BEGIN SELECT RAISE(ABORT, 'history is only ever added to'); END;

    CREATE TABLE queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session INTEGER NOT NULL REFERENCES session(id),
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      step TEXT,
      key TEXT,
      words TEXT,
      data TEXT,
      detail TEXT,
      after INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX queue_session ON queue(session);

    CREATE TABLE receipt (
      session INTEGER NOT NULL REFERENCES session(id),
      key TEXT NOT NULL,
      at INTEGER NOT NULL,
      result TEXT,
      PRIMARY KEY (session, key)
    ) STRICT;

    CREATE TABLE loop (
      session INTEGER PRIMARY KEY REFERENCES session(id),
      state TEXT NOT NULL
    ) STRICT;

    CREATE TABLE list_item (
      session INTEGER NOT NULL REFERENCES session(id),
      list TEXT NOT NULL,
      position INTEGER NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (session, list, position)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE ask (
      number INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session INTEGER NOT NULL REFERENCES session(id),
      at INTEGER NOT NULL,
      about TEXT NOT NULL,
      state TEXT NOT NULL,
      result TEXT
    ) STRICT;
    CREATE INDEX ask_session ON ask(session);
    CREATE INDEX ask_open ON ask(session) WHERE ${OPEN_ASK};
    CREATE TRIGGER ask_stays_what_it_is BEFORE UPDATE OF number, id, session, at, about ON ask
      BEGIN SELECT RAISE(ABORT, 'what somebody was asked never changes'); END;
    CREATE TRIGGER ask_is_never_removed BEFORE DELETE ON ask
      BEGIN SELECT RAISE(ABORT, 'what somebody was asked stays on record'); END;

    CREATE TABLE ask_answer (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ask INTEGER NOT NULL REFERENCES ask(number),
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      who TEXT,
      note TEXT
    ) STRICT;
    CREATE INDEX ask_answer_ask ON ask_answer(ask);
    CREATE TRIGGER ask_answer_is_never_changed BEFORE UPDATE ON ask_answer
      BEGIN SELECT RAISE(ABORT, 'answers are only ever added to'); END;
    CREATE TRIGGER ask_answer_is_never_removed BEFORE DELETE ON ask_answer
      BEGIN SELECT RAISE(ABORT, 'answers are only ever added to'); END;

    CREATE TABLE act (
      session INTEGER NOT NULL REFERENCES session(id),
      id TEXT NOT NULL,
      begun INTEGER NOT NULL,
      tries INTEGER NOT NULL,
      system TEXT NOT NULL,
      PRIMARY KEY (session, id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE list (
      session INTEGER PRIMARY KEY REFERENCES session(id),
      unfinished INTEGER NOT NULL,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE step (
      session INTEGER NOT NULL REFERENCES session(id),
      id TEXT NOT NULL,
      position INTEGER NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (session, id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE talk (
      session INTEGER NOT NULL REFERENCES session(id),
      step TEXT NOT NULL,
      run INTEGER NOT NULL,
      position INTEGER NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (session, step, run, position)
    ) STRICT, WITHOUT ROWID;
  `),
]

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

/**
 * Open `file`, creating or upgrading it, and hold it until the connection is
 * closed. A file that is not ours, or newer than `formats`, is left untouched.
 */
export function openDatabase(
  file: string, formats: readonly ((db: DatabaseSync) => void)[],
): DatabaseSync {
  const sqlite = loadSqlite()
  let db: DatabaseSync | undefined
  try {
    if (!create(file)) assertOurs(readHeader(sqlite, file), file, formats.length)
    // Windows opens a long path only when it is written like this, which Node's
    // own functions see to themselves. Elsewhere it changes nothing.
    db = new sqlite.DatabaseSync(toNamespacedPath(file))
    // EXTRA and the two fullfsync settings hold for creating and upgrading. A
    // commit chooses its own `synchronous` later. On macOS a plain fsync stops
    // at the cache of the drive; elsewhere the fullfsync settings do nothing.
    db.exec(`
      PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA synchronous = EXTRA;
      PRAGMA fullfsync = ON;
      PRAGMA checkpoint_fullfsync = ON;
    `)
    const version = lock(db, file, formats.length)
    if (version < formats.length) upgrade(db, version, formats)
    // Our lock covers the whole file, so this needs no shared memory beside it.
    db.exec('PRAGMA journal_mode = WAL')
    return db
  } catch (error) {
    db?.close()
    throw toStoreError(error, file)
  }
}

/** Only loading it here keeps it, and its warning on Node 22, from everybody else. */
function loadSqlite(): Sqlite {
  const sqlite = process.getBuiltinModule?.('node:sqlite')
  if (sqlite) return sqlite
  throw new SessionStoreError(
    'SESSION_STORE_UNSUPPORTED',
    `Keeping sessions in a file needs Node.js 22.13 or later, and this is ${process.version}. `
      + 'Update Node.js, or leave the file out to keep sessions in memory.',
  )
}

/** Make an empty file that only its owner can read. False when there is one with something in it. */
function create(file: string): boolean {
  // Windows refuses to make the root of a drive, `recursive` or not.
  if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true })
  try {
    closeSync(openSync(file, 'wx', 0o600))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const found = statSync(file)
  if (!found.isFile()) {
    throw new SessionStoreError('SESSION_STORE_NO_ACCESS', `"${file}" is not a file.`)
  }
  // SQLite would open a read-only file all the same, and then fail to lock it.
  accessSync(file, constants.R_OK | constants.W_OK)
  return found.size === 0
}

interface Header {
  readonly application: number
  readonly version: number
}

function pragmas(db: DatabaseSync): Header {
  const read = (name: string): number => Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0])
  return { application: read('application_id'), version: read('user_version') }
}

/**
 * What the file says it is, without leaving a mark on it: no lock, no recovery,
 * no files beside it.
 *
 * On POSIX it must be SQLite that looks. Locks there belong to the process and
 * go as soon as it closes any descriptor of the file, so reading the first bytes
 * with `node:fs` would unlock a store this process has open. SQLite knows, and
 * waits. On Windows a lock belongs to the handle that took it, and anybody can look.
 */
function readHeader(sqlite: Sqlite, file: string): Header {
  if (process.platform === 'win32') return readBytes(file)
  // `defensive` is on by default in later versions of Node, and would overrule
  // the pragma below. Earlier ones do not know the option.
  const options = { readOnly: true, defensive: false }
  let db: DatabaseSync
  try {
    db = new sqlite.DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, options)
  } catch {
    // Node before 22.15 takes the URL for a file name. So the bytes are read
    // after all, but only when there is no lock to lose.
    assertUnlocked(sqlite, file)
    return readBytes(file)
  }
  try {
    // When a kill or a full disk cuts short the moving of the log into the file,
    // the header can already count pages that are only in the log. Opening the
    // file puts that right, but without this SQLite calls it damaged here.
    db.exec('PRAGMA writable_schema = ON')
    return pragmas(db)
  } finally {
    db.close()
  }
}

/**
 * Fails when anybody has a lock on the file, this process included, and leaves no
 * mark either way. In this locking mode a connection that may only read gives up
 * on a file with a log before it touches the log, and any such failure will do:
 * all that matters is whether it was a lock.
 */
function assertUnlocked(sqlite: Sqlite, file: string): void {
  const db = new sqlite.DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE')
    pragmas(db)
  } catch (error) {
    if (isInUse(toStoreError(error, file))) throw error
  } finally {
    db.close()
  }
}

/** https://www.sqlite.org/fileformat.html#the_database_header */
function readBytes(file: string): Header {
  const header = Buffer.alloc(100)
  // Open for writing as well: `accessSync` does not ask Windows who may write, and
  // SQLite would try for more than a second before it takes no for an answer.
  const descriptor = openSync(file, 'r+')
  try {
    readSync(descriptor, header)
  } finally {
    closeSync(descriptor)
  }
  if (header.toString('latin1', 0, 16) !== 'SQLite format 3\0') throw notOurs(file)
  return { application: header.readInt32BE(68), version: header.readInt32BE(60) }
}

function assertOurs({ application, version }: Header, file: string, supported: number): void {
  if (application !== APPLICATION_ID) throw notOurs(file)
  if (version > supported) {
    throw new SessionStoreError(
      'SESSION_STORE_TOO_NEW',
      `"${file}" is in format ${version}, and this version of @open-multi-agent/core reads up to `
        + `format ${supported}. Update the package to open it. The file has not been changed.`,
    )
  }
}

function notOurs(file: string, cause?: unknown): SessionStoreError {
  return new SessionStoreError(
    'SESSION_STORE_NOT_A_STORE',
    `"${file}" is not a session store, or its beginning is damaged. It has not been changed.`,
    { cause },
  )
}

/**
 * Take the lock, which SQLite then keeps because of `locking_mode`, and the
 * system drops when the process dies. Writing something right away finds out now
 * whether the file can be written at all.
 */
function lock(db: DatabaseSync, file: string, supported: number): number {
  db.exec('BEGIN EXCLUSIVE')
  let header = pragmas(db)
  if (header.application === 0 && db.prepare('SELECT 1 FROM sqlite_schema').get() === undefined) {
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
    header = { application: APPLICATION_ID, version: 0 }
  }
  assertOurs(header, file, supported)
  db.exec(`PRAGMA user_version = ${header.version}`)
  db.exec('COMMIT')
  return header.version
}

/**
 * One transaction for each step, so an upgrade that is cut short goes on from
 * the last whole step.
 *
 * Not in WAL mode, where a new version number can sit beside the file for a
 * while. This way the header of the file itself is never behind, and an older
 * program sees that it must keep out without having to open it.
 */
function upgrade(
  db: DatabaseSync, from: number, formats: readonly ((db: DatabaseSync) => void)[],
): void {
  db.exec('PRAGMA journal_mode = DELETE')
  for (let version = from; version < formats.length; version++) {
    db.exec('BEGIN EXCLUSIVE')
    formats[version]!(db)
    db.exec(`PRAGMA user_version = ${version + 1}`)
    db.exec('COMMIT')
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** SQLite result codes, without the extended part. https://www.sqlite.org/rescode.html */
const SQLITE_ERRORS: Readonly<Record<number, readonly [SessionStoreErrorCode, string]>> = {
  5: ['SESSION_STORE_IN_USE', 'is already open in another program, or a second time in this one. Only one can have it open. The file is not damaged'],
  8: ['SESSION_STORE_NO_ACCESS', 'cannot be written'],
  11: ['SESSION_STORE_CORRUPT', 'is damaged'],
  13: ['SESSION_STORE_FULL', 'cannot grow, because the disk is full'],
  14: ['SESSION_STORE_NO_ACCESS', 'cannot be opened or written'],
  18: ['SESSION_STORE_INVALID', 'cannot hold a value this large'],
}

const FILE_ERRORS: Readonly<Record<string, SessionStoreErrorCode>> = {
  ENOSPC: 'SESSION_STORE_FULL',
  // Windows: a program that shares the file with nobody, such as one making a copy.
  EBUSY: 'SESSION_STORE_IN_USE',
}

export const isInUse = (error: unknown): boolean =>
  error instanceof SessionStoreError && error.code === 'SESSION_STORE_IN_USE'

/** Failures of SQLite and the file system as ours. Anything else is a bug and stays what it is. */
export function toStoreError(error: unknown, file: string): unknown {
  if (error instanceof SessionStoreError || !(error instanceof Error)) return error
  const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: number }
  if (code === 'ERR_SQLITE_ERROR') {
    const primary = (errcode ?? 0) & 0xff
    if (primary === 26) return notOurs(file, error)
    const [kind, what] = SQLITE_ERRORS[primary] ?? ['SESSION_STORE_IO', 'could not be read or written']
    return new SessionStoreError(kind, `"${file}" ${what} (${error.message}).`, { cause: error })
  }
  if (code !== undefined && 'syscall' in error) {
    return new SessionStoreError(
      FILE_ERRORS[code] ?? 'SESSION_STORE_NO_ACCESS',
      `"${file}" cannot be opened or created (${error.message}).`,
      { cause: error },
    )
  }
  return error
}
