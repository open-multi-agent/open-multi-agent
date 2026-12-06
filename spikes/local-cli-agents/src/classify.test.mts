/**
 * Failure classifier on messages the CLIs actually print. Lines marked
 * "observed" were captured from real runs in this spike; the rest are the
 * public wording of failures that cannot be triggered on demand (rate limits,
 * exhausted quota, outages).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyFailure, type FailureCategory } from './classify.mts'

const CASES: Array<[string, FailureCategory]> = [
  // observed: claude -p with no login (and with CLAUDE_CODE_SIMPLE inherited from a host session)
  ['Not logged in · Please run /login', 'auth'],
  ['Invalid API key · Please run /login', 'auth'],
  ['OAuth token has expired. Please obtain a new token or refresh your existing token.', 'auth'],
  ['401 Unauthorized: Missing bearer or basic authentication in header', 'auth'],
  ['Claude AI usage limit reached|1765000000', 'quota'],
  ["You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again later.", 'quota'],
  ['Insufficient Balance', 'quota'],
  ['exceeded your current quota, please check your plan and billing details', 'quota'],
  ['API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}', 'rate_limit'],
  ['API Error: 529 Overloaded', 'rate_limit'],
  ['stream disconnected before completion: error sending request', 'upstream'],
  ['API Error: status 500 Internal server error', 'upstream'],
  ['request failed: ECONNRESET', 'upstream'],
  // observed: codex app-server with a model the account cannot use; dsh ACP set_config_option with an unknown model
  ['{"error":{"type":"invalid_request_error","code":"model_not_found","message":"The \'no-such-model-oma-spike\' model is not supported when using Codex with a ChatGPT account."}}', 'bad_config'],
  ['Invalid params: unknown model option: no-such-model-oma-spike', 'bad_config'],
  ["There's an issue with the selected model (no-such-model). It may not exist or you may not have access to it.", 'bad_config'],
  ['spawn claude ENOENT', 'not_installed'],
  ["'codex' is not recognized as an internal or external command", 'not_installed'],
  ['the model produced 500 tokens of nonsense', 'unknown'],
]

test('classifies CLI failure text', () => {
  for (const [text, expected] of CASES) {
    assert.equal(classifyFailure({ text }).category, expected, text)
  }
})

test('quota is not retryable, rate limit is', () => {
  assert.equal(classifyFailure({ text: 'usage limit reached' }).retryable, false)
  assert.equal(classifyFailure({ text: '429 Too Many Requests' }).retryable, true)
})

test('process-level signals win over text', () => {
  assert.equal(classifyFailure({ cancelled: true, text: '401' }).category, 'cancelled')
  assert.equal(classifyFailure({ timedOut: true }).category, 'timeout')
  assert.equal(classifyFailure({ spawnErrorCode: 'ENOENT' }).category, 'not_installed')
  assert.equal(classifyFailure({ exitCode: 9009 }).category, 'not_installed')
})
