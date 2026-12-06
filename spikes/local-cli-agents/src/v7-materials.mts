/**
 * Check 1b: the coordinator plans from project materials it has to open.
 *
 * The goal names a chat screenshot (PNG) and a requirements PDF from
 * fixtures/materials/. The client's constraints exist only inside those files,
 * so a plan can carry them only if the coordinator really read both. Pass: a
 * valid PlanArtifact whose task titles and descriptions carry at least two
 * facts from each file.
 *
 * Variants:
 *   codex-paths    paths in the goal; Codex opens them with its own read-only tools
 *   codex-attach   screenshot attached with `--image`; the PDF by path
 *   codex-inline   screenshot attached with `--image`; the app extracts the PDF text
 *                  and puts it in the goal (`pdftotext` stands in for an in-app extractor)
 *   codex-sidecar  screenshot attached with `--image`; the app writes the extracted PDF
 *                  text to a .txt next to the PDF and lists both paths
 *   claude-paths   paths in the goal; Claude Code opens them with Read
 *   claude-attach  screenshot attached as a stream-json image block; the PDF by path
 *   claude-inline  screenshot attached; PDF text in the goal
 *
 * A variant may be listed more than once to measure how often it passes.
 * npx tsx src/v7-materials.mts [--variants codex-paths,codex-attach,codex-inline] [--effort low] [--label x]
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { OpenMultiAgent } from '../../../packages/core/src/index.js'
import type { PlanArtifact } from '../../../packages/core/src/types.js'
import { CliLLMAdapter } from './cli-llm-adapter.mts'
import { roster, validatePlan } from './plan-check.mts'
import { SPIKE_ROOT, stamp, verdict, workDir, writeResult } from './report.mts'

const { values } = parseArgs({
  options: {
    variants: { type: 'string', default: 'codex-paths,codex-attach,claude-paths,claude-attach' },
    effort: { type: 'string', default: 'low' },
    label: { type: 'string', default: '' },
  },
})

// Materials live in their own folder, as a user's project materials would.
const materials = workDir('v7', `materials-${stamp()}`)
const png = path.join(materials, 'client-chat.png')
const pdf = path.join(materials, 'requirements.pdf')
copyFileSync(path.join(SPIKE_ROOT, 'fixtures', 'materials', 'client-chat.png'), png)
copyFileSync(path.join(SPIKE_ROOT, 'fixtures', 'materials', 'requirements.pdf'), pdf)

const IMAGE_FACTS: Array<[string, RegExp]> = [
  ['budget EUR 340,000', /340[,.\s]?000|340\s?k\b|€\s?340/i],
  ['pilot city Utrecht', /Utrecht/i],
  ['board decision on 15 March 2027', /15\s*March\s*2027|March\s*15,?\s*2027|2027-03-15/i],
  ['no direct contact with installers', /\b(not|no|never|avoid|without)\b[^.\n]{0,50}\binstallers?\b/i],
]
const PDF_FACTS: Array<[string, RegExp]> = [
  ['Poland in scope', /Poland|Polish/i],
  ['United Kingdom excluded', /\b(exclud\w*|not|no|out of scope)\b[^.\n]{0,50}(United Kingdom|\bUK\b)|(United Kingdom|\bUK\b)[^.\n]{0,50}\b(exclud\w*|out of scope)/i],
  ['1970s apartment blocks', /1970/],
  ['R290 monobloc only', /R-?290/i],
  ['memo at most 6 pages', /\b(6|six)[- ]pages?\b/i],
]

type Mode = 'paths' | 'attach' | 'inline' | 'sidecar'

function goalFor(mode: Mode): string {
  const lines = [
    'Our client Nordwind Heating asked us for a study. Their scope and constraints are only in the two materials below.',
    'Open both before planning, and carry every constraint that affects a task into that task\'s description.',
    mode === 'paths' ? `- ${png}: screenshot of the client's chat message.` : '- The attached screenshot: the client\'s chat message.',
  ]
  if (mode === 'sidecar') {
    const txt = pdf.replace(/\.pdf$/, '.txt')
    writeFileSync(txt, execFileSync('pdftotext', ['-layout', pdf, '-'], { encoding: 'utf8' }))
    lines.push(`- ${pdf}: the client's requirements document (PDF). Its extracted text is in ${txt}.`)
  } else if (mode === 'inline') {
    // Stands in for the workbench extracting text itself (pdf.js or similar) instead of hoping the CLI finds a PDF tool.
    const text = execFileSync('pdftotext', ['-layout', pdf, '-'], { encoding: 'utf8' }).trim()
    lines.push(`- ${pdf}: the client's requirements document (PDF). Its text, extracted for you:`, '', ', text, ')
  } else {
    lines.push(`- ${pdf}: the client's requirements document (PDF).`)
  }
  return lines.join('\n')
}

interface VariantResult {
  variant: string
  ok: boolean
  durationMs: number
  errors: string[]
  stats?: Record<string, number>
  imageFacts?: string[]
  pdfFacts?: string[]
  tasks?: Array<{ title: string; assignee?: string; description: string }>
  calls?: unknown
  error?: string
  rawDecomposition?: string
}

async function runVariant(variant: string): Promise<VariantResult> {
  const [agent, mode] = variant.split('-') as ['claude' | 'codex', Mode]
  const attach = mode !== 'paths'
  const adapter = new CliLLMAdapter({
    agent,
    effort: values.effort,
    cwd: workDir('v7', `coordinator-${variant}-${stamp()}`),
    readDirs: [materials],
    ...(attach ? { images: [png] } : {}),
  })
  const t0 = Date.now()
  const names = roster('v7', true).map((a) => a.name)
  try {
    const oma = new OpenMultiAgent({ defaultModel: 'coordinator' })
    const team = oma.createTeam(`v7-${variant}`, { name: `v7-${variant}`, agents: roster('v7', true) })
    const preview = await oma.runTeam(team, goalFor(mode), { planOnly: true, coordinator: { adapter } })
    if (preview.planOnly !== true) {
      // OMA could not parse a task array from the coordinator (it retries once) and fell out of plan-only mode.
      const d = preview.agentResults.get('coordinator:decompose')
      return {
        variant, ok: false, durationMs: Date.now() - t0, errors: ['coordinator reply did not parse as a task array'],
        error: `keys=${[...preview.agentResults.keys()].join(',')} success=${preview.success} ${d?.errorInfo?.kind ?? ''} ${d?.errorInfo?.message ?? ''}`.trim(),
        rawDecomposition: d?.output?.slice(0, 3000), calls: adapter.calls,
      }
    }
    const artifact: PlanArtifact = oma.createPlanArtifact(preview)
    const { errors, stats } = validatePlan(artifact, names)
    const text = artifact.tasks.map((t) => `${t.title}\n${t.description}`).join('\n')
    const imageFacts = IMAGE_FACTS.filter(([, re]) => re.test(text)).map(([n]) => n)
    const pdfFacts = PDF_FACTS.filter(([, re]) => re.test(text)).map(([n]) => n)
    return {
      variant,
      ok: errors.length === 0 && imageFacts.length >= 2 && pdfFacts.length >= 2,
      durationMs: Date.now() - t0,
      errors,
      stats,
      imageFacts,
      pdfFacts,
      tasks: artifact.tasks.map((t) => ({ title: t.title, assignee: t.assignee, description: t.description })),
      calls: adapter.calls,
    }
  } catch (err) {
    return { variant, ok: false, durationMs: Date.now() - t0, errors: [], error: (err as Error).message, calls: adapter.calls }
  }
}

const results: VariantResult[] = []
for (const v of values.variants!.split(',').map((s) => s.trim()).filter(Boolean)) {
  console.log(`\n=== ${v} (effort ${values.effort})`)
  const r = await runVariant(v)
  results.push(r)
  console.log(
    `${verdict(r.ok)} ${r.durationMs}ms ${JSON.stringify(r.stats ?? {})} image=${JSON.stringify(r.imageFacts ?? [])} pdf=${JSON.stringify(r.pdfFacts ?? [])} ${r.error ?? r.errors.join('; ')}`,
  )
  for (const c of (r.calls as Array<{ actions?: string[] }> | undefined) ?? []) {
    for (const a of c.actions ?? []) console.log(`  action: ${a.replace(/\s+/g, ' ').slice(0, 400)}`)
  }
}
const tally = new Map<string, { pass: number; runs: number }>()
for (const r of results) {
  const t = tally.get(r.variant) ?? { pass: 0, runs: 0 }
  t.runs++
  if (r.ok) t.pass++
  tally.set(r.variant, t)
}
console.log(`\n${[...tally].map(([v, t]) => `${v}: ${t.pass}/${t.runs} pass`).join('  ')}`)
console.log(`evidence: ${writeResult(`v7-materials${values.label ? `-${values.label}` : ''}-${stamp()}`, { effort: values.effort, tally: Object.fromEntries(tally), results })}`)
