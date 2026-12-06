// The failure classifier against real CLI output and the providers' documented
// wording (tests/fixtures/failures/messages.json names the source of each case).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FAILURE_NEXT_STEP, classifyFailure, type FailureCategory, type FailureSignals } from '../src/index.js'
import { LOCALES, messages } from '../web/src/i18n/index.js'

const table = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'failures', 'messages.json'), 'utf8')) as {
  sources: Record<string, string>
  cases: Array<{ source: string; signals: FailureSignals; expected: FailureCategory }>
}

describe('classifyFailure', () => {
  it.each(table.cases.map((c) => [c.expected, c.signals.text ?? JSON.stringify(c.signals), c] as const))(
    '%s: %s',
    (_expected, _label, c) => {
      expect(table.sources[c.source]).toBeTruthy()
      const result = classifyFailure(c.signals)
      expect(result.category).toBe(c.expected)
      expect(result.next).toBe(FAILURE_NEXT_STEP[c.expected])
    },
  )

  it('covers each of the four categories a person acts on with more than one source', () => {
    for (const category of ['signed_out', 'rate_limited', 'quota_exhausted', 'upstream'] as const) {
      const sources = new Set(table.cases.filter((c) => c.expected === category).map((c) => c.source))
      expect(sources.size, category).toBeGreaterThan(1)
    }
  })

  it('gives each category one fixed next step', () => {
    expect(FAILURE_NEXT_STEP).toEqual({
      signed_out: 'sign_in',
      rate_limited: 'auto_retry',
      quota_exhausted: 'switch_agent',
      upstream: 'retry',
      not_installed: 'install',
      bad_config: 'change_settings',
      unknown: 'view_details',
    })
  })

  it('has UI text for every category and next step, in every language, naming the agent', () => {
    for (const locale of LOCALES) {
      const table = messages[locale] as Record<string, string>
      for (const [category, next] of Object.entries(FAILURE_NEXT_STEP)) {
        expect(table[`failure.${category}`], `${locale} ${category}`).toContain('{agent}')
        expect(table[`failure.next.${next}`], `${locale} ${next}`).toBeTruthy()
      }
      expect(table['workline.stalled']).toContain('{minutes}')
    }
  })

  it('treats quota wording as quota even when the status and type say rate limit', () => {
    expect(classifyFailure({ text: 'Organization usage limit reached', httpStatus: 429, claudeError: 'rate_limit' }).category).toBe('quota_exhausted')
    expect(classifyFailure({ text: 'Rate limit reached for requests', httpStatus: 429 }).category).toBe('rate_limited')
  })

  it('lets a failed start win over any text, and a structured code win over loose text', () => {
    expect(classifyFailure({ spawnErrorCode: 'EACCES', text: '401 Unauthorized' }).category).toBe('not_installed')
    expect(classifyFailure({ exitCode: 127 }).category).toBe('not_installed')
    expect(classifyFailure({ text: 'Reconnecting... 3/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } }).category).toBe('rate_limited')
    expect(classifyFailure({ text: 'something about a network error', claudeError: 'authentication_failed' }).category).toBe('signed_out')
  })

  it('falls back to the HTTP status only when no text rule matches', () => {
    expect(classifyFailure({ text: 'request failed', httpStatus: 503 })).toMatchObject({ category: 'upstream', matched: 'HTTP 503' })
    expect(classifyFailure({ text: 'request failed', httpStatus: 418 }).category).toBe('unknown')
  })

  it('reads ENOENT as a missing agent only when starting the agent failed', () => {
    expect(classifyFailure({ text: 'spawn C:\\Program Files\\codex\\codex.exe ENOENT' }).category).toBe('not_installed')
    expect(classifyFailure({ text: "Error: ENOENT: no such file or directory, open '/home/me/.claude/settings.json'" }).category).toBe('unknown')
    expect(classifyFailure({ text: 'MCP server failed: ENOENT\nunexpected status 401 Unauthorized' }).category).toBe('signed_out')
  })

    it('reports what decided the category', () => {
    expect(classifyFailure({ codexErrorInfo: 'usageLimitExceeded', text: 'x' }).matched).toBe('usageLimitExceeded')
    expect(classifyFailure({ text: 'Not logged in · Please run /login' }).matched).toBe('Not logged in')
  })
})
