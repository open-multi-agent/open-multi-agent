/**
 * An OMA LLMAdapter that answers through a local CLI agent instead of a model
 * API, so the coordinator (decompose + synthesize) and review passes run on
 * the user's own Claude Code or Codex login. Text in, text out: the
 * coordinator has no tools, and OMA's structured output is prompt-driven
 * (schema in the system prompt, JSON extracted from the reply), so a plain
 * completion is all it needs.
 *
 *   claude -p --output-format json --tools "" --system-prompt <sys> [--effort e]
 *   codex exec --json --sandbox read-only --skip-git-repo-check --ephemeral
 *              [-c model_reasoning_effort=e]   (system prompt prepended)
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type {
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  StreamEvent,
} from '../../../packages/core/src/types.js'
import { classifyFailure } from './classify.mts'
import { cleanAgentEnv } from './env.mts'
import { resolveBin, quoteForCmd, stopTree } from './proc.mts'

export interface CliAdapterOptions {
  agent: 'claude' | 'codex'
  /** Per-call reasoning effort; undefined keeps the CLI default. */
  effort?: string
  /** Optional model override; undefined keeps the CLI default. */
  model?: string
  /** Scratch working directory; the coordinator never needs the project dir. */
  cwd?: string
  timeoutMs?: number
}

export interface CliCallRecord {
  agent: string
  args: string[]
  durationMs: number
  ok: boolean
  usage: { input_tokens: number; output_tokens: number }
  /** Effort the CLI reported back, when it reports one. */
  reportedEffort?: string
  model?: string
  error?: string
}

function messageText(m: LLMMessage): string {
  return m.content
    .map((b) => {
      if (b.type === 'text') return b.text
      if (b.type === 'tool_use') return `[tool call ${b.name} ${JSON.stringify(b.input)}]`
      if (b.type === 'tool_result') return `[tool result ${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}]`
      return `[${b.type}]`
    })
    .join('\n')
}

/** One prompt string from an OMA message list (single user turn, or a short transcript). */
export function renderPrompt(messages: LLMMessage[]): string {
  if (messages.length === 1 && messages[0].role === 'user') return messageText(messages[0])
  const lines = messages.map((m) => `### ${m.role === 'user' ? 'User' : 'Assistant'}\n${messageText(m)}`)
  return [
    'Below is the conversation so far. Write the next assistant message only.',
    '',
    ...lines,
    '',
    '### Assistant',
  ].join('\n')
}

export class CliLLMAdapter implements LLMAdapter {
  readonly name: string
  readonly calls: CliCallRecord[] = []

  constructor(private readonly opts: CliAdapterOptions) {
    this.name = `cli:${opts.agent}`
  }

  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    if (options.tools && options.tools.length > 0) {
      throw new Error(`${this.name} is text-only; it cannot serve an agent with tools (${options.tools.map((t) => t.name).join(', ')})`)
    }
    const prompt = renderPrompt(messages)
    const r = this.opts.agent === 'claude'
      ? await this.runClaude(prompt, options.systemPrompt)
      : await this.runCodex(prompt, options.systemPrompt)
    return {
      id: `${this.name}-${Date.now()}`,
      content: [{ type: 'text', text: r.text }],
      model: r.model ?? options.model,
      stop_reason: 'end_turn',
      usage: r.usage,
    }
  }

  async *stream(messages: LLMMessage[], options: LLMStreamOptions): AsyncIterable<StreamEvent> {
    try {
      const res = await this.chat(messages, options)
      const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      if (text) yield { type: 'text', data: text }
      yield { type: 'done', data: res }
    } catch (err) {
      yield { type: 'error', data: err instanceof Error ? err : new Error(String(err)) }
    }
  }

  private cwd(): string {
    const dir = this.opts.cwd ?? path.join(tmpdir(), 'oma-cli-coordinator')
    mkdirSync(dir, { recursive: true })
    return dir
  }

  private exec(
    bin: string,
    args: string[],
    stdin: string,
    onLine: (line: string) => void,
  ): Promise<{ code: number | null; stderr: string }> {
    const resolved = resolveBin(bin)
    if (!resolved) return Promise.reject(new Error(`${bin} not found`))
    const { env } = cleanAgentEnv()
    const child = resolved.viaCmd
      ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${[resolved.path, ...args].map(quoteForCmd).join(' ')}"`], {
          cwd: this.cwd(), env, windowsVerbatimArguments: true, windowsHide: true,
        })
      : spawn(resolved.path, args, { cwd: this.cwd(), env, detached: true })
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-8192)))
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on('line', onLine)
    child.stdin?.end(stdin)
    const timer = setTimeout(() => void stopTree(child), this.opts.timeoutMs ?? 600_000)
    return new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stderr })
      })
    })
  }

  private async runClaude(prompt: string, system?: string) {
    const args = ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence']
    if (system) args.push('--system-prompt', system)
    if (this.opts.effort) args.push('--effort', this.opts.effort)
    if (this.opts.model) args.push('--model', this.opts.model)
    const started = Date.now()
    let result: Record<string, any> | undefined
    const { code, stderr } = await this.exec('claude', args, prompt, (line) => {
      try {
        const e = JSON.parse(line)
        if (e.type === 'result') result = e
      } catch {
        // not JSON
      }
    })
    const usage = {
      input_tokens: (result?.usage?.input_tokens ?? 0) + (result?.usage?.cache_read_input_tokens ?? 0) + (result?.usage?.cache_creation_input_tokens ?? 0),
      output_tokens: result?.usage?.output_tokens ?? 0,
    }
    const model = result?.modelUsage ? Object.keys(result.modelUsage)[0] : undefined
    const ok = code === 0 && result !== undefined && result.is_error !== true
    this.calls.push({
      agent: 'claude', args: redactArgs(args), durationMs: Date.now() - started, ok, usage, model,
      ...(ok ? {} : { error: String(result?.result ?? stderr).slice(0, 500) }),
    })
    if (!ok) {
      const raw = String(result?.result ?? stderr)
      const c = classifyFailure({ text: raw, exitCode: code })
      throw new Error(`[${c.category}] claude coordinator call failed: ${raw.slice(0, 300)}`)
    }
    return { text: String(result!.result ?? ''), usage, model }
  }

  private async runCodex(prompt: string, system?: string) {
    const args = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral']
    if (this.opts.effort) args.push('-c', `model_reasoning_effort="${this.opts.effort}"`)
    if (this.opts.model) args.push('-m', this.opts.model)
    args.push('-')
    const full = system ? `${system}\n\n---\n\n${prompt}` : prompt
    const started = Date.now()
    let text = ''
    let usage = { input_tokens: 0, output_tokens: 0 }
    const errors: string[] = []
    const { code, stderr } = await this.exec('codex', args, full, (line) => {
      try {
        const e = JSON.parse(line)
        if (e.type === 'item.completed' && e.item?.type === 'agent_message') text = e.item.text ?? text
        if (e.type === 'turn.completed' && e.usage) {
          usage = { input_tokens: e.usage.input_tokens ?? 0, output_tokens: e.usage.output_tokens ?? 0 }
        }
        if (e.type === 'error' || e.type === 'turn.failed') errors.push(String(e.message ?? e.error?.message ?? line))
      } catch {
        // not JSON
      }
    })
    const ok = code === 0 && errors.length === 0 && text !== ''
    this.calls.push({
      agent: 'codex', args: redactArgs(args), durationMs: Date.now() - started, ok, usage,
      ...(ok ? {} : { error: [...errors, stderr].join('\n').slice(0, 500) }),
    })
    if (!ok) {
      const raw = [...errors, stderr].join('\n')
      const c = classifyFailure({ text: raw, exitCode: code })
      throw new Error(`[${c.category}] codex coordinator call failed: ${raw.slice(0, 300)}`)
    }
    return { text, usage, model: undefined }
  }
}

/** Keep call records readable: drop the long system prompt from logged args. */
function redactArgs(args: string[]): string[] {
  return args.map((a, i) => (args[i - 1] === '--system-prompt' ? `<${a.length} chars>` : a))
}
