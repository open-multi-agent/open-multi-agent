// Ported from nexu-io/open-design apps/daemon/src/runtimes/auth.ts at de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf.
// Copyright 2026 Open Design contributors. Licensed under the Apache License, Version 2.0; see LICENSE in this folder.
// Modified by the OMA Projects authors: kept the API-key check and the Claude Code status parser; added DeepSeek Harness's key.

/** Agent ids these helpers know: Claude Code, Codex, DeepSeek Harness. */
export type AuthAgentId = 'claude' | 'codex' | 'dsh'

function hasNonEmptyEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): boolean {
  return keys.some((key) => {
    const value = env[key]
    return typeof value === 'string' && value.trim().length > 0
  })
}

const CLAUDE_ENTERPRISE_PROVIDER_FLAGS = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'] as const

// `claude auth status` reports Claude.ai credentials only. An explicitly
// enabled enterprise provider is therefore the authoritative authentication
// path and must not be mistaken for a missing Claude.ai login.
function hasClaudeEnterpriseProviderAuth(env: NodeJS.ProcessEnv): boolean {
  return CLAUDE_ENTERPRISE_PROVIDER_FLAGS.some((key) => env[key] === '1')
}

/** API-key variables that sign an agent in without its own login, per agent. */
export const API_KEY_ENV: Readonly<Record<AuthAgentId, readonly string[]>> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  // OMA Projects: DeepSeek Harness reads DEEPSEEK_API_KEY from its launching environment.
  dsh: ['DEEPSEEK_API_KEY'],
}

/**
 * Whether the environment alone authenticates the agent, so its login-status
 * command need not run: an API key, or for Claude Code an enabled enterprise
 * provider (Bedrock, Vertex).
 */
export function hasProbeSatisfyingAuth(agentId: AuthAgentId, env: NodeJS.ProcessEnv): boolean {
  if (agentId === 'claude') {
    return hasNonEmptyEnv(env, API_KEY_ENV.claude) || hasClaudeEnterpriseProviderAuth(env)
  }
  return hasNonEmptyEnv(env, API_KEY_ENV[agentId])
}

/** True when `claude auth status` output (JSON or text) says the user is not signed in. */
export function isClaudeAuthFailureText(text: string): boolean {
  const value = String(text || '')
  if (!value.trim()) return false
  try {
    const parsed = JSON.parse(value) as { authenticated?: unknown; loggedIn?: unknown }
    if (parsed.authenticated === true || parsed.loggedIn === true) return false
    if (parsed.authenticated === false || parsed.loggedIn === false) return true
  } catch {
    // Fall through to text matching below.
  }
  if (/"authenticated"\s*:\s*true/i.test(value) || /"loggedIn"\s*:\s*true/i.test(value)) {
    return false
  }
  return (
    /"authenticated"\s*:\s*false/i.test(value) ||
    /"loggedIn"\s*:\s*false/i.test(value) ||
    /not authenticated/i.test(value) ||
    /not logged[ _-]?in/i.test(value) ||
    /authentication required/i.test(value) ||
    /please (?:sign|log)[ _-]?in/i.test(value)
  )
}
