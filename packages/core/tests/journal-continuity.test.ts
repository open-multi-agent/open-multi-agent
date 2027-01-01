/**
 * A journal that stays whole: the file goes on after a write that was cut off, and
 * every tool call is in it, also when a provider uses the same call id again.
 */

import { appendFile, chmod, mkdtemp, open, readFile, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { InMemoryRunJournal } from '../src/journal/journal.js'
import { JsonlRunJournal } from '../src/journal/jsonl-journal.js'
import { verifyRun } from '../src/journal/verify.js'
import type { RunEvent } from '../src/journal/events.js'
import { InMemoryStore } from '../src/memory/store.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import { Team } from '../src/team/team.js'
import { defineTool } from '../src/tool/framework.js'
import type { AgentConfig, LLMAdapter, LLMMessage, LLMResponse } from '../src/types.js'

describe('JsonlRunJournal after a write that was cut off', () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'oma-journal-continuity-'))
    path = join(dir, 'run.jsonl')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  const event = (seq: number, text = 'hello'): RunEvent => ({
    type: 'user/message', origin: 'input', message: { role: 'user', content: [{ type: 'text', text }] },
    seq, timestampUnixMs: 1_700_000_000_000 + seq, runId: 'run-1', attempt: 1,
  })
  const lineOf = (of: RunEvent): string => `${JSON.stringify(of)}\n`

  /** What another process does with the file, which was left ending in `tail`. */
  async function goOn(tail: string | Buffer, before: readonly RunEvent[] = [event(1)]): Promise<readonly RunEvent[]> {
    await appendFile(path, before.map(lineOf).join(''))
    await appendFile(path, tail)
    const journal = new JsonlRunJournal(path, { flushIntervalMs: 0 })
    await journal.append([event(8)])
    await journal.append([event(9)])
    await journal.close()
    return new JsonlRunJournal(path).readFrom(0)
  }

  it('drops the half line and goes on behind the last whole one', async () => {
    expect(await goOn(lineOf(event(2)).slice(0, 40))).toEqual([event(1), event(8), event(9)])
    expect(await readFile(path, 'utf8')).toBe([event(1), event(8), event(9)].map(lineOf).join(''))
  })

  it('drops a half line that is all there is', async () => {
    expect(await goOn('{"type":"run/st', [])).toEqual([event(8), event(9)])
  })

  it('drops one that ends in the middle of a character', async () => {
    const whole = Buffer.from(lineOf(event(2, '你好')))
    expect(await goOn(whole.subarray(0, whole.indexOf('好') + 1))).toEqual([event(1), event(8), event(9)])
  })

  it('drops one that is longer than what is read at a time', async () => {
    const long = lineOf(event(2, 'word '.repeat(100_000)))
    expect(await goOn(long.slice(0, -10))).toEqual([event(1), event(8), event(9)])
  })

  it('keeps an event of which only the line break is missing', async () => {
    expect(await goOn(lineOf(event(2)).trimEnd())).toEqual([event(1), event(2), event(8), event(9)])
  })

  it('leaves a file that ends in a whole line as it is', async () => {
    expect(await goOn('')).toEqual([event(1), event(8), event(9)])
  })

  it('still writes to a file that may only be appended to', async () => {
    await appendFile(path, lineOf(event(1)))
    await chmod(path, 0o200)
    const journal = new JsonlRunJournal(path, { flushIntervalMs: 0 })
    await journal.append([event(2)])
    await journal.close()
    await chmod(path, 0o600)
    expect(await new JsonlRunJournal(path).readFrom(0)).toEqual([event(1), event(2)])
  })

  it('goes on in the same process when the disk was full for a while', async () => {
    const journal = new JsonlRunJournal(path, { flushIntervalMs: 0 })
    await journal.append([event(1)])
    const handle = await open(path, 'r')
    const methods = Object.getPrototypeOf(handle) as FileHandle
    await handle.close()
    const write = vi.spyOn(methods, 'appendFile').mockImplementationOnce(async function (this: FileHandle, data) {
      const text = String(data)
      await this.write(text.slice(0, text.length / 2))
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    })

    await expect(journal.append([event(2)])).rejects.toThrow('no space left on device')
    await journal.append([event(3)])
    await journal.close()

    expect(write).toHaveBeenCalled()
    expect(await new JsonlRunJournal(path).readFrom(0)).toEqual([event(1), event(3)])
  })
})

describe('tool calls whose ids repeat', () => {
  const usage = { input_tokens: 1, output_tokens: 1 }
  const use = (...labels: string[]): LLMResponse => ({
    id: 'r', model: 'mock-model', stop_reason: 'tool_use', usage,
    content: labels.map((label) => ({ type: 'tool_use', id: 'call_0', name: 'work', input: { label } })),
  })
  const done: LLMResponse = {
    id: 'r', model: 'mock-model', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'done' }],
  }

  function adapterOf(answers: readonly LLMResponse[], before?: (call: number) => void): LLMAdapter {
    let calls = 0
    return {
      name: 'repeating',
      async chat(_messages: LLMMessage[]) {
        before?.(calls)
        return answers[calls++]!
      },
      async *stream() { /* unused */ },
    }
  }

  function agent(name: string, adapter: LLMAdapter, did: string[] = []): AgentConfig {
    return {
      name, model: 'mock-model', adapter,
      customTools: [defineTool({
        name: 'work', description: 'Do it.', inputSchema: z.object({ label: z.string() }),
        execute: async ({ label }) => {
          did.push(label)
          return { data: `did ${label}` }
        },
      })],
    }
  }

  type Of<T extends RunEvent['type']> = Extract<RunEvent, { type: T }>
  const only = <T extends RunEvent['type']>(events: readonly RunEvent[], type: T): Of<T>[] =>
    events.filter((event): event is Of<T> => event.type === type)

  /** Each result with the call it names, and the answer which that call names. */
  function linked(events: readonly RunEvent[]): unknown[] {
    const at = (seqs: readonly number[] | undefined): RunEvent | undefined => events.find(({ seq }) => seq === seqs?.[0])
    return only(events, 'tool/result').map((result) => {
      const call = at(result.sourceEventSeqs) as Of<'tool/call'>
      const answer = at(call.sourceEventSeqs) as Of<'assistant/message'>
      return [result.taskId, result.result.content, call.taskId, call.call.input, answer.message.content.includes(call.call)]
    })
  }

  it('are recorded one by one, in later turns and within one answer', async () => {
    const journal = new InMemoryRunJournal()
    await new OpenMultiAgent().runAgent(
      agent('worker', adapterOf([use('a'), use('b', 'c'), done])), 'go', { journal },
    )

    const events = await journal.readFrom(0)
    expect(only(events, 'tool/call').map(({ call }) => call.input)).toEqual([{ label: 'a' }, { label: 'b' }, { label: 'c' }])
    expect(linked(events)).toEqual(['a', 'b', 'c'].map((label) => [undefined, `did ${label}`, undefined, { label }, true]))
    const results = only(events, 'tool/result').map(({ seq }) => seq)
    expect(only(events, 'user/message').filter(({ origin }) => origin === 'tool_results').map(({ sourceEventSeqs }) => sourceEventSeqs))
      .toEqual([[results[0]], [results[1], results[2]]])
    expect(await verifyRun(journal)).toMatchObject({ ok: true, inconclusive: [] })
  })

  it('belong to the task that made them when two tasks run at the same time', async () => {
    const journal = new InMemoryRunJournal()
    const team = new Team({
      name: 'team',
      agents: [agent('one', adapterOf([use('1'), done])), agent('two', adapterOf([use('2'), done]))],
    })
    await new OpenMultiAgent().runTasks(team, [
      { title: 'first', description: 'do it', assignee: 'one' }, { title: 'second', description: 'do it', assignee: 'two' },
    ], { journal })

    const events = await journal.readFrom(0)
    const ids = only(events, 'plan/set')[0]!.tasks.map(({ taskId }) => taskId)
    expect(linked(events)).toHaveLength(2)
    expect(linked(events)).toEqual(expect.arrayContaining(ids.map((id, i) => [id, `did ${i + 1}`, id, { label: `${i + 1}` }, true])))
  })

  it('are replayed by restore(), and not made again, when only the journal has the result', async () => {
    const store = new InMemoryStore()
    const save = store.set.bind(store)
    let crashed = false
    store.set = async (...entry) => {
      if (crashed) throw new Error('the program is gone')
      return save(...entry)
    }
    const did: string[] = []
    const teamOf = (adapter: LLMAdapter): Team => new Team({ name: 'team', agents: [agent('worker', adapter, did)] })
    const journal = new InMemoryRunJournal()
    // From the second answer on, the checkpoint falls behind.
    const first = adapterOf([use('a'), use('b'), done], (call) => { crashed = call === 1 || crashed })
    await new OpenMultiAgent().runTasks(
      teamOf(first), [{ title: 'only', description: 'do it', assignee: 'worker' }], { checkpoint: { store }, journal },
    )
    const events = await journal.readFrom(0)
    const last = only(events, 'tool/result')[1]!
    const left = new InMemoryRunJournal()
    await left.append(events.filter(({ seq }) => seq <= last.seq))
    crashed = false

    // It wants the second call for as long as it has not seen what came of it.
    const again: LLMAdapter = {
      ...first,
      chat: async (messages) => JSON.stringify(messages.at(-1)).includes('did b') ? done : use('b'),
    }
    const result = await new OpenMultiAgent().restore(teamOf(again), { checkpoint: { store }, journal: left })

    expect(result.success).toBe(true)
    expect(did).toEqual(['a', 'b'])
  })
})
