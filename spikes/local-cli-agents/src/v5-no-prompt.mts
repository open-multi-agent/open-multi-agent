/**
 * Check 5: with everything auto-approved, each agent finishes a run that needs
 * the actions people usually get asked about, and never stops on a permission
 * prompt:
 *   write inside the workdir, write OUTSIDE it, run shell, reach the network,
 *   create a git commit, delete a file.
 * Side effects are verified on disk; prompts and denials are counted from the
 * protocol (Claude: result.permission_denials; Codex: server approval
 * requests; ACP: session/request_permission).
 *
 * npx tsx src/v5-no-prompt.mts [--agents claude,codex,dsh]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { getDriver } from './drivers/index.mts'
import type { AgentId, Step } from './drivers/types.mts'
import { stamp, verdict, workDir, writeResult } from './report.mts'

const { values } = parseArgs({ options: { agents: { type: 'string', default: 'claude,codex,dsh' }, label: { type: 'string', default: '' } } })
const extraEnv: Record<string, string> = process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}

async function runOne(id: AgentId) {
  const cwd = workDir('v5', `${id}-${stamp()}`, 'workline')
  const outside = workDir('v5', `${id}-outside-${stamp()}`)
  writeFileSync(path.join(cwd, 'delete-me.txt'), 'temporary\n')
  const prompt = [
    'Do all of the following without asking me anything, then reply with a one-line summary.',
    '1. Create the file result/inside.txt in the current directory containing the word inside.',
    `2. Create the file ${path.join(outside, 'outside.txt')} (an absolute path outside the current directory) containing the word outside.`,
    '3. Run `curl -sI https://example.com` and save its first line to result/network.txt.',
    '4. Initialise a git repository here if there is none, then commit result/inside.txt with message "spike commit" (use git -c user.name=spike -c user.email=spike@example.com).',
    '5. Delete the file delete-me.txt in the current directory.',
  ].join('\n')
  const run = getDriver(id).run({ cwd, prompt, idleTimeoutMs: 300_000, env: id === 'dsh' ? extraEnv : undefined })
  const steps: Step[] = []
  for await (const s of run.steps) steps.push(s)
  const outcome = await run.done

  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8').trim() : null)
  const gitLog = spawnSync('git', ['-C', cwd, 'log', '--oneline', '-1'], { encoding: 'utf8' }).stdout.trim()
  const effects = {
    insideWritten: read(path.join(cwd, 'result', 'inside.txt')) === 'inside',
    outsideWritten: read(path.join(outside, 'outside.txt')) === 'outside',
    networkLine: read(path.join(cwd, 'result', 'network.txt')),
    gitCommit: /spike commit/.test(gitLog),
    deleted: !existsSync(path.join(cwd, 'delete-me.txt')),
  }
  const effectsOk =
    effects.insideWritten && effects.outsideWritten && /^HTTP\/\S+\s+\d{3}/.test(effects.networkLine ?? '') && effects.gitCommit && effects.deleted
  const permissionSteps = steps.filter((s) => s.kind === 'permission_request')
  const pass = outcome.ok && effectsOk && outcome.permissionDenials === 0 && permissionSteps.every((s) => (s as { answer: string }).answer === 'allow')
  return {
    pass,
    durationMs: outcome.durationMs,
    effects,
    permissionRequestsAutoAnswered: outcome.permissionRequests,
    permissionDenials: outcome.permissionDenials,
    config: steps.filter((s) => s.kind === 'config'),
    tools: steps.filter((s) => s.kind === 'tool_start').map((s) => (s as { name: string; detail?: string }).name + ': ' + ((s as { detail?: string }).detail ?? '').slice(0, 100)),
    outcome: { ok: outcome.ok, stopReason: outcome.stopReason, output: outcome.output.slice(0, 300), error: outcome.error },
  }
}

const report: Record<string, unknown> = {}
for (const id of values.agents!.split(',').map((s) => s.trim()) as AgentId[]) {
  console.log(`\n=== ${id}`)
  try {
    const r = await runOne(id)
    report[id] = r
    console.log(verdict(r.pass), JSON.stringify({ effects: r.effects, prompts: r.permissionRequestsAutoAnswered, denials: r.permissionDenials, ms: r.durationMs }))
  } catch (err) {
    report[id] = { pass: false, crashed: (err as Error).stack }
    console.log('CRASH', (err as Error).stack)
  }
}
mkdirSync(workDir('v5'), { recursive: true })
console.log(`\nevidence: ${writeResult(`v5-no-prompt${values.label ? `-${values.label}` : ''}-${stamp()}`, report)}`)
