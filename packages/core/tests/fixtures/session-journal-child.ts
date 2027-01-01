/**
 * The other program in `session-kills-journal.test.ts`: it has one session with a
 * journal open, does what it is told line by line on stdin, and is killed while at it.
 *
 *   session-journal-child.ts <file> <address of the model>
 */

import { writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { JsonlRunJournal } from '../../src/index.js'
import { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import { agentFor, tool } from '../helpers/session-kit.js'

const [file = '', origin = ''] = process.argv.slice(2)

// Straight to the descriptor: what was said before a kill has been said.
const say = (line: unknown): void => void writeSync(1, `${JSON.stringify(line)}\n`)

const work = async (): Promise<string> => {
  say({ event: 'at work' })
  await sleep(Math.random() * 4)
  return 'did it'
}

const oma = new OpenMultiAgent(
  { store: file, onAsk: ({ id, state }) => say({ event: 'ask', output: `${id} ${state}` }) }, { retryDelaysMs: [5, 10, 20, 40] },
)
const session = oma.openSession('main', agentFor({ origin }, {
  customTools: [tool('ask for it', work), tool('work', work, { repeatable: true })],
  onToolCall: ({ toolName }) => ({ action: toolName === 'work' ? 'allow' : 'suspend' }),
  contextStrategy: { type: 'summarize', maxTokens: 300 },
}), { journal: () => new JsonlRunJournal(`${file}.jsonl`, { flushIntervalMs: 3 }) })
session.on((event) => {
  if (event.type === 'unrecorded') say({ event: 'unrecorded', message: event.error.message })
})
await session.state()
say({ event: 'open' })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, args } = JSON.parse(line) as { id: number; method: string; args: never[] }
  const owner = (method in oma ? oma : session) as unknown as Record<string, (...given: never[]) => Promise<unknown>>
  void owner[method]!(...args).then(
    (result) => say({ id, result: JSON.parse(JSON.stringify(result ?? null)) }),
    (error: Error & { code?: string }) => say({ id, error: { code: error.code, message: error.message } }),
  )
}
