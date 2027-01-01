/**
 * The other program in `session-turns-crash.test.ts`: it has one session open,
 * does what it is told line by line on stdin, and is killed while at it.
 *
 *   session-turns-child.ts <file> <address of the model> <log>
 *
 * Each time the session asks it how to go on, it notes that down, tells the test,
 * and waits for the test to call `reply`. With `{ die: true }` it lives to hand
 * that reply over, and kills itself right before the next model call.
 */

import { openSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import type { AfterTurn, Session } from '../../src/session/types.js'
import { agentFor, tool } from '../helpers/session-kit.js'

const [file = '', origin = '', log = ''] = process.argv.slice(2)

// Straight to the descriptor: what was said before a kill has been said.
const say = (line: unknown, to = 1): void => void writeSync(to, `${JSON.stringify(line)}\n`)
const record = openSync(log, 'a')
say({ started: true }, record)

let reply: (after: AfterTurn) => void = () => {}
let dying = false

const work = tool('work', async ({ n, ms = 0 }, { callId }) => {
  say({ work: n, callId }, record)
  await sleep(Number(ms))
  return `did ${String(n)}`
}, { repeatable: true })
const agent = agentFor({ origin }, { customTools: [work] })

const oma = new OpenMultiAgent({ store: file }, { retryDelaysMs: [5, 10, 20, 40] })
const session = oma.openSession('main', () => {
  if (dying) process.kill(process.pid, 'SIGKILL')
  return agent
}, {
  onTurn: (turn) => new Promise((resolve) => {
    reply = resolve
    say({ asked: turn }, record)
    say({ event: 'asked', turn })
  }),
})
session.on((event) => {
  if (event.type === 'error') say({ event: 'error', message: event.error.message })
  if (event.type === 'answer') say({ event: 'answer', output: event.output })
  if (event.type === 'entry') say({ event: 'entry', entry: event.entry })
})
await session.state()
say({ event: 'open' })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, args } = JSON.parse(line) as { id: number; method: keyof Session | 'close' | 'reply'; args: never[] }
  if (method === 'reply') {
    const [after, options] = args as readonly [AfterTurn | null, { readonly die?: boolean } | null] | never[]
    dying = options?.die === true
    reply(after ?? undefined)
    say({ id, result: null })
    continue
  }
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
