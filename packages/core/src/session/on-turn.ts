/**
 * @fileoverview What the program is told about an answer of the model, and what
 * it says to it. See `SessionOptions.onTurn`.
 */

import type { LLMMessage } from '../types.js'
import { copy } from './encoding.js'
import { asEntry } from './entries.js'
import type { LoopState, NewEntry, Review, StoredEntry } from './store.js'
import type { ToolEntry, Turn } from './types.js'

export type TurnCall = Turn['calls'][number]

/** An `AfterTurn` that has been checked. Without either of these, go on. */
export interface Reply {
  readonly say?: Review['say']
  readonly last?: boolean
  readonly halt?: Review['say']
}

/** The last answer, worked out from what is stored, so that it is the same after a restart. */
export function turnOf(
  session: string,
  { phase, review, answer, truncated = false }: LoopState,
  context: readonly LLMMessage[],
  calls: readonly TurnCall[],
): Turn {
  return {
    session,
    turns: review?.turn ?? 0,
    // Once its tools are done, their results are the last message.
    text: phase === 'completed' ? String(answer?.words ?? '') : textOf(context.at(-2)),
    truncated,
    calls: [...calls],
  }
}

/** The calls that the program is told of, from a history that is read from its newest entry back. */
export async function readCalls(back: AsyncIterable<StoredEntry>): Promise<readonly TurnCall[]> {
  const calls: TurnCall[] = []
  for await (const entry of back) {
    if (countsAnew(entry)) break
    if (entry.kind === 'tool') calls.push(asCall(entry))
  }
  return calls.reverse()
}

/** The same when the history has grown, without reading it again. */
export function addCalls(calls: readonly TurnCall[], entries: readonly StoredEntry[]): readonly TurnCall[] {
  for (const entry of entries) {
    if (countsAnew(entry)) calls = []
    else if (entry.kind === 'tool') calls = [...calls, asCall(copy(entry, 'entry'))]
  }
  return calls
}

/** What the program returned. Nobody else checks it when it is not written in TypeScript. */
export function readReply(returned: unknown): Reply {
  if (returned === undefined || returned === null) return {}
  const { say, last, stop, data } = returned as { say?: unknown; last?: unknown; stop?: unknown; data?: unknown }
  const line = (words: string) => ({ words, ...(data !== undefined ? { data: copy(data, 'data') } : {}) })
  if (typeof stop === 'string') return { halt: line(stop) }
  // Providers refuse an empty message.
  if (typeof say === 'string' && say.trim() !== '') return { say: line(say), last: last === true }
  throw new TypeError('onTurn has to return nothing, { say } with something to say, or { stop } with a reason.')
}

/** How a checkpoint moves it on: words were taken in, what the program said was, or the model answered. */
export function reviewAfter(
  { turn, due, say, last, corrected }: Review = { turn: 0 },
  { said, nudged, heard }: { readonly said: boolean; readonly nudged: boolean; readonly heard: boolean },
): Review {
  // Whatever the program thought of what came before, somebody has spoken since.
  if (said) return { turn: 0 }
  if (heard) return { turn: turn + 1, due: true, corrected }
  return { turn, due, say: nudged ? undefined : say, last, corrected }
}

export function textOf(message: LLMMessage | undefined): string {
  return (message?.content ?? []).map((block) => block.type === 'text' ? block.text : '').join('')
}

/** Turns are counted from these entries on. */
function countsAnew(entry: StoredEntry): boolean {
  return entry.kind === 'said' || entry.kind === 'halt' || (entry.detail?.['opens'] === true && !fromNobody(entry))
}

/**
 * It comes from a session in the background, and that is nobody. One that reports,
 * is given more to do, and reports again could go on like that for ever, with
 * nobody watching.
 */
export function fromBackground({ detail }: NewEntry): boolean {
  return detail?.['from'] !== undefined
}

/** The same of what has come of a list of steps, which the lead may have handed in itself. */
export function fromNobody(line: NewEntry): boolean {
  return fromBackground(line) || isOfList(line)
}

/** What came of a list, or where it stands. With an `id`, only of that one. */
export function isOfList({ kind, detail }: NewEntry, id?: string): boolean {
  return kind !== 'steps' && detail?.['steps'] !== undefined && (id === undefined || detail['steps'] === id)
}

/** The number of the last turn, from a history that is read from its newest entry back. */
export async function lastTurn(back: AsyncIterable<StoredEntry>): Promise<number> {
  for await (const entry of back) {
    if (countsAnew(entry)) break
    const turn = entry.detail?.['turn'] as number | undefined
    if (turn !== undefined) return turn
  }
  return 0
}

function asCall(entry: StoredEntry): TurnCall {
  return { ...asEntry(entry) as ToolEntry, turn: entry.detail?.['turn'] as number }
}
