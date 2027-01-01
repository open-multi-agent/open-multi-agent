/**
 * The other program in `session-crash.test.ts`: it has one session open, does
 * what it is told line by line on stdin, and is killed while at it.
 *
 *   session-child.ts <file> <address of the model> <log of the tool> [deadly]
 *
 * Its one tool, `step`, notes down each time it starts. When its input says
 * `die`, it kills the program if that is `deadly`; when it says `hang`, it never
 * returns. Otherwise it takes `ms`, and fails when it is told to stop.
 *
 * With `OMA_SUMMARIZE_AT` in the environment, longer conversations are summarized.
 */

import { openSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import type { Session } from '../../src/session/types.js'
import { agentFor, tool } from '../helpers/session-kit.js'

const [file = '', origin = '', log = '', deadly] = process.argv.slice(2)

// Straight to the descriptor: what was said before a kill has been said.
const say = (line: unknown, to = 1): void => void writeSync(to, `${JSON.stringify(line)}\n`)
const record = openSync(log, 'a')

const step = tool('step', async (input, { session, round, callId, abortSignal }) => {
  say({ input, session, round, callId }, record)
  say({ event: 'step' })
  if (input['die'] && deadly) process.kill(process.pid, 'SIGKILL')
  if (input['hang']) await new Promise(() => {})
  try {
    await sleep(Number(input['ms'] ?? 0), undefined, { signal: abortSignal })
  } catch {
    return { data: 'interrupted', isError: true }
  }
  say({ event: 'step done' })
  return `did ${String(input['n'])}`
}, { repeatable: true })

const oma = new OpenMultiAgent({ store: file }, { retryDelaysMs: [5, 10, 20, 40] })
const maxTokens = Number(process.env['OMA_SUMMARIZE_AT'])
const session = oma.openSession('main', agentFor({ origin }, {
  customTools: [step],
  ...(maxTokens ? { contextStrategy: { type: 'summarize', maxTokens } } : {}),
}))
session.on((event) => {
  if (event.type === 'error') say({ event: 'error', message: event.error.message })
  if (event.type === 'answer') say({ event: 'answer', output: event.output })
})
await session.state()
say({ event: 'open' })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, args } = JSON.parse(line) as { id: number; method: keyof Session | 'close'; args: never[] }
  const doing = method === 'close' ? oma.close() : (session[method] as (...given: never[]) => Promise<unknown>)(...args)
  void Promise.resolve(doing).then(
    (result) => say({ id, result: JSON.parse(JSON.stringify(result ?? null, errors)) }),
    (error: Error & { code?: string }) => say({ id, error: { code: error.code, message: error.message } }),
  )
}

/** An error says nothing as JSON. */
function errors(_key: string, value: unknown): unknown {
  return value instanceof Error ? { message: value.message, code: (value as { code?: string }).code } : value
}
