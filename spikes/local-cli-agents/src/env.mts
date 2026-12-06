/**
 * Child-process environment for local CLI agents.
 *
 * A host that is itself a Claude Code session (the desktop app, an IDE
 * extension, or a terminal running `claude`) exports variables such as
 * `CLAUDE_CODE_SIMPLE=1`, `CLAUDE_CODE_ENTRYPOINT`, and a session-scoped
 * `ANTHROPIC_BASE_URL`. A child `claude` that inherits them stops reading the
 * user's own login (CLAUDE_CODE_SIMPLE disables OAuth and keychain reads) and
 * reports "Not logged in". The launcher must therefore start agents from a
 * clean environment rather than `process.env` as-is.
 */

/** Variables a Claude Code host session leaks into its children. */
const HOST_SESSION_PATTERNS = [
  /^CLAUDECODE$/,
  /^CLAUDE_CODE_/,
  /^CLAUDE_AGENT_SDK_/,
  /^CLAUDE_EFFORT$/,
  /^CLAUDE_PID$/,
  /^CLAUDE_PREVIEW_/,
]

export interface CleanEnvReport {
  env: NodeJS.ProcessEnv
  /** Names removed because they belong to a host Claude Code session. */
  removed: string[]
}

export function cleanAgentEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): CleanEnvReport {
  const env: NodeJS.ProcessEnv = {}
  const removed: string[] = []
  const insideClaudeSession = base.CLAUDECODE === '1' || base.CLAUDE_CODE_ENTRYPOINT !== undefined
  for (const [key, value] of Object.entries(base)) {
    if (HOST_SESSION_PATTERNS.some((re) => re.test(key))) {
      removed.push(key)
      continue
    }
    // A session-scoped proxy URL only matters when it came from a host
    // session; a user's own ANTHROPIC_BASE_URL (a gateway) is kept.
    if (key === 'ANTHROPIC_BASE_URL' && insideClaudeSession) {
      removed.push(key)
      continue
    }
    env[key] = value
  }
  return { env: { ...env, ...extra }, removed: removed.sort() }
}
