/**
 * What the session tests share with the child processes they start, which is why
 * nothing here may import Vitest: a provider that answers from a script, and a
 * way to follow a session.
 */

import type { ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { SqliteSessionStore } from '../../src/session/sqlite-store.js'
import type { StoredEntry, StoredSession } from '../../src/session/store.js'
import type { Session, SessionAgent, SessionEvent, State, Tool, ToolContext } from '../../src/session/types.js'
import type { ToolResult } from '../../src/types.js'
import {
  anthropicEvents, sendAnthropic, sendJson, startEvents, startProviderServer, writeAnthropicEvent,
  type Reply, type WireRequest,
} from './provider-server.js'
import { history } from './session-store-kit.js'

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

interface WireBlock { readonly type: string; readonly text?: string; readonly content?: unknown; readonly [key: string]: unknown }
export interface WireMessage { readonly role: string; readonly content: readonly WireBlock[] }

export type Answer =
  | Partial<Reply>
  | { readonly status: number; readonly headers?: Record<string, string> }
  /** Takes the request and never says a word. */
  | 'silence'
  /** Breaks off in the middle of its answer. */
  | 'half'
  /** Says this, and then nothing more, and does not end either. */
  | { readonly begins: string }

export const answer = (text: string, usage?: Reply['usage']): Partial<Reply> => ({ text: [text], usage })

export const use = (...calls: ReadonlyArray<readonly [name: string, input?: object, id?: string]>): Partial<Reply> => ({
  stop: 'tool_use',
  calls: calls.map(([name, input = {}, id], i) => ({ id: id ?? `toolu_${i}`, name, args: [JSON.stringify(input)] })),
})

export interface Model {
  readonly origin: string
  readonly requests: readonly WireRequest[]
  /** What each request carried, one line per message, see {@link shape}. */
  asked(): string[][]
  close(): Promise<void>
}

/** A provider in this process, in Anthropic's format, where users and assistants must take turns. */
export async function startModel(
  script: (messages: readonly WireMessage[], index: number, request: WireRequest) => Answer | Promise<Answer>,
): Promise<Model> {
  const server = await startProviderServer(async (request, response, index) => {
    const given = await script(request.body.messages, index, request)
    if (given === 'silence') return void startEvents(response)
    if (given === 'half') return breakOff(response)
    if ('begins' in given) {
      startEvents(response)
      return anthropicEvents({ text: [given.begins], stop: 'end_turn' }).slice(0, 3).forEach((event) => writeAnthropicEvent(response, event))
    }
    if ('status' in given) {
      for (const [name, value] of Object.entries(given.headers ?? {})) response.setHeader(name, value)
      return sendJson(response, given.status, { type: 'error', error: { type: 'api_error', message: `status ${given.status}` } })
    }
    sendAnthropic(request, response, { stop: 'end_turn', ...given })
  })
  return { ...server, asked: () => server.requests.map(({ body }) => shape(body.messages)) }
}

async function breakOff(response: ServerResponse): Promise<void> {
  startEvents(response)
  const events = anthropicEvents({ text: ['only half', ' of it'], stop: 'end_turn' })
  for (const event of events.slice(0, 3)) writeAnthropicEvent(response, event)
  await sleep(10)
  response.destroy()
}

/** `user: hello + world`, `assistant: <work>`, `user: [done] + and then`. */
export function shape(messages: readonly WireMessage[]): string[] {
  return messages.map(({ role, content }) => `${role}: ${content.map((block) =>
    block.type === 'text' ? block.text
      : block.type === 'tool_use' ? `<${String(block['name'])}>`
        : block.type === 'tool_result' ? `[${textOf(block.content)}]`
          : block.type).join(' + ')}`)
}

export function textOf(content: unknown): string {
  return typeof content === 'string' ? content
    : (content as readonly WireBlock[]).map(({ text }) => text ?? '').join('')
}

/** How many tools have been run in this conversation. */
export function resultsIn(messages: readonly WireMessage[]): number {
  return messages.flatMap(({ content }) => content.filter(({ type }) => type === 'tool_result')).length
}

/** Requests in which two messages in a row have the same author. There must be none. */
export function outOfTurn(requests: readonly WireRequest[]): string[][] {
  return requests.map(({ body }) => body.messages as readonly WireMessage[])
    .filter((messages) => messages.some(({ role }, i) => role === messages[i - 1]?.role) || messages[0]?.role !== 'user')
    .map(shape)
}

// ---------------------------------------------------------------------------
// The agent
// ---------------------------------------------------------------------------

/** Its tools need nobody to agree, unless a test says otherwise. */
export function agentFor(model: Pick<Model, 'origin'>, more: Partial<SessionAgent> = {}): SessionAgent {
  return {
    name: 'helper', provider: 'anthropic', model: 'claude-test', apiKey: 'test-key', baseURL: model.origin,
    onToolCall: () => ({ action: 'allow' }),
    ...more,
  }
}

/** A `fetch` that counts the responses that have begun to arrive, which is when a call starts to cost. */
export function countingFetch(): { readonly fetch: typeof globalThis.fetch; responses: number } {
  const counting = {
    responses: 0,
    fetch: (async (input, init) => {
      const response = await fetch(input, init)
      // Once whoever asked has seen it too.
      setImmediate(() => counting.responses++)
      return response
    }) as typeof globalThis.fetch,
  }
  return counting
}

export function tool(
  name: string,
  execute: (input: Record<string, unknown>, context: ToolContext) => unknown,
  more: Partial<Tool> = {},
): Tool {
  return {
    name,
    description: `Does ${name}.`,
    inputSchema: z.object({}).passthrough(),
    async execute(input, context) {
      const result = await execute(input, context)
      return typeof result === 'object' && result !== null ? result as ToolResult<unknown> : { data: String(result ?? 'done') }
    },
    ...more,
  }
}

// ---------------------------------------------------------------------------
// Following a session
// ---------------------------------------------------------------------------

export interface Followed {
  readonly events: readonly SessionEvent[]
  /** Everything but the states, as `answer hello`, `cut said`, or `error 401 ...`. */
  told(): string[]
  /** Every `doing` in turn, without repeats. */
  did(): string[]
}

export function follow(session: Session): Followed {
  const events: SessionEvent[] = []
  session.on((event) => events.push(event))
  return {
    events,
    told: () => events.flatMap((event) =>
      event.type === 'answer' ? `answer ${event.output}`
        : event.type === 'cut' ? `cut ${event.why}`
          : event.type === 'error' ? `error ${(event.error as { code?: string }).code ?? event.error.message}`
            : []),
    did: () => events.flatMap((event) => event.type === 'state' ? event.state.doing : [])
      .filter((doing, i, all) => doing !== all[i - 1]),
  }
}

export async function until(what: string, holds: () => unknown, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !(await holds());) {
    if (Date.now() > end) throw new Error(`Waited ${ms} ms in vain: ${what}`)
    await sleep(2)
  }
}

/** Wait until it has nothing more to do by itself. */
export async function atRest(session: Session, ms = 10_000): Promise<State> {
  await until('the session comes to rest', async () => (await session.state()).doing !== 'working', ms)
  return session.state()
}

/** What the file has about a session, for when nobody has it open. */
export async function stored(
  file: string, session: string,
): Promise<StoredSession & { readonly history: readonly StoredEntry[] }> {
  const store = await SqliteSessionStore.open(file)
  try {
    const found = await store.load(session)
    if (!found) throw new Error(`There is no session "${session}" in the file.`)
    return { ...found, history: await history(store, session) }
  } finally {
    await store.close()
  }
}

/** One line per entry: `said hello`, `tool work: done`, `stopped`. */
export function lines(entries: readonly StoredEntry[]): string[] {
  return entries.map(({ kind, words, detail }) => [
    kind,
    ...(detail?.['tool'] !== undefined ? [`${String(detail['tool'])}:`] : []),
    ...(words !== undefined ? [textOf(words)] : []),
  ].join(' '))
}
