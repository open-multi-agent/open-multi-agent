/**
 * The other program in `session-stories.test.ts`: it does what it is told line by
 * line on stdin, and is killed while at it.
 *
 *   session-story-child.ts <file> <address of the model> <log>
 *
 * It is told to `begin` first, with {@link Settings}, and opens `main` and every
 * session that has something left then. A method is for `main`, or for the session
 * behind an `@`, as in `say@main/a`.
 *
 * Its tools write down what they were given when they begin. `send` puts a letter in
 * the post, and somebody has to agree to it. `read` changes nothing. `start` starts a
 * session with `name` and `words`, and `help` has one do them, and waits for that.
 */

import { openSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import type { Session, ToolContext } from '../../src/session/types.js'
import { agentFor, tool } from '../helpers/session-kit.js'

export interface Settings {
  /** There is no `onAsk`. */
  readonly nobody?: boolean
  /** What does not return until it is told to stop: `send`, or the `name` of something that is read. */
  readonly stuck?: string
  readonly maxTokenBudget?: number
  /** `main` is a team, with an agent of each of these names, who knows what it is. */
  readonly team?: readonly string[]
}

const [file = '', origin = '', log = ''] = process.argv.slice(2)

/** Straight to the descriptor: what was said before a kill has been said. */
function say(line: unknown, to = 1): void {
  // A pipe takes as much as it has room for.
  for (let rest = Buffer.from(`${JSON.stringify(line)}\n`); rest.length > 0;) {
    try {
      rest = rest.subarray(writeSync(to, rest))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
    }
  }
}
const record = openSync(log, 'a')

let settings: Settings = {}
async function does(
  name: string, input: Readonly<Record<string, unknown>>, { session, callId, abortSignal }: ToolContext, what = name,
): Promise<void> {
  say({ tool: name, input, session, callId }, record)
  if (settings.stuck === what) await new Promise((_, fail) => abortSignal!.addEventListener('abort', () => fail(new Error('interrupted'))))
}

const agent = agentFor({ origin }, {
  customTools: [
    tool('send', () => { throw new Error('Nobody has seen this.') }, {
      carryOut: async (letter, context) => {
        await does('send', letter, context)
        return { data: 'sent' }
      },
    }),
    tool('read', async (input, context) => {
      await does('read', input, context, String(input['name']))
      return `read ${String(input['name'])}`
    }, { consequential: false }),
    tool('start', async (input, context) => {
      await does('start', input, context)
      listen(await context.start(input['name'] as string, input['words'] as string))
      return `started ${String(input['name'])}`
    }, { repeatable: true }),
    tool('help', async (input, context) => {
      await does('help', input, context)
      const { ok, output, error } = await listen(await context.start(input['name'] as string)).do(input['words'] as string)
      return ok ? output : { data: `not done: ${error!.message}`, isError: true }
    }, { repeatable: true }),
  ],
  onToolCall: ({ toolName, input }) => toolName === 'send'
    ? { action: 'suspend', plan: { ...input, signed: 'The office' } }
    : { action: 'allow' },
})

let oma: OpenMultiAgent
/** By name, because a tool gets a session of its own, which is the same one all the same. */
const heard = new Set<string>()
function listen(session: Session): Session {
  if (!heard.has(session.name)) {
    heard.add(session.name)
    session.on((event) => {
      if (event.type === 'answer') say({ event: 'answer', session: session.name, output: event.output })
    })
  }
  return session
}
function open(name: string): Session {
  const { team, maxTokenBudget } = name === 'main' ? settings : {}
  const options = maxTokenBudget ? { maxTokenBudget } : {}
  return listen(team
    ? oma.openSession(name, { agents: team.map((role) => ({ ...agent, name: role, systemPrompt: `You are the ${role}.` })) }, options)
    : oma.openSession(name, agent, options))
}

async function begin(given: Settings = {}): Promise<void> {
  settings = given
  oma = new OpenMultiAgent({
    store: file, ...(given.nobody ? {} : { onAsk: ({ id, state }) => say({ event: 'ask', askId: id, state }) }),
  }, { retryDelaysMs: [5, 10, 20, 40] })
  for (const name of [...await oma.unfinished(), 'main']) open(name)
  await open('main').state()
}
say({ event: 'open' })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method: asked, args } = JSON.parse(line) as { id: number; method: string; args: never[] }
  const [method = '', name = 'main'] = asked.split('@')
  const doing = method === 'begin' ? begin(...args)
    : method in OpenMultiAgent.prototype ? (oma![method as 'asks'] as (...given: never[]) => Promise<unknown>)(...args)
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
