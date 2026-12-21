import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileStore } from '../src/memory/file-store.js'

describe('FileStore compareAndSet ordering against later writes', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oma-file-store-order-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('lets a compareAndSet succeed when a later set changes the same key', async () => {
    const store = new FileStore(join(dir, 'store.json'))
    await store.set('approval', 'pending')

    const swapped = store.compareAndSet('approval', 'pending', 'approved')
    const later = store.set('approval', 'cancelled')

    expect(await swapped).toBe(true)
    await later
    expect((await store.get('approval'))?.value).toBe('cancelled')
  })

  it('lets a compareAndSet succeed when a later delete removes the same key', async () => {
    const store = new FileStore(join(dir, 'store.json'))
    await store.set('approval', 'pending')

    const swapped = store.compareAndSet('approval', 'pending', 'approved')
    const later = store.delete('approval')

    expect(await swapped).toBe(true)
    await later
    expect(await store.get('approval')).toBeNull()
  })

  it('rejects a compareAndSet whose expected value an earlier set already replaced', async () => {
    const store = new FileStore(join(dir, 'store.json'))
    await store.set('approval', 'pending')

    const earlier = store.set('approval', 'cancelled')
    const swapped = store.compareAndSet('approval', 'pending', 'approved')

    await earlier
    expect(await swapped).toBe(false)
    expect((await store.get('approval'))?.value).toBe('cancelled')
  })
})
