/**
 * @fileoverview The history as whoever shows a session gets it.
 */

import type { StoredAsk, StoredEntry } from './store.js'
import type { Ask, Entry } from './types.js'

/** What of the `detail` is for others too. The rest is only of use to the engine. */
const SHOWN = new Set([
  'opens', 'midway', 'cut', 'callId', 'tool', 'input', 'ok', 'stopped', 'unsure', 'askId', 'from', 'replaced', 'steps', 'again', 'code', 'output',
])

/** `ask`: the one that the entry is about, if it is about one. */
export function asEntry({ id, at, kind, step, key, words, data, detail = {} }: StoredEntry, ask?: StoredAsk): Entry {
  const line = { id, at, ...(step !== undefined ? { step } : {}) }
  if (kind === 'ask') return { ...line, kind, ask: asAsk(ask!) }
  return {
    ...line,
    kind,
    ...(key !== undefined ? { key } : {}),
    ...(words !== undefined ? { words } : {}),
    ...(data !== undefined ? { data } : {}),
    ...Object.fromEntries(Object.entries(detail).filter(([name]) => SHOWN.has(name))),
  } as Entry
}

/** An ask without what only the engine has use for. */
export function asAsk({ round: _round, own: _own, agent: _agent, ...ask }: StoredAsk): Ask {
  return ask
}
