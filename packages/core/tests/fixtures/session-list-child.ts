/**
 * The other program in `session-kills-list.test.ts`: it does one list of steps in a
 * session, or goes on with it, does what it is told line by line on stdin, and is
 * killed while at it.
 *
 *   session-list-child.ts <file> <address of the model> <letter box>
 *
 * With `OMA_FORGET` in the environment it is a program of another engine, which cannot
 * read how far a step had got. The tools: `read` has a helper read `what` and waits for
 * it, `out` has another session look at `what` in the background, and `ask for it` and
 * `send` put a letter into the box, which is a line with the id of the call. Somebody
 * has to agree to each `ask for it`.
 */

import { openSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import { SqliteSessionStore } from '../../src/session/sqlite-store.js'
import type { StoredSession } from '../../src/session/store.js'
import type { ToolContext } from '../../src/session/types.js'
import { agentFor, tool } from '../helpers/session-kit.js'

const [file = '', origin = '', box = ''] = process.argv.slice(2)

// Straight to the descriptor: what was said before a kill has been said.
const say = (line: unknown, to = 1): void => void writeSync(to, `${JSON.stringify(line)}\n`)
const letters = openSync(box, 'a')

const sends = async (_input: unknown, { callId }: ToolContext): Promise<string> => {
  say({ event: 'on its way' })
  await sleep(Math.random() * 4)
  say({ callId }, letters)
  say({ event: 'sent' })
  await sleep(Math.random() * 4)
  return 'sent'
}

const agent = agentFor({ origin }, {
  name: 'p',
  customTools: [
    tool('read', async ({ what }, { start }) => {
      const reader = await start(`reader of ${String(what)}`)
      say({ event: 'has a helper' })
      const { ok, output, error } = await reader.do(`read ${String(what)}`)
      say({ event: 'was helped' })
      return ok ? output : { data: error!.message, isError: true }
    }, { repeatable: true }),
    tool('out', async ({ what }, { start }) => {
      await start(String(what), `look at ${String(what)}`)
      say({ event: 'sent out' })
      return `${String(what)} is being looked at`
    }, { repeatable: true }),
    tool('ask for it', sends),
    tool('send', sends),
  ],
  onToolCall: ({ toolName }) => ({ action: toolName === 'ask for it' ? 'suspend' : 'allow' }),
})

const store = await SqliteSessionStore.open(file)
const load = store.load.bind(store)
if (process.env['OMA_FORGET']) {
  store.load = async (name): Promise<StoredSession | undefined> => {
    const stored = await load(name)
    if (!stored?.list) return stored
    return {
      ...stored,
      list: { ...stored.list, steps: stored.list.steps.map(({ step: { progress: _progress, ...step }, ...record }) => ({ ...record, step })) },
    }
  }
}
const oma = new OpenMultiAgent(
  { store, onAsk: ({ id, state }) => say({ event: 'ask', output: `${id} ${state}` }) }, { retryDelaysMs: [5, 10, 20, 40] },
)
for (const name of await oma.unfinished()) if (name !== 'main') oma.openSession(name, agent)
const session = oma.openSession('main', { agents: [agent, { ...agent, name: 'judge' }] })
session.on(({ type }) => { if (type === 'step') say({ event: 'step' }) })
await session.state()
say({ event: 'open' })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, args } = JSON.parse(line) as { id: number; method: string; args: never[] }
  const owner = (method in oma ? oma : session) as unknown as Record<string, (...given: never[]) => Promise<unknown>>
  void owner[method]!(...args).then(
    (result) => say({ id, result: JSON.parse(JSON.stringify(result ?? null, errors)) }),
    (error: Error & { code?: string }) => say({ id, error: { code: error.code, message: error.message } }),
  )
}

/** An error says nothing as JSON. */
function errors(_key: string, value: unknown): unknown {
  return value instanceof Error ? { message: value.message, code: (value as { code?: string }).code } : value
}
