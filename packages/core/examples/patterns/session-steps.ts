/**
 * Session: A List of Steps, a Restart, and the Same List Again
 *
 * Three agents write the notes of a release. Two of them begin at once, and the
 * third one needs what they have found. The program ends when only one of them is
 * done. The next one hands in the same list, and what was done is not done again.
 *
 * Sessions are experimental, see docs/sessions.md.
 *
 * Run:
 *   npx tsx packages/core/examples/patterns/session-steps.ts
 *
 * Prerequisites:
 *   Node 22.13 or later. The models are scripts, so there is no key and no request.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { OpenMultiAgent, type Step, type Team, type TeamSession } from '../../src/next.js'
import type { LLMAdapter } from '../../src/types.js'

// ---------------------------------------------------------------------------
// The team and its list
// ---------------------------------------------------------------------------

/** Who was asked, in turn. */
const asked: string[] = []

const team: Team = {
  agents: [
    { name: 'analyst', model: 'script', adapter: scriptedModel('analyst', 10, () => 'Lists can be exported.') },
    { name: 'auditor', model: 'script', adapter: scriptedModel('auditor', 300, () => 'Nothing breaks.') },
    { name: 'writer', model: 'script', adapter: scriptedModel('writer', 10, (given) =>
      ['Lists can be exported.', 'Nothing breaks.'].filter((text) => given.includes(text)).join(' ')) },
  ],
}

const steps: readonly Step[] = [
  { id: 'changes', title: 'Changes', assignee: 'analyst', description: 'List what has changed since 1.3.' },
  { id: 'compat', title: 'Compatibility', assignee: 'auditor', description: 'Find what breaks for users.' },
  { id: 'notes', title: 'Notes', assignee: 'writer', description: 'Write the release notes.', dependsOn: ['changes', 'compat'] },
]

// ---------------------------------------------------------------------------
// The program, which runs twice
// ---------------------------------------------------------------------------

const folder = mkdtempSync(join(tmpdir(), 'oma-session-'))

function program(): { readonly oma: OpenMultiAgent; readonly release: TeamSession } {
  const oma = new OpenMultiAgent({ store: join(folder, 'sessions.db') })
  const release = oma.openSession('release-1.4', team)
  release.on((event) => {
    if (event.type === 'step') console.log(`  ${event.step.title}: ${event.step.state}`)
  })
  return { oma, release }
}

try {
  console.log('--- The first program')
  const first = program()
  // It ends as soon as one of the steps is done.
  first.release.on((event) => {
    if (event.type === 'step' && event.step.state === 'done') void first.oma.close()
  })
  await first.release.do(steps).catch((error: Error) => console.log(error.message))
  await first.oma.close()

  console.log('--- The second program')
  const second = program()
  const { ok, output } = await second.release.do(steps)
  console.log(output)

  const again = await second.release.do(steps)
  console.log(`Handed in once more: ${again.doneBefore === undefined ? 'done again' : 'it was done before'}`)
  await second.oma.close()

  // The one that was cut off is asked again, and nobody else.
  if (asked.join() !== 'analyst,auditor,auditor,writer') throw new Error(`These were asked: ${asked.join()}`)
  if (!ok || output !== 'Lists can be exported. Nothing breaks.') throw new Error(`The notes are not right: ${output}`)
} finally {
  rmSync(folder, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// Models that follow a script
// ---------------------------------------------------------------------------

/** Takes a while, and then says something about what it was given. */
function scriptedModel(name: string, ms: number, says: (given: string) => string): LLMAdapter {
  return {
    name: 'script',
    chat: async () => { throw new Error('A session streams.') },
    async *stream(messages, { abortSignal }) {
      asked.push(name)
      await sleep(ms, undefined, { signal: abortSignal })
      const text = says(JSON.stringify(messages))
      yield { type: 'text', data: text }
      yield {
        type: 'done',
        data: {
          id: 'scripted', model: 'script', content: [{ type: 'text', text }], stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      }
    },
  }
}
