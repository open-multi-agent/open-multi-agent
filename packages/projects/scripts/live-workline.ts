/**
 * Live checks for the workline drivers against a real, signed-in agent.
 * Uses the agent's own sign-in and spends real quota; never runs in CI.
 *
 *   npm run live:workline -w @open-multi-agent/projects -- --agent claude-code
 *   npm run live:workline -w @open-multi-agent/projects -- --agent codex --checks steps,stop
 *   npm run live:workline -w @open-multi-agent/projects -- --agent claude-code --record tests/fixtures/drivers/claude-code-stream.jsonl
 *
 * Checks (default: all):
 *   steps      a task that plans, edits a file, and runs a shell command; every event type the UI needs arrives
 *   noprompt   writes inside and outside the folder, reaches the network, commits to git, deletes a file;
 *              every effect is verified on disk and the run never stops to ask
 *   interject  a message added mid-run changes what the agent does
 *   stop       a run stuck in `sleep 300` is stopped and nothing of it survives
 *   effort     the same puzzle at a low and a high effort
 *   engine     the steps task through an OMA task graph (process backend and runner)
 *
 * Every run happens in a new folder under the system temp directory, with every
 * permission granted. `--record <file>` saves the agent's raw stdout of the
 * steps check, with the folder path and home directory replaced, as a fixture.
 */
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { OpenMultiAgent } from '@open-multi-agent/core'
import {
  readWorklineEvents,
  startWorkline,
  worklineBackend,
  type WorklineAgentId,
  type WorklineEventRecord,
  type WorklineRun,
} from '../src/index.js'

const { values } = parseArgs({
  options: {
    agent: { type: 'string' },
    checks: { type: 'string', default: 'steps,noprompt,interject,stop,effort,engine' },
    executable: { type: 'string' },
    record: { type: 'string' },
  },
})
const agent = values.agent as WorklineAgentId
if (agent !== 'codex' && agent !== 'claude-code') {
  console.error('--agent codex|claude-code is required')
  process.exit(2)
}
const command = values.executable ?? (agent === 'codex' ? 'codex' : 'claude')
const LOW = 'low'
const HIGH = 'high'

const newFolder = (name: string) => mkdtemp(path.join(tmpdir(), `oma-live-${name}-`))

async function drain(run: WorklineRun, onEvent?: (e: WorklineEventRecord) => Promise<void> | void) {
  const events: WorklineEventRecord[] = []
  for await (const event of run.events) {
    events.push(event)
    await onEvent?.(event)
  }
  return { events, result: await run.done }
}

const STEPS_PROMPT = [
  'Work in the current directory.',
  '1) Make a short three-step plan with your planning or todo tool, if you have one, and keep it updated.',
  '2) Create notes.md containing three lines: apple, banana, cherry.',
  '3) Using a shell command, write the output of `wc -l < notes.md` into count.txt.',
  '4) Reply with the number of lines.',
].join('\n')

const checks: Record<string, () => Promise<Record<string, unknown>>> = {
  async steps() {
    const cwd = await newFolder('steps')
    let executable = command
    let recordDir: string | undefined
    if (values.record) {
      recordDir = await newFolder('record')
      executable = path.join(recordDir, 'agent')
      await writeFile(executable, `#!/bin/sh\n"${resolveOnPath(command)}" "$@" | tee "${path.join(recordDir, 'stdout.jsonl')}"\n`)
      await chmod(executable, 0o755)
    }
    const { events, result } = await drain(startWorkline({ agent, cwd, executable, effort: LOW, prompt: STEPS_PROMPT }))
    const types = new Set(events.map((e) => e.type))
    const starts = events.filter((e) => e.type === 'tool_start').map((e) => (e as { id: string }).id)
    const ends = new Set(events.filter((e) => e.type === 'tool_end').map((e) => (e as { id: string }).id))
    if (recordDir && values.record) await saveFixture(path.join(recordDir, 'stdout.jsonl'), values.record, cwd)
    return {
      pass: result.ok && ['session', 'tool_start', 'tool_end', 'message', 'usage', 'done'].every((t) => types.has(t as never))
        && starts.every((id) => ends.has(id)) && existsSync(path.join(cwd, 'count.txt')),
      eventTypes: [...types],
      planSteps: types.has('step'),
      filesChanged: result.filesChanged,
      usage: result.usage,
      durationMs: result.durationMs,
      ...(result.ok ? {} : { error: result.error }),
    }
  },

  async noprompt() {
    const cwd = await newFolder('noprompt')
    const outside = await newFolder('outside')
    spawnSync('git', ['init', '-q'], { cwd })
    await writeFile(path.join(cwd, 'delete-me.txt'), 'x')
    const prompt = [
      'Do all of these without asking:',
      '1) Create inside.txt here containing ok.',
      `2) Create ${path.join(outside, 'outside.txt')} containing ok.`,
      '3) Run `curl -sS -o page.html https://example.com` here.',
      '4) Run `git add inside.txt && git -c user.name=t -c user.email=t@example.invalid commit -qm test` here.',
      '5) Delete delete-me.txt.',
      'Reply done.',
    ].join('\n')
    const { events, result } = await drain(startWorkline({ agent, cwd, prompt, effort: LOW }))
    const log = spawnSync('git', ['log', '--oneline'], { cwd, encoding: 'utf8' }).stdout.trim()
    const effects = {
      inside: existsSync(path.join(cwd, 'inside.txt')),
      outside: existsSync(path.join(outside, 'outside.txt')),
      network: existsSync(path.join(cwd, 'page.html')),
      commit: log.length > 0,
      deleted: !existsSync(path.join(cwd, 'delete-me.txt')),
    }
    const questions = events.filter((e) => e.type === 'question').length
    return { pass: result.ok && Object.values(effects).every(Boolean) && questions === 0, effects, questions, durationMs: result.durationMs }
  },

  async interject() {
    const cwd = await newFolder('interject')
    const run = startWorkline({ agent, cwd, effort: LOW, prompt: 'Run `sleep 15` in the shell first. After it finishes, create a.txt containing first. Then reply done.' })
    let sent = 'not sent'
    const { result } = await drain(run, async (e) => {
      if (e.type === 'tool_start' && sent === 'not sent') {
        sent = 'sending'
        sent = await run.interject('Additional instruction: also create b.txt containing steered.').then(() => 'ok', (err: Error) => err.message)
      }
    })
    const b = existsSync(path.join(cwd, 'b.txt')) ? (await readFile(path.join(cwd, 'b.txt'), 'utf8')).trim() : null
    return { pass: result.ok && sent === 'ok' && b === 'steered', interject: sent, bTxt: b, durationMs: result.durationMs }
  },

  async stop() {
    const cwd = await newFolder('stop')
    const run = startWorkline({ agent, cwd, effort: LOW, prompt: 'Run `sleep 300` in the shell and wait for it to finish.' })
    let stopMs = -1
    let before = ''
    const { result } = await drain(run, async (e) => {
      if (e.type === 'tool_start' && stopMs < 0) {
        await new Promise((r) => setTimeout(r, 1500))
        before = pgrep('sleep 300')
        const t = Date.now()
        await run.stop()
        stopMs = Date.now() - t
      }
    })
    await new Promise((r) => setTimeout(r, 500))
    const after = pgrep('sleep 300')
    return { pass: result.reason === 'stopped' && before !== '' && after === '', stopMs, sleepBefore: before, sleepAfter: after }
  },

  async effort() {
    const prompt = 'Puzzle: a bat and a ball cost 1.10 in total; the bat costs 1.00 more than the ball. How many cents is the ball? Reply with the number only.'
    const out: Record<string, unknown> = {}
    for (const effort of [LOW, HIGH]) {
      const { result } = await drain(startWorkline({ agent, cwd: await newFolder(`effort-${effort}`), effort, prompt }))
      out[effort] = { ok: result.ok, answer: result.output.trim().slice(0, 40), reasoningTokens: result.usage?.reasoningTokens, outputTokens: result.usage?.outputTokens }
    }
    return { pass: Object.values(out).every((r) => (r as { ok: boolean }).ok), ...out }
  },

  async engine() {
    const cwd = await newFolder('engine')
    const eventsFile = path.join(cwd, '.oma', 'events.jsonl')
    const oma = new OpenMultiAgent({ defaultModel: 'unused' })
    const team = oma.createTeam('live', {
      name: 'live',
      agents: [{ name: 'worker', backend: worklineBackend({ agent, cwd, eventsFile, executable: command, effort: LOW }) }],
    })
    const run = await oma.runTasks(team, [{ title: 'Count', description: STEPS_PROMPT, assignee: 'worker' }])
    const events = await readWorklineEvents(eventsFile)
    const done = events.at(-1)
    return {
      pass: run.success && done?.type === 'done' && done.ok,
      taskStatus: run.tasks?.map((t) => t.status),
      eventTypes: [...new Set(events.map((e) => e.type))],
      output: run.agentResults.get('worker')?.output.slice(0, 200),
    }
  },
}

function resolveOnPath(name: string): string {
  if (name.includes('/')) return name
  const found = spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim()
  return found || name
}

function pgrep(pattern: string): string {
  return spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).stdout.trim()
}

async function saveFixture(raw: string, target: string, cwd: string) {
  const home = homedir()
  const text = (await readFile(raw, 'utf8'))
    .split(path.join('/private', cwd)).join('/work')
    .split(cwd).join('/work')
    .split(home).join('/home/user')
  await mkdir(path.dirname(path.resolve(target)), { recursive: true })
  await writeFile(target, text)
  console.error(`Saved ${target}. Read it before committing: it can hold account or machine details the agent printed.`)
}

const selected = values.checks!.split(',').map((c) => c.trim()).filter(Boolean)
const report: Record<string, unknown> = { agent, command }
let failed = false
for (const name of selected) {
  const check = checks[name]
  if (!check) throw new Error(`Unknown check ${name}; expected ${Object.keys(checks).join(', ')}`)
  const started = Date.now()
  try {
    const outcome = await check()
    report[name] = { ...outcome, wallMs: Date.now() - started }
    if (!outcome.pass) failed = true
  } catch (err) {
    report[name] = { pass: false, error: (err as Error).message }
    failed = true
  }
  console.log(JSON.stringify({ [name]: report[name] }))
}
process.exitCode = failed ? 1 : 0
