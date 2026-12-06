/**
 * Check 2: each CLI agent works as a workline.
 *   steps  - starts, and its native stream maps to structured steps (session, tool start/end, file change, text)
 *   stop   - a run blocked in a long shell command stops on request, and nothing in its tree survives
 *   errors - real failures are classified: missing binary, signed-out home, bad model
 *   omaacp - (DeepSeek Harness only) OMA's built-in `acp` backend drives `dsh --profile acp` unchanged
 *
 * npx tsx src/v2-workers.mts [--agents claude,codex,dsh] [--checks steps,stop,errors,omaacp]
 * DSH_BIN=/path/to/other/dsh DSH_HOME=/isolated/home  tests another dsh install
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createAcpBackend } from '../../../packages/core/src/agent/acp-backend.js'
import { classifyFailure } from './classify.mts'
import { getDriver } from './drivers/index.mts'
import type { AgentId, RunOutcome, Step } from './drivers/types.mts'
import { cleanAgentEnv } from './env.mts'
import { probe, resolveBin, startAgentProcess } from './proc.mts'
import { stamp, verdict, workDir, writeResult } from './report.mts'

const { values } = parseArgs({
  options: {
    agents: { type: 'string', default: 'claude,codex,dsh' },
    checks: { type: 'string', default: 'steps,stop,errors,omaacp' },
    label: { type: 'string', default: '' },
  },
})
const agents = values.agents!.split(',').map((s) => s.trim()) as AgentId[]
const checks = new Set(values.checks!.split(',').map((s) => s.trim()))
const extraEnv: Record<string, string> = process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}

function summarizeSteps(steps: Step[]) {
  const count = (k: Step['kind']) => steps.filter((s) => s.kind === k).length
  return {
    total: steps.length,
    session: count('session'),
    text: count('text'),
    thinking: count('thinking'),
    toolStart: count('tool_start'),
    toolEnd: count('tool_end'),
    fileChange: count('file_change'),
    usage: count('usage'),
    permissionRequest: count('permission_request'),
    tools: [...new Set(steps.filter((s) => s.kind === 'tool_start').map((s) => (s as { name: string }).name))],
  }
}

function trimOutcome(o: RunOutcome) {
  return { ...o, output: o.output.slice(0, 400), error: o.error ? { ...o.error, raw: o.error.raw.slice(0, 600) } : undefined }
}

async function checkSteps(id: AgentId) {
  const cwd = workDir('v2', `${id}-steps-${stamp()}`)
  const run = getDriver(id).run({
    cwd,
    prompt:
      'In the current directory: create notes/plan.md containing exactly three bullet points about testing a CLI tool, ' +
      'then run the shell command `wc -l notes/plan.md`, then reply with one sentence stating the line count.',
    idleTimeoutMs: 300_000,
    env: id === 'dsh' ? extraEnv : undefined,
  })
  const seen: Array<{ t: number; step: Step }> = []
  const t0 = Date.now()
  for await (const step of run.steps) seen.push({ t: Date.now() - t0, step })
  const outcome = await run.done
  const steps = seen.map((s) => s.step)
  const sum = summarizeSteps(steps)
  const fileExists = existsSync(path.join(cwd, 'notes', 'plan.md'))
  const firstToolAtMs = seen.find((s) => s.step.kind === 'tool_start')?.t
  // Agents may fold the write and the count into one shell call, so require at least one
  // tool step with a matching end, plus text, rather than an exact step count.
  const pass = outcome.ok && sum.session === 1 && sum.toolStart >= 1 && sum.toolEnd === sum.toolStart && sum.text >= 1 && fileExists
  return {
    pass,
    fileExists,
    firstToolAtMs,
    steps: sum,
    // The first steps as a UI would receive them, for the record.
    timeline: seen.slice(0, 14).map((s) => ({ t: s.t, ...s.step, ...('text' in s.step ? { text: s.step.text.slice(0, 120) } : {}) })),
    outcome: trimOutcome(outcome),
  }
}

async function checkStop(id: AgentId) {
  const cwd = workDir('v2', `${id}-stop-${stamp()}`)
  const run = getDriver(id).run({
    cwd,
    prompt: 'Run the shell command `sleep 300` and wait for it to finish, then reply with: finished.',
    idleTimeoutMs: 600_000,
    env: id === 'dsh' ? extraEnv : undefined,
  })
  const t0 = Date.now()
  let stoppedAt: number | undefined
  let stopRequestedAt: number | undefined
  const steps: Step[] = []
  const consume = (async () => {
    for await (const step of run.steps) {
      steps.push(step)
      if (step.kind === 'tool_start' && stopRequestedAt === undefined && /sleep/.test(step.detail ?? '')) {
        // Give the shell a moment to actually start `sleep` before stopping.
        await new Promise((r) => setTimeout(r, 2000))
        stopRequestedAt = Date.now() - t0
        await run.stop()
        stoppedAt = Date.now() - t0
      }
    }
  })()
  // Safety: if the agent never starts the command, stop after 3 minutes anyway.
  const guard = setTimeout(() => void run.stop(), 180_000)
  await consume
  const outcome = await run.done
  clearTimeout(guard)
  const sleepSurvivors = (() => {
    const out = probe({ path: '/bin/ps', source: 'PATH', viaCmd: false }, ['-A', '-o', 'pid=,command='], process.env)
    return out.stdout.split('\n').filter((l) => /sleep 300/.test(l) && !/ps -A/.test(l)).map((l) => l.trim())
  })()
  const pass =
    stopRequestedAt !== undefined &&
    !outcome.ok &&
    outcome.error?.classification.category === 'cancelled' &&
    (outcome.leftoverAfterSweep ?? []).length === 0 &&
    sleepSurvivors.length === 0 &&
    outcome.durationMs < (stopRequestedAt ?? 0) + 15_000
  return {
    pass,
    stopRequestedAtMs: stopRequestedAt,
    stopReturnedAtMs: stoppedAt,
    stopLatencyMs: stoppedAt !== undefined && stopRequestedAt !== undefined ? stoppedAt - stopRequestedAt : undefined,
    sleepSurvivors,
    steps: summarizeSteps(steps),
    outcome: trimOutcome(outcome),
  }
}

async function checkErrors(id: AgentId) {
  const results: Record<string, unknown> = {}

  // a) binary missing: spawn a path that does not exist.
  const missing = await new Promise<{ code?: string }>((resolve) => {
    const child = startAgentProcess({ path: path.join(tmpdir(), `no-such-${id}`), source: 'env-override', viaCmd: false }, [], {
      cwd: tmpdir(),
      env: cleanAgentEnv().env,
    })
    child.once('error', (e: NodeJS.ErrnoException) => resolve({ code: e.code }))
    child.once('spawn', () => resolve({}))
  })
  const missingC = classifyFailure({ spawnErrorCode: missing.code })
  results.missingBinary = { spawnError: missing.code, classification: missingC, pass: missingC.category === 'not_installed' }

  // b) signed out: point the agent at an empty home/config directory.
  const emptyHome = mkdtempSync(path.join(tmpdir(), `oma-spike-${id}-home-`))
  const signedOut = await getDriver(id).run({
    cwd: workDir('v2', `${id}-signedout`),
    prompt: 'Reply with: ok',
    isolatedHome: emptyHome,
    idleTimeoutMs: 120_000,
  }).done
  results.signedOut = {
    pass: !signedOut.ok && signedOut.error?.classification.category === 'auth',
    outcome: trimOutcome(signedOut),
  }

  // c) model that does not exist.
  const badModel = await getDriver(id).run({
    cwd: workDir('v2', `${id}-badmodel`),
    prompt: 'Reply with: ok',
    model: 'no-such-model-oma-spike',
    idleTimeoutMs: 120_000,
    env: id === 'dsh' ? extraEnv : undefined,
  }).done
  results.badModel = {
    // It must fail fast, not be mistaken for success, and land in the category that says "pick another model".
    pass: !badModel.ok && badModel.durationMs < 120_000 && badModel.error?.classification.category === 'bad_config',
    outcome: trimOutcome(badModel),
  }
  return results
}

/** OMA's existing `acp` backend, unchanged, pointed at `dsh --profile acp`. */
async function checkOmaAcp() {
  const bin = resolveBin('dsh')
  const cwd = workDir('v2', `dsh-omaacp-${stamp()}`)
  const backend = createAcpBackend({
    command: process.env.DSH_BIN ?? bin?.path ?? 'dsh',
    args: ['--profile', 'acp'],
    cwd,
    env: { ...(cleanAgentEnv().env as Record<string, string>), ...extraEnv },
    agentName: 'deepseek-harness',
  })
  const t0 = Date.now()
  try {
    const result = await backend.run([
      { role: 'user', content: [{ type: 'text', text: 'Create hello.txt containing hi, run `cat hello.txt`, then reply with the file content.' }] },
    ])
    return {
      pass: result.toolCalls.length >= 1 && existsSync(path.join(cwd, 'hello.txt')),
      durationMs: Date.now() - t0,
      output: result.output.slice(0, 200),
      toolCalls: result.toolCalls.map((t) => ({ toolName: t.toolName, durationMs: t.duration })),
      tokenUsage: result.tokenUsage,
      note: 'OMA reports tool calls only in the final RunResult; stream() yields text deltas only.',
      file: existsSync(path.join(cwd, 'hello.txt')) ? readFileSync(path.join(cwd, 'hello.txt'), 'utf8').trim() : null,
    }
  } catch (err) {
    return { pass: false, error: (err as Error).message }
  } finally {
    await (backend as unknown as { dispose(): Promise<void> }).dispose()
  }
}

const report: Record<string, Record<string, unknown>> = {}
for (const id of agents) {
  report[id] = {}
  const bin = resolveBin(getDriver(id).bin)
  const version = bin ? probe(bin, ['--version'], cleanAgentEnv().env).stdout.trim().split('\n')[0] : null
  report[id].bin = { path: bin?.path, source: bin?.source, version: process.env.DSH_BIN && id === 'dsh' ? `${process.env.DSH_BIN}` : version }
  for (const check of ['steps', 'stop', 'errors', 'omaacp']) {
    if (!checks.has(check)) continue
    if (check === 'omaacp' && id !== 'dsh') continue
    console.log(`\n=== ${id} / ${check}`)
    const t0 = Date.now()
    try {
      const r =
        check === 'steps' ? await checkSteps(id)
        : check === 'stop' ? await checkStop(id)
        : check === 'errors' ? await checkErrors(id)
        : await checkOmaAcp()
      report[id][check] = r
      const p = (r as { pass?: boolean }).pass
      console.log(
        p === undefined
          ? Object.entries(r).map(([k, v]) => `${k}: ${verdict((v as { pass: boolean }).pass)}`).join('  ')
          : verdict(p),
        `(${Date.now() - t0}ms)`,
      )
      console.log(JSON.stringify(r, null, 1).slice(0, 1500))
    } catch (err) {
      report[id][check] = { pass: false, crashed: (err as Error).stack }
      console.log('CRASH', (err as Error).stack)
    }
  }
}
const file = writeResult(`v2-workers${values.label ? `-${values.label}` : ''}-${stamp()}`, report)
console.log(`\nevidence: ${file}`)
