/**
 * What the session store tests share with the child process they start, which
 * is why nothing here may import Vitest.
 */

import type { DatabaseSync } from 'node:sqlite'
import type { CommitResult, SessionStore, StoredEntry } from '../../src/session/store.js'

/** The new numbers of a commit that has to have been applied. */
export function applied(result: CommitResult): { entries: readonly number[]; queued: readonly number[] } {
  if (!result.applied) throw new Error(`not applied: ${JSON.stringify(result.receipt)}`)
  return result
}

/** The whole history, oldest first, read page by page. */
export async function history(
  store: SessionStore, session: string, limit = 100,
): Promise<StoredEntry[]> {
  const all: StoredEntry[] = []
  for (let before: number | undefined; ;) {
    const page = await store.entries(session, { limit, ...(before === undefined ? {} : { before }) })
    all.push(...page.items)
    if (page.earlier === undefined) return all.reverse()
    before = page.earlier
  }
}

/** Formats that do not exist, to upgrade to: one that adds to a table, one that adds tables. */
export const LATER_FORMATS: readonly ((db: DatabaseSync) => void)[] = [
  (db) => db.exec(`
    ALTER TABLE entry ADD COLUMN mood TEXT;
    CREATE INDEX entry_step ON entry(session, step) WHERE step IS NOT NULL;
  `),
  // Fills more than SQLite caches, so that part of it is in the file before the commit.
  (db) => db.exec(`
    CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, entry INTEGER NOT NULL, words TEXT) STRICT;
    INSERT INTO usage (entry, words) SELECT id, words FROM entry ORDER BY id;
  `),
]

/**
 * What a store says after the `write` job of `session-store-child.ts`, checked
 * against itself: every commit wrote to seven places, and they all have to have
 * heard of the same commits.
 */
export async function tally(
  store: SessionStore,
): Promise<{ counter: number; numbers: string[] }> {
  const main = await store.load('main')
  if (!main) return { counter: 0, numbers: [] }
  const counter = main.record.spent.input_tokens
  const said = await history(store, 'main', 1_000)
  const answers = await history(store, 'job', 1_000)
  const problems: string[] = []
  const expect = (what: string, found: unknown): void => {
    if (found !== counter) problems.push(`${what}: ${String(found)} instead of ${counter}`)
  }
  expect('history of main', said.length)
  expect('history of job', answers.length)
  expect('context', main.context.length)
  expect('turns of the loop', main.loop?.state.turns)
  said.forEach((entry, i) => {
    const n = i + 1
    const answer = answers[i]
    const shown = main.context[i]?.content[0]
    if ((entry.data as { n: number }).n !== n || (answer?.data as { n: number }).n !== n) {
      problems.push(`entry ${n} is another one`)
    }
    if (shown?.type !== 'text' || shown.text !== entry.words || !shown.text.includes(` ${n}`)) {
      problems.push(`message ${n} is another one`)
    }
  })
  if (!(await store.receipt('main', `id-${counter}`))) problems.push(`id-${counter} is not claimed`)
  if (await store.receipt('main', `id-${counter + 1}`)) problems.push(`id-${counter + 1} is claimed already`)
  if (problems.length > 0) throw new Error(problems.slice(0, 5).join('; '))
  return { counter, numbers: said.map((entry, i) => `${i + 1} ${entry.id} ${answers[i]!.id}`) }
}
