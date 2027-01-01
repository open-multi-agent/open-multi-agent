/**
 * Sessions in a program that is killed at a chosen moment, with a real SIGKILL,
 * and started again. Random moments are in `session-kills.test.ts`.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { agentFor, answer, lines, outOfTurn, resultsIn, stored, until, use } from './helpers/session-kit.js'
import { atRest, place, start, starts, type Started } from './helpers/session-program.js'

describe('killed on purpose', () => {
  it('in step 6 of 12: goes on by itself, and does one step again', async () => {
    const at = await place((messages) => {
      const n = resultsIn(messages) + 1
      return n > 12 ? answer('all done') : use(['step', { n, die: n === 6 }])
    })
    const first = await start(at, { deadly: true })
    await first.call('say', 'do all twelve')
    await first.gone

    const second = await start(at)
    await until('the answer', () => second.events.some(({ event }) => event === 'answer'))
    await second.call('close')
    expect(starts(at).map(({ input }) => input.n)).toEqual([1, 2, 3, 4, 5, 6, 6, 7, 8, 9, 10, 11, 12])
    expect(at.model.requests).toHaveLength(13)
    expect(outOfTurn(at.model.requests)).toEqual([])
    // As far as the tool can tell it is the same call, so it can find out whether it was done.
    const about = ({ session, round, callId }: Started) => ({ session, round, callId })
    const [one, other] = starts(at).filter(({ input }) => input.n === 6).map(about)
    const { history } = await stored(at.file, 'main')
    expect(one).toEqual({ session: 'main', round: history[0]!.id, callId: expect.any(String) })
    expect(other).toEqual(one)
    expect(lines(history)).toEqual([
      'said do all twelve', ...Array.from({ length: 12 }, (_, i) => `tool step: did ${i + 1}`), 'answer all done',
    ])
  }, 30_000)

  it.each(['the model is asked', 'a tool runs'])('nine times in a row, each time %s: stops paying after five', async (when) => {
    let kill: () => Promise<void>
    let deadly = true
    const at = await place(async (messages) => {
      if (when === 'the model is asked' && deadly) {
        await kill()
        return 'silence'
      }
      return resultsIn(messages) > 0 ? answer('made it') : use(['step', { n: 1, die: when === 'a tool runs' }])
    })
    const crashing = { doing: 'failed', error: { code: 'SESSION_KEEPS_CRASHING' } }
    for (let i = 0; i < 9; i++) {
      const program = await start(at, { deadly: true, started: (own) => { kill = own } })
      if (i === 0) await program.call('say', 'go', { id: 'm-1' }).catch(() => {})
      if (i < 5) await program.gone
      else {
        expect(await program.call('state')).toMatchObject(crashing)
        // Told once, when it happened.
        expect(program.events.filter(({ event }) => event === 'error')).toHaveLength(i === 5 ? 1 : 0)
        await program.kill()
      }
    }
    expect(at.model.requests).toHaveLength(when === 'the model is asked' ? 5 : 1)
    expect(starts(at)).toHaveLength(when === 'the model is asked' ? 0 : 5)

    // Somebody has to say so, and then it starts from there.
    deadly = false
    const last = await start(at)
    await last.call('goOn')
    expect((await atRest(last)).doing).toBe('idle')
    expect(last.events.at(-1)).toMatchObject({ event: 'answer', output: 'made it' })
  }, 60_000)

  it('counts again from the start after each step that is done', async () => {
    const at = await place((messages) => {
      const n = resultsIn(messages) + 1
      return n > 2 ? answer('made it') : use(['step', { n, die: true, ms: n === 2 ? 500 : 0 }])
    })
    const dieIn = async (step: number, times: number): Promise<void> => {
      for (let i = 0; i < times; i++) {
        const program = await start(at, { deadly: true })
        if (at.model.requests.length === 0) await program.call('say', 'go').catch(() => {})
        await program.gone
        expect(starts(at).at(-1)!.input.n).toBe(step)
      }
    }
    await dieIn(1, 4)
    // This one gets past the first step, and is killed in the second.
    const program = await start(at)
    await until('the second step', () => starts(at).at(-1)!.input.n === 2)
    await program.kill()
    await dieIn(2, 3)
    const last = await start(at)
    expect((await atRest(last)).doing).toBe('idle')
    expect(starts(at).map(({ input }) => input.n)).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2])
  }, 60_000)

  it('four times at a model call, and then in the tool it asked for: that is another step', async () => {
    let kill: () => Promise<void>
    const at = await place(async (messages, n) => {
      if (n < 4) {
        await kill()
        return 'silence'
      }
      return resultsIn(messages) > 0 ? answer('made it') : use(['step', { n: 1, die: true }])
    })
    for (let i = 0; i < 8; i++) {
      const program = await start(at, { deadly: true, started: (own) => { kill = own } })
      if (i === 0) await program.call('say', 'go').catch(() => {})
      await program.gone
    }
    expect(at.model.requests).toHaveLength(5)
    expect(starts(at)).toHaveLength(4)
    const last = await start(at)
    expect((await atRest(last)).doing).toBe('idle')
  }, 60_000)

  it('while a stop waits for a tool: the words it was to hand back are still there', async () => {
    const at = await place((messages) => (resultsIn(messages) === 0 ? use(['step', { n: 1, hang: true }]) : answer('ok')))
    const first = await start(at)
    await first.call('say', 'go')
    await until('the tool runs', () => starts(at).length === 1)
    await first.call('say', 'and this', { id: 'm-2', data: { files: [1] } })
    first.call('stop').catch(() => {})
    // Stored after the stop, and changes nothing.
    await first.call('say', 'and this', { id: 'm-2', after: true })
    await first.kill()

    const second = await start(at)
    const unread = [{ id: 'm-2', words: 'and this', data: { files: [1] } }]
    expect(await second.call('state')).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread })
    expect(await second.call('stop')).toEqual(unread)
    expect(await second.call('state')).toEqual({ doing: 'stopped', calls: [], spent: expect.any(Object), spentInAll: expect.any(Object), unread: [] })
    await second.call('say', 'and this', { id: 'm-2' })
    await atRest(second)
    expect(starts(at)).toHaveLength(1)
    expect(at.model.asked().at(-1)!.at(-1)).toMatch(/^user: \[.*may have been done\.\] \+ and this$/)
  }, 30_000)

  it('and not before that can another program have the file', async () => {
    const at = await place(() => answer('ok'))
    const other = await start(at)
    const mine = new OpenMultiAgent({ store: at.file })
    const chat = mine.openSession('main', agentFor(at.model))
    await expect(chat.say('hello')).rejects.toMatchObject({ code: 'SESSION_STORE_IN_USE' })
    await other.call('say', 'hi')
    await atRest(other)
    await other.kill()
    await chat.say('hello')
    await until('the answer', async () => (await chat.state()).doing === 'idle')
    expect(at.model.asked().at(-1)).toEqual(['user: hi', 'assistant: ok', 'user: hello'])
    await mine.close()
  }, 30_000)

  it('while nothing is going on: that is no crash', async () => {
    const at = await place(() => answer('hi'))
    for (let i = 0; i < 6; i++) {
      const program = await start(at)
      if (i === 0) await program.call('say', 'hello')
      expect((await atRest(program)).doing).toBe('idle')
      await program.kill()
    }
    expect((await stored(at.file, 'main')).record).toMatchObject({ crashes: 0, closedCleanly: false })
  }, 30_000)

  it.each([[false], [true]])('while it is being stopped: the call is not made again (words in between: %s)', async (words) => {
    const at = await place((messages) => (resultsIn(messages) === 0 ? use(['step', { n: 1, hang: true }]) : answer('ok')))
    const first = await start(at)
    await first.call('say', 'go', { id: 'm-1' })
    await until('the tool runs', () => starts(at).length === 1)
    first.call('stop').catch(() => {})
    if (words) await first.call('say', 'something else')
    // Stored after the stop, and changes nothing.
    else await first.call('say', 'go', { id: 'm-1', after: true })
    await first.kill()

    const second = await start(at)
    if (!words) {
      expect((await second.call('state')).doing).toBe('stopped')
      expect(at.model.requests).toHaveLength(1)
      await second.call('say', 'something else')
    }
    expect((await atRest(second)).doing).toBe('idle')
    await second.call('close')
    expect(starts(at)).toHaveLength(1)
    const partly = 'Tool "step" was stopped by the user before it was done. Part of its work may have been done.'
    expect(at.model.asked().at(-1)).toEqual(['user: go', 'assistant: <step>', `user: [${partly}] + something else`])
    expect(lines((await stored(at.file, 'main')).history))
      .toEqual(['said go', 'stopped', `tool step: ${partly}`, 'said something else', 'answer ok'])
  }, 30_000)
})
