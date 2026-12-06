/**
 * Live check of run management: runs the sample template's plan end to end on
 * a real, signed-in agent. Uses the agent's own sign-in and spends real quota;
 * never runs in CI.
 *
 *   npx tsx scripts/live-run.ts --agent codex
 *   npx tsx scripts/live-run.ts --agent claude
 *
 * The project goes in a new folder under the system temp directory, with every
 * permission granted. The script prints each workline's state changes, then the
 * final states, conclusions, and files, and exits 0 only when every workline
 * completed. The folder is kept for inspection.
 */
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  AgentRegistry,
  loadTemplate,
  ProjectStore,
  RunManager,
  savePlanAndBriefs,
  templateToPlan,
  type WorklineState,
} from '../src/index.js'

const { values } = parseArgs({
  options: {
    agent: { type: 'string', default: 'codex' },
    goal: { type: 'string', default: 'Explain what a passkey is and how it replaces a password, for a small team that runs its own login service.' },
    'timeout-min': { type: 'string', default: '30' },
  },
})
const agent = values.agent === 'claude' || values.agent === 'claude-code' ? 'claude' : values.agent === 'codex' ? 'codex' : undefined
if (!agent) throw new Error('--agent must be codex or claude')

const base = await mkdtemp(path.join(tmpdir(), 'oma-live-run-'))
const store = new ProjectStore(path.join(base, 'projects'))
const agents = new AgentRegistry({ settingsFile: path.join(base, 'settings.json') })
const sampleDir = fileURLToPath(new URL('../sample-template', import.meta.url))
const template = await loadTemplate(sampleDir)

const project = await store.create({ name: 'Live run', goal: values.goal, instructions: 'Keep every deliverable short.' })
const assignees = Object.fromEntries(template.worklines.map((w) => [w.id, agent]))
await savePlanAndBriefs(project.dir, templateToPlan(template, { goal: values.goal, projectDir: project.dir, assignees, inputs: { audience: 'Backend engineers new to the topic' } }))

const manager = new RunManager({ store, agents, templateDirs: [path.dirname(sampleDir)] })
const run = await manager.project(project.project.id)
await run.updateSettings({ templateId: template.id })

const started = Date.now()
const last = new Map<string, WorklineState>()
manager.subscribe((update) => {
  if (update.type !== 'workline') return
  const w = update.workline
  const step = w.currentStep ? ` (${w.currentStep.slice(0, 60)})` : ''
  if (last.get(w.id) !== w.state) {
    last.set(w.id, w.state)
    console.log(`${((Date.now() - started) / 1000).toFixed(0).padStart(4)}s  ${w.id.padEnd(10)} ${w.state}${step}`)
  }
})

console.log(`Project folder: ${project.dir}`)
await run.start()

const deadline = started + Number(values['timeout-min']) * 60_000
for (;;) {
  const view = run.view()
  const stuck = view.worklines.filter((w) => w.state === 'needs_you')
  if (view.done || stuck.length > 0 || Date.now() > deadline) break
  await new Promise((r) => setTimeout(r, 1_000))
}

const view = run.view()
console.log('\nResult')
for (const w of view.worklines) {
  const files = await readdir(w.outputDir).catch(() => [])
  console.log(`- ${w.id}: ${w.state}, ${w.attempts} attempt(s), ${w.toolCalls} tool calls`)
  if (w.conclusion) console.log(`  conclusion: ${w.conclusion}`)
  if (w.attention) console.log(`  attention: ${JSON.stringify(w.attention)}`)
  console.log(`  files: ${files.filter((f) => !f.startsWith('.')).join(', ') || '(none)'}`)
}
console.log(`\nActivity: ${(await run.activity()).map((e) => e.type).join(', ')}`)
await manager.close()
process.exit(view.done && view.worklines.every((w) => w.state === 'completed') ? 0 : 1)
