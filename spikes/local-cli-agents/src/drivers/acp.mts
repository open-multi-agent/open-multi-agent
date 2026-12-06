/**
 * DeepSeek Harness over ACP: `dsh --profile acp` is the harness's own
 * automation entry (stdio JSON-RPC, ACP v1). The client answers
 * session/request_permission automatically and sets `reasoning_effort` per
 * session through session/set_config_option.
 */
import { Readable, Writable } from 'node:stream'
import { classifyFailure } from '../classify.mts'
import { cleanAgentEnv } from '../env.mts'
import { finishTree, listTree, resolveBin, startAgentProcess, stopTree, type ResolvedBin } from '../proc.mts'
import {
  StepQueue,
  idleWatchdog,
  type AgentDriver,
  type AgentId,
  type AgentRun,
  type RunOutcome,
  type RunRequest,
} from './types.mts'

type Json = Record<string, any>

export interface AcpAgentSpec {
  id: AgentId
  label: string
  bin: string
  args: string[]
  /** Env var that relocates the agent's home (simulates a fresh, signed-out install). */
  homeVar?: string
  /** Optional explicit binary (for testing another installed version). */
  binPath?: string
}

function summarize(raw: unknown): string | undefined {
  if (raw == null) return undefined
  if (typeof raw === 'string') return raw.slice(0, 200)
  const r = raw as Json
  const s = r.command ?? r.cmd ?? r.path ?? r.file_path ?? r.url ?? r.query ?? r.pattern
  return (typeof s === 'string' ? s : JSON.stringify(raw)).slice(0, 200)
}

export function makeAcpDriver(spec: AcpAgentSpec): AgentDriver {
  return {
    id: spec.id,
    label: spec.label,
    bin: spec.bin,
    run(req: RunRequest): AgentRun {
      const started = Date.now()
      const steps = new StepQueue()
      const bin: ResolvedBin | null = spec.binPath
        ? { path: spec.binPath, source: 'env-override', viaCmd: /\.(cmd|bat)$/i.test(spec.binPath) }
        : resolveBin(spec.bin)
      const extra: Record<string, string> = { ...(req.env ?? {}) }
      if (req.isolatedHome && spec.homeVar) extra[spec.homeVar] = req.isolatedHome
      const { env } = cleanAgentEnv(process.env, extra)
      if (!bin) {
        steps.close()
        return {
          steps,
          stop: async () => {},
          done: Promise.resolve({
            ok: false, output: '', stopReason: 'spawn_failed', durationMs: 0, permissionRequests: 0, permissionDenials: 0,
            error: { raw: `${spec.bin} not found`, classification: classifyFailure({ spawnErrorCode: 'ENOENT' }) },
          }),
        }
      }

      const child = startAgentProcess(bin, spec.args, { cwd: req.cwd, env })
      let cancelled = false
      let timedOut = false
      let stderr = ''
      let permissionRequests = 0
      let sessionId: string | undefined
      let ctx: any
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
      let spawnErrorCode: string | undefined
      child.once('error', (err: NodeJS.ErrnoException) => {
        spawnErrorCode = err.code
      })
      const exited = new Promise<number | null>((r) => child.once('close', (code) => r(code)))

      const drive = async (): Promise<{ ok: boolean; output: string; stopReason: string; error?: string }> => {
        const sdk = await import('@agentclientprotocol/sdk')
        const app = sdk.client({ name: 'oma-spike' }).onRequest('session/request_permission', ({ params }: any) => {
          permissionRequests++
          const options: Json[] = params.options ?? []
          const allow =
            options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once')
          steps.push({ kind: 'permission_request', title: String(params.toolCall?.title ?? ''), answer: allow ? 'allow' : 'reject' })
          watchdog.touch()
          return allow
            ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
            : { outcome: { outcome: 'cancelled' } }
        })
        const stream = sdk.ndJsonStream(
          Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
        )
        const conn = app.connect(stream)
        exited.then(() => {
          try {
            conn.close()
          } catch {
            // already closed
          }
        })
        ctx = conn.agent
        const init: Json = await Promise.race([
          ctx.request('initialize', { protocolVersion: sdk.PROTOCOL_VERSION, clientCapabilities: {} }),
          exited.then((c) => Promise.reject(new Error(`${spec.bin} exited with code ${c} before initialize`))),
        ])
        watchdog.touch()
        const session = await ctx.buildSession(req.cwd).start()
        sessionId = session.sessionId
        const nsr: Json = session.newSessionResponse
        const configOptions: Json[] = nsr.configOptions ?? []
        const model = configOptions.find((o) => o.id === 'model')?.currentValue
        steps.push({ kind: 'session', sessionId: String(sessionId), model: model ? String(model) : undefined })
        steps.push({ kind: 'config', key: 'agentInfo', value: JSON.stringify(init.agentInfo ?? null) })
        const effortOpt = configOptions.find((o) => o.id === 'reasoning_effort' || o.category === 'thought_level')
        if (effortOpt) {
          steps.push({ kind: 'config', key: `${effortOpt.id}.default`, value: String(effortOpt.currentValue) })
          const values = (effortOpt.options ?? []).flatMap((o: Json) => (Array.isArray(o.options) ? o.options : [o])).map((o: Json) => o.value)
          steps.push({ kind: 'config', key: `${effortOpt.id}.options`, value: JSON.stringify(values) })
        }
        if (req.model) {
          // ACP agents validate config values; an unknown model must fail here, not silently fall back.
          const resp: Json = await ctx.request('session/set_config_option', { sessionId, configId: 'model', value: req.model })
          const after = (resp.configOptions ?? []).find((o: Json) => o.id === 'model')
          steps.push({ kind: 'config', key: 'model', value: String(after?.currentValue) })
        }
        if (req.effort) {
          if (!effortOpt) throw new Error(`${spec.label} advertises no reasoning-effort option for this model`)
          const resp: Json = await ctx.request('session/set_config_option', {
            sessionId,
            configId: effortOpt.id,
            value: req.effort,
          })
          const after = (resp.configOptions ?? []).find((o: Json) => o.id === effortOpt.id)
          steps.push({ kind: 'config', key: effortOpt.id, value: String(after?.currentValue) })
        }
        snapshotTree()

        const promptPromise = session.prompt(req.prompt)
        promptPromise.catch(() => {})
        // Assistant text between tool calls; the last non-empty one is the final answer.
        const segments: string[] = ['']
        let pending = ''
        let inThought = false
        const flush = () => {
          if (pending) steps.push({ kind: 'text', text: pending })
          pending = ''
        }
        let stopReason = 'end_turn'
        while (true) {
          const msg = await session.nextUpdate()
          watchdog.touch()
          if (msg.kind === 'stop') {
            stopReason = msg.stopReason
            break
          }
          const u: Json = msg.update
          switch (u.sessionUpdate) {
            case 'agent_message_chunk':
              if (u.content?.type === 'text') {
                segments[segments.length - 1] += u.content.text
                pending += u.content.text
              }
              inThought = false
              break
            case 'agent_thought_chunk':
              if (!inThought) steps.push({ kind: 'thinking' })
              inThought = true
              break
            case 'tool_call':
              flush()
              inThought = false
              segments.push('')
              steps.push({
                kind: 'tool_start',
                id: u.toolCallId,
                name: String(u.kind && u.kind !== 'other' ? u.kind : (u.title ?? 'tool')).slice(0, 60),
                detail: summarize(u.rawInput) ?? u.title,
              })
              if (['edit', 'delete', 'move'].includes(u.kind)) {
                for (const loc of u.locations ?? []) steps.push({ kind: 'file_change', path: loc.path, change: u.kind })
              }
              snapshotTree()
              break
            case 'tool_call_update':
              if (u.status === 'completed' || u.status === 'failed') {
                steps.push({ kind: 'tool_end', id: u.toolCallId, ok: u.status === 'completed', detail: summarize(u.rawOutput) })
              }
              break
            case 'usage_update':
              steps.push({ kind: 'usage', contextTokens: u.used })
              break
            case 'config_option_update':
              break
          }
        }
        flush()
        await promptPromise
        const output = [...segments].reverse().find((s) => s.trim()) ?? ''
        if (stopReason === 'refusal') return { ok: false, output, stopReason, error: 'agent refused the task' }
        if (stopReason === 'cancelled') return { ok: false, output, stopReason }
        return { ok: true, output, stopReason }
      }

      const done = (async (): Promise<RunOutcome> => {
        let r: { ok: boolean; output: string; stopReason: string; error?: string }
        try {
          r = await drive()
        } catch (err) {
          const e = err as Json
          r = { ok: false, output: '', stopReason: 'rpc_error', error: String(e?.message ?? e) + (e?.data ? ` ${JSON.stringify(e.data)}` : '') }
        }
        watchdog.clear()
        snapshotTree()
        child.stdin?.end()
        const graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), 3000))])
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
        if (r.ok && !cancelled && !timedOut) return { ok: true, output: r.output, stopReason: r.stopReason, ...base }
        const raw = [r.error, stderr].filter(Boolean).join('\n').trim()
        return {
          ok: false,
          output: r.output,
          stopReason: cancelled ? 'cancelled' : timedOut ? 'idle_timeout' : r.stopReason,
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
          if (ctx && sessionId) {
            try {
              await ctx.notify('session/cancel', { sessionId })
            } catch {
              // fall through
            }
          }
          const settled = await Promise.race([done.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))])
          if (!settled) await stopTree(child)
        },
      }
    },
  }
}

export const dshDriver = makeAcpDriver({
  id: 'dsh',
  label: 'DeepSeek Harness',
  bin: 'dsh',
  args: ['--profile', 'acp'],
  homeVar: 'DSH_HOME',
  binPath: process.env.DSH_BIN,
})
