/**
 * The other program in `session-background-crash.test.ts` and
 * `session-kills-background.test.ts`: it opens `main` and every session that has
 * something left, does what it is told line by line on stdin, and is killed while
 * at it.
 *
 *   session-background-child.ts <file> <address of the model> <log>
 *
 * A method is for `main`, or for the session behind an `@`, as in `say@main/a`.
 * The tools: `start` starts a session with `name` and `words`, `step` takes `ms`,
 * and `send` needs somebody to agree. Each notes down that it began.
 */

import { openSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import type { Session, ToolContext } from '../../src/session/types.js'
import { agentFor, tool } from '../helpers/session-kit.js'

const [file = '', origin = '', log = ''] = process.argv.slice(2)

// Straight to the descriptor: what was said before a kill has been said.
const say = (line: unknown, to = 1): void => void writeSync(to, `${JSON.stringify(line)}\n`)
const record = openSync(log, 'a')
const note = (name: string, input: unknown, { session, callId }: ToolContext): void => {
  say({ tool: name, input, session, callId }, record)
  say({ event: 'step' })
}

const agent = agentFor({ origin }, {
  customTools: [
    tool('start', async (input, context) => {
      note('start', input, context)
      listen(await context.start(input['name'] as string, input['words'] as string))
      return `started ${String(input['name'])}`
    }, { repeatable: true }),
    tool('step', async (input, context) => {
      note('step', input, context)
      await sleep(Number(input['ms']))
      return `did ${String(input['n'])}`
    }, { repeatable: true }),
    tool('send', (input, context) => {
      note('send', input, context)
      return 'sent'
    }),
  ],
  onToolCall: ({ toolName }) => ({ action: toolName === 'send' ? 'suspend' : 'allow' }),
})

const oma = new OpenMultiAgent({
  store: file, onAsk: (ask) => say({ event: 'ask', askId: ask.id, state: ask.state }),
}, { retryDelaysMs: [5, 10, 20, 40] })
const heard = new WeakSet<Session>()
function listen(session: Session): Session {
  if (!heard.has(session)) {
    heard.add(session)
    session.on((event) => {
      if (event.type === 'answer' || event.type === 'usage') say({ event: event.type, session: session.name })
    })
  }
  return session
}
const open = (name: string): Session => listen(oma.openSession(name, agent))

for (const name of [...await oma.unfinished(), 'main']) open(name)
await open('main').state()
say({ event: 'open' })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method: asked, args } = JSON.parse(line) as { id: number; method: string; args: never[] }
  const [method = '', name = 'main'] = asked.split('@')
  const doing = ['close', 'approve', 'alreadyDone', 'asks', 'unfinished'].includes(method)
    ? (oma[method as 'asks'] as (...given: never[]) => Promise<unknown>)(...args)
    : (open(name)[method as 'say'] as (...given: never[]) => Promise<unknown>)(...args)
  void Promise.resolve(doing).then(
    (result) => say({ id, result: JSON.parse(JSON.stringify(result ?? null, errors)) }),
    (error: Error & { code?: string }) => say({ id, error: { code: error.code, message: error.message } }),
  )
}

/** An error says nothing as JSON. */
function errors(_key: string, value: unknown): unknown {
  return value instanceof Error ? { message: value.message, code: (value as { code?: string }).code } : value
}
