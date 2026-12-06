// Loaded with `node --import` in front of the service the desktop tests start.
// It points @open-multi-agent/core at core's sources, as vitest.config.ts does
// for the tests themselves, so the service runs before core has been built.
import { register } from 'node:module'

register('./core-source-hooks.mjs', import.meta.url)
