/**
 * One workline as OMA sees it: a `process` backend task. Reads the task prompt
 * on stdin, runs the CLI agent with a structured-step driver, accepts the
 * deliverable (script checks, then a reviewer agent on the rubric), redoes the
 * work once with the reasons if it fails, and exits non-zero when it still
 * fails so OMA skips the dependents.
 *
 * stdout: what dependents and the coordinator see (summary + acceptance + deliverable text)
 * <cwd>/.oma/steps.jsonl: every structured step, as a workline view would tail it
 * <cwd>/.oma/acceptance.json: the acceptance record
 *
 * node --import tsx src/workline-run.mts --agent codex --line market --template <dir> --deliverable <file>
 *      [--effort high] [--judge codex] [--judge-effort low]
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { CliLLMAdapter } from './cli-llm-adapter.mts'
import { getDriver } from './drivers/index.mts'
import type { AgentId, RunOutcome } from './drivers/types.mts'
import { loadTemplate, scriptCheck } from './template.mts'

const { values } = parseArgs({
  options: {
    agent: { type: 'string' },
    line: { type: 'string' },
    template: { type: 'string' },
    deliverable: { type: 'string' },
    effort: { type: 'string' },
    judge: { type: 'string', default: 'codex' },
    'judge-effort': { type: 'string', default: 'low' },
    'max-redo': { type: 'string', default: '1' },
  },
})

const prompt = readFileSync(0, 'utf8')
const cwd = process.cwd()
const oma = path.join(cwd, '.oma')
mkdirSync(oma, { recursive: true })
const stepsFile = path.join(oma, 'steps.jsonl')
const template = loadTemplate(values.template!)
const rules = template.acceptance.worklines[values.line!] ?? {}
const deliverable = path.resolve(cwd, values.deliverable!)

async function attempt(n: number, text: string): Promise<RunOutcome> {
  const run = getDriver(values.agent as AgentId).run({ prompt: text, cwd, effort: values.effort, idleTimeoutMs: 600_000 })
  for await (const step of run.steps) appendFileSync(stepsFile, JSON.stringify({ t: Date.now(), attempt: n, ...step }) + '\n')
  return run.done
}

async function review(): Promise<{ pass: boolean; failures: string[]; raw?: string }> {
  const scripted = scriptCheck(deliverable, rules.script)
  if (scripted.length > 0) return { pass: false, failures: scripted.map((f) => `[script] ${f}`) }
  if (!rules.rubric?.length) return { pass: true, failures: [] }
  const judge = new CliLLMAdapter({ agent: values.judge as 'claude' | 'codex', effort: values['judge-effort'], cwd: path.join(oma, 'judge') })
  mkdirSync(path.join(oma, 'judge'), { recursive: true })
  const content = readFileSync(deliverable, 'utf8').slice(0, 40_000)
  const res = await judge.chat(
    [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: [
              'Review this deliverable against the checklist. A criterion passes only if the document clearly meets it.',
              'Reply with JSON only: {"results":[{"criterion":string,"pass":boolean,"why":string}]}',
              '',
              'Checklist:',
              ...rules.rubric.map((r, i) => `${i + 1}. ${r}`),
              '',
              '--- deliverable ---',
              content,
            ].join('\n'),
          },
        ],
      },
    ],
    { model: 'reviewer', systemPrompt: 'You are a strict reviewer. Output JSON only.' },
  )
  const raw = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
  try {
    const json = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as { results: Array<{ criterion: string; pass: boolean; why: string }> }
    const failures = json.results.filter((r) => !r.pass).map((r) => `[rubric] ${r.criterion}: ${r.why}`)
    return { pass: failures.length === 0 && json.results.length === rules.rubric.length, failures, raw }
  } catch {
    return { pass: false, failures: ['[rubric] reviewer reply was not valid JSON'], raw }
  }
}

const record: Record<string, unknown> = { line: values.line, agent: values.agent, effort: values.effort ?? 'cli default', attempts: [] as unknown[] }
let outcome = await attempt(1, prompt)
let verdict = outcome.ok ? await review() : { pass: false, failures: [`[run] ${outcome.error?.classification.category}: ${outcome.error?.raw.slice(0, 300)}`] }
;(record.attempts as unknown[]).push({ n: 1, ok: outcome.ok, durationMs: outcome.durationMs, error: outcome.error?.classification, verdict })

const maxRedo = Number(values['max-redo'])
for (let n = 2; n <= 1 + maxRedo && !verdict.pass && outcome.error?.classification.category !== 'auth' && outcome.error?.classification.category !== 'quota'; n++) {
  const redo = [
    prompt,
    '',
    'Your previous attempt did not pass acceptance. Fix every point below and overwrite the deliverable file:',
    ...verdict.failures.map((f) => `- ${f}`),
  ].join('\n')
  outcome = await attempt(n, redo)
  verdict = outcome.ok ? await review() : { pass: false, failures: [`[run] ${outcome.error?.classification.category}: ${outcome.error?.raw.slice(0, 300)}`] }
  ;(record.attempts as unknown[]).push({ n, ok: outcome.ok, durationMs: outcome.durationMs, error: outcome.error?.classification, verdict })
}
record.accepted = verdict.pass
writeFileSync(path.join(oma, 'acceptance.json'), JSON.stringify(record, null, 2))

let body = ''
try {
  body = readFileSync(deliverable, 'utf8')
} catch {
  // not written
}
if (!verdict.pass) {
  process.stderr.write(`workline ${values.line} failed acceptance:\n${verdict.failures.join('\n')}\n`)
  process.exit(1)
}
process.stdout.write(
  [`Deliverable: ${deliverable}`, `Acceptance: PASS (attempts: ${(record.attempts as unknown[]).length})`, `Summary: ${outcome.output.trim()}`, '', body.slice(0, 6000)].join('\n'),
)
