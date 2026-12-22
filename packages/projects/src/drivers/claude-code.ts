/**
 * Claude Code through its headless mode:
 *
 *   claude -p --input-format stream-json --output-format stream-json --verbose
 *          --permission-mode bypassPermissions [--effort <level>] [--model <name>]
 *
 * User messages go in as JSON lines on stdin, which stays open while the run
 * lasts so more messages can be added (interjections). Every assistant
 * message, tool call, tool result, and the final `result` come back as JSON
 * lines. Each user message is answered by one `result`; stdin is closed once
 * every message has been answered, and the CLI then exits.
 */
import { createInterface } from 'node:readline'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { cleanAgentEnv } from '../env.js'
import { clearProcessGroup, noteProcessTree, startProcess, stopProcessTree, waitForExit, waitForOutput } from '../proc.js'
import type { WorklineEvent, WorklineFileChangeKind, WorklinePlanStep, WorklineToolKind } from './events.js'
import {
  WorklineInterjectError,
  WorklineSession,
  clip,
  errorEvent,
  stripAnsi,
  type StartWorklineOptions,
  type WorklineRun,
} from './session.js'
import { relativeToCwd } from './workspace.js'

type Json = Record<string, any>

/** Claude Code's `--effort` values. */
export const CLAUDE_CODE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

export function claudeToolKind(name: string): WorklineToolKind {
  if (name === 'Bash' || name === 'BashOutput' || name === 'KillShell') return 'shell'
  if (EDIT_TOOLS.has(name)) return 'edit'
  if (name === 'Read') return 'read'
  if (name === 'Glob' || name === 'Grep' || name === 'LS') return 'search'
  if (name === 'WebFetch' || name === 'WebSearch') return 'web'
  if (name.startsWith('mcp__')) return 'mcp'
  return 'other'
}

function toolTitle(name: string, input: Json, cwd: string): string {
  const str = (key: string) => (typeof input[key] === 'string' && input[key] ? (input[key] as string) : undefined)
  const file = str('file_path') ?? str('notebook_path')
  if (file) return relativeToCwd(cwd, file)
  return str('description') ?? str('command') ?? str('pattern') ?? str('url') ?? str('query') ?? str('prompt') ?? name
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((c: Json) => (c?.type === 'text' ? String(c.text ?? '') : '')).filter(Boolean).join('\n')
  }
  return ''
}

/** The command-line arguments for one run. */
export function claudeCodeArgs(options: Pick<StartWorklineOptions, 'effort' | 'model'>): string[] {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'bypassPermissions',
    '--no-session-persistence',
  ]
  if (options.effort) args.push('--effort', options.effort)
  if (options.model) args.push('--model', options.model)
  return args
}

/** One user message in the stream-json input format. */
export function claudeUserMessage(text: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`
}

/**
 * Translates stream-json lines into workline events. Pure apart from its own
 * bookkeeping, so recorded sessions can be replayed through it in tests.
 */
export class ClaudeCodeTranslator {
  /** The last `result` line, once one has arrived. */
  result: Json | undefined
  /** Number of `result` lines seen; one per user message. */
  results = 0
  /** The `error` field of the last assistant message the CLI marked as an API error (`authentication_failed`, `rate_limit`, ...). */
  apiError: string | undefined
  private readonly textParts: string[] = []
  private readonly pendingTools = new Map<string, { name: string; input: Json }>()

  constructor(private readonly cwd: string) {}

  /** The run's output: the last result text, or the agent's messages when there is none. */
  get output(): string {
    if (typeof this.result?.result === 'string' && this.result.result) return this.result.result
    return this.textParts.join('\n')
  }

  line(e: Json): WorklineEvent[] {
    switch (e.type) {
      case 'system':
        return this.system(e)
      case 'assistant':
        return this.assistant(e)
      case 'user':
        return this.toolResults(e)
      case 'result':
        return this.resultLine(e)
      default:
        return []
    }
  }

  private system(e: Json): WorklineEvent[] {
    if (e.subtype === 'init') {
      return [{ type: 'session', sessionId: String(e.session_id ?? ''), ...(typeof e.model === 'string' ? { model: e.model } : {}) }]
    }
    if (e.subtype === 'api_retry') {
      const message = String(e.error ?? `API request failed${e.error_status ? ` (${e.error_status})` : ''}; retrying`)
      const signals = {
        ...(typeof e.error_status === 'number' ? { httpStatus: e.error_status } : {}),
        ...(typeof e.error === 'string' ? { claudeError: e.error } : {}),
      }
      return [
        errorEvent(message, true, signals, e.error_status ? String(e.error_status) : undefined),
        { type: 'status', status: 'connecting', detail: message },
      ]
    }
    return []
  }

  private assistant(e: Json): WorklineEvent[] {
    const events: WorklineEvent[] = []
    if (typeof e.error === 'string' && e.error) this.apiError = e.error
    const fromSubagent = e.parent_tool_use_id !== null && e.parent_tool_use_id !== undefined
    for (const block of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        if (fromSubagent) continue
        this.textParts.push(block.text)
        events.push({ type: 'message', text: block.text })
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        events.push(typeof block.thinking === 'string' && block.thinking ? { type: 'thinking', text: block.thinking } : { type: 'thinking' })
      } else if (block.type === 'tool_use') {
        const name = String(block.name ?? 'tool')
        const input: Json = block.input && typeof block.input === 'object' ? block.input : {}
        const id = String(block.id ?? '')
        this.pendingTools.set(id, { name, input })
        events.push({ type: 'tool_start', id, tool: name, kind: claudeToolKind(name), title: clip(toolTitle(name, input, this.cwd)) })
        if (name === 'TodoWrite') events.push(...todoStep(input.todos))
        if (name === 'AskUserQuestion') events.push(...questions(id, input.questions))
      }
    }
    return events
  }

  private toolResults(e: Json): WorklineEvent[] {
    const events: WorklineEvent[] = []
    for (const block of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (block.type !== 'tool_result') continue
      const id = String(block.tool_use_id ?? '')
      const ok = block.is_error !== true
      const text = resultText(block.content)
      const tool = this.pendingTools.get(id)
      this.pendingTools.delete(id)
      if (ok && tool && EDIT_TOOLS.has(tool.name)) {
        const file = tool.input.file_path ?? tool.input.notebook_path
        if (typeof file === 'string') {
          // Write reports "File created successfully" for a new file.
          const kind: WorklineFileChangeKind = tool.name === 'Write' && /^File created/i.test(text) ? 'added' : 'modified'
          events.push({ type: 'file_change', source: 'agent', path: relativeToCwd(this.cwd, file), kind })
        }
      }
      events.push({ type: 'tool_end', id, ok, ...(text ? { output: clip(text) } : {}) })
    }
    return events
  }

  private resultLine(e: Json): WorklineEvent[] {
    this.result = e
    this.results++
    const u: Json = e.usage ?? {}
    const cached = Number(u.cache_read_input_tokens ?? 0)
    const input = Number(u.input_tokens ?? 0) + cached + Number(u.cache_creation_input_tokens ?? 0)
    const events: WorklineEvent[] = [{
      type: 'usage',
      inputTokens: input,
      outputTokens: Number(u.output_tokens ?? 0),
      ...(cached ? { cachedInputTokens: cached } : {}),
      ...(typeof e.total_cost_usd === 'number' ? { costUsd: e.total_cost_usd } : {}),
    }]
    if (e.is_error === true) {
      events.push(errorEvent(
        String(e.result || e.subtype || 'Claude Code reported an error'),
        false,
        {
          ...(typeof e.api_error_status === 'number' ? { httpStatus: e.api_error_status } : {}),
          ...(this.apiError ? { claudeError: this.apiError } : {}),
        },
        e.api_error_status ? String(e.api_error_status) : undefined,
      ))
    }
    // The API error belongs to this result; a later turn starts clean.
    this.apiError = undefined
    return events
  }
}

function todoStep(todos: unknown): WorklineEvent[] {
  if (!Array.isArray(todos) || todos.length === 0) return []
  const plan: WorklinePlanStep[] = todos.map((t: Json) => ({
    title: String(t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content ?? ''),
    status: t.status === 'in_progress' ? 'in_progress' : t.status === 'completed' ? 'completed' : 'pending',
  }))
  const current = plan.find((s) => s.status === 'in_progress') ?? plan.find((s) => s.status === 'pending') ?? plan[plan.length - 1]
  return [{ type: 'step', title: current.title, plan }]
}

function questions(id: string, list: unknown): WorklineEvent[] {
  if (!Array.isArray(list)) return []
  return list.map((q: Json, i) => ({
    type: 'question' as const,
    id: list.length > 1 ? `${id}#${i}` : id,
    text: String(q.question ?? q.header ?? ''),
    ...(Array.isArray(q.options) ? { options: q.options.map((o: Json) => String(o?.label ?? o)) } : {}),
  }))
}

export function startClaudeCode(options: StartWorklineOptions): WorklineRun {
  const session = new WorklineSession(options)
  const translator = new ClaudeCodeTranslator(options.cwd)
  let child: ChildProcessWithoutNullStreams | undefined
  let stopped = false
  let inputClosed = false
  /** User messages sent and not yet answered by a `result`. */
  let unanswered = 0
  let stderr = ''
  let spawnError: string | undefined
  let spawnErrorCode: string | undefined
  let markSpawned: (started: boolean) => void = () => {}
  /** Resolves true once the CLI is started, false when the run ends first. */
  const spawned = new Promise<boolean>((resolve) => {
    markSpawned = resolve
  })

  const send = (text: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (!child || inputClosed || !child.stdin.writable) {
        reject(new WorklineInterjectError('The Claude Code run has finished'))
        return
      }
      unanswered++
      child.stdin.write(claudeUserMessage(text), (err) => {
        if (err) reject(new WorklineInterjectError(`Could not send the message: ${err.message}`))
        else resolve()
      })
    })

  const closeInput = () => {
    if (inputClosed || !child) return
    inputClosed = true
    const { stdin } = child
    // Closing stdin makes the CLI exit, and what it leaves behind can no longer be traced to it.
    void noteProcessTree(child).finally(() => stdin.end())
  }

  /**
   * Claude Code answers each user message with one `result`. Whether a message
   * sent mid-turn gets a `result` of its own is not verified against the real
   * CLI yet; if one never comes, stdin is closed after this long without
   * output so the CLI can finish and exit instead of waiting for input.
   */
  let quietTimer: NodeJS.Timeout | undefined
  const QUIET_AFTER_RESULT_MS = 30_000

  const run = async (): Promise<void> => {
    await session.prepare()
    if (stopped) {
      markSpawned(false)
      await session.finish({ ok: false, reason: 'stopped', output: '' })
      return
    }
    const { env } = cleanAgentEnv(process.env, options.env)
    child = startProcess(options.executable ?? 'claude', claudeCodeArgs(options), {
      cwd: options.cwd,
      env,
      processGroup: options.processGroup,
    })
    const started = child
    const exited = waitForExit(started)
    session.emit({ type: 'status', status: 'connecting' })
    started.once('error', (err: NodeJS.ErrnoException) => {
      spawnError = err.message
      spawnErrorCode = err.code
    })
    started.stdout.on('data', () => session.activity())
    started.stderr.on('data', (chunk: Buffer) => {
      session.activity()
      stderr = (stderr + stripAnsi(chunk.toString('utf8'))).slice(-8192)
    })
    session.startWatchdog()
    createInterface({ input: started.stdout, crlfDelay: Infinity }).on('line', (line) => {
      let e: Json
      try {
        e = JSON.parse(line)
      } catch {
        return
      }
      if (quietTimer) clearTimeout(quietTimer)
      session.emitAll(translator.line(e))
      if (e.type === 'result') {
        unanswered = Math.max(0, unanswered - 1)
        if (unanswered === 0) closeInput()
        else quietTimer = setTimeout(closeInput, QUIET_AFTER_RESULT_MS).unref()
      }
    })
    send(options.prompt).catch(() => undefined)
    markSpawned(true)

    const { code } = await exited
    inputClosed = true
    if (quietTimer) clearTimeout(quietTimer)
    await clearProcessGroup(started.pid)
    await waitForOutput(started)

    const result = translator.result
    if (stopped) {
      await session.finish({ ok: false, reason: 'stopped', output: translator.output })
      return
    }
    if (result && result.is_error !== true && code === 0) {
      await session.finish({ ok: true, reason: 'completed', output: translator.output })
      return
    }
    const error = [
      result?.is_error === true ? String(result.result || result.subtype || '') : undefined,
      spawnError ? `Could not start ${options.executable ?? 'claude'}: ${spawnError}` : undefined,
      stderr.trim() ? clip(stderr.trim(), 2000) : undefined,
    ].filter((part): part is string => Boolean(part)).join('\n') || `Claude Code exited with code ${code}`
    // The result line already reported its own error event.
    if (result?.is_error !== true) {
      session.emit(errorEvent(error, false, { ...(spawnErrorCode ? { spawnErrorCode } : {}), exitCode: code }))
    }
    await session.finish({ ok: false, reason: 'failed', output: translator.output, error })
  }

  run().catch(async (err: Error) => {
    markSpawned(false)
    if (child) await stopProcessTree(child).catch(() => undefined)
    session.emit(errorEvent(`Could not run Claude Code: ${err.message}`, false, { spawnErrorCode: (err as NodeJS.ErrnoException).code }))
    await session.finish({ ok: false, reason: 'failed', output: translator.output, error: err.message })
  })

  return {
    agent: 'claude-code',
    events: session.queue,
    done: session.done,
    async interject(text: string): Promise<void> {
      if (session.isFinished || stopped) throw new WorklineInterjectError('The Claude Code run has finished')
      if (!(await spawned)) throw new WorklineInterjectError('The Claude Code run has finished')
      await send(text)
      session.emit({ type: 'user_message', text })
    },
    async stop(): Promise<void> {
      if (session.isFinished) return
      stopped = true
      if (child) await stopProcessTree(child)
      await session.done
    },
  }
}
