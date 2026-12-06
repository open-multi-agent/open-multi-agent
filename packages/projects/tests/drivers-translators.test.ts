import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WorklineSession } from '../src/drivers/session.js'
import {
  ClaudeCodeTranslator,
  CodexTranslator,
  claudeCodeArgs,
  type WorklineEvent,
} from '../src/index.js'

const fixtures = join(import.meta.dirname, 'fixtures', 'drivers')
const readLines = (name: string): Array<Record<string, any>> =>
  readFileSync(join(fixtures, name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

/** Feed a recorded app-server transcript through the translator the way the driver does. */
function replayCodex(name: string): { events: WorklineEvent[]; translator: CodexTranslator } {
  const translator = new CodexTranslator('/work')
  const events: WorklineEvent[] = []
  for (const msg of readLines(name)) {
    if (msg.id === 2 && msg.result) events.push(...translator.threadStarted(msg.result))
    else if (msg.id === 3 && msg.result) translator.turnStarted(msg.result)
    else if (typeof msg.method === 'string' && msg.id === undefined) events.push(...translator.notification(msg.method, msg.params ?? {}))
  }
  return { events, translator }
}

function replayClaude(name: string): { events: WorklineEvent[]; translator: ClaudeCodeTranslator } {
  const translator = new ClaudeCodeTranslator('/work')
  const events = readLines(name).flatMap((line) => translator.line(line))
  return { events, translator }
}

const ofType = <T extends WorklineEvent['type']>(events: WorklineEvent[], type: T) =>
  events.filter((e): e is Extract<WorklineEvent, { type: T }> => e.type === type)

describe('CodexTranslator on a recorded app-server run', () => {
  const { events, translator } = replayCodex('codex-app-server.jsonl')

  it('reports the thread as the session, with the model', () => {
    expect(events[0]).toEqual({ type: 'session', sessionId: '01a24b67-2a1d-7ef3-8902-60ca6d1d418c', model: 'gpt-6-luna' })
  })

  it('pairs every tool start with an end, in order, with kinds and titles', () => {
    const starts = ofType(events, 'tool_start')
    const ends = ofType(events, 'tool_end')
    expect(starts.map((s) => [s.tool, s.kind])).toEqual([['shell', 'shell'], ['apply_patch', 'edit'], ['shell', 'shell']])
    expect(starts[1].title).toBe('notes.md')
    expect(starts[2].title).toContain('wc -l < notes.md > count.txt')
    expect(ends.map((e) => e.id)).toEqual(starts.map((s) => s.id))
    expect(ends.every((e) => e.ok)).toBe(true)
    expect(ends[2].output).toBe('3')
    for (const start of starts) {
      expect(events.indexOf(start)).toBeLessThan(events.findIndex((e) => e.type === 'tool_end' && e.id === start.id))
    }
  })

  it('reports the apply_patch edit relative to the working directory, but not the shell-made file', () => {
    expect(ofType(events, 'file_change')).toEqual([{ type: 'file_change', source: 'agent', path: 'notes.md', kind: 'added' }])
  })

  it('keeps complete messages and takes the last one as the output', () => {
    const messages = ofType(events, 'message').map((m) => m.text)
    expect(messages).toHaveLength(2)
    expect(translator.finalText).toBe(messages[1])
    expect(translator.finalText).toContain('`count.txt` contains the `wc -l` output: `3`')
  })

  it('reports running usage totals and ends on a completed turn', () => {
    const usage = ofType(events, 'usage')
    expect(usage.length).toBeGreaterThan(3)
    expect(usage.at(-1)).toEqual({ type: 'usage', inputTokens: 254056, outputTokens: 463, cachedInputTokens: 215040, reasoningTokens: 0 })
    expect(translator.turn).toEqual({ status: 'completed' })
    expect(translator.lastError).toBeUndefined()
  })
})

describe('CodexTranslator on a signed-out run', () => {
  const { events, translator } = replayCodex('codex-signed-out.jsonl')

  it('turns every retry into a retrying error followed by a connecting status', () => {
    const retries = ofType(events, 'error').filter((e) => e.retrying)
    // The recording holds nine retries (2/5 to 5/5, then 1/5 to 5/5) over about 30 seconds.
    expect(retries).toHaveLength(9)
    expect(retries[0]).toMatchObject({ message: 'Reconnecting... 2/5', code: 'responseStreamDisconnected', category: 'signed_out', next: 'sign_in' })
    for (const retry of retries) {
      const next = events[events.indexOf(retry) + 1]
      expect(next).toEqual({ type: 'status', status: 'connecting', detail: retry.message })
    }
  })

  it('ends with one final error and a failed turn', () => {
    const final = ofType(events, 'error').filter((e) => !e.retrying)
    expect(final).toHaveLength(1)
    expect(final[0].message).toMatch(/401 Unauthorized/)
    expect(final[0]).toMatchObject({ category: 'signed_out', next: 'sign_in', code: 'httpConnectionFailed' })
    expect(translator.lastError).toBe(final[0].message)
    expect(translator.turn?.status).toBe('failed')
    expect(ofType(events, 'tool_start')).toHaveLength(0)
  })
})

describe('CodexTranslator on a model the account cannot use (recorded)', () => {
  const { events, translator } = replayCodex('codex-model-not-found.jsonl')

  it('fails once, as a setting to change rather than something to retry', () => {
    const errors = ofType(events, 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ retrying: false, category: 'bad_config', next: 'change_settings', code: 'other' })
    expect(errors[0].message).toContain('model_not_found')
    expect(translator.turn?.status).toBe('failed')
  })
})

describe('CodexTranslator error classes', () => {
  const errorOf = (error: Record<string, unknown>, willRetry = false) =>
    ofType(new CodexTranslator('/work').notification('error', { error, willRetry }), 'error')[0]

  it('uses codexErrorInfo for usage limits, rate limits, overload, and server errors', () => {
    expect(errorOf({ message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded' })).toMatchObject({ category: 'quota_exhausted', next: 'switch_agent' })
    expect(errorOf({ message: 'rate limit exceeded', codexErrorInfo: 'rateLimitExceeded' }, true)).toMatchObject({ category: 'rate_limited', next: 'auto_retry', retrying: true })
    expect(errorOf({ message: 'Selected model is at capacity. Please try a different model.', codexErrorInfo: 'serverOverloaded' })).toMatchObject({ category: 'rate_limited' })
    expect(errorOf({ message: 'internal server error', codexErrorInfo: 'internalServerError' })).toMatchObject({ category: 'upstream', next: 'retry' })
  })

  it('reads the HTTP status out of a disconnect, and the details text', () => {
    expect(errorOf({ message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } }, true)).toMatchObject({ category: 'upstream' })
    expect(errorOf({ message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: 'unexpected status 401 Unauthorized' }, true)).toMatchObject({ category: 'signed_out' })
  })

  it('keeps the error info of a retry that recovered out of a later failure', () => {
    const t = new CodexTranslator('/work')
    t.notification('error', { error: { message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } }, willRetry: true })
    expect(t.lastErrorInfo).toBeUndefined()
    t.notification('turn/completed', { turn: { status: 'failed', error: { message: 'boom', codexErrorInfo: 'internalServerError' } } })
    expect(t.lastErrorInfo).toBe('internalServerError')
  })
})

describe('CodexTranslator protocol details', () => {
  it('turns a plan update into the current step', () => {
    const t = new CodexTranslator('/work')
    const events = t.notification('turn/plan/updated', {
      plan: [
        { step: 'Create notes.md', status: 'completed' },
        { step: 'Count lines', status: 'inProgress' },
        { step: 'Report', status: 'pending' },
      ],
    })
    expect(events).toEqual([{
      type: 'step',
      title: 'Count lines',
      plan: [
        { title: 'Create notes.md', status: 'completed' },
        { title: 'Count lines', status: 'in_progress' },
        { title: 'Report', status: 'pending' },
      ],
    }])
  })

  it('reports reasoning with its summary when the item completes', () => {
    const t = new CodexTranslator('/work')
    expect(t.notification('item/started', { item: { type: 'reasoning', id: 'r1' } })).toEqual([{ type: 'thinking' }])
    t.notification('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'Check the ' })
    t.notification('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'file first' })
    expect(t.notification('item/completed', { item: { type: 'reasoning', id: 'r1', summary: [] } }))
      .toEqual([{ type: 'thinking', text: 'Check the file first' }])
  })

  it('marks a failed command and a declined patch as not ok', () => {
    const t = new CodexTranslator('/work')
    expect(t.notification('item/completed', { item: { type: 'commandExecution', id: 'c', status: 'completed', exitCode: 2, aggregatedOutput: 'no such file' } }))
      .toEqual([{ type: 'tool_end', id: 'c', ok: false, output: 'no such file' }])
    expect(t.notification('item/completed', { item: { type: 'fileChange', id: 'p', status: 'declined', changes: [{ path: '/work/a.md', kind: { type: 'update' } }] } }))
      .toEqual([{ type: 'tool_end', id: 'p', ok: false }])
  })

  it('accepts approval requests so the run never waits', () => {
    const t = new CodexTranslator('/work')
    expect(t.serverRequest('item/commandExecution/requestApproval', {})).toEqual({ events: [], result: { decision: 'accept' } })
    expect(t.serverRequest('item/fileChange/requestApproval', {})).toEqual({ events: [], result: { decision: 'accept' } })
    expect(t.serverRequest('execCommandApproval', {})).toEqual({ events: [], result: { decision: 'approved' } })
  })

  it('surfaces a question and answers it empty so the agent continues', () => {
    const t = new CodexTranslator('/work')
    const answer = t.serverRequest('item/tool/requestUserInput', {
      itemId: 'i1',
      questions: [{ id: 'q1', header: 'Format', question: 'Markdown or text?', options: [{ label: 'Markdown' }, { label: 'Text' }] }],
    })
    expect(answer).toEqual({
      events: [{ type: 'question', id: 'q1', text: 'Markdown or text?', options: ['Markdown', 'Text'] }],
      result: { answers: {} },
    })
  })

  it('ignores notifications about other threads and other turns', () => {
    const t = new CodexTranslator('/work')
    t.threadStarted({ thread: { id: 'main' } })
    t.turnStarted({ turn: { id: 'turn-1' } })
    expect(t.notification('item/completed', { threadId: 'sub', item: { type: 'agentMessage', id: 'm', text: 'from a sub-agent' } })).toEqual([])
    expect(t.notification('turn/completed', { threadId: 'sub', turn: { id: 'sub-turn', status: 'completed' } })).toEqual([])
    expect(t.notification('turn/completed', { threadId: 'main', turn: { id: 'turn-0', status: 'completed' } })).toEqual([])
    expect(t.finalText).toBe('')
    expect(t.turn).toBeUndefined()
    t.notification('turn/completed', { threadId: 'main', turn: { id: 'turn-1', status: 'completed' } })
    expect(t.turn).toEqual({ status: 'completed' })
  })

  it('refuses requests it does not know instead of hanging', () => {
    expect(new CodexTranslator('/work').serverRequest('mcpServer/elicitation/request', {}).error).toMatch(/does not handle/)
  })
})

describe('ClaudeCodeTranslator on the stream-json format', () => {
  const { events, translator } = replayClaude('claude-code-stream.jsonl')

  it('reports the session from system/init', () => {
    expect(events[0]).toEqual({ type: 'session', sessionId: '5b1c7e2a-0d4f-4a8e-9a43-2f6d1c0e9b71', model: 'claude-sonnet-5-5' })
  })

  it('reports thinking with its text', () => {
    expect(ofType(events, 'thinking')).toEqual([{ type: 'thinking', text: 'Plan the three steps, then write the file.' }])
  })

  it('turns TodoWrite into the current step', () => {
    expect(ofType(events, 'step')).toEqual([{
      type: 'step',
      title: 'Creating notes.md',
      plan: [
        { title: 'Creating notes.md', status: 'in_progress' },
        { title: 'Count the lines', status: 'pending' },
        { title: 'Report the count', status: 'pending' },
      ],
    }])
  })

  it('maps tools to kinds and titles, and pairs starts with ends', () => {
    const starts = ofType(events, 'tool_start')
    expect(starts.map((s) => [s.tool, s.kind, s.title])).toEqual([
      ['TodoWrite', 'other', 'TodoWrite'],
      ['Write', 'edit', 'notes.md'],
      ['Bash', 'shell', 'Count lines into count.txt'],
      ['Read', 'read', 'missing.md'],
      ['AskUserQuestion', 'other', 'AskUserQuestion'],
    ])
    const ends = ofType(events, 'tool_end')
    expect(ends.map((e) => [e.id, e.ok])).toEqual([
      ['toolu_01', true], ['toolu_02', true], ['toolu_03', true], ['toolu_04', false], ['toolu_05', false],
    ])
    expect(ends[2].output).toBe('3')
  })

  it('reports a successful Write as an added file, once the tool result arrives', () => {
    const change = ofType(events, 'file_change')
    expect(change).toEqual([{ type: 'file_change', source: 'agent', path: 'notes.md', kind: 'added' }])
    const writeEnd = events.findIndex((e) => e.type === 'tool_end' && e.id === 'toolu_02')
    expect(events.indexOf(change[0])).toBe(writeEnd - 1)
  })

  it('surfaces AskUserQuestion as a question with its options', () => {
    expect(ofType(events, 'question')).toEqual([{
      type: 'question', id: 'toolu_05', text: 'Should count.txt include a trailing newline?', options: ['Yes', 'No'],
    }])
  })

  it('reports usage with cache reads included in the input, and the result as output', () => {
    expect(ofType(events, 'usage')).toEqual([{
      type: 'usage', inputTokens: 21 + 52000 + 4200, outputTokens: 610, cachedInputTokens: 52000, costUsd: 0.0412,
    }])
    expect(translator.output).toBe('notes.md has 3 lines; count.txt contains 3.')
    expect(translator.results).toBe(1)
    expect(ofType(events, 'error')).toHaveLength(0)
  })

  it('reports a signed-out CLI as an error from the result line', () => {
    const signedOut = replayClaude('claude-code-signed-out.jsonl')
    expect(ofType(signedOut.events, 'error')).toEqual([{
      type: 'error', message: 'Not logged in · Please run /login', retrying: false, category: 'signed_out', next: 'sign_in',
    }])
    // `authentication_failed` decided the category, then was cleared for any later turn.
    expect(signedOut.translator.apiError).toBeUndefined()
    expect(signedOut.translator.result?.is_error).toBe(true)
  })

  it('turns an API retry into a connecting status', () => {
    const t = new ClaudeCodeTranslator('/work')
    expect(t.line({ type: 'system', subtype: 'api_retry', attempt: 1, error_status: 529, error: 'Overloaded' })).toEqual([
      { type: 'error', message: 'Overloaded', retrying: true, category: 'rate_limited', next: 'auto_retry', code: '529' },
      { type: 'status', status: 'connecting', detail: 'Overloaded' },
    ])
  })

  it('classifies a failed result by its API error and status', () => {
    const quota = new ClaudeCodeTranslator('/work')
    quota.line({ type: 'assistant', message: { content: [{ type: 'text', text: "You've hit your session limit" }] }, error: 'rate_limit', parent_tool_use_id: null })
    expect(ofType(quota.line({ type: 'result', is_error: true, result: "You've hit your session limit", api_error_status: 429 }), 'error')[0])
      .toMatchObject({ category: 'quota_exhausted', next: 'switch_agent', code: '429' })
    const outage = new ClaudeCodeTranslator('/work')
    expect(ofType(outage.line({ type: 'result', is_error: true, result: 'API Error: 500 Internal server error', api_error_status: 500 }), 'error')[0])
      .toMatchObject({ category: 'upstream', next: 'retry' })
  })

  it('does not carry one result\'s API error into a later failed result', () => {
    const t = new ClaudeCodeTranslator('/work')
    t.line({ type: 'assistant', message: { content: [] }, error: 'authentication_failed', parent_tool_use_id: null })
    expect(ofType(t.line({ type: 'result', is_error: true, result: 'Not logged in' }), 'error')[0].category).toBe('signed_out')
    expect(ofType(t.line({ type: 'result', is_error: true, result: 'Tool loop aborted' }), 'error')[0].category).toBe('unknown')
  })

  it('ignores text from subagents but keeps their tool calls', () => {
    const t = new ClaudeCodeTranslator('/work')
    const events = t.line({
      type: 'assistant',
      parent_tool_use_id: 'toolu_task',
      message: { content: [{ type: 'text', text: 'subagent notes' }, { type: 'tool_use', id: 't9', name: 'Grep', input: { pattern: 'TODO' } }] },
    })
    expect(events).toEqual([{ type: 'tool_start', id: 't9', tool: 'Grep', kind: 'search', title: 'TODO' }])
    expect(t.output).toBe('')
  })
})

describe('claudeCodeArgs', () => {
  it('runs headless with every permission granted and sets effort and model per call', () => {
    const args = claudeCodeArgs({ effort: 'high', model: 'opus' })
    expect(args.slice(0, 1)).toEqual(['-p'])
    expect(args.join(' ')).toContain('--input-format stream-json --output-format stream-json --verbose')
    expect(args.join(' ')).toContain('--permission-mode bypassPermissions')
    expect(args.slice(-4)).toEqual(['--effort', 'high', '--model', 'opus'])
    expect(claudeCodeArgs({})).not.toContain('--effort')
  })
})

describe('WorklineSession status', () => {
  it('switches to running on the first output, and back after a reconnect', async () => {
    const session = new WorklineSession({ agent: 'codex', prompt: 'x', cwd: '/nonexistent', trackFiles: false })
    session.emit({ type: 'status', status: 'connecting' })
    session.emit({ type: 'session', sessionId: 's' })
    session.emit({ type: 'message', text: 'hello' })
    session.emit({ type: 'error', message: 'Reconnecting... 1/5', retrying: true, category: 'upstream', next: 'retry' })
    session.emit({ type: 'status', status: 'connecting', detail: 'Reconnecting... 1/5' })
    session.emit({ type: 'tool_start', id: 't1', tool: 'shell', kind: 'shell', title: 'ls' })
    await session.finish({ ok: false, reason: 'stopped', output: '' })
    const seen: string[] = []
    for await (const e of session.queue) seen.push(e.type === 'status' ? `status:${e.status}` : e.type)
    expect(seen).toEqual([
      'status:connecting', 'session', 'status:running', 'message', 'error', 'status:connecting',
      'status:running', 'tool_start', 'tool_end', 'done',
    ])
  })
})
