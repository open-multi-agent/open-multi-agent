/**
 * @fileoverview What a session hears of those it has started. Each of them tells
 * when it has come to an end, whatever kind of end that is, or when it waits for
 * somebody to agree to something.
 */

import { excerpt } from './asks.js'
import type { Change } from './mirror.js'
import type { NewEntry, NewQueued } from './store.js'

/**
 * What a change means to the session above. It goes into the same commit, so it is
 * told exactly once, and is not lost when that session is not even open. `words` of
 * that one are what it is about, see `jobKey`.
 */
export function toldAbove(change: Change, name: string, above: string, words: readonly string[]): Change['above'] {
  const from = { from: name }
  const jobs = words.length > 0 ? { jobs: words } : {}
  const entries: NewEntry[] = (change.newAsks ?? []).map(({ id, tool, plan }) => ({
    kind: 'report', words: `A person has to agree to "${tool}" with ${excerpt(plan)}.`, detail: { ...from, askId: id },
  }))
  const enqueue: NewQueued[] = [
    // Like a note: in the history from now on, and no reason to wake anybody.
    ...entries.map((entry) => ({ kind: 'note' as const, words: inWords(entry, above) })),
    ...(change.entries ?? []).filter(endsRound).map(({ words, detail }) => ({
      kind: 'report' as const, words, after: true, detail: { ...from, ...jobs, ok: detail?.['last'] !== true },
    })),
    ...(change.state?.error ? [{
      kind: 'report' as const, words: change.state.error.message ?? '', after: true, detail: { ...from, ...jobs, ok: false, failed: true },
    }] : []),
  ]
  return enqueue.length > 0 ? { entries, enqueue } : undefined
}

/** A report as the model of the session above is told of it. */
export function inWords({ words, detail = {} }: NewEntry, above: string): string {
  const { from, askId, ok, failed } = detail
  const who = `Background session "${String(from).slice(above.length + 1)}"`
  if (askId !== undefined) return `${who} goes on, but has handed something in: ${String(words)} This is ask ${String(askId)}.`
  if (failed) return `${who} has stopped before it was done: ${String(words)}`
  const said = words === '' ? 'It had nothing to say.' : `It said:\n${String(words)}`
  return ok ? `${who} has finished. ${said}` : `${who} was told to come to an end, so it may not have done all of it. ${said}`
}

/** The last answer of a round, and not of a step. */
function endsRound({ kind, step, detail }: NewEntry): boolean {
  return kind === 'answer' && step === undefined && !detail?.['midway'] && !detail?.['cut']
}
