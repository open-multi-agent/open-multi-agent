/**
 * Codex through `codex app-server` (stdio JSON-RPC), the transport Codex's own
 * desktop app uses. One app-server per workline run:
 *   initialize -> thread/start {cwd, approvalPolicy, sandbox} -> turn/start {input, effort}
 * then item/* notifications until turn/completed. Stop is turn/interrupt.
 */
import { createInterface } from 'node:readline'
import type { ChildProcess } from 'node:child_process'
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

type Json = Record<string, any>

/** Minimal line-delimited JSON-RPC peer for the app-server's stdio. */
class RpcPeer {
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  onNotification: (method: string, params: Json) => void = () => {}
  onRequest: (method: string, params: Json) => Promise<Json> = async () => {
    throw new Error('unsupported')
  }

  constructor(private child: ChildProcess, onLine: () => void) {
    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity })
    rl.on('line', (line) => {
      onLine()
      let msg: Json
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      } else if (msg.id !== undefined && msg.method) {
        this.onRequest(msg.method, msg.params ?? {})
          .then((result) => this.write({ id: msg.id, result }))
          .catch((err: Error) => this.write({ id: msg.id, error: { code: -32601, message: err.message } }))
      } else if (msg.method) {
        this.onNotification(msg.method, msg.params ?? {})
      }
    })
    child.once('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('codex app-server exited'))
      this.pending.clear()
    })
  }

  private write(msg: Json): void {
    if (this.child.stdin?.writable) this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  request<T = Json>(method: string, params: Json): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ id, method, params })
    })
  }

  notify(method: string, params?: Json): void {
    this.write(params === undefined ? { method } : { method, params })
  }
}

export interface CodexOptions {
  /** 'danger-full-access' matches "auto-approve everything"; workspace-write keeps Codex's sandbox. */
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
}

export function makeCodexDriver(opts: CodexOptions = {}): AgentDriver {
  return {
    id: 'codex',
    label: 'Codex',
    bin: 'codex',
    run(req: RunRequest): AgentRun {
      const started = Date.now()
      const steps = new StepQueue()
      const bin = resolveBin('codex')
      const extra: Record<string, string> = { ...(req.env ?? {}) }
      if (req.isolatedHome) extra.CODEX_HOME = req.isolatedHome
      const { env } = cleanAgentEnv(process.env, extra)
      if (!bin) {
        steps.close()
        return {
          steps,
          stop: async () => {},
          done: Promise.resolve({
            ok: false, output: '', stopReason: 'spawn_failed', durationMs: 0, permissionRequests: 0, permissionDenials: 0,
            error: { raw: 'codex not found', classification: classifyFailure({ spawnErrorCode: 'ENOENT' }) },
          }),
        }
      }

      const child = startAgentProcess(bin, ['app-server'], { cwd: req.cwd, env })
      let cancelled = false
      let timedOut = false
      let stderr = ''
      let threadId: string | undefined
      let turnId: string | undefined
      let permissionRequests = 0
      let finalText = ''
      const errors: string[] = []
      const treePids = new Set<number>()
      const snapshotTree = () => listTree(child).forEach((p) => treePids.add(p))
      const watchdog = idleWatchdog(req.idleTimeoutMs, () => {
        timedOut = true
        void stopTree(child)
      })
      child.stderr?.on('data', (d: Buffer) => {
        watchdog.touch()
        stderr = (stderr + d.toString('utf8')).slice(-8192)
      })

      const rpc = new RpcPeer(child, () => watchdog.touch())
      let resolveTurn: (status: string, error?: string) => void = () => {}
      const turnDone = new Promise<{ status: string; error?: string }>((r) => {
        resolveTurn = (status, error) => r({ status, error })
      })

      rpc.onRequest = async (method, params) => {
        // With approvalPolicy "never" none of these should arrive; count any that do.
        permissionRequests++
        const title = String(params.command ?? params.reason ?? method)
        if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
          steps.push({ kind: 'permission_request', title, answer: 'allow' })
          return { decision: 'accept' }
        }
        if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
          steps.push({ kind: 'permission_request', title, answer: 'allow' })
          return { decision: 'approved' }
        }
        steps.push({ kind: 'permission_request', title, answer: 'reject' })
        throw new Error(`spike client does not handle ${method}`)
      }

      rpc.onNotification = (method, p) => {
        switch (method) {
          case 'item/started': {
            const it = p.item ?? {}
            if (it.type === 'commandExecution') {
              steps.push({ kind: 'tool_start', id: it.id, name: 'shell', detail: String(it.command).slice(0, 200) })
              snapshotTree()
            } else if (it.type === 'fileChange') {
              steps.push({ kind: 'tool_start', id: it.id, name: 'apply_patch', detail: (it.changes ?? []).map((c: Json) => c.path).join(', ') })
            } else if (it.type === 'mcpToolCall') {
              steps.push({ kind: 'tool_start', id: it.id, name: `${it.server}.${it.tool}` })
            } else if (it.type === 'webSearch') {
              steps.push({ kind: 'tool_start', id: it.id, name: 'web_search', detail: it.query })
            } else if (it.type === 'reasoning') {
              steps.push({ kind: 'thinking' })
            }
            break
          }
          case 'item/completed': {
            const it = p.item ?? {}
            if (it.type === 'agentMessage') {
              finalText = it.text ?? ''
              if (finalText) steps.push({ kind: 'text', text: finalText })
            } else if (it.type === 'commandExecution') {
              steps.push({ kind: 'tool_end', id: it.id, ok: it.exitCode === 0, detail: `exit ${it.exitCode}` })
            } else if (it.type === 'fileChange') {
              for (const c of it.changes ?? []) steps.push({ kind: 'file_change', path: c.path, change: JSON.stringify(c.kind) })
              steps.push({ kind: 'tool_end', id: it.id, ok: it.status === 'completed' })
            } else if (it.type === 'mcpToolCall' || it.type === 'webSearch') {
              steps.push({ kind: 'tool_end', id: it.id, ok: it.status !== 'failed' })
            }
            break
          }
          case 'thread/tokenUsage/updated': {
            const t = p.tokenUsage?.total ?? {}
            steps.push({ kind: 'usage', inputTokens: t.inputTokens, outputTokens: t.outputTokens, reasoningTokens: t.reasoningOutputTokens })
            break
          }
          case 'error': {
            if (!p.willRetry) errors.push(String(p.error?.message ?? JSON.stringify(p.error)))
            break
          }
          case 'turn/completed': {
            const turn = p.turn ?? {}
            resolveTurn(turn.status, turn.error?.message)
            break
          }
        }
      }

      const exited = new Promise<number | null>((r) => child.once('close', (code) => r(code)))
      let spawnErrorCode: string | undefined
      child.once('error', (err: NodeJS.ErrnoException) => {
        spawnErrorCode = err.code
        resolveTurn('spawn_failed', err.message)
      })
      exited.then((code) => resolveTurn('exited', `app-server exited with code ${code}`))

      const drive = async (): Promise<{ status: string; error?: string }> => {
        await rpc.request('initialize', { clientInfo: { name: 'oma-spike', title: 'OMA spike', version: '0.0.0' }, capabilities: null })
        rpc.notify('initialized')
        const thread = await rpc.request<Json>('thread/start', {
          cwd: req.cwd,
          approvalPolicy: 'never',
          sandbox: opts.sandbox ?? 'danger-full-access',
          ephemeral: true,
          ...(req.model ? { model: req.model } : {}),
        })
        threadId = thread.thread?.id
        steps.push({ kind: 'session', sessionId: String(threadId), model: thread.model })
        steps.push({ kind: 'config', key: 'approvalPolicy', value: JSON.stringify(thread.approvalPolicy) })
        const turn = await rpc.request<Json>('turn/start', {
          threadId,
          input: [{ type: 'text', text: req.prompt, text_elements: [] }],
          ...(req.effort ? { effort: req.effort } : {}),
        })
        turnId = turn.turn?.id
        snapshotTree()
        return turnDone
      }

      const done = (async (): Promise<RunOutcome> => {
        let result: { status: string; error?: string }
        try {
          result = await drive()
        } catch (err) {
          result = { status: 'rpc_error', error: (err as Error).message }
        }
        watchdog.clear()
        snapshotTree()
        child.stdin?.end()
        const graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))])
        if (!graceful) await stopTree(child)
        const code = await exited
        steps.close()
        const base = {
          durationMs: Date.now() - started,
          permissionRequests,
          permissionDenials: 0,
          exitCode: code,
          treePids: [...treePids],
          ...(await finishTree(child.pid, treePids)),
        }
        if (result.status === 'completed' && !cancelled && !timedOut) {
          return { ok: true, output: finalText, stopReason: 'completed', ...base }
        }
        const raw = [result.error, ...errors, stderr].filter(Boolean).join('\n').trim()
        return {
          ok: false,
          output: finalText,
          stopReason: cancelled ? 'cancelled' : timedOut ? 'idle_timeout' : result.status,
          error: { raw, classification: classifyFailure({ text: raw, exitCode: code, spawnErrorCode, cancelled, timedOut }) },
          ...base,
        }
      })()

      return {
        steps,
        done,
        async stop() {
          cancelled = true
          snapshotTree()
          if (threadId && turnId) {
            try {
              await Promise.race([
                rpc.request('turn/interrupt', { threadId, turnId }),
                new Promise((r) => setTimeout(r, 3000)),
              ])
            } catch {
              // fall through to killing the tree
            }
          }
          await Promise.race([turnDone, new Promise((r) => setTimeout(r, 3000))])
          resolveTurn('interrupted')
        },
      }
    },
  }
}

export const codexDriver = makeCodexDriver()
