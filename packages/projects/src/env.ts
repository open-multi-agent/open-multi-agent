/**
 * Environment for agent child processes.
 *
 * A host that is itself a Claude Code session (the desktop app, an IDE
 * extension, or a terminal running `claude`) exports variables such as
 * `CLAUDE_CODE_SIMPLE=1`, `CLAUDE_CODE_ENTRYPOINT`, and a session-scoped
 * `ANTHROPIC_BASE_URL`. A child `claude` that inherits them stops reading the
 * user's own login and reports "Not logged in", so agents start from a cleaned
 * copy of the environment rather than `process.env` as-is.
 */

/** Variables a Claude Code host session passes to its children. Removed only inside such a session. */
const HOST_SESSION_PATTERNS: readonly RegExp[] = [
  /^CLAUDECODE$/,
  /^CLAUDE_CODE_/,
  /^CLAUDE_AGENT_SDK_/,
  /^CLAUDE_EFFORT$/,
  /^CLAUDE_PID$/,
  /^CLAUDE_PREVIEW_/,
]

/**
 * User configuration that shares the `CLAUDE_CODE_` prefix (how the user signs
 * in, where Git Bash is on Windows); kept even inside a host session.
 */
const USER_SETTINGS: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_GIT_BASH_PATH',
])

/**
 * Set by the desktop app so its own binary runs the service, and the workline
 * runner, as Node. An agent never needs it, and it would turn any Electron app
 * the agent starts (a project's own `electron .`, an editor) into plain Node.
 */
const DESKTOP_HOST_VARIABLE = 'ELECTRON_RUN_AS_NODE'

export interface CleanEnvResult {
  env: NodeJS.ProcessEnv
  /** Names removed because they belong to a host Claude Code session or the desktop app, sorted. */
  removed: string[]
}

/**
 * Copy `base` without the host session's variables, then apply `extra` on top.
 * `ELECTRON_RUN_AS_NODE` is always removed. Nothing else is removed unless
 * `base` is itself inside a Claude Code session
 * (`CLAUDECODE=1` or `CLAUDE_CODE_ENTRYPOINT` set); there `ANTHROPIC_BASE_URL`
 * points at that session's proxy and is removed too. Values in `extra` are
 * always kept.
 */
export function cleanAgentEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra: Readonly<Record<string, string>> = {},
): CleanEnvResult {
  const env: NodeJS.ProcessEnv = {}
  const removed: string[] = []
  const insideClaudeSession = base.CLAUDECODE === '1' || base.CLAUDE_CODE_ENTRYPOINT !== undefined
  for (const [key, value] of Object.entries(base)) {
    if (key === DESKTOP_HOST_VARIABLE) {
      removed.push(key)
      continue
    }
    const hostVariable = (HOST_SESSION_PATTERNS.some((re) => re.test(key)) && !USER_SETTINGS.has(key))
      || key === 'ANTHROPIC_BASE_URL'
    if (insideClaudeSession && hostVariable) {
      removed.push(key)
      continue
    }
    env[key] = value
  }
  return { env: { ...env, ...extra }, removed: removed.sort() }
}
