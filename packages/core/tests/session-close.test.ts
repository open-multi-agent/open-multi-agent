/**
 * Putting one session down while the program goes on, and opening it again.
 * Putting all of them down at the end is in `session-failures.test.ts`.
 */

import { writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { InMemoryRunJournal, type RunJournal } from '../src/index.js'
import { MemorySessionStore } from '../src/session/memory-store.js'
import { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import type { Ask, Session, SessionEvent, ToolContext } from '../src/session/types.js'
import { agentFor, answer, atRest, stored, tool, until, use } from './helpers/session-kit.js'
import { gate, useLab } from './helpers/session-lab.js'
import { line, Screen, scripted, whole } from './helpers/session-screen.js'

const lab = useLab()

const CLOSED = { code: 'SESSION_CLOSED' }
const lines = async (session: Session): Promise<string[]> => (await whole(session)).map(line)

/** Waits until nobody holds on to it any more. */
async function gone(what: WeakRef<object>): Promise<void> {
  setFlagsFromString('--expose-gc')
  const collect = runInNewContext('gc') as () => void
  await until('it is out of memory', () => { collect(); return what.deref() === undefined })
}

describe('a session that is put down', () => {
  it('takes no more, and goes on with what was left when it is opened again, while others are not disturbed', async () => {
    const llm = await lab.model((_messages, n) => n === 0 ? 'silence' : answer('ok'))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm))
    const other = oma.openSession('b', agentFor(llm))
    await chat.say('go')
    await until('it is asked', () => llm.requests.length === 1)
    const events: SessionEvent[] = []
    chat.on((event) => events.push(event))
    await Promise.all([chat.close(), chat.close()])
    const over = events.length

    await expect(chat.say('more')).rejects.toMatchObject(CLOSED)
    await expect(chat.note('more')).rejects.toMatchObject(CLOSED)
    await expect(chat.stop()).rejects.toMatchObject(CLOSED)
    await expect(chat.goOn()).rejects.toMatchObject(CLOSED)
    await expect(chat.startOver()).rejects.toMatchObject(CLOSED)
    await expect(chat.start('job', 'go')).rejects.toMatchObject(CLOSED)
    await expect(chat.state()).rejects.toMatchObject(CLOSED)
    await expect(chat.history()).rejects.toMatchObject(CLOSED)
    expect(await oma.unfinished()).toEqual(['a'])

    await other.say('hello')
    expect((await atRest(other)).doing).toBe('idle')
    const again = oma.openSession('a', agentFor(llm))
    expect(again).not.toBe(chat)
    await atRest(again)
    expect(await lines(again)).toEqual(['said go', 'answer ok'])
    expect(events).toHaveLength(over)
    await oma.close()
    expect((await stored(lab.file, 'a')).record).toMatchObject({ crashes: 0, closedCleanly: true, stopped: false })
  })

  it('is waited for when it is opened again before it is down, so that there are never two of them', async () => {
    const held = gate()
    const at: string[] = []
    const llm = await lab.model((_messages, n) => n === 0 ? use(['work']) : answer('ok'))
    const work = {
      ...tool('work', async (_input, { abortSignal }: ToolContext) => {
        at.push('began')
        if (at.length > 1) return 'done'
        await new Promise((resolve) => abortSignal!.addEventListener('abort', resolve))
        at.push('told to stop')
        await held.passed
        at.push('ended')
        return { data: 'interrupted', isError: true }
      }),
      repeatable: true,
    }
    const oma = lab.program({ stopWaitMs: 5_000 })
    const agent = agentFor(llm, { customTools: [work] })
    const chat = oma.openSession('a', agent)
    await chat.say('go')
    await until('the tool runs', () => at.length === 1)
    const closing = chat.close()
    const again = oma.openSession('a', agent)
    expect(oma.openSession('a', agent)).toBe(again)
    const window = Screen.open(again)
    const noted = again.note('meanwhile')
    await until('it is told', () => at.length === 2)
    await sleep(20)
    expect(at).toEqual(['began', 'told to stop'])
    held.open()
    await closing
    await noted
    await atRest(again)
    expect(at).toEqual(['began', 'told to stop', 'ended', 'began'])
    expect((await window).history().map(line)).toEqual(['said go', 'note meanwhile', 'tool work: done', 'answer ok'])
  })

  it('keeps its journal when it is opened again before it is down, and gives it up when it is not', async () => {
    const llm = await lab.model(() => answer('ok'))
    const oma = lab.program()
    const journal = new InMemoryRunJournal()
    const open = (name: string): Session => oma.openSession(name, agentFor(llm), { journal })
    const chat = open('a')
    await chat.state()
    const closing = chat.close()
    const again = open('a')
    await closing
    expect(() => open('b')).toThrow(expect.objectContaining({ code: 'SESSION_JOURNAL_TAKEN' }))
    await again.close()
    await open('b').state()
  })

  it('does not wait for ever for a tool that does not listen', async () => {
    const held = gate()
    const llm = await lab.model((_messages, n) => n === 0 ? use(['deaf']) : answer('ok'))
    const deaf = vi.fn(async () => { await held.passed; return 'too late' })
    const oma = lab.program({ stopWaitMs: 20 })
    const agent = agentFor(llm, { customTools: [{ ...tool('deaf', deaf), repeatable: true }] })
    const chat = oma.openSession('a', agent)
    await chat.say('go')
    await until('the tool runs', () => deaf.mock.calls.length === 1)
    await chat.close()
    deaf.mockResolvedValue('in time')
    const again = oma.openSession('a', agent)
    await atRest(again)
    held.open()
    await sleep(10)
    expect(await lines(again)).toEqual(['said go', 'tool deaf: in time', 'answer ok'])
  })

  it('is down before the whole program is, and the store only after it', async () => {
    const llm = await lab.model((_messages, n) => n === 0 ? use(['work']) : answer('ok'))
    const work = {
      ...tool('work', (_input, { abortSignal }: ToolContext) => new Promise((resolve) => {
        abortSignal!.addEventListener('abort', () => void sleep(30).then(() => resolve('saved')))
      })),
      repeatable: true,
    }
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm, { customTools: [work] }))
    await chat.say('go')
    await until('the tool runs', async () => (await chat.state()).calls.length === 1)
    void chat.close()
    await oma.close()
    expect((await stored(lab.file, 'a')).history.map(({ kind }) => kind)).toEqual(['said', 'tool'])
    expect((await stored(lab.file, 'a')).record.closedCleanly).toBe(true)
  })

  it('can be one that could not even be opened', async () => {
    const llm = await lab.model(() => answer('ok'))
    writeFileSync(lab.file, 'this is no database\n'.repeat(100))
    const oma = lab.program()
    const chat = oma.openSession('a', agentFor(llm))
    await expect(chat.state()).rejects.toMatchObject({ code: 'SESSION_STORE_NOT_A_STORE' })
    await chat.close()
    await expect(chat.state()).rejects.toMatchObject(CLOSED)
  })

  it('takes no memory, also when somebody still holds on to it', async () => {
    const seen: WeakRef<object>[] = []
    const look = (found: object) => { seen.push(new WeakRef(found)) }
    const journal: RunJournal = { append: async () => {}, readFrom: async () => [], close: async () => {} }
    const oma = lab.program()
    const chat = oma.openSession('a', {
      name: 'helper',
      model: 'scripted-1',
      adapter: scripted(async function* (n, messages) {
        messages.forEach(look)
        yield 'ok'
        return { calls: n === 0 ? [['work']] : [] }
      }),
      customTools: [tool('work', () => {
        const result = { data: { much: 'of it' }, modelOutput: 'done' }
        look(result.data)
        return result
      })],
      onToolCall: () => ({ action: 'allow' }),
    }, { onTurn: ({ calls }) => calls.forEach(look), journal })
    await chat.say('a long story')
    await atRest(chat)
    await chat.close()
    expect(seen.length).toBeGreaterThan(4)
    for (const one of seen) await gone(one)
    expect(chat.name).toBe('a')
  })

  it('can be one without a name, and then it is gone, whatever it was still at', async () => {
    const llm = await lab.model((_messages, n) => n === 1 ? use(['send']) : 'silence')
    const oma = lab.program({}, { onAsk: () => {} })
    const open = async (words: string, comes: number): Promise<WeakRef<Session>> => {
      const chat = oma.openSession(agentFor(llm, { customTools: [tool('send', () => 'sent')], onToolCall: () => ({ action: 'suspend' }) }))
      await chat.say(words)
      await until('it is asked', () => llm.requests.length === comes)
      if (words === 'mail') await until('somebody is asked', async () => (await oma.asks()).items.length === 1)
      // Comes to its end only once it is down.
      const stopping = chat.stop().catch(() => {})
      await chat.close()
      await stopping
      // Not with `rejects`, which holds on to the error, and that to where it comes from.
      expect(await chat.say('more').catch(({ code }: { readonly code: string }) => code)).toBe(CLOSED.code)
      return new WeakRef(chat)
    }
    await gone(await open('go', 1))
    await gone(await open('mail', 3))
    expect((await oma.asks()).items).toEqual([])
  })

  it('has to be opened again before somebody can answer what it has asked', async () => {
    const asks: Ask[] = []
    const llm = await lab.model((_messages, n) => n === 0 ? use(['send']) : answer('ok'))
    const oma = lab.program({}, { onAsk: (ask) => void asks.push(ask) })
    const send = vi.fn(() => 'sent')
    const agent = agentFor(llm, { customTools: [tool('send', send)], onToolCall: () => ({ action: 'suspend' }) })
    const chat = oma.openSession('a', agent)
    await chat.say('go')
    await atRest(chat)
    await chat.close()
    await expect(oma.approve(asks[0]!.id)).rejects.toMatchObject({ code: 'SESSION_NOT_OPEN' })
    oma.openSession('a', agent)
    expect(await oma.approve(asks[0]!.id)).toBe(true)
    await until('it is done', () => send.mock.calls.length === 1)
  })
})

describe('sessions that have started one another', () => {
  it('are put down one by one: what the one in the background reports is there when the other is opened again', async () => {
    const held = gate()
    const llm = await lab.model(async (messages) => {
      if (JSON.stringify(messages).includes('the job')) { await held.passed; return answer('all good') }
      return answer('ok')
    })
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    const job = await main.start('a', 'the job')
    await until('it is asked', () => llm.requests.length === 1)
    await main.close()
    held.open()
    expect((await atRest(job)).doing).toBe('idle')
    const again = oma.openSession('main', agentFor(llm))
    await until('it has heard of it', async () => (await lines(again)).length === 2)
    expect(await lines(again)).toEqual(['report (main/a, done) all good', 'answer ok'])
  })

  it('and the one in the background is not stopped by that, and reports nothing of it', async () => {
    const llm = await lab.model((_messages, n) => n === 0 ? 'silence' : answer('all good'))
    const oma = lab.program()
    const main = oma.openSession('main', agentFor(llm))
    const job = await main.start('a', 'the job')
    await until('it is asked', () => llm.requests.length === 1)
    await job.close()
    expect(await lines(main)).toEqual([])
    expect(await oma.unfinished()).toEqual(['main', 'main/a'])
    // Starting it again opens it again, too.
    const again = await main.start('a', 'and this')
    await atRest(again)
    expect(await lines(again)).toEqual(['said the job', 'said and this', 'answer all good'])
  })

  it('miss nothing and hear nothing twice, whenever that is', async () => {
    const llm = await lab.model((messages) => answer(`heard ${messages.length}`))
    for (let ticks = 0; ticks < 60; ticks++) {
      const oma = new OpenMultiAgent({ store: new MemorySessionStore() })
      const main = oma.openSession('main', agentFor(llm))
      const job = await main.start('a', 'the job')
      let again: Session | undefined
      job.on(({ type }) => {
        if (type !== 'usage') return
        void (async () => {
          for (let i = 0; i < ticks; i++) await undefined
          void main.close()
          again = oma.openSession('main', agentFor(llm))
        })()
      })
      await until('it is opened again', () => again !== undefined)
      await until('it has heard of it', async () => (await lines(again!)).length >= 2)
      await atRest(again!)
      expect((await lines(again!)).filter((text) => text.startsWith('report'))).toEqual(['report (main/a, done) heard 1'])
      await oma.close()
    }
  }, 30_000)

  it('hear nothing twice either when the store takes longer to say so than they need to open', async () => {
    const llm = await lab.model((messages) => answer(`heard ${messages.length}`))
    const held = gate()
    /** Has stored it, and is slow to tell. */
    class Slow extends MemorySessionStore {
      override async commit(...args: Parameters<MemorySessionStore['commit']>): ReturnType<MemorySessionStore['commit']> {
        const result = await super.commit(...args)
        if (args[0][0]!.entries?.some(({ kind }) => kind === 'answer') && args[0][0]!.session === 'main/a') await held.passed
        return result
      }
    }
    const store = new Slow()
    const oma = new OpenMultiAgent({ store })
    const main = oma.openSession('main', agentFor(llm))
    const job = await main.start('a', 'the job')
    await until('it is stored', async () => (await store.load('main'))!.queue.length === 1)
    await main.close()
    const again = oma.openSession('main', agentFor(llm))
    await until('it has heard of it', async () => (await lines(again)).length === 2)
    held.open()
    await atRest(job)
    await sleep(20)
    expect(await atRest(again)).toMatchObject({ doing: 'idle', unread: [] })
    expect(await lines(again)).toEqual(['report (main/a, done) heard 1', 'answer heard 1'])
    await oma.close()
  })

  it('can be given more to do while they are being put down, whenever that is', async () => {
    const llm = await lab.model((messages) => answer(`heard ${messages.length}`))
    let reopened = 0
    for (let ticks = 0; ticks < 60; ticks++) {
      const oma = new OpenMultiAgent({ store: new MemorySessionStore() })
      const main = oma.openSession('main', agentFor(llm))
      const job = await main.start('a', 'the job')
      await atRest(job)
      const starting = main.start('a', 'and more')
      for (let i = 0; i < ticks; i++) await undefined
      await job.close()
      const more = await starting
      if (more !== job) reopened++
      // Put down after that, it has it for later.
      const last = more === job ? oma.openSession('main/a', agentFor(llm)) : more
      await until('it is done', async () => (await lines(last)).length === 4)
      expect(await lines(last)).toEqual(['said the job', 'answer heard 1', 'said and more', 'answer heard 3'])
      await oma.close()
    }
    // Both must have happened.
    expect(reopened).toBeGreaterThan(0)
    expect(reopened).toBeLessThan(60)
  }, 30_000)
})
