/**
 * Map a failed agent run to one of the categories the workbench shows a
 * person: what happened and what to do next. Inputs are whatever the CLI left
 * behind (spawn error, exit code, stderr, the protocol error message).
 */

export type FailureCategory =
  | 'not_installed' // binary missing or not executable
  | 'auth' // not signed in, token expired: sign in, then retry
  | 'bad_config' // model or option the agent does not accept: pick another, do not retry
  | 'rate_limit' // transient: retry automatically after a backoff
  | 'quota' // plan or billing limit used up: do not retry, switch agent
  | 'upstream' // provider outage or 5xx: retry later
  | 'timeout' // no output for too long
  | 'cancelled' // the user stopped it
  | 'unknown'

export interface Classification {
  category: FailureCategory
  retryable: boolean
  /** One plain sentence for the UI. */
  message: string
  /** The pattern that matched, for debugging the classifier. */
  matched?: string
}

const RULES: Array<{ category: FailureCategory; re: RegExp }> = [
  // Order matters: quota before rate limit ("usage limit reached" is not a 429 to retry).
  {
    category: 'not_installed',
    re: /\bENOENT\b|command not found|is not recognized as an internal or external command|\bEACCES\b|exit code 127|exit code 9009/i,
  },
  {
    category: 'bad_config',
    re: /model_not_found|unknown model(?: option)?|model (?:is )?not (?:found|supported|available)|issue with the selected model|invalid model|unsupported model|模型不存在/i,
  },
  {
    category: 'auth',
    re: /not logged in|please run \/login|run `?(?:claude|codex) (?:auth )?login|unauthori[sz]ed|\b401\b|invalid api key|invalid x-api-key|authentication[_ ](?:failed|error|required)|oauth token (?:has )?expired|session expired|token (?:is )?expired|missing (?:an? )?api key|no api key|api key (?:is )?not (?:set|configured)|credentials? (?:not found|missing)|未登录|鉴权失败/i,
  },
  {
    category: 'quota',
    re: /usage limit|limit reached|quota exceeded|exceeded your current quota|insufficient[_ ](?:credits|quota|balance)|credit balance is too low|billing|out of credits|RESOURCE_EXHAUSTED|plan limit|额度不足|余额不足/i,
  },
  {
    category: 'rate_limit',
    re: /\b429\b|rate[_ ]?limit|too many requests|overloaded|速率限制|请求频繁/i,
  },
  {
    category: 'upstream',
    re: /\b(?:status|code|HTTP)\W{0,3}5\d\d\b|\b50[0234] (?:Internal|Bad|Service|Gateway)|internal server error|bad gateway|service unavailable|gateway timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|stream disconnected|upstream/i,
  },
]

const MESSAGES: Record<FailureCategory, string> = {
  not_installed: 'The agent CLI was not found or cannot be started. Install it, then re-scan.',
  auth: 'The agent is not signed in. Sign in from a terminal, then run this workline again.',
  bad_config: 'The agent does not accept the selected model or setting. Pick another one; retrying will not help.',
  rate_limit: 'The model service is busy. Retrying shortly.',
  quota: 'This agent has used up its plan or credit limit. Retrying will not help; switch this workline to another agent.',
  upstream: 'The model service had an outage or network error. Try again later.',
  timeout: 'No output from the agent for too long, so the run was stopped.',
  cancelled: 'Stopped by you.',
  unknown: 'The agent failed. Open the raw error for details.',
}

const RETRYABLE: Record<FailureCategory, boolean> = {
  not_installed: false,
  auth: false,
  bad_config: false,
  rate_limit: true,
  quota: false,
  upstream: true,
  timeout: false,
  cancelled: false,
  unknown: false,
}

export function classifyFailure(input: {
  text?: string
  exitCode?: number | null
  spawnErrorCode?: string
  cancelled?: boolean
  timedOut?: boolean
}): Classification {
  const make = (category: FailureCategory, matched?: string): Classification => ({
    category,
    retryable: RETRYABLE[category],
    message: MESSAGES[category],
    ...(matched ? { matched } : {}),
  })
  if (input.cancelled) return make('cancelled')
  if (input.timedOut) return make('timeout')
  if (input.spawnErrorCode === 'ENOENT' || input.spawnErrorCode === 'EACCES') {
    return make('not_installed', input.spawnErrorCode)
  }
  if (input.exitCode === 127 || input.exitCode === 9009) return make('not_installed', `exit ${input.exitCode}`)
  const text = input.text ?? ''
  for (const rule of RULES) {
    const m = rule.re.exec(text)
    if (m) return make(rule.category, m[0])
  }
  return make('unknown')
}
