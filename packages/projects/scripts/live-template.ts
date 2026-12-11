/**
 * Runs a project template end to end on signed-in CLI agents, with the
 * building blocks that exist today: the coordinator writes the briefs
 * (`Coordinator.planProject`), OMA runs the frozen plan (`runFromPlan`) with
 * each workline on `worklineBackend`, and every workline is accepted as soon
 * as it finishes: the template's script checks, then the rubric through
 * `Coordinator.review`. A workline that fails acceptance is redone once with
 * the reasons; if it fails again, OMA skips the worklines that depend on it.
 * It calls real agents and uses their quota, so it is not part of `npm test`.
 *
 *   npm run live:template -w @open-multi-agent/projects -- --goal "..." [--agent codex] [--coordinator codex]
 *     [--template templates/research-consulting] [--input id=value ...] [--assign line=agent,...]
 *     [--worker-effort high] [--dir /tmp/somewhere] [--label run1]
 *
 * --agent is the workline agent (codex or claude-code); --coordinator also
 * reviews (codex or claude). The project folder is created under the system
 * temp directory unless --dir is given. It prints one line per event and
 * writes `.oma/live-template.json` in the project folder: timings, attempts,
 * and every acceptance result. A coordinator planning reply that could not be
 * used is saved whole as `.oma/plan-reply-<n>.txt`, then planning is asked
 * once more.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { OpenMultiAgent, type AgentConfig, type AgentRunResult, type PlanArtifact } from '@open-multi-agent/core'
import {
  createCoordinator,
  installWorklineSkills,
  isCoordinatorError,
  loadTemplate,
  savePlanAndBriefs,
  startWorkline,
  worklineBackend,
  worklineOutputDir,
  type ProjectTemplate,
  type ScriptCheck,
  type TemplateWorkline,
  type LocalWorklineAgentId,
} from '../src/index.js'

const { values } = parseArgs({
  options: {
    template: { type: 'string', default: fileURLToPath(new URL('../templates/research-consulting/', import.meta.url)) },
    goal: { type: 'string' },
    input: { type: 'string', multiple: true, default: [] },
    agent: { type: 'string', default: 'codex' },
    assign: { type: 'string', default: '' },
    coordinator: { type: 'string', default: 'codex' },
    'worker-effort': { type: 'string' },
    'max-redo': { type: 'string', default: '1' },
    dir: { type: 'string' },
    label: { type: 'string', default: '' },
  },
})

const WORKER_AGENTS = ['codex', 'claude-code'] as const
const isWorker = (value: string): value is LocalWorklineAgentId => (WORKER_AGENTS as readonly string[]).includes(value)
if (!values.goal?.trim()) throw new Error('--goal is required')
if (values.coordinator !== 'codex' && values.coordinator !== 'claude') throw new Error('--coordinator must be codex or claude')
if (!isWorker(values.agent!)) throw new Error('--agent must be codex or claude-code')

const template: ProjectTemplate = await loadTemplate(resolve(values.template!))
const goal = values.goal.trim()
const maxRedo = Number(values['max-redo'])
const effort = values['worker-effort']
const assign: Record<string, LocalWorklineAgentId> = Object.fromEntries(template.worklines.map((w) => [w.id, values.agent as LocalWorklineAgentId]))
for (const pair of values.assign!.split(',').filter(Boolean)) {
  const [id, agent] = pair.split('=')
  if (!id || !agent || !assign[id] || !isWorker(agent)) throw new Error(`--assign: bad entry "${pair}"`)
  assign[id] = agent
}
const inputs: Record<string, string | string[]> = {}
for (const pair of values.input!) {
  const at = pair.indexOf('=')
  const id = pair.slice(0, at)
  const input = template.inputs.find((candidate) => candidate.id === id)
  if (at < 1 || !input) throw new Error(`--input: unknown input in "${pair}"`)
  inputs[id] = input.kind === 'files' ? pair.slice(at + 1).split(',').map((p) => resolve(p)) : pair.slice(at + 1)
}

const projectDir = values.dir
  ? resolve(values.dir)
  : await mkdtemp(join(tmpdir(), `oma-live-template-${template.id}${values.label ? `-${values.label}` : ''}-`))
const stateDir = join(projectDir, '.oma')
mkdirSync(stateDir, { recursive: true })
const t0 = Date.now()
// Ctrl-C or SIGTERM stops the run: OMA kills each workline's process group, a
// redo in progress is stopped, and coordinator calls in flight are cancelled.
const stopRun = new AbortController()
const redos = new Set<{ stop(): Promise<void> }>()
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.log(`\n${signal}: stopping the run`)
    stopRun.abort()
    coordinatorRef?.restart()
    for (const run of redos) void run.stop()
    setTimeout(() => process.exit(130), 10_000).unref()
  })
}
let coordinatorRef: { restart(): void } | undefined
const seconds = (ms: number): string => `${(ms / 1000).toFixed(0)}s`
const log = (line: string): void => console.log(`${seconds(Date.now() - t0).padStart(6)}  ${line}`)

// ---------------------------------------------------------------------------
// Acceptance: script checks, then the rubric through the reviewer.

interface CheckResult {
  readonly check: string
  readonly pass: boolean
  readonly reason?: string
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
/** Latin words count one each; two CJK characters count as one word; URLs are skipped. */
function countWords(text: string): number {
  const plain = text.replace(/https?:\/\/[^\s)\]>"']+/g, ' ')
  const cjk = (plain.match(CJK) ?? []).length
  return (plain.replace(CJK, ' ').match(/[\p{L}\p{N}][\p{L}\p{N}'’.,-]*/gu) ?? []).length + Math.ceil(cjk / 2)
}

function runScript(script: string, cwd: string): Promise<CheckResult> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(template.dir, script)], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr.on('data', (d: Buffer) => (out += d.toString()))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, 180_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      const reason = timedOut ? 'the check did not finish within 180 s' : out.trim() || `exit code ${code}`
      done({ check: script, pass: code === 0 && !timedOut, ...(code === 0 && !timedOut ? {} : { reason }) })
    })
  })
}

function fileRules(check: ScriptCheck, workline: TemplateWorkline, cwd: string): CheckResult {
  const file = check.file ?? workline.outputs[0]!
  const name = `rules on ${file}`
  const path = join(cwd, file)
  if (!existsSync(path)) return { check: name, pass: false, reason: `${file} was not written` }
  const text = readFileSync(path, 'utf8')
  const problems: string[] = []
  const words = countWords(text)
  const headings = (text.match(/^#{1,4}\s+\S/gm) ?? []).length
  const links = new Set(text.match(/https?:\/\/[^\s)\]>"'|]+/g) ?? []).size
  if (check.minWords !== undefined && words < check.minWords) problems.push(`${words} words, needs at least ${check.minWords}`)
  if (check.maxWords !== undefined && words > check.maxWords) problems.push(`${words} words, limit ${check.maxWords}`)
  if (check.minHeadings !== undefined && headings < check.minHeadings) problems.push(`${headings} headings, needs at least ${check.minHeadings}`)
  if (check.minLinks !== undefined && links < check.minLinks) problems.push(`${links} distinct links, needs at least ${check.minLinks}`)
  if (check.requireTable && !/^\s*\|.+\|\s*$\n^\s*\|\s*:?-{3,}/m.test(text)) problems.push('no Markdown table')
  for (const mention of check.mustMention ?? []) if (!text.includes(mention)) problems.push(`does not mention ${mention}`)
  return { check: name, pass: problems.length === 0, ...(problems.length ? { reason: `${file}: ${problems.join('; ')}` } : {}) }
}

const coordinator = createCoordinator(
  { kind: 'cli', agent: values.coordinator, ...(effort ? { workerEffort: effort } : {}) },
  { cwd: join(stateDir, 'coordinator') },
)
mkdirSync(join(stateDir, 'coordinator'), { recursive: true })
coordinatorRef = coordinator

async function accept(workline: TemplateWorkline, brief: string): Promise<{ pass: boolean; results: CheckResult[]; ms: number }> {
  const started = Date.now()
  const cwd = worklineOutputDir(workline.id, projectDir)
  const rules = template.acceptance.worklines[workline.id]
  const results: CheckResult[] = []
  for (const check of rules?.script ?? []) results.push(check.run ? await runScript(check.run, cwd) : fileRules(check, workline, cwd))
  if (results.every((r) => r.pass) && rules && rules.rubric.length > 0) {
    try {
      const files = workline.outputs.map((file) => join(cwd, file))
      const verdict = await coordinator.review({
        deliverable: files[0]!,
        checklist: rules.rubric,
        brief: `${brief}\n\nThis workline's files, all in the same folder; open each one the checklist mentions:\n${files.map((f) => `- ${f}`).join('\n')}`,
      })
      for (const item of verdict.results) results.push({ check: `rubric: ${item.criterion}`, pass: item.pass, reason: item.why })
    } catch (error) {
      results.push({ check: 'rubric', pass: false, reason: `review failed: ${(error as Error).message}` })
    }
  }
  return { pass: results.every((r) => r.pass), results, ms: Date.now() - started }
}

// ---------------------------------------------------------------------------
// Plan: the coordinator writes a brief per workline; the structure is the template's.

for (const workline of template.worklines) {
  const cwd = worklineOutputDir(workline.id, projectDir)
  mkdirSync(cwd, { recursive: true })
  await installWorklineSkills(template, workline.id, cwd)
}
const rosterAgents = [...new Set(Object.values(assign))].map((name) => ({
  name,
  description: name === 'codex' ? 'Codex CLI agent with web search.' : 'Claude Code CLI agent with web search.',
}))
log(`project ${projectDir}`)
log(`coordinator (${values.coordinator}) writing briefs`)
const planStarted = Date.now()
const planInput = {
  goal,
  agents: rosterAgents,
  template,
  assignees: assign,
  inputs,
  projectDir,
  ...(inputs.materials && Array.isArray(inputs.materials) ? { materials: inputs.materials } : {}),
  signal: stopRun.signal,
}
// Every unusable planning reply is saved whole to .oma/plan-reply-<n>.txt and
// listed in the record, so a failed plan can be diagnosed from the reply itself.
const planFailures: { code: string; message: string; details: readonly string[]; replyFile?: string }[] = []
async function planOnce(): Promise<PlanArtifact> {
  try {
    return await coordinator.planProject(planInput)
  } catch (error) {
    if (isCoordinatorError(error) && error.reply !== undefined) {
      const replyFile = join(stateDir, `plan-reply-${planFailures.length + 1}.txt`)
      writeFileSync(replyFile, error.reply)
      planFailures.push({ code: error.code, message: error.message, details: error.details, replyFile })
      log(`coordinator reply saved to ${replyFile}`)
    }
    throw error
  }
}
let plan: PlanArtifact
try {
  plan = await planOnce()
} catch (error) {
  // The cause of an unusable planning reply is not known yet (the replies are
  // saved above for that). It has been intermittent, so ask once more rather
  // than lose a long run.
  if (!isCoordinatorError(error) || error.code !== 'reply_invalid' || stopRun.signal.aborted) throw error
  log(`coordinator reply was not usable (${error.message}); asking once more`)
  plan = await planOnce()
}
const planMs = Date.now() - planStarted
await savePlanAndBriefs(projectDir, plan)
log(`plan in ${seconds(planMs)}: ${plan.tasks.map((t) => `${t.id}${t.dependsOn ? `<-${t.dependsOn.join('+')}` : ''}@${t.assignee}`).join(', ')}`)

// ---------------------------------------------------------------------------
// Run: one roster entry per workline, so each has its own working directory.

interface Attempt {
  n: number
  startedAt: number
  endedAt: number
  ok: boolean
  error?: string
  acceptance?: { pass: boolean; results: CheckResult[]; ms: number }
}
const record: Record<string, { agent: string; attempts: Attempt[]; accepted: boolean }> = {}
const prompts = new Map<string, string>()

async function redo(workline: TemplateWorkline, prompt: string, eventsFile: string, n: number): Promise<Attempt> {
  const startedAt = Date.now()
  const limit = (workline.limits.maxMinutes ?? 30) * 2 * 60_000
  const run = startWorkline({
    agent: assign[workline.id]!,
    prompt,
    cwd: worklineOutputDir(workline.id, projectDir),
    ...(effort ? { effort } : {}),
    trackFiles: false,
    onEvent: (event) => appendFileSync(eventsFile, `${JSON.stringify({ attempt: n, ...event })}\n`),
  })
  const timer = setTimeout(() => void run.stop(), limit)
  redos.add(run)
  let result
  try {
    for await (const _ of run.events) {
      // drained; onEvent already wrote each one
    }
    result = await run.done
  } finally {
    clearTimeout(timer)
    redos.delete(run)
  }
  return { n, startedAt, endedAt: Date.now(), ok: result.ok, ...(result.ok ? {} : { error: result.error ?? result.reason }) }
}

const roster: AgentConfig[] = template.worklines.map((workline) => {
  const runDir = join(stateDir, 'runs', workline.id)
  mkdirSync(runDir, { recursive: true })
  const eventsFile = join(runDir, 'events.jsonl')
  record[workline.id] = { agent: assign[workline.id]!, attempts: [], accepted: false }
  let startedAt = 0
  return {
    name: workline.id,
    description: workline.name,
    timeoutMs: (workline.limits.maxMinutes ?? 30) * 2 * 60_000,
    backend: worklineBackend({
      agent: assign[workline.id]!,
      cwd: worklineOutputDir(workline.id, projectDir),
      eventsFile,
      ...(effort ? { effort } : {}),
      trackFiles: false,
    }),
    beforeRun: (context) => {
      startedAt = Date.now()
      prompts.set(workline.id, context.prompt)
      log(`start ${workline.id} on ${assign[workline.id]}`)
      return context
    },
    afterRun: async (result: AgentRunResult): Promise<AgentRunResult> => {
      const lineRecord = record[workline.id]!
      const brief = plan.tasks.find((t) => t.id === workline.id)!.description
      let attempt: Attempt = { n: 1, startedAt, endedAt: Date.now(), ok: result.success, ...(result.success ? {} : { error: result.output.slice(0, 500) }) }
      log(`done ${workline.id} attempt 1 in ${seconds(attempt.endedAt - startedAt)} ok=${attempt.ok}`)
      if (attempt.ok) attempt.acceptance = await accept(workline, brief)
      lineRecord.attempts.push(attempt)
      while (attempt.ok && !attempt.acceptance!.pass && attempt.n <= maxRedo) {
        const reasons = attempt.acceptance!.results.filter((r) => !r.pass).map((r) => `- ${r.check}: ${r.reason ?? ''}`)
        log(`${workline.id} failed acceptance; redo:\n${reasons.join('\n')}`)
        const prompt = [
          prompts.get(workline.id) ?? brief,
          '',
          'Your previous attempt did not pass acceptance. Fix every point below in place, keep what already passes, and overwrite the files:',
          ...reasons,
        ].join('\n')
        attempt = await redo(workline, prompt, eventsFile, attempt.n + 1)
        log(`done ${workline.id} attempt ${attempt.n} in ${seconds(attempt.endedAt - attempt.startedAt)} ok=${attempt.ok}`)
        if (attempt.ok) attempt.acceptance = await accept(workline, brief)
        lineRecord.attempts.push(attempt)
      }
      lineRecord.accepted = attempt.ok && attempt.acceptance?.pass === true
      log(`${workline.id} ${lineRecord.accepted ? 'ACCEPTED' : 'NOT ACCEPTED'} after ${lineRecord.attempts.length} attempt(s)`)
      writeFileSync(join(runDir, 'acceptance.json'), `${JSON.stringify(lineRecord, null, 2)}\n`)
      if (lineRecord.accepted) return result
      const failed = attempt.acceptance?.results.filter((r) => !r.pass).map((r) => `${r.check}: ${r.reason}`) ?? [attempt.error ?? 'failed']
      return { ...result, success: false, output: `Workline ${workline.id} did not pass acceptance:\n${failed.join('\n')}` }
    },
  }
})

const oma = new OpenMultiAgent({ defaultModel: 'external', maxConcurrency: template.worklines.length })
const team = oma.createTeam(template.id, { name: template.id, agents: roster, sharedMemory: false })
const runPlan: PlanArtifact = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, assignee: task.id })) }
const result = await oma.runFromPlan(team, runPlan, { abortSignal: stopRun.signal })

// ---------------------------------------------------------------------------
// Project acceptance and the result card.

const missing = template.deliverables
  .filter((d) => d.required && !existsSync(join(worklineOutputDir(d.workline, projectDir), d.path)))
  .map((d) => `${d.workline}/${d.path}`)
const allAccepted = template.worklines.every((w) => record[w.id]!.accepted)
const projectPass = result.success && allAccepted && (!template.acceptance.project.requireAllDeliverables || missing.length === 0)
let summary = ''
if (allAccepted) {
  try {
    summary = await coordinator.summarize({
      goal,
      worklines: template.worklines.map((w) => ({
        id: w.id,
        title: w.name,
        status: 'done' as const,
        agent: assign[w.id]!,
        deliverables: w.outputs.map((file) => join(worklineOutputDir(w.id, projectDir), file)),
      })),
    })
    writeFileSync(join(projectDir, 'summary.md'), `${summary}\n`)
  } catch (error) {
    summary = `summary failed: ${(error as Error).message}`
  }
}

const words = (path: string): number | null => (existsSync(path) && path.endsWith('.md') ? countWords(readFileSync(path, 'utf8')) : null)
const lines = template.worklines.map((w) => {
  const r = record[w.id]!
  const first = r.attempts[0]
  const last = r.attempts.at(-1)
  return {
    id: w.id,
    agent: r.agent,
    accepted: r.accepted,
    attempts: r.attempts.length,
    startedAtS: first ? Math.round((first.startedAt - t0) / 1000) : null,
    endedAtS: last ? Math.round((last.endedAt - t0) / 1000) : null,
    agentMinutes: Number((r.attempts.reduce((sum, a) => sum + (a.endedAt - a.startedAt), 0) / 60_000).toFixed(1)),
    maxMinutes: w.limits.maxMinutes ?? null,
    files: Object.fromEntries(w.outputs.map((file) => [file, words(join(worklineOutputDir(w.id, projectDir), file))])),
    failedChecks: (last?.acceptance?.results ?? []).filter((c) => !c.pass),
  }
})
const report = {
  template: template.id,
  goal,
  inputs,
  agents: assign,
  coordinator: values.coordinator,
  workerEffort: effort ?? 'agent default',
  projectDir,
  planMs,
  planFailures,
  totalMs: Date.now() - t0,
  omaSuccess: result.success,
  missingDeliverables: missing,
  projectPass,
  manualChecks: template.acceptance.project.manual,
  lines,
  record,
  summary,
}
writeFileSync(join(stateDir, 'live-template.json'), `${JSON.stringify(report, null, 2)}\n`)
log(`${projectPass ? 'PASS' : 'FAIL'} total ${seconds(report.totalMs)}; plan ${seconds(planMs)}`)
for (const line of lines) {
  log(`  ${line.id}@${line.agent}: ${line.accepted ? 'accepted' : 'NOT accepted'}, ${line.attempts} attempt(s), ${line.agentMinutes} min (cap ${line.maxMinutes}), words ${JSON.stringify(line.files)}`)
}
console.log(`\nproject: ${projectDir}\nrecord: ${join(stateDir, 'live-template.json')}`)
process.exitCode = projectPass ? 0 : 1
