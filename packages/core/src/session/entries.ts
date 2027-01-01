/**
 * @fileoverview The history as whoever shows a session gets it.
 */

import type { StoredEntry } from './store.js'
import type { Entry } from './types.js'

/** What of the `detail` is for others too. The rest is only of use to the engine. */
const SHOWN = new Set(['opens', 'midway', 'cut', 'callId', 'tool', 'input', 'ok', 'stopped', 'replaced'])

export function asEntry({ id, at, kind, key, words, data, detail = {} }: StoredEntry): Entry {
  return {
    id,
    at,
    kind,
    ...(key !== undefined ? { key } : {}),
    ...(words !== undefined ? { words } : {}),
    ...(data !== undefined ? { data } : {}),
    ...Object.fromEntries(Object.entries(detail).filter(([name]) => SHOWN.has(name))),
  } as Entry
}
