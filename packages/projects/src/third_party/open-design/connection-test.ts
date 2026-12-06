// Ported from nexu-io/open-design apps/daemon/src/connectionTest.ts at de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf.
// Copyright 2026 Open Design contributors. Licensed under the Apache License, Version 2.0; see LICENSE in this folder.
// Modified by the OMA Projects authors: kept the smoke prompt, reply check, sample truncation, secret redaction, and Claude result parsing.

/** The prompt a connection test sends. */
export const SMOKE_PROMPT = 'Reply with only: ok'

const SAMPLE_MAX_CHARS = 120

/** Whether the agent answered the smoke prompt as asked. */
export function isSmokeOkReply(text: unknown): boolean {
  return typeof text === 'string' && text.trim().toLowerCase() === 'ok'
}

/** Collapse whitespace and cut a reply to at most 120 characters for display. */
export function truncateSample(text: unknown): string {
  if (typeof text !== 'string') return ''
  const trimmed = text.replace(/\s+/g, ' ').trim()
  if (trimmed.length <= SAMPLE_MAX_CHARS) return trimmed
  return `${trimmed.slice(0, SAMPLE_MAX_CHARS - 1)}…`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Remove bearer tokens, API-key headers, `key=` query values, and any exact secrets from text. */
export function redactSecrets(text: string, exactSecrets: Array<string | undefined | null> = []): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  let redacted = text
    .replace(/Bearer\s+[A-Za-z0-9_\-.+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/(x-api-key|api-key|x-goog-api-key)\s*[:=]\s*[^\s,;"']+/gi, '$1: [REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
  for (const secret of exactSecrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue
    redacted = redacted.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]')
  }
  return redacted
}

/** The last `{"type":"result"}` frame in Claude Code's JSON or stream-JSON output, or null. */
export function parseClaudeResultFrame(stdout: string): {
  resultText: string
  stopReason: string | null
  isError: boolean
  subtype: string | null
} | null {
  let parsed: { resultText: string; stopReason: string | null; isError: boolean; subtype: string | null } | null = null
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      if (obj.type !== 'result') continue
      parsed = {
        resultText: typeof obj.result === 'string' ? obj.result.trim() : '',
        stopReason:
          (typeof obj.stop_reason === 'string' && obj.stop_reason) ||
          (typeof obj.terminal_reason === 'string' && obj.terminal_reason) ||
          null,
        isError: Boolean(obj.is_error),
        subtype: typeof obj.subtype === 'string' ? obj.subtype : null,
      }
    } catch {
      // Non-JSON stdout falls back to the normal diagnostic path.
    }
  }
  return parsed
}
