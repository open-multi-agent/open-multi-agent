/**
 * Why an agent failed, in categories a person can act on, and the next step
 * for each. Workline error events and coordinator errors use the same
 * categories, so the UI and run management branch on one set of codes.
 *
 * Inputs are whatever the agent left behind: a spawn error, an exit code, the
 * structured error fields its protocol carries, and its error text. The
 * structured fields win over text where they are unambiguous; text decides
 * the rest. Quota wording is checked before the structured fields because
 * providers report an exhausted plan or spend cap with the same 429 status
 * and error type as a short-term rate limit.
 */

export type FailureCategory =
  /** Not signed in, or the sign-in or API key was rejected or expired. */
  | 'signed_out'
  /** Too many requests, or the service is busy or overloaded. Waiting and retrying works. */
  | 'rate_limited'
  /** The plan's usage limit, credit balance, or spend cap is used up. Retrying soon will not work. */
  | 'quota_exhausted'
  /** The provider had an outage, a server error, or the network failed. Retrying later may work. */
  | 'upstream'
  /** The agent's executable was not found or cannot be started. */
  | 'not_installed'
  /** The agent rejected a setting it was started with, such as a model it does not have. */
  | 'bad_config'
  /** None of the above; the raw message is all there is. */
  | 'unknown'

export type FailureNextStep =
  /** Sign the agent in (its own login command), then run the workline again. */
  | 'sign_in'
  /** Nothing for the person to do: wait and retry automatically. */
  | 'auto_retry'
  /** Do not retry on this agent; run the workline on another agent, or wait for the limit to reset. */
  | 'switch_agent'
  /** Offer a retry; the cause is on the provider's side. */
  | 'retry'
  /** Install the agent, then rescan. */
  | 'install'
  /** Change the model or setting, then run again. */
  | 'change_settings'
  /** Show the raw error. */
  | 'view_details'
  /**
   * Add credit to the model account, or enter another API key, then run again.
   * For built-in DSH, whose prepaid balance has no reset to wait for and no
   * other agent to switch to.
   */
  | 'top_up'

export const FAILURE_NEXT_STEP: Readonly<Record<FailureCategory, FailureNextStep>> = {
  signed_out: 'sign_in',
  rate_limited: 'auto_retry',
  quota_exhausted: 'switch_agent',
  upstream: 'retry',
  not_installed: 'install',
  bad_config: 'change_settings',
  unknown: 'view_details',
}

export interface FailureClassification {
  category: FailureCategory
  next: FailureNextStep
  /** What decided the category, for debugging the classifier: a field value or the matched text. */
  matched?: string
}

export interface FailureSignals {
  /** The agent's error text: the protocol error message, result text, or stderr. */
  text?: string
  /** `error.code` from a failed spawn, such as `ENOENT`. */
  spawnErrorCode?: string
  exitCode?: number | null
  /** HTTP status of the request that failed, when the agent reports one. */
  httpStatus?: number | null
  /** Codex app-server `codexErrorInfo` (a string or a one-key object). */
  codexErrorInfo?: unknown
  /** Claude Code's `error` field on a failed assistant message or `api_retry` line (`authentication_failed`, `rate_limit`, ...). */
  claudeError?: string | null
  /** DSH's provider-neutral `LlmFailure.code` (`AUTH`, `QUOTA`, `RATE_LIMIT`, ...). */
  dshErrorCode?: string | null
}

// Only a failed start of the agent itself: an ENOENT from a missing settings
// file or a tool path in the agent's own output is not a missing install.
const NOT_INSTALLED_TEXT = /\bspawn .+ (?:ENOENT|EACCES)\b|command not found|is not recognized as an internal or external command/i

const BAD_CONFIG_TEXT = /model_not_found|unknown model|model (?:is )?not (?:found|supported|available)|issue with the selected model|invalid model|unsupported model|模型不存在/i

const SIGNED_OUT_TEXT = /not logged in|please run \/login|run `?(?:claude|codex) (?:auth )?login|unauthori[sz]ed|\b401\b|authentication[_ ](?:failed|error|required)|invalid authentication|invalid api key|incorrect api key|invalid x-api-key|(?:oauth )?token (?:has |is )?expired|session expired|refresh_token_failed|missing (?:an? )?api key|no api key|未登录|鉴权失败/i

const QUOTA_TEXT = /usage limit|(?:session|weekly|monthly|opus|sonnet|fable|haiku) limit\b|spend(?:ing)? (?:limit|cap)|quota exceeded|exceeded your current quota|insufficient[_ ](?:quota|credits|balance)|credit balance|credits? (?:ran out|exhausted)|out of credits|billing_error|usage_limit|enforced_spend_limit|RESOURCE_EXHAUSTED|额度|余额不足/i

const RATE_LIMITED_TEXT = /\b429\b|\b529\b|rate[_ ]?limit|too many requests|slow[_ ]down|overloaded|at capacity|high (?:demand|load)|temporarily limiting requests|速率限制|请求频繁/i

const UPSTREAM_TEXT = /\b(?:status|code|HTTP|API Error:?)\W{0,3}5\d\d\b|internal server error|server had an error|bad gateway|service unavailable|gateway timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|stream disconnected|connection failed|upstream/i

const TEXT_RULES: ReadonlyArray<readonly [FailureCategory, RegExp]> = [
  ['not_installed', NOT_INSTALLED_TEXT],
  ['bad_config', BAD_CONFIG_TEXT],
  ['signed_out', SIGNED_OUT_TEXT],
  ['quota_exhausted', QUOTA_TEXT],
  ['rate_limited', RATE_LIMITED_TEXT],
  ['upstream', UPSTREAM_TEXT],
]

/** Codex app-server `codexErrorInfo` values that decide a category on their own. */
const CODEX_INFO: Readonly<Record<string, FailureCategory>> = {
  unauthorized: 'signed_out',
  usageLimitExceeded: 'quota_exhausted',
  rateLimitExceeded: 'rate_limited',
  serverOverloaded: 'rate_limited',
  internalServerError: 'upstream',
}

/** Claude Code's error field values that decide a category on their own. */
const CLAUDE_ERRORS: Readonly<Record<string, FailureCategory>> = {
  authentication_failed: 'signed_out',
  billing_error: 'quota_exhausted',
  rate_limit: 'rate_limited',
  server_error: 'upstream',
}

/**
 * DSH `LlmFailure.code` values that decide a category on their own. DSH
 * already tells a used-up balance (`QUOTA`, from HTTP 402 or quota wording)
 * from a short-term limit (`RATE_LIMIT`), so the code wins over text.
 */
const DSH_CODES: Readonly<Record<string, FailureCategory>> = {
  AUTH: 'signed_out',
  MISSING_CREDENTIAL: 'signed_out',
  INVALID_CREDENTIAL: 'signed_out',
  ACCOUNT_SIGN_IN_REQUIRED: 'signed_out',
  ACCOUNT_TOKEN_INVALID: 'signed_out',
  QUOTA: 'quota_exhausted',
  ACCOUNT_QUOTA: 'quota_exhausted',
  RATE_LIMIT: 'rate_limited',
  SERVER: 'upstream',
  TRANSPORT: 'upstream',
  TIMEOUT: 'upstream',
  STREAM_CLOSED: 'upstream',
  EMPTY_RESPONSE: 'upstream',
  INVALID_REQUEST: 'bad_config',
  UNKNOWN_MODEL: 'bad_config',
  MODEL_UNSUPPORTED: 'bad_config',
}

function fromHttpStatus(status: number): FailureCategory | undefined {
  if (status === 401) return 'signed_out'
  if (status === 402) return 'quota_exhausted'
  if (status === 429 || status === 529) return 'rate_limited'
  if (status >= 500 && status <= 599) return 'upstream'
  return undefined
}

function codexStructured(info: unknown): { category: FailureCategory; matched: string } | undefined {
  if (typeof info === 'string') {
    const category = CODEX_INFO[info]
    return category ? { category, matched: info } : undefined
  }
  if (info && typeof info === 'object') {
    const [key, value] = Object.entries(info)[0] ?? []
    if (key && CODEX_INFO[key]) return { category: CODEX_INFO[key], matched: key }
    const status = (value as { httpStatusCode?: unknown } | undefined)?.httpStatusCode
    if (typeof status === 'number') {
      const category = fromHttpStatus(status)
      if (category) return { category, matched: `${key} ${status}` }
    }
  }
  return undefined
}

export function classifyFailure(signals: FailureSignals): FailureClassification {
  const make = (category: FailureCategory, matched?: string): FailureClassification => ({
    category,
    next: FAILURE_NEXT_STEP[category],
    ...(matched ? { matched } : {}),
  })
  if (signals.spawnErrorCode === 'ENOENT' || signals.spawnErrorCode === 'EACCES') return make('not_installed', signals.spawnErrorCode)
  // 127: a shell could not find the command; 9009: cmd.exe could not.
  if (signals.exitCode === 127 || signals.exitCode === 9009) return make('not_installed', `exit code ${signals.exitCode}`)
  const dshCode = signals.dshErrorCode ?? ''
  const dsh = DSH_CODES[dshCode]
  if (dsh) {
    // Built-in DSH is the only agent, so a used-up balance is topped up, not switched away from.
    return dsh === 'quota_exhausted' ? { category: dsh, next: 'top_up', matched: dshCode } : make(dsh, dshCode)
  }
  const text = signals.text ?? ''
  const quota = QUOTA_TEXT.exec(text)
  if (quota) return make('quota_exhausted', quota[0])
  const codex = codexStructured(signals.codexErrorInfo)
  if (codex) return make(codex.category, codex.matched)
  const claude = signals.claudeError ? CLAUDE_ERRORS[signals.claudeError] : undefined
  if (claude) return make(claude, signals.claudeError ?? undefined)
  for (const [category, re] of TEXT_RULES) {
    const match = re.exec(text)
    if (match) return make(category, match[0])
  }
  const byStatus = typeof signals.httpStatus === 'number' ? fromHttpStatus(signals.httpStatus) : undefined
  if (byStatus) return make(byStatus, `HTTP ${signals.httpStatus}`)
  return make('unknown')
}
