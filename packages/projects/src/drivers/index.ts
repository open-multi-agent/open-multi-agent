import { startClaudeCode } from './claude-code.js'
import { startCodex } from './codex.js'
import type { LocalWorklineAgentId } from './events.js'
import type { StartWorklineOptions, WorklineRun } from './session.js'

export const WORKLINE_AGENTS: readonly LocalWorklineAgentId[] = ['claude-code', 'codex']

/**
 * Start one workline on a local agent in its headless mode, with every
 * permission granted up front so the run never stops to ask. Returns at once;
 * the agent starts in the background and reports through `events`.
 */
export function startWorkline(options: StartWorklineOptions): WorklineRun {
  switch (options.agent) {
    case 'claude-code':
      return startClaudeCode(options)
    case 'codex':
      return startCodex(options)
    case 'dsh':
      throw new Error('DSH worklines run in a DSH runtime, not as a process: start them with DshRuntimes.startWorkline.')
    default:
      throw new Error(`Unknown workline agent "${String((options as { agent: unknown }).agent)}"; expected ${WORKLINE_AGENTS.join(' or ')}`)
  }
}
