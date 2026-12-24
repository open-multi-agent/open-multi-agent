import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileStore } from '../src/memory/file-store.js'

describe('FileStore rolls back a mutation whose flush fails', () => {
  let dir: string
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oma-file-store-rollback-'))
    path = join(dir, 'store.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** Makes the next rename over the state file fail, then lets writes succeed again. */
  async function failNextFlush(): Promise<() => Promise<void>> {
    await rename(path, `${path}.saved`)
    await rm(path, { force: true })
    mkdirSync(path)
    return async () => {
      rmSync(path, { recursive: true, force: true })
      await rename(`${path}.saved`, path)
    }
  }

  async function seeded(): Promise<FileStore> {
    const store = new FileStore(path)
    await store.set('a', '1')
    await store.set('b', '2')
    return store
  }

  const keys = async (store: FileStore) => (await store.list()).map((e) => `${e.key}=${e.value}`)

  it('keeps the previous value when a set cannot be written', async () => {
    const store = await seeded()
    const restore = await failNextFlush()
    await expect(store.set('a', 'changed')).rejects.toThrow()
    expect((await store.get('a'))?.value).toBe('1')
    await restore()
    await store.set('c', '3')
    expect(await keys(new FileStore(path))).toEqual(['a=1', 'b=2', 'c=3'])
  })

  it('does not keep a new key when its set cannot be written', async () => {
    const store = await seeded()
    const restore = await failNextFlush()
    await expect(store.set('c', '3')).rejects.toThrow()
    expect(await store.get('c')).toBeNull()
    await restore()
  })

  it('keeps the previous value when a compareAndSet cannot be written', async () => {
    const store = await seeded()
    const restore = await failNextFlush()
    await expect(store.compareAndSet('a', '1', 'changed')).rejects.toThrow()
    expect((await store.get('a'))?.value).toBe('1')
    await restore()
  })

  it('keeps the previous value when a setWithExpiry cannot be written', async () => {
    const store = await seeded()
    const restore = await failNextFlush()
    await expect(store.setWithExpiry('b', 'changed', 5)).rejects.toThrow()
    expect((await store.get('b'))?.value).toBe('2')
    expect((await store.get('b'))?.expiresAtTurn).toBeUndefined()
    await restore()
  })

  it('restores a deleted entry in its original position when the delete cannot be written', async () => {
    const store = await seeded()
    const restore = await failNextFlush()
    await expect(store.delete('a')).rejects.toThrow()
    expect(await keys(store)).toEqual(['a=1', 'b=2'])
    await restore()
  })

  it('restores every entry when a clear cannot be written', async () => {
    const store = await seeded()
    const restore = await failNextFlush()
    await expect(store.clear()).rejects.toThrow()
    expect(await keys(store)).toEqual(['a=1', 'b=2'])
    await restore()
  })
})
