/**
 * A program with sessions that have started one another, killed with a real SIGKILL
 * at a moment that is known. What comes of that at any moment is in
 * `session-kills-background.test.ts`.
 */

import { describe, expect, it } from 'vitest'
import { begins, begun, open } from './helpers/session-background-kit.js'
import { answer, resultsIn, stored, textOf, until, use } from './helpers/session-kit.js'
import { place } from './helpers/session-program.js'

describe('killed on purpose', () => {
  it('while a tool starts something: it is the same one when that is done again', async () => {
    const at = await place((messages) => {
      if (begins(messages).startsWith('job')) return answer('all good')
      return resultsIn(messages) === 0 ? use(['start', { name: 'a', words: 'job' }], ['step', { n: 1, ms: 60_000 }]) : 'silence'
    })
    const first = await open(at)
    await first.ask('say', 'go')
    await until('the job is done', () => first.events.some((event) => event.event === 'answer'))
    await first.kill()
    const second = await open(at)
    await until('all is begun again', () => begun(at).length >= 3)
    await second.kill()
    expect(begun(at).filter(({ tool }) => tool === 'start').length).toBeLessThan(3)
    const { history, queue } = await stored(at.file, 'main/a')
    expect(history.map(({ kind, words }) => `${kind} ${textOf(words)}`)).toEqual(['said job', 'answer all good'])
    expect(queue).toEqual([])
    // Its report waits until the tools are done.
    expect((await stored(at.file, 'main')).queue.map(({ kind, detail }) => [kind, detail])).toEqual([['report', { from: 'main/a', ok: true }]])
  }, 30_000)

  it('five times while one in the background is at the same step: the other one hears that it does not work', async () => {
    const at = await place((messages) => begins(messages).startsWith('job') ? 'silence' : answer('I see'))
    for (let i = 0; i < 5; i++) {
      const program = await open(at)
      if (i === 0) await program.ask('start', 'a', 'job')
      await until('it is asked', () => at.model.requests.length === i + 1)
      await program.kill()
    }
    const last = await open(at)
    await until('it has heard of it', async () => (await last.ask('history') as { items: unknown[] }).items.length >= 2)
    const { items } = await last.ask('history') as { items: { kind: string; words: string; from?: string; ok?: boolean }[] }
    expect(items.map(({ kind, from, ok }) => [kind, from, ok])).toEqual([['report', 'main/a', false], ['answer', undefined, undefined]])
    expect(items[0]!.words).toMatch(/died 5 times/)
    expect(await last.ask('state@main/a')).toMatchObject({ doing: 'failed', error: { code: 'SESSION_KEEPS_CRASHING' } })
  }, 60_000)
})
