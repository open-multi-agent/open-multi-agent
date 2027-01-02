/**
 * @fileoverview {@link SessionStore} in one SQLite file, through the SQLite that
 * comes with Node.
 *
 * Whoever opens the file has it to themselves until they close it or die. Do
 * not read or copy it with `node:fs` from the same process while it is open: on
 * POSIX systems that silently gives the lock away.
 */

import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import {
  INITIAL_STATE,
  decodeAsk,
  decodeEntry,
  decodeReceipt,
  decodeRecord,
  decodeSession,
  encodeChange,
  encodePage,
  encodeText,
  refuse,
  type EncodedAct,
  type EncodedAnswer,
  type EncodedAsk,
  type EncodedChange,
  type EncodedLine,
  type EncodedQueued,
  type EncodedRecord,
  type EncodedStep,
} from './encoding.js'
import { FORMATS, OPEN_ASK, isInUse, openDatabase, toStoreError } from './sqlite-format.js'
import {
  type CommitOptions,
  type CommitResult,
  type EntryPage,
  type Receipt,
  type SessionChange,
  type SessionRecord,
  type SessionStore,
  type StoredAsk,
  type StoredAskPage,
  type StoredSession,
} from './store.js'

/** How long to step back, at most, before each new attempt to open a file that is in use. */
const STEP_BACK_MS = [20, 40, 80, 160, 320]

const RECORD = `
  SELECT s.id, s.name, p.name AS parent, s.created_at,
         s.stopped, s.closed_cleanly, s.crashes, s.error, s.spent, s.budget, s.work,
         s.called_off
  FROM session s LEFT JOIN session p ON p.id = s.parent`
/** The ids of a whole family: up to the first of them, and from there down. */
const FAMILY = `
  WITH RECURSIVE above (id, parent) AS (
    SELECT id, parent FROM session WHERE name = ?
    UNION ALL SELECT s.id, s.parent FROM session s JOIN above ON s.id = above.parent
  ), family (id) AS (
    SELECT id FROM above WHERE parent IS NULL
    UNION ALL SELECT s.id FROM session s JOIN family ON s.parent = family.id
  ) SELECT id FROM family`
const LINE = 'id, at, kind, step, key, words, data, detail'
const ASK = `
  SELECT a.number, a.id, s.name AS session, a.at, a.about, a.state, a.result
  FROM ask a JOIN session s ON s.id = a.session`

type SessionRow = EncodedRecord & { readonly id: number }
type AskRow = EncodedAsk & { readonly number: number }
type ReceiptRow = { readonly at: number; readonly result: string | null }

export class SqliteSessionStore implements SessionStore {
  readonly kind = 'sqlite'

  readonly #db: DatabaseSync
  readonly #file: string
  readonly #version: number
  readonly #statements = new Map<string, StatementSync>()
  #closed = false
  /** Why nothing more can be written, once the disk has failed. */
  #failure: unknown

  private constructor(db: DatabaseSync, file: string, version: number) {
    this.#db = db
    this.#file = file
    this.#version = version
  }

  /** `formats` is there for tests, which need formats that do not exist. */
  static async open(file: string, formats = FORMATS): Promise<SqliteSessionStore> {
    const path = resolve(file)
    for (let attempt = 0; ; attempt++) {
      try {
        return new SqliteSessionStore(openDatabase(path, formats), path, formats.length)
      } catch (error) {
        // Two programs that open it at the same moment can each keep the other
        // out, so they step back for different times. And one that was killed
        // has its lock until the system has cleared it away, which takes a while
        // if it was big or the machine is busy. Whoever really has it open is
        // still there after the last attempt, half a second on.
        const most = STEP_BACK_MS[attempt]
        if (most === undefined || !isInUse(error)) throw error
        await sleep(most * (1 + Math.random()) / 2)
      }
    }
  }

  async commit(
    changes: readonly SessionChange[], options: CommitOptions = {},
  ): Promise<CommitResult> {
    this.#assertOpen()
    const now = Date.now()
    const encoded = changes.map((change) => encodeChange(change, now))
    return this.#transaction(options.flush === true, () => {
      for (const { session, claim } of encoded) {
        const earlier = claim === null ? undefined : this.#receipt(session, claim)
        if (earlier) return { applied: false, receipt: decodeReceipt(session, claim!, earlier) }
      }
      const entries: number[] = []
      const queued: number[] = []
      for (const change of encoded) this.#apply(change, now, entries, queued)
      return { applied: true, entries, queued }
    })
  }

  async load(session: string): Promise<StoredSession | undefined> {
    return this.#read(() => {
      const row = this.#session(encodeText(session, 'session'))
      if (!row) return undefined
      const queue = this.#all<EncodedQueued & { id: number }>(
        `SELECT ${LINE}, after FROM queue WHERE session = ? ORDER BY id`, row.id,
      )
      const loop = this.#get<{ state: string }>('SELECT state FROM loop WHERE session = ?', row.id)
      const asks = this.#all<AskRow>(`${ASK} WHERE a.session = ? AND ${OPEN_ASK} ORDER BY a.number`, row.id)
      const acts = this.#all<EncodedAct>('SELECT id, begun, tries, system FROM act WHERE session = ?', row.id)
      const list = this.#get<{ value: string }>('SELECT value FROM list WHERE session = ?', row.id)
      return decodeSession(row, queue, loop?.state ?? null, asks.map((ask) => this.#ask(ask)), acts, (name) =>
        this.#all<{ value: string }>(
          'SELECT value FROM list_item WHERE session = ? AND list = ? ORDER BY position', row.id, name,
        ).map(({ value }) => value), list && {
        list: list.value,
        steps: this.#all<EncodedStep>('SELECT id, value FROM step WHERE session = ? ORDER BY position', row.id),
        talks: this.#all('SELECT step, run, value FROM talk WHERE session = ? ORDER BY step, run, position', row.id),
      })
    })
  }

  async sessions(
    filter: {
      readonly parent?: string; readonly unfinished?: boolean; readonly asking?: boolean; readonly family?: string
    } = {},
  ): Promise<readonly SessionRecord[]> {
    return this.#read(() => {
      const asking = `EXISTS (SELECT 1 FROM ask WHERE session = s.id AND ${OPEN_ASK})`
      const where: string[] = []
      const values: string[] = []
      if (filter.parent !== undefined) {
        where.push('p.name = ?')
        values.push(encodeText(filter.parent, 'parent'))
      }
      if (filter.unfinished) {
        where.push(`(EXISTS (SELECT 1 FROM loop WHERE session = s.id)
          OR EXISTS (SELECT 1 FROM queue WHERE session = s.id AND kind <> 'note')
          OR EXISTS (SELECT 1 FROM list WHERE session = s.id AND unfinished)
          OR EXISTS (SELECT 1 FROM json_each(s.work) WHERE json_extract(value, '$.named'))
          OR ${asking})`)
      }
      if (filter.asking) where.push(asking)
      if (filter.family !== undefined) {
        where.push(`s.id IN (${FAMILY})`)
        values.push(encodeText(filter.family, 'family'))
      }
      return this.#all<SessionRow>(
        `${RECORD} ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY s.id`, ...values,
      ).map(decodeRecord)
    })
  }

  async entries(
    session: string,
    page: { readonly before?: number; readonly limit?: number } = {},
  ): Promise<EntryPage> {
    return this.#read(() => {
      const { before, limit } = encodePage(page)
      // One more than asked for, to know whether there is another page.
      const rows = this.#all<EncodedLine & { id: number }>(
        `SELECT ${LINE} FROM entry
         WHERE session = (SELECT id FROM session WHERE name = ?) AND id < ?
         ORDER BY id DESC LIMIT ?`,
        encodeText(session, 'session'), before, limit + 1,
      )
      const items = rows.slice(0, limit).map(decodeEntry)
      return { items, ...(rows.length > limit ? { earlier: items.at(-1)!.id } : {}) }
    })
  }

  async receipt(session: string, key: string): Promise<Receipt | undefined> {
    return this.#read(() => {
      const name = encodeText(session, 'session')
      const id = encodeText(key, 'key')
      const row = this.#receipt(name, id)
      return row && decodeReceipt(name, id, row)
    })
  }

  async asks(
    page: { readonly all?: boolean; readonly session?: string; readonly before?: number; readonly limit?: number } = {},
  ): Promise<StoredAskPage> {
    return this.#read(() => {
      const { before, limit } = encodePage(page)
      const where = ['a.number < ?']
      const values: SQLInputValue[] = [before]
      if (!page.all) where.push(OPEN_ASK)
      if (page.session !== undefined) {
        where.push('s.name = ?')
        values.push(encodeText(page.session, 'session'))
      }
      const rows = this.#all<AskRow>(
        `${ASK} WHERE ${where.join(' AND ')} ORDER BY a.number DESC LIMIT ?`, ...values, limit + 1,
      )
      const items = rows.slice(0, limit)
      return {
        items: items.map((row) => this.#ask(row)),
        ...(rows.length > limit ? { earlier: items.at(-1)!.number } : {}),
      }
    })
  }

  async ask(id: string): Promise<StoredAsk | undefined> {
    return this.#read(() => {
      const row = this.#get<AskRow>(`${ASK} WHERE a.id = ?`, encodeText(id, 'id'))
      return row && this.#ask(row)
    })
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#statements.clear()
    try {
      this.#db.close()
    } catch (error) {
      throw toStoreError(error, this.#file)
    }
  }

  // -------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------

  #apply(change: EncodedChange, now: number, entries: number[], queued: number[]): void {
    const session = this.#ensure(change, now)
    const line = (row: EncodedLine): SQLInputValue[] =>
      [session, row.at, row.kind, row.step, row.key, row.words, row.data, row.detail]

    for (const id of change.dequeue) {
      if (this.#run('DELETE FROM queue WHERE session = ? AND id = ?', session, id).changes === 0) {
        throw refuse.notQueued(id)
      }
    }
    for (const row of change.enqueue) {
      queued.push(this.#run(
        `INSERT INTO queue (session, at, kind, step, key, words, data, detail, after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...line(row), row.after,
      ).id)
    }
    this.#settle(session, change, now)
    for (const row of change.entries) {
      entries.push(this.#run(
        `INSERT INTO entry (session, at, kind, step, key, words, data, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ...line(row),
      ).id)
    }

    if (change.loop === null) {
      this.#run('DELETE FROM loop WHERE session = ?', session)
      this.#run("DELETE FROM list_item WHERE session = ? AND list <> 'context'", session)
    } else if (change.loop !== undefined) {
      this.#run(
        `INSERT INTO loop (session, state) VALUES (?, ?)
         ON CONFLICT (session) DO UPDATE SET state = excluded.state`,
        session, change.loop,
      )
    }
    for (const { list, from, items } of change.lists) {
      const { length } = this.#get<{ length: number }>(
        'SELECT coalesce(max(position) + 1, 0) AS length FROM list_item WHERE session = ? AND list = ?',
        session, list,
      )!
      if (from > length) throw refuse.gap(list, from, length)
      if (from < length) {
        this.#run('DELETE FROM list_item WHERE session = ? AND list = ? AND position >= ?', session, list, from)
      }
      items.forEach((value, i) => this.#run(
        'INSERT INTO list_item (session, list, position, value) VALUES (?, ?, ?, ?)',
        session, list, from + i, value,
      ))
    }
    this.#applyAsks(session, change)
    this.#applyList(session, change)
  }

  #applyList(session: number, { newList, list, steps, talks }: EncodedChange): void {
    if (newList !== undefined) {
      for (const table of ['list', 'step', 'talk']) this.#run(`DELETE FROM ${table} WHERE session = ?`, session)
    }
    if (newList) {
      this.#run('INSERT INTO list (session, unfinished, value) VALUES (?, ?, ?)', session, newList.unfinished, newList.value)
      newList.steps.forEach(({ id, value }, position) => this.#run(
        'INSERT INTO step (session, id, position, value) VALUES (?, ?, ?, ?)', session, id, position, value,
      ))
    }
    if (list) {
      const { changes } = this.#run('UPDATE list SET unfinished = ?, value = ? WHERE session = ?', list.unfinished, list.value, session)
      if (changes === 0) throw refuse.noList()
    }
    for (const { id, value } of steps) {
      const { changes } = this.#run('UPDATE step SET value = ? WHERE session = ? AND id = ?', value, session, id)
      if (changes === 0) throw refuse.unknownStep(id)
    }
    for (const { step, run, from, items } of talks) {
      const { length } = this.#get<{ length: number }>(
        'SELECT coalesce(max(position) + 1, 0) AS length FROM talk WHERE session = ? AND step = ? AND run = ?', session, step, run,
      )!
      if (from > length) throw refuse.gap('talks', from, length)
      if (from < length) {
        this.#run('DELETE FROM talk WHERE session = ? AND step = ? AND run = ? AND position >= ?', session, step, run, from)
      }
      items.forEach((value, i) => this.#run(
        'INSERT INTO talk (session, step, run, position, value) VALUES (?, ?, ?, ?, ?)', session, step, run, from + i, value,
      ))
    }
  }

  #applyAsks(session: number, { newAsks, asks, acts, over }: EncodedChange): void {
    for (const { id, at, about } of newAsks) {
      const { changes } = this.#run(
        `INSERT INTO ask (id, session, at, about, state) VALUES (?, ?, ?, ?, 'waiting') ON CONFLICT DO NOTHING`,
        id, session, at, about,
      )
      if (changes === 0) throw refuse.askedTwice(id)
    }
    for (const { id, state, answer, result } of asks) {
      const { changes } = this.#run(
        `UPDATE ask SET state = ?, result = coalesce(?, result) WHERE id = ? AND session = ? AND ${OPEN_ASK}`,
        state, result, id, session,
      )
      if (changes === 0) throw refuse.notOpen(id)
      if (answer) {
        this.#run(
          'INSERT INTO ask_answer (ask, at, kind, who, note) SELECT number, ?, ?, ?, ? FROM ask WHERE id = ?',
          answer.at, answer.kind, answer.who, answer.note, id,
        )
      }
    }
    for (const { id, begun, tries, system } of acts) {
      this.#run(
        `INSERT INTO act (session, id, begun, tries, system) VALUES (?, ?, ?, ?, ?) ON CONFLICT (session, id)
         DO UPDATE SET begun = excluded.begun, tries = excluded.tries, system = excluded.system`,
        session, id, begun, tries, system,
      )
    }
    for (const id of over) {
      if (this.#run('DELETE FROM act WHERE session = ? AND id = ?', session, id).changes === 0) throw refuse.unknownAct(id)
    }
  }

  /** The row of the session, made if need be, with the change of its state written. */
  #ensure(change: EncodedChange, now: number): number {
    const { session: name, parent } = change
    const row = this.#session(name)
    if (row) {
      if (parent !== null && parent !== row.parent) throw refuse.otherParent(name)
      const state = { ...row, ...change.state }
      this.#run(
        `UPDATE session SET stopped = ?, closed_cleanly = ?, crashes = ?, error = ?, spent = ?, budget = ?, work = ?, called_off = ?
         WHERE id = ?`,
        state.stopped, state.closed_cleanly, state.crashes, state.error, state.spent, state.budget, state.work,
        state.called_off, row.id,
      )
      return row.id
    }
    const above = parent === null ? null : this.#session(parent)
    if (above === undefined) throw refuse.unknownParent(parent!)
    const state = { ...INITIAL_STATE, ...change.state }
    return this.#run(
      `INSERT INTO session (name, parent, created_at, stopped, closed_cleanly, crashes, error, spent, budget, work, called_off)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      name, above && above.id, now,
      state.stopped, state.closed_cleanly, state.crashes, state.error, state.spent, state.budget, state.work, state.called_off,
    ).id
  }

  #settle(session: number, { claim, release, results }: EncodedChange, now: number): void {
    for (const key of release) {
      if (this.#run('DELETE FROM receipt WHERE session = ? AND key = ?', session, key).changes === 0) {
        throw refuse.unknownClaim(key)
      }
    }
    if (claim !== null) {
      const { changes } = this.#run(
        'INSERT INTO receipt (session, key, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', session, claim, now,
      )
      if (changes === 0) throw refuse.claimedTwice(claim)
    }
    for (const { key, result } of results) {
      const { changes } = this.#run(
        'UPDATE receipt SET result = ? WHERE session = ? AND key = ?', result, session, key,
      )
      if (changes === 0) throw refuse.unknownClaim(key)
    }
  }

  /**
   * In WAL mode with `synchronous = NORMAL` a commit is handed to the system,
   * which still has it when the process dies. With `FULL` the log is synced as
   * well, and since there is one log, so is every commit before this one.
   */
  #transaction<T>(flush: boolean, work: () => T): T {
    if (this.#failure !== undefined) throw this.#failure
    try {
      this.#db.exec(`PRAGMA synchronous = ${flush ? 'FULL' : 'NORMAL'}`)
      this.#db.exec('BEGIN IMMEDIATE')
      // A commit that writes nothing does not sync either, so write something.
      if (flush) this.#db.exec(`PRAGMA user_version = ${this.#version}`)
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (cause) {
      try {
        this.#db.exec('ROLLBACK')
      } catch {
        // SQLite has done so itself, as it does when the disk is full.
      }
      const error = toStoreError(cause, this.#file)
      // After a failed sync the system may have dropped what it could not write,
      // and a later one would succeed all the same. Only opening it again tells.
      if ((error as { code?: unknown }).code === 'SESSION_STORE_IO') this.#failure = error
      throw error
    }
  }

  // -------------------------------------------------------------------------
  // Statements
  // -------------------------------------------------------------------------

  #session(name: string): SessionRow | undefined {
    return this.#get<SessionRow>(`${RECORD} WHERE s.name = ?`, name)
  }

  #ask(row: AskRow): StoredAsk {
    return decodeAsk(row, this.#all<EncodedAnswer>('SELECT at, kind, who, note FROM ask_answer WHERE ask = ? ORDER BY id', row.number))
  }

  #receipt(session: string, key: string): ReceiptRow | undefined {
    return this.#get<ReceiptRow>(
      'SELECT at, result FROM receipt WHERE session = (SELECT id FROM session WHERE name = ?) AND key = ?',
      session, key,
    )
  }

  #statement(sql: string): StatementSync {
    let statement = this.#statements.get(sql)
    if (!statement) this.#statements.set(sql, statement = this.#db.prepare(sql))
    return statement
  }

  #run(sql: string, ...values: SQLInputValue[]): { changes: number; id: number } {
    const { changes, lastInsertRowid } = this.#statement(sql).run(...values)
    return { changes: Number(changes), id: Number(lastInsertRowid) }
  }

  #get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.#statement(sql).get(...values) as T | undefined
  }

  #all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.#statement(sql).all(...values) as T[]
  }

  #read<T>(work: () => T): T {
    this.#assertOpen()
    try {
      return work()
    } catch (error) {
      throw toStoreError(error, this.#file)
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw refuse.closed()
  }
}
