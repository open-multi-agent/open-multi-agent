import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { SqliteSessionStore } from '../src/session/sqlite-store.js'
import { runSessionStoreContractSuite } from './helpers/session-store-contract.js'

let dir: string
let files = 0

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma-session-store-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

const currentFile = (): string => join(dir, `${files}.db`)

runSessionStoreContractSuite('MemorySessionStore', async () => new MemorySessionStore())

runSessionStoreContractSuite(
  'SqliteSessionStore',
  () => {
    files++
    return SqliteSessionStore.open(currentFile())
  },
  {
    reopen: async (store) => {
      await store.close()
      return SqliteSessionStore.open(currentFile())
    },
  },
)
