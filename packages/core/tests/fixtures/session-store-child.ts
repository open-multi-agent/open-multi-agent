/**
 * The other program in `session-store-sqlite.test.ts`: it opens a store, does
 * one job, and is usually killed while at it.
 *
 *   write <file> <report>   commit without end, noting down each commit that returned
 *   hold <file>             open it, then commit once for every line on stdin
 *   try <file>              open it and say how that went
 *   race                    the same for every file named on stdin, keeping it until the next
 *   upgrade <file> <step>   die in the middle of upgrading to that format
 *   memory | sqlite         use one kind of store and say whether SQLite was loaded
 */

import { openSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { MemorySessionStore } from '../../src/session/memory-store.js'
import { FORMATS } from '../../src/session/sqlite-format.js'
import { SqliteSessionStore } from '../../src/session/sqlite-store.js'
import type { SessionStore } from '../../src/session/store.js'
import { LATER_FORMATS, tally } from '../helpers/session-store-kit.js'

const [job, file = '', argument = ''] = process.argv.slice(2)

// Straight to the descriptor: what was said before a kill has been said.
const say = (line: string, to = 1): void => void writeSync(to, `${line}\n`)

async function write(): Promise<void> {
  const report = openSync(argument, 'a')
  say('starting')
  const store = await SqliteSessionStore.open(file)
  for (let n = (await tally(store)).counter + 1; ; n++) {
    const words = n % 40 ? `word ${n}` : `long ${n} `.repeat(6_000)
    const message = { role: 'user', content: [{ type: 'text', text: words }] } as const
    const usage = { input_tokens: n, output_tokens: 0 }
    const result = await store.commit([
      {
        session: 'main',
        claim: `id-${n}`,
        state: { spent: usage },
        entries: [{ kind: 'said', words, data: { n } }],
        context: { from: n - 1, items: [{ ...message, content: [...message.content] }] },
        loop: { state: { taskId: 't', assignee: 'a', phase: 'awaiting_model', turns: n, tokenUsage: usage } },
      },
      { session: 'job', parent: 'main', entries: [{ kind: 'answer', data: { n } }] },
    ], { flush: n % 5 === 0 })
    if (!result.applied) throw new Error(`commit ${n} was refused`)
    say(`${n} ${result.entries.join(' ')}`, report)
  }
}

async function hold(): Promise<void> {
  const store = await SqliteSessionStore.open(file)
  say('open')
  for await (const _ of process.stdin) {
    await store.commit([{ session: 'held', entries: [{ kind: 'note' }] }])
    say('committed')
  }
}

async function attempt(): Promise<void> {
  try {
    await (await SqliteSessionStore.open(file)).close()
    say('opened')
  } catch (error) {
    say((error as { code: string }).code)
  }
}

async function race(): Promise<void> {
  let store: SqliteSessionStore | undefined
  say('ready')
  for await (const path of createInterface({ input: process.stdin })) {
    await store?.close()
    store = undefined
    try {
      store = await SqliteSessionStore.open(path)
      say('opened')
    } catch (error) {
      say((error as { code: string }).code)
    }
  }
}

async function upgrade(): Promise<void> {
  const formats = [...FORMATS, ...LATER_FORMATS].map((step, i) => (db: Parameters<typeof step>[0]) => {
    step(db)
    if (i + 1 === Number(argument)) process.kill(process.pid, 'SIGKILL')
  })
  await SqliteSessionStore.open(file, formats)
}

async function use(store: SessionStore): Promise<void> {
  await store.commit([{ session: 'a', entries: [{ kind: 'said', words: 'hello' }] }], { flush: true })
  const { items } = await store.entries('a')
  await store.close()
  // Every built-in module that was loaded, Node's own list.
  const { moduleLoadList } = process as unknown as { moduleLoadList: string[] }
  say(JSON.stringify({ items, sqlite: moduleLoadList.filter((name) => /sqlite/i.test(name)) }))
}

const jobs: Record<string, () => Promise<void>> = {
  write,
  hold,
  try: attempt,
  race,
  upgrade,
  memory: () => use(new MemorySessionStore()),
  sqlite: async () => use(await SqliteSessionStore.open(file)),
}
await jobs[job!]!()
