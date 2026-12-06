/**
 * The coding agents OMA Projects can run, one row each. Everything the
 * workbench needs to find, check, and explain an agent lives here; the rest of
 * the module reads this table and has no per-agent branches beyond how a
 * connection test talks to it.
 */

/** Agent ids, in the order the default agent is picked. */
export const AGENT_IDS = ['claude', 'codex', 'dsh'] as const
export type AgentId = (typeof AGENT_IDS)[number]

export interface AgentDefinition {
  readonly id: AgentId
  /** Product name shown to people. */
  readonly name: string
  /** Executable name without extension. */
  readonly command: string
  /** Environment variable holding an absolute path that overrides the search. */
  readonly overrideEnv: string
  /** Arguments that print the version. */
  readonly versionArgs: readonly string[]
  /** Arguments that report the login state, or null when the CLI has no such command. */
  readonly loginStatusArgs: readonly string[] | null
  /** Command a person runs in a terminal to sign in. */
  readonly loginCommand: string
  /** Official install page. */
  readonly installUrl: string
  /** Support is still experimental; the UI labels it so. */
  readonly experimental: boolean
}

export const AGENTS: Readonly<Record<AgentId, AgentDefinition>> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    overrideEnv: 'CLAUDE_BIN',
    versionArgs: ['--version'],
    loginStatusArgs: ['auth', 'status'],
    loginCommand: 'claude auth login',
    installUrl: 'https://code.claude.com/docs/en/setup',
    experimental: false,
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    overrideEnv: 'CODEX_BIN',
    versionArgs: ['--version'],
    loginStatusArgs: ['login', 'status'],
    loginCommand: 'codex login',
    installUrl: 'https://developers.openai.com/codex/cli',
    experimental: false,
  },
  dsh: {
    id: 'dsh',
    name: 'DeepSeek Harness',
    command: 'dsh',
    overrideEnv: 'DSH_BIN',
    versionArgs: ['--version'],
    // DSH has no login-status command, and over ACP a missing key only shows
    // when a prompt runs. Its login state comes from the connection test.
    loginStatusArgs: null,
    // `dsh web` opens DSH's own settings, where the Models page stores the key.
    loginCommand: 'dsh web',
    installUrl: 'https://github.com/deepseek-ai/deepseek-harness',
    experimental: true,
  },
}

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value)
}
