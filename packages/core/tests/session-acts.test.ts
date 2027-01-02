/**
 * What must not be done twice: when it is written down, when it begins, and what
 * can be said about it once the program that did it has died.
 */

import { uptime } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import {
  Acts, canBeRepeated, firstMark, mayHaveBegun, systemRun, type Act, type ActsChange, type CommitActs,
} from '../src/session/acts.js'
import { gate } from './helpers/session-lab.js'

/**
 * Stores one change after the other, as a session does, and notes down in which
 * order things happen: `about to a, b | disk`, `begun a`, `over b`, `nothing | disk`.
 */
function bench({ disk = async () => {}, fails = () => false }: {
  /** Waits for the disk. */
  readonly disk?: () => Promise<void>
  readonly fails?: (change: ActsChange) => boolean
} = {}) {
  const log: string[] = []
  let tail: Promise<unknown> = Promise.resolve()
  const commit: CommitActs = (build, { flush, first }) => {
    const done = tail.then(async () => {
      const change = build()
      if (change === undefined) return
      if (fails(change)) throw new Error('the disk is full')
      const { acts = [], over = [] } = change
      const ids = (of: readonly Act[]) => of.map(({ id }) => id).join(', ')
      const parts = [
        ...(acts.some(({ begun }) => !begun) ? [`about to ${ids(acts.filter(({ begun }) => !begun))}`] : []),
        ...(acts.some(({ begun }) => begun) ? [`begun ${ids(acts.filter(({ begun }) => begun))}`] : []),
        ...(over.length > 0 ? [`over ${over.join(', ')}`] : []),
      ]
      log.push(`${parts.join(' and ') || 'nothing'}${flush ? ' | disk' : ''}`)
      if (flush) await disk()
      first?.()
      log.push('stored')
    })
    tail = done.catch(() => {})
    return done
  }
  /** Something to do that notes down when it begins and returns its name. */
  const act = (name: string) => async () => {
    log.push(`does ${name}`)
    return name
  }
  return { log, commit, act, acts: new Acts(commit, 5) }
}

describe('something that must not be done twice', () => {
  it('is on the disk before it begins, and begins in the moment that is stored', async () => {
    const { log, acts, act } = bench()
    expect(await acts.begin('a', { once: true }, act('a'))).toBe('a')
    expect(log).toEqual(['about to a | disk', 'stored', 'begun a', 'does a', 'stored'])
  })

  it('has marks that say which it is, and which try, and when', async () => {
    const changes: (ActsChange | undefined)[] = []
    const acts = new Acts(async (build, { first }) => {
      changes.push(build())
      first?.()
    })
    await acts.begin('a', { once: true }, async () => {})
    const mark = { id: 'a', tries: 1, system: systemRun() }
    expect(changes).toEqual([
      { acts: [{ ...mark, begun: false }] },
      { acts: [{ ...mark, begun: true }], over: [] },
    ])
  })

  it('waits for the disk once with all that comes at the same time, and begins in that order', async () => {
    const { log, acts, act } = bench()
    await Promise.all(['a', 'b', 'c'].map((id) => acts.begin(id, { once: true }, act(id))))
    expect(log).toEqual(['about to a, b, c | disk', 'stored', 'begun a, b, c', 'does a', 'does b', 'does c', 'stored'])
  })

  it('lets others that come while it waits for the disk begin after it', async () => {
    const disk = gate()
    const { log, acts, act } = bench({ disk: () => disk.passed })
    const first = acts.begin('a', { once: true }, act('a'))
    await sleep(1)
    const others = [acts.begin('b', { once: false }, act('b')), acts.begin('c', { once: true }, act('c'))]
    await sleep(1)
    expect(log).toEqual(['about to a | disk'])
    disk.open()
    expect(await Promise.all([first, ...others])).toEqual(['a', 'b', 'c'])
    expect(log).toEqual([
      'about to a | disk', 'stored', 'begun a', 'does a', 'stored',
      'about to c | disk', 'stored', 'begun c', 'does b', 'does c', 'stored',
    ])
  })

  it('passes on what came of it, whether it failed at once or later, and goes on with the next one', async () => {
    const { acts, act } = bench()
    const outcomes = await Promise.allSettled([
      acts.begin('a', { once: true }, () => { throw new Error('at once') }),
      acts.begin('b', { once: true }, async () => { throw new Error('later') }),
      acts.begin('c', { once: true }, act('c')),
    ])
    expect(outcomes).toMatchObject([
      { status: 'rejected', reason: { message: 'at once' } },
      { status: 'rejected', reason: { message: 'later' } },
      { status: 'fulfilled', value: 'c' },
    ])
    expect(await acts.begin('d', { once: true }, act('d'))).toBe('d')
  })

  it('never begins when it is told to stop before that, and leaves no mark', async () => {
    const disk = gate()
    const { log, acts, act } = bench({ disk: () => disk.passed })
    const controller = new AbortController()
    const outcomes = Promise.allSettled([
      acts.begin('a', { once: true, abortSignal: controller.signal }, act('a')),
      acts.begin('b', { once: true }, act('b')),
    ])
    await sleep(1)
    controller.abort()
    disk.open()
    expect(await outcomes).toMatchObject([
      { status: 'rejected', reason: { message: 'It was told to stop before it began.' } },
      { status: 'fulfilled', value: 'b' },
    ])
    expect(log).toEqual(['about to a, b | disk', 'stored', 'begun b and over a', 'does b', 'stored'])
  })

  it('has no mark at all when it was told before the first one could be stored', async () => {
    const disk = gate()
    const { log, commit, acts, act } = bench({ disk: () => disk.passed })
    void commit(() => ({}), { flush: true })
    const controller = new AbortController()
    const outcomes = Promise.allSettled([
      acts.begin('a', { once: true, abortSignal: controller.signal }, act('a')),
      acts.begin('b', { once: true }, act('b')),
    ])
    controller.abort()
    disk.open()
    expect(await outcomes).toMatchObject([{ status: 'rejected', reason: { message: 'It was told to stop before it began.' } }, { status: 'fulfilled', value: 'b' }])
    expect(log.slice(2, 4)).toEqual(['about to b | disk', 'stored'])
  })

  it('begins all the same when it is told to stop while its second mark is being stored, which is never wrong', async () => {
    for (const how of ['begin', 'start'] as const) {
      const controller = new AbortController()
      const { signal } = controller
      const marks: (readonly Act[] | undefined)[] = []
      const acts = new Acts(async (build, { first }) => {
        const change = build()
        marks.push(change?.acts)
        if (change?.acts?.some(({ begun }) => begun)) controller.abort()
        first?.()
      })
      const act = async () => `told to stop: ${String(signal.aborted)}`
      expect(await (how === 'begin' ? acts.begin('a', { once: true, abortSignal: signal }, act) : acts.start(firstMark('a'), signal, act)))
        .toBe('told to stop: true')
      expect(marks.at(-1)).toMatchObject([{ id: 'a', begun: true }])
    }
  })

  it.each([
    ['first', ({ acts = [] }: ActsChange) => acts.some(({ begun }) => !begun)],
    ['second', ({ acts = [] }: ActsChange) => acts.some(({ begun }) => begun)],
  ])('never begins when its %s mark cannot be stored, and the next one can', async (_which, fails) => {
    let full = true
    const { log, acts, act } = bench({ fails: (change) => full && fails(change) })
    const outcomes = await Promise.allSettled([
      acts.begin('a', { once: true }, act('a')), acts.begin('b', { once: false }, act('b')),
    ])
    expect(outcomes).toMatchObject(Array(2).fill({ status: 'rejected', reason: { message: 'the disk is full' } }))
    expect(log.filter((line) => line.startsWith('does'))).toEqual([])
    full = false
    expect(await acts.begin('c', { once: true }, act('c'))).toBe('c')
  })

  it('begins right away when its first mark was stored with something else, whatever waits in the line', async () => {
    const disk = gate()
    const { log, acts, act } = bench({ disk: () => disk.passed })
    const mark = { ...firstMark('a'), tries: 3 }
    const inLine = acts.begin('b', { once: true }, act('b'))
    const started = acts.start(mark, new AbortController().signal, act('a'))
    disk.open()
    expect(await started).toBe('a')
    expect(await inLine).toBe('b')
    expect(log).toEqual([
      'about to b | disk', 'stored', 'begun a', 'does a', 'stored', 'begun b', 'does b', 'stored',
    ])
  })

  it('does not begin then either when it was told to stop, and leaves that mark to whoever says what came of it', async () => {
    const { log, acts, act } = bench()
    await expect(acts.start(firstMark('a'), AbortSignal.abort(), act('a'))).rejects.toThrow('before it began')
    expect(log).toEqual(['about to a', 'stored'])
  })
})

describe('something that may be done twice', () => {
  it('begins at once, and nothing is written down', async () => {
    const { log, acts, act } = bench()
    const done = acts.begin('a', { once: false }, act('a'))
    expect(log).toEqual(['does a'])
    expect(await done).toBe('a')
    expect(log).toEqual(['does a'])
  })

  it('waits for what is in front of it, like reading a file for writing it', async () => {
    const { log, acts } = bench()
    let file = 'old'
    const [, read] = await Promise.all([
      acts.begin('write', { once: true }, async () => { file = 'new' }),
      acts.begin('read', { once: false }, async () => file),
    ])
    expect(read).toBe('new')
    expect(log[0]).toBe('about to write | disk')
  })

  it('is what its author says it is, or what changes nothing', () => {
    const tools = [{}, { consequential: true }, { consequential: false }, { repeatable: true },
      { repeatable: true, consequential: true }, { repeatable: false, consequential: false }]
    expect(tools.map(canBeRepeated)).toEqual([false, false, true, true, true, false])
  })
})

describe('what was stored without waiting for the disk', () => {
  const flushes = (log: readonly string[]): number => log.filter((line) => line === 'nothing | disk').length

  it('gets there soon after, all of it at once', async () => {
    const { log, acts, act } = bench()
    await acts.begin('a', { once: true }, act('a'))
    await acts.begin('b', { once: true }, act('b'))
    expect(flushes(log)).toBe(0)
    await sleep(30)
    expect(flushes(log)).toBe(1)
    acts.flushSoon()
    acts.flushSoon()
    await sleep(30)
    expect(flushes(log)).toBe(2)
  })

  it('is no trouble when that fails, because whoever stores it has said so', async () => {
    const { log, acts, act } = bench({ fails: ({ acts: marks }) => marks === undefined })
    expect(await acts.begin('a', { once: true }, act('a'))).toBe('a')
    await sleep(30)
    expect(log).toEqual(['about to a | disk', 'stored', 'begun a', 'does a', 'stored'])
  })
})

describe('after a crash, something may have been done', () => {
  const now = systemRun()
  const act = (change: Partial<Act>): Act => ({ ...firstMark('a'), ...change })

  it('when it had begun', () => {
    expect(mayHaveBegun(act({ begun: true }))).toBe(true)
  })

  it('but not when only the first mark is there and the system has been up since', () => {
    expect(mayHaveBegun(act({}))).toBe(false)
  })

  it('unless the system has gone down since, which may have taken the second mark with it', () => {
    const before = '0efafd98-f399-4956-bce1-09eec931059e'
    const after = '7c1d2a50-0d6e-4f3b-9a55-1f0f6f3f8f11'
    expect(mayHaveBegun(act({ system: before }), before)).toBe(false)
    expect(mayHaveBegun(act({ system: before }), after)).toBe(true)
  })

  it('or when that cannot be ruled out, because a clock was set or the file comes from another computer', () => {
    const started = 1_798_195_414
    const seen = (system: string) => mayHaveBegun(act({ system }), String(started))
    // The same second can come out a little different each time.
    expect([0, 1, -2].map((off) => seen(String(started + off)))).toEqual([false, false, false])
    expect([3, -3, 86_400].map((off) => seen(String(started + off)))).toEqual([true, true, true])
    expect(['', 'NaN', '0efafd98-f399-4956-bce1-09eec931059e'].map(seen)).toEqual([true, true, true])
  })

  it('and the time the system has been up is told the same way again', async () => {
    await sleep(1_100)
    expect(mayHaveBegun(act({ system: now }))).toBe(false)
    // An id where there is one, and otherwise the second of the start.
    if (/^\d+$/.test(now)) expect(Number(now)).toBeCloseTo(Date.now() / 1000 - uptime(), -1)
    else expect(now).toMatch(/^[0-9a-f-]{36}$/)
  })
})
