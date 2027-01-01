/** A program with several sessions, as the tests see it that kill it. Nothing here may import Vitest, like in `session-kit.ts`. */

import { readFileSync } from 'node:fs'
import { shape, type WireMessage } from './session-kit.js'
import { start, type Place, type Program } from './session-program.js'

export interface Child extends Program {
  /** Like `call`, for any method of `session-background-child.ts`. */
  ask(method: string, ...args: unknown[]): Promise<never>
}

export async function open(at: Place, onEvent?: (event: Program['events'][number]) => void): Promise<Child> {
  const program = await start(at, { fixture: 'session-background-child.ts', onEvent })
  return { ...program, ask: program.call as Child['ask'] }
}

/** What a tool noted down each time it began. */
interface Begun {
  readonly tool: string
  readonly input: { readonly name?: string; readonly n?: number }
  readonly session: string
  readonly callId: string
}

export function begun({ log }: Place): Begun[] {
  return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as Begun)
}

/** The first words of a conversation, which say what it is about. */
export function begins(messages: readonly WireMessage[]): string {
  return shape(messages)[0]!.slice('user: '.length)
}
