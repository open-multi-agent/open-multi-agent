/**
 * Ad-hoc driver check: npx tsx src/try-driver.mts <claude|codex|dsh> <cwd> "<prompt>" [effort]
 * Prints every structured step as it arrives, then the outcome.
 */
import { mkdirSync } from 'node:fs'
import { getDriver } from './drivers/index.mts'
import type { AgentId } from './drivers/types.mts'

const [id, cwd, prompt, effort] = process.argv.slice(2)
mkdirSync(cwd, { recursive: true })
const run = getDriver(id as AgentId).run({ prompt, cwd, effort, idleTimeoutMs: 600_000 })
for await (const step of run.steps) console.log('STEP', JSON.stringify(step).slice(0, 240))
const outcome = await run.done
console.log('OUTCOME', JSON.stringify(outcome, null, 2))
