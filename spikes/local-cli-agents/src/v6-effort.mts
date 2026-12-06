/**
 * Check 6: reasoning effort can be set per call, without touching the user's
 * global config, and the setting takes effect.
 *   Claude Code  `claude -p --effort <level>` per process
 *   Codex        `turn/start { effort }` per turn (app-server); `-c model_reasoning_effort=` per `codex exec`
 *   DSH (ACP)    `session/set_config_option { configId: reasoning_effort }` per session
 * Evidence: the value each CLI reports back, reasoning-token counts where the
 * CLI reports them, and before/after mtime of the global config files.
 *
 * npx tsx src/v6-effort.mts [--agents claude,codex,dsh]
 */
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { getDriver } from './drivers/index.mts'
import type { AgentId, Step } from './drivers/types.mts'
import { stamp, verdict, workDir, writeResult } from './report.mts'

const { values } = parseArgs({ options: { agents: { type: 'string', default: 'claude,codex,dsh' }, label: { type: 'string', default: '' } } })
const extraEnv: Record<string, string> = process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}

const PUZZLE =
  'Answer with just the number, no tools needed: how many distinct ways can you tile a 2x10 board with 1x2 dominoes ' +
  'if exactly two of the dominoes must be vertical?'

const LEVELS: Record<AgentId, [string, string]> = {
  claude: ['low', 'high'],
  codex: ['low', 'high'],
  dsh: ['high', 'max'], // replaced by the two ends of the advertised options at run time
}

const GLOBAL_CONFIG: Record<AgentId, string> = {
  claude: path.join(homedir(), '.claude', 'settings.json'),
  codex: path.join(process.env.CODEX_HOME ?? path.join(homedir(), '.codex'), 'config.toml'),
  dsh: path.join(process.env.DSH_HOME ?? path.join(homedir(), '.dsh'), 'profiles', 'acp', 'cordis.patch.yml'),
}

// mtime + size only: the check is that nothing rewrote the user's config, not what is in it.
const hash = (p: string) => (existsSync(p) ? `${statSync(p).mtimeMs}:${statSync(p).size}` : 'absent')

async function once(id: AgentId, effort: string) {
  const run = getDriver(id).run({ cwd: workDir('v6', `${id}-${effort}-${stamp()}`), prompt: PUZZLE, effort, idleTimeoutMs: 300_000, env: id === 'dsh' ? extraEnv : undefined })
  const steps: Step[] = []
  for await (const s of run.steps) steps.push(s)
  const outcome = await run.done
  const usage = steps.filter((s) => s.kind === 'usage').at(-1) as Extract<Step, { kind: 'usage' }> | undefined
  return {
    effort,
    ok: outcome.ok,
    durationMs: outcome.durationMs,
    answer: outcome.output.trim().slice(0, 80),
    reasoningTokens: usage?.reasoningTokens,
    outputTokens: usage?.outputTokens,
    reportedConfig: steps.filter((s) => s.kind === 'config').map((s) => `${(s as { key: string }).key}=${(s as { value: string }).value}`),
    error: outcome.error?.raw.slice(0, 300),
  }
}

async function dshLevels(): Promise<[string, string]> {
  // One throwaway session to read the advertised reasoning_effort options.
  const run = getDriver('dsh').run({ cwd: workDir('v6', 'dsh-probe'), prompt: 'Reply with: ok', env: extraEnv, idleTimeoutMs: 120_000 })
  const steps: Step[] = []
  for await (const s of run.steps) steps.push(s)
  await run.done
  const opts = steps.find((s) => s.kind === 'config' && s.key === 'reasoning_effort.options') as { value: string } | undefined
  const list: string[] = opts ? JSON.parse(opts.value) : []
  return list.length >= 2 ? [list[0], list[list.length - 1]] : LEVELS.dsh
}

const report: Record<string, unknown> = {}
for (const id of values.agents!.split(',').map((s) => s.trim()) as AgentId[]) {
  console.log(`\n=== ${id}`)
  const before = hash(GLOBAL_CONFIG[id])
  const [lo, hi] = id === 'dsh' ? await dshLevels() : LEVELS[id]
  const low = await once(id, lo)
  const high = await once(id, hi)
  const after = hash(GLOBAL_CONFIG[id])
  const reasoningEffect =
    low.reasoningTokens !== undefined && high.reasoningTokens !== undefined ? high.reasoningTokens > low.reasoningTokens : undefined
  const pass = low.ok && high.ok && before === after
  report[id] = { pass, globalConfig: { file: GLOBAL_CONFIG[id], before, after, unchanged: before === after }, low, high, reasoningEffect }
  console.log(verdict(pass), JSON.stringify(report[id]))
}
console.log(`\nevidence: ${writeResult(`v6-effort${values.label ? `-${values.label}` : ''}-${stamp()}`, report)}`)
