/**
 * Turns the SDK notifications of one workline's session tree into
 * `WorklineEvent`s.
 *
 * A workline is one root session. DSH reports it through `session.event`
 * (the session log, one entry at a time), `session.status` (running or idle),
 * and `subagent.started` / `subagent.finished` for the in-process subagents
 * it delegates to. Only the root's log becomes workline events; subagents
 * are tracked so they can be stopped with the workline, and their file
 * changes show up in the workspace comparison at the end.
 */
import { isAbsolute, relative } from 'node:path'
import type { WorklineEvent, WorklineFileChangeKind, WorklinePlanStep, WorklineToolKind } from '../drivers/events.js'
import { clip, errorEvent } from '../drivers/session.js'
import { isForbiddenTool } from './home.js'
import type { DshNotification } from './types.js'

type Json = Record<string, unknown>

/** A model-service failure as DSH reports it (`LlmFailure`). */
export interface DshFailure {
  readonly message: string
  readonly code: string
  readonly status?: number
}

const TOOL_KINDS: Readonly<Record<string, WorklineToolKind>> = {
  bash: 'shell',
  pwsh: 'shell',
  write: 'edit',
  edit: 'edit',
  apply_patch: 'edit',
  read: 'read',
  read_image: 'read',
  grep: 'search',
  glob: 'search',
  web_fetch: 'web',
  web_search: 'web',
}

/** Tools that change one file named by `file_path`. `apply_patch` names its files in the patch text. */
const FILE_TOOLS = new Set(['write', 'edit'])

export function dshToolKind(name: string): WorklineToolKind {
  if (name.startsWith('mcp__')) return 'mcp'
  return TOOL_KINDS[name] ?? 'other'
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function parseArgs(raw: unknown): Json {
  if (isRecord(raw)) return raw
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** A path relative to the working directory. DSH reports real paths, so `realCwd` (the cwd with symlinks resolved) is tried first. */
function relativeToCwd(cwd: string, file: string, realCwd?: string): string {
  let base = cwd
  if (realCwd && isAbsolute(file) && !relative(realCwd, file).startsWith('..')) base = realCwd
  const rel = isAbsolute(file) ? relative(base, file) : file
  return rel.split('\\').join('/')
}

/** Files an `apply_patch` input touches, with what it does to each. */
export function patchFiles(input: string): { path: string; kind: WorklineFileChangeKind }[] {
  const files: { path: string; kind: WorklineFileChangeKind }[] = []
  const kinds: Record<string, WorklineFileChangeKind> = { Add: 'added', Update: 'modified', Delete: 'deleted' }
  for (const match of input.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)) {
    files.push({ path: match[2].trim(), kind: kinds[match[1]] })
  }
  return files
}

export function dshToolTitle(name: string, args: Json, cwd: string, realCwd?: string): string {
  const path = str(args.file_path)
  switch (name) {
    case 'bash':
    case 'pwsh':
      return str(args.command) ?? name
    case 'write':
    case 'edit':
    case 'read':
    case 'read_image':
      return path ? `${name} ${relativeToCwd(cwd, path, realCwd)}` : name
    case 'apply_patch': {
      const files = patchFiles(str(args.input) ?? '').map((f) => relativeToCwd(cwd, f.path, realCwd))
      return files.length > 0 ? `apply_patch ${files.join(', ')}` : name
    }
    case 'grep':
    case 'glob':
      return str(args.pattern) ? `${name} ${String(args.pattern)}` : name
    case 'web_fetch':
      return str(args.url) ?? name
    case 'web_search':
      return str(args.query) ?? name
    case 'todo_write':
      return 'Update plan'
    case 'subagent':
      return `subagent: ${str(args.description) ?? str(args.name) ?? 'task'}`
    default:
      return name
  }
}

/** The plan from a `todo/write` event. DSH statuses outside the three the contract knows read as pending. */
function planStep(todos: unknown): Extract<WorklineEvent, { type: 'step' }> | undefined {
  if (!Array.isArray(todos)) return undefined
  const plan: WorklinePlanStep[] = []
  for (const todo of todos) {
    if (!isRecord(todo)) continue
    const title = str(todo.content) ?? str(todo.title)
    if (!title) continue
    const status = todo.status === 'in_progress' || todo.status === 'completed' ? todo.status : 'pending'
    plan.push({ title, status })
  }
  if (plan.length === 0) return undefined
  const current = plan.find((s) => s.status === 'in_progress') ?? plan.find((s) => s.status === 'pending') ?? plan[plan.length - 1]
  return { type: 'step', title: current.title, plan }
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Json => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => String(b.text))
    .join('\n')
}

export class DshEventMapper {
  /** Live subagent sessions under the root, at any depth. */
  readonly children = new Set<string>()
  /** The last text the root's model wrote: the workline's final answer. */
  lastText = ''
  /** The failure that ended the root's last turn, when it failed. */
  turnFailure: DshFailure | undefined
  /** The root's last turn was cancelled. */
  aborted = false
  /** A forbidden tool reached a model request (see `isForbiddenTool`). */
  forbiddenTool: string | undefined
  /** `cwd` with symlinks resolved, when known; DSH reports file paths that way. */
  realCwd: string | undefined
  private sessionReported = false
  private userMessages = 0
  private readonly tools = new Map<string, { name: string; args: Json }>()
  private readonly usage = { input: 0, output: 0, cached: 0, reasoning: 0, sawCached: false, sawReasoning: false }

  constructor(
    readonly rootId: string,
    readonly cwd: string,
  ) {}

  /** Whether a session belongs to this workline's tree. */
  owns(sessionId: string): boolean {
    return sessionId === this.rootId || this.children.has(sessionId)
  }

  map(notification: DshNotification): WorklineEvent[] {
    const params = notification.params
    switch (notification.method) {
      case 'subagent.started': {
        const parent = str(params.parentSessionId)
        const child = str(params.childSessionId)
        if (parent && child && this.owns(parent)) this.children.add(child)
        return []
      }
      case 'subagent.finished': {
        const child = str(params.childSessionId)
        if (child) this.children.delete(child)
        return []
      }
      case 'session.event': {
        const sessionId = str(params.sessionId)
        if (!sessionId || !this.owns(sessionId) || !isRecord(params.event)) return []
        const event = params.event
        const type = str(event.type)
        const data = isRecord(event.data) ? event.data : {}
        if (type === 'request/header') this.checkTools(data)
        return sessionId === this.rootId && type ? this.rootEvent(type, data) : []
      }
      default:
        return []
    }
  }

  private checkTools(data: Json): void {
    const header = isRecord(data.header) ? data.header : {}
    for (const tool of Array.isArray(header.tools) ? header.tools : []) {
      const name = isRecord(tool) ? str(tool.name) : undefined
      if (name && isForbiddenTool(name)) this.forbiddenTool ??= name
    }
  }

  private rootEvent(type: string, data: Json): WorklineEvent[] {
    switch (type) {
      case 'request/context': {
        if (this.sessionReported) return []
        this.sessionReported = true
        const model = str(data.model)
        return [{ type: 'session', sessionId: this.rootId, ...(model ? { model } : {}) }]
      }
      case 'user/message': {
        const source = isRecord(data.source) ? data.source : {}
        if (source.kind !== 'user') return []
        // The first user message is the workline's own prompt; later ones are interjections.
        this.userMessages += 1
        if (this.userMessages === 1) return []
        const text = textOf(data.content)
        return text ? [{ type: 'user_message', text }] : []
      }
      case 'assistant/message':
        return this.assistantMessage(data)
      case 'tool/call': {
        const id = str(data.callId)
        const name = str(data.name)
        if (!id || !name) return []
        const args = parseArgs(data.arguments)
        this.tools.set(id, { name, args })
        return [{ type: 'tool_start', id, tool: name, kind: dshToolKind(name), title: clip(dshToolTitle(name, args, this.cwd, this.realCwd)) }]
      }
      case 'tool/result':
        return this.toolResult(data)
      case 'todo/write': {
        const step = planStep(data.todos)
        return step ? [step] : []
      }
      case 'llm/retry': {
        const failure = isRecord(data.failure) ? data.failure : {}
        const code = str(failure.code)
        const message = str(failure.message) ?? 'The model request failed.'
        const retry = typeof data.retry === 'number' ? data.retry : undefined
        const max = typeof data.maxRetries === 'number' ? data.maxRetries : undefined
        const delayMs = typeof data.delayMs === 'number' ? data.delayMs : undefined
        const detail = [
          retry !== undefined ? `retry ${retry}${max !== undefined ? ` of ${max}` : ''}` : 'retrying',
          delayMs !== undefined ? `in ${Math.round(delayMs / 100) / 10} s` : undefined,
        ].filter(Boolean).join(' ')
        return [
          errorEvent(message, true, { dshErrorCode: code ?? null, httpStatus: typeof failure.status === 'number' ? failure.status : null }, code),
          { type: 'status', status: 'connecting', detail },
        ]
      }
      case 'turn/end': {
        const reason = isRecord(data.reason) ? data.reason : {}
        this.aborted = reason.kind === 'aborted'
        this.turnFailure = undefined
        if (reason.kind !== 'error') return []
        const error = isRecord(reason.error) ? reason.error : {}
        const failure: DshFailure = {
          message: str(error.message) ?? 'The turn failed.',
          code: str(error.code) ?? 'UNKNOWN',
          ...(typeof error.status === 'number' ? { status: error.status } : {}),
        }
        this.turnFailure = failure
        return [errorEvent(failure.message, false, { dshErrorCode: failure.code, httpStatus: failure.status ?? null }, failure.code)]
      }
      default:
        return []
    }
  }

  private assistantMessage(data: Json): WorklineEvent[] {
    const events: WorklineEvent[] = []
    const message = isRecord(data.message) ? data.message : {}
    const blocks = Array.isArray(message.content) ? message.content.filter(isRecord) : []
    for (const block of blocks) {
      if (block.type === 'reasoning') events.push({ type: 'thinking', ...(str(block.text) ? { text: String(block.text) } : {}) })
    }
    const text = textOf(blocks).trim()
    if (text) {
      this.lastText = text
      events.push({ type: 'message', text })
    }
    if (isRecord(data.usage)) {
      const u = data.usage
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
      // DSH counts cache reads and writes apart from `inputTokens`; the contract counts them inside it.
      this.usage.input += num(u.inputTokens) + num(u.cacheReadTokens) + num(u.cacheWriteTokens)
      this.usage.output += num(u.outputTokens)
      this.usage.cached += num(u.cacheReadTokens)
      this.usage.reasoning += num(u.reasoningTokens)
      this.usage.sawCached ||= typeof u.cacheReadTokens === 'number'
      this.usage.sawReasoning ||= typeof u.reasoningTokens === 'number'
      events.push({
        type: 'usage',
        inputTokens: this.usage.input,
        outputTokens: this.usage.output,
        ...(this.usage.sawCached ? { cachedInputTokens: this.usage.cached } : {}),
        ...(this.usage.sawReasoning ? { reasoningTokens: this.usage.reasoning } : {}),
      })
    }
    return events
  }

  private toolResult(data: Json): WorklineEvent[] {
    const message = isRecord(data.message) ? data.message : {}
    const id = str(message.toolCallId)
    if (!id) return []
    const ok = message.isError !== true
    const output = textOf(message.content)
    const tool = this.tools.get(id)
    this.tools.delete(id)
    const events: WorklineEvent[] = []
    if (ok && tool) {
      const meta = isRecord(data.meta) ? data.meta : {}
      if (FILE_TOOLS.has(tool.name)) {
        const file = str(meta.path) ?? str(tool.args.file_path)
        const kind: WorklineFileChangeKind = meta.operation === 'create' ? 'added' : 'modified'
        if (file) events.push({ type: 'file_change', source: 'agent', path: relativeToCwd(this.cwd, file, this.realCwd), kind })
      } else if (tool.name === 'apply_patch') {
        for (const change of patchFiles(str(tool.args.input) ?? '')) {
          events.push({ type: 'file_change', source: 'agent', path: relativeToCwd(this.cwd, change.path, this.realCwd), kind: change.kind })
        }
      }
    }
    events.push({ type: 'tool_end', id, ok, ...(output ? { output: clip(output) } : {}) })
    return events
  }
}
