import { describe, it, expect } from 'vitest'
import { inPathOrder } from '../src/tool/built-in/path-order.js'
import type { ToolUseContext } from '../src/types.js'

const context: ToolUseContext = {
  agent: { name: 'test-agent', role: 'tester', model: 'test' },
}

/** A file tool that logs when it starts and ends, and holds until released. */
function heldTool() {
  const log: string[] = []
  const release = new Map<string, () => void>()
  const execute = inPathOrder(async (input: { path: string; id: string }) => {
    log.push(`start ${input.id}`)
    await new Promise<void>((resolve) => release.set(input.id, resolve))
    log.push(`end ${input.id}`)
    return { data: input.id }
  })
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  return { log, release, execute, settle }
}

describe('inPathOrder', () => {
  it('holds a call until earlier calls on the same path end, and no others', async () => {
    const { log, release, execute, settle } = heldTool()
    const calls = [
      execute({ path: '/work/a.txt', id: 'a1' }, context),
      execute({ path: '/work/a.txt', id: 'a2' }, context),
      execute({ path: '/work/b.txt', id: 'b1' }, context),
      execute({ path: '/work/sub/../a.txt', id: 'a3' }, context),
    ]
    await settle()
    expect(log).toEqual(['start a1', 'start b1'])

    release.get('a1')!()
    await settle()
    expect(log).toEqual(['start a1', 'start b1', 'end a1', 'start a2'])

    release.get('a2')!()
    await settle()
    release.get('a3')!()
    release.get('b1')!()
    expect((await Promise.all(calls)).map((result) => result.data)).toEqual(['a1', 'a2', 'b1', 'a3'])
    expect(log.filter((entry) => entry.includes(' a'))).toEqual([
      'start a1', 'end a1', 'start a2', 'end a2', 'start a3', 'end a3',
    ])
  })

  it('starts the next call on a path after one throws', async () => {
    const execute = inPathOrder(async (input: { path: string; fail: boolean }) => {
      await Promise.resolve()
      if (input.fail) throw new Error('disk full')
      return { data: 'written' }
    })
    const [failed, next] = await Promise.allSettled([
      execute({ path: '/work/a.txt', fail: true }, context),
      execute({ path: '/work/a.txt', fail: false }, context),
    ])

    expect(failed).toMatchObject({ status: 'rejected', reason: { message: 'disk full' } })
    expect(next).toEqual({ status: 'fulfilled', value: { data: 'written' } })
  })
})
