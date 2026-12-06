/**
 * Claude Code through its native headless mode:
 *   claude -p --input-format stream-json --output-format stream-json --verbose
 *          --permission-mode bypassPermissions [--effort <level>] [--model <m>]
 * The prompt goes in as one JSONL user message on stdin; every assistant
 * message, tool call, tool result, and the final result come back as JSONL.
 */
import { createInterface } from 'node:readline'
import { classifyFailure } from '../classify.mts'
import { cleanAgentEnv } from '../env.mts'
import { finishTree, listTree, resolveBin, startAgentProcess, stopTree } from '../proc.mts'
import {
  StepQueue,
  idleWatchdog,
  type AgentDriver,
  type AgentRun,
  type RunOutcome,
  type RunRequest,
} from './types.mts'

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

function toolDetail(name: string, input: Record<string, unknown>): string | undefined {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined)
  return (
    pick('command') ?? pick('file_path') ?? pick('path') ?? pick('pattern') ?? pick('url') ?? pick('query') ??
    pick('description') ?? (name === 'TodoWrite' ? 'update todo list' : undefined)
  )?.slice(0, 200)
}

export const claudeDriver: AgentDriver = {
  id: 'claude',
  label: 'Claude Code',
  bin: 'claude',
  run(req: RunRequest): AgentRun {
    const started = Date.now()
    const steps = new StepQueue()
    const bin = resolveBin('claude')
    const extra: Record<string, string> = { ...(req.env ?? {}) }
    if (req.isolatedHome) extra.CLAUDE_CONFIG_DIR = req.isolatedHome
    const { env } = cleanAgentEnv(process.env, extra)

    if (!bin) {
      steps.close()
      const outcome: RunOutcome = {
        ok: false,
        output: '',
        stopReason: 'spawn_failed',
        durationMs: 0,
        permissionRequests: 0,
        permissionDenials: 0,
        error: { raw: 'claude not found', classification: classifyFailure({ spawnErrorCode: 'ENOENT' }) },
      }
      return { steps, done: Promise.resolve(outcome), stop: async () => {} }
    }

    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'bypassPermissions',
      '--no-session-persistence',
    ]
    if (req.effort) args.push('--effort', req.effort)
    if (req.model) args.push('--model', req.model)

    const child = startAgentProcess(bin, args, { cwd: req.cwd, env })
    let cancelled = false
    let timedOut = false
    let resultEvent: Record<string, unknown> | undefined
    let stderr = ''
    const textParts: string[] = []
    const treePids = new Set<number>()
    const snapshotTree = () => listTree(child).forEach((p) => treePids.add(p))

    const watchdog = idleWatchdog(req.idleTimeoutMs, () => {
      timedOut = true
      void stopTree(child)
    })

    child.stdin?.end(
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: req.prompt }] } }) + '\n',
    )
    child.stderr?.on('data', (d: Buffer) => {
      watchdog.touch()
      stderr = (stderr + d.toString('utf8')).slice(-8192)
    })

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity })
    rl.on('line', (line) => {
      watchdog.touch()
      let e: Record<string, any>
      try {
        e = JSON.parse(line)
      } catch {
        return
      }
      if (e.type === 'system' && e.subtype === 'init') {
        steps.push({ kind: 'session', sessionId: e.session_id, model: e.model })
        steps.push({ kind: 'config', key: 'permissionMode', value: String(e.permissionMode) })
        snapshotTree()
      } else if (e.type === 'assistant') {
        for (const c of e.message?.content ?? []) {
          if (c.type === 'text' && c.text) {
            textParts.push(c.text)
            steps.push({ kind: 'text', text: c.text })
          } else if (c.type === 'thinking' || c.type === 'redacted_thinking') {
            steps.push({ kind: 'thinking' })
          } else if (c.type === 'tool_use') {
            const input = (c.input ?? {}) as Record<string, unknown>
            steps.push({ kind: 'tool_start', id: c.id, name: c.name, detail: toolDetail(c.name, input) })
            if (FILE_TOOLS.has(c.name) && typeof input.file_path === 'string') {
              steps.push({ kind: 'file_change', path: input.file_path, change: c.name })
            }
            snapshotTree()
          }
        }
      } else if (e.type === 'user' && Array.isArray(e.message?.content)) {
        for (const c of e.message.content) {
          if (c.type === 'tool_result') {
            const text = typeof c.content === 'string' ? c.content : JSON.stringify(c.content ?? '')
            steps.push({ kind: 'tool_end', id: c.tool_use_id, ok: c.is_error !== true, detail: text.slice(0, 200) })
          }
        }
      } else if (e.type === 'result') {
        resultEvent = e
        const u = e.usage ?? {}
        steps.push({
          kind: 'usage',
          inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          outputTokens: u.output_tokens,
          reasoningTokens: u.output_tokens_details?.thinking_tokens,
        })
      }
    })

    const done = new Promise<RunOutcome>((resolve) => {
      let spawnErrorCode: string | undefined
      child.once('error', (err: NodeJS.ErrnoException) => {
        spawnErrorCode = err.code
      })
      child.once('close', async (code) => {
        watchdog.clear()
        steps.close()
        const durationMs = Date.now() - started
        const denials = Array.isArray(resultEvent?.permission_denials) ? (resultEvent!.permission_denials as unknown[]).length : 0
        const base = {
          durationMs,
          permissionRequests: 0,
          permissionDenials: denials,
          exitCode: code,
          treePids: [...treePids],
          ...(await finishTree(child.pid, treePids)),
        }
        const resultText = typeof resultEvent?.result === 'string' ? (resultEvent.result as string) : ''
        const isError = resultEvent?.is_error === true || resultEvent === undefined || code !== 0
        if (!isError && !cancelled && !timedOut) {
          resolve({ ok: true, output: resultText || textParts.join('\n'), stopReason: String(resultEvent?.subtype ?? 'success'), ...base })
          return
        }
        const raw = [resultText, resultEvent?.api_error_status ? `status ${resultEvent.api_error_status}` : '', stderr]
          .filter(Boolean)
          .join('\n')
          .trim()
        resolve({
          ok: false,
          output: resultText,
          stopReason: cancelled ? 'cancelled' : timedOut ? 'idle_timeout' : String(resultEvent?.terminal_reason ?? resultEvent?.subtype ?? `exit_${code}`),
          error: { raw: raw || `exit ${code}`, classification: classifyFailure({ text: raw, exitCode: code, spawnErrorCode, cancelled, timedOut }) },
          ...base,
        })
      })
    })

    return {
      steps,
      done,
      async stop() {
        cancelled = true
        snapshotTree()
        await stopTree(child)
      },
    }
  },
}
