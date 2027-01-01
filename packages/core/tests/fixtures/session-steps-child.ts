/**
 * The other program in `session-kills-steps.test.ts`: it does one list of steps,
 * or goes on with it, and is killed while at it.
 *
 *   session-steps-child.ts <folder> <address of the model> [forget]
 *
 * In the folder it keeps the list in `list`, one change per line, and its tools
 * note down in `calls` each time they start. With `forget` it reads the list as an
 * engine would that did not write it. `send` needs a yes, which is a file `yes`.
 */

import { existsSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { runSteps } from '../../src/session/step-engine.js'
import type { StepAgent } from '../../src/session/steps.js'
import { agentFor, tool, until } from '../helpers/session-kit.js'
import { LIST, contextOf, listIn } from '../helpers/session-steps-kit.js'

const [folder = '', origin = '', forget] = process.argv.slice(2)

// Straight to the descriptor: what was written before a kill has been written.
const write = (line: unknown, to = 1): void => void writeSync(to, `${JSON.stringify(line)}\n`)
const file = join(folder, 'list')
const list = openSync(file, 'a')
const calls = openSync(join(folder, 'calls'), 'a')

const act = (name: string) => tool(name, async ({ n, ms }, context) => {
  const { step, callId } = contextOf(context)
  write({ step, n, callId, tool: name }, calls)
  write({ event: 'tool' })
  await sleep(Number(ms))
  return `${name} ${String(n)}`
})
const agents: StepAgent[] = ['p', 'q'].map((name) => agentFor({ origin }, { name, customTools: [act('work'), act('send')] }))

const stored = listIn(readFileSync(file, 'utf8'))
const result = await runSteps({
  steps: LIST,
  agents,
  stored: forget ? stored.map(({ progress: _, ...step }) => step) : stored,
  // The model is overloaded now and then.
  limits: { retryDelaysMs: [1, 1, 1, 1] },
  save: ({ steps }) => {
    write(steps, list)
    write({ event: 'saved' })
  },
  onStep: ({ id, state }) => write({ event: 'step', id, state }),
  aroundTool: async ({ tool: { name }, waitFor }, run) => {
    const yes = (): boolean => existsSync(join(folder, 'yes'))
    if (name === 'send' && !yes()) await waitFor(until('somebody says yes', yes, 60_000))
    return run()
  },
})
write({ event: 'end', ok: result.ok, error: result.error?.message })
