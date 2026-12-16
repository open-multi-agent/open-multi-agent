/**
 * The control channel: how the service stops a workline's DSH sessions and
 * asks whether they still have work.
 *
 * Why a socket of its own: the SDK's stdio JSON-RPC server answers a fixed
 * set of methods (`initialize`, `session/prompt`, `session/wait`, ...) and
 * rejects any other method; it gives plugins no way to add one, and none of
 * its methods stops a session. So this module listens on a local socket (a
 * named pipe on Windows) whose address and token the service puts in this
 * runtime's patch. The address is a path in the user's temp folder, so only
 * this computer can connect, and every request must carry the token, which
 * the service draws fresh for each runtime and never stores anywhere else.
 *
 * Requests are one JSON object per line, `{ token, id, op, ...params }`, and
 * each gets one line back, `{ id, ok, error?, ...result }`:
 *
 * - `ping`: answers `ok`. The service sends it once the runtime has started,
 *   so a channel that failed to listen fails the start, not a later stop.
 * - `activity` `{ sessionId }`: the work DSH still counts for the session,
 *   from its `workspace/session-activity` waterfall, as `{ activity: [{ kind,
 *   count }] }`. Kinds include `turn`, `subagent`, and `job` (a background
 *   shell command). `session/wait` does not wait for jobs, so the service
 *   asks here before it calls a workline finished.
 * - `end` `{ sessionId, sessions? }`: end a workline. The root session is
 *   archived with `stopActivity`, DSH's own way to close a session: it stops
 *   the running turn, the session's running subagents, and its background
 *   jobs, and blocks any later turn in the session or beneath it, such as a
 *   wake from a job that finishes later. Each id in `sessions` (the
 *   workline's subagents) is then asked to stop through
 *   `workspace/session-stop`, which ends that session's own jobs. Without
 *   DSH's workspace registry, `end` falls back to cancelling the root turn
 *   and interrupting the subagents.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createServer } from 'node:net'

/** A connection that sends more than this without a line break is closed; real requests are a few hundred bytes. */
const MAX_LINE_LENGTH = 1024 * 1024

/** @param {string} value */
const digest = (value) => createHash('sha256').update(value).digest()

/**
 * @param {any} ctx DSH's plugin context.
 * @param {{ address: string, token: string } | undefined} config
 */
export function applyControl(ctx, config) {
  const address = config?.address
  const token = config?.token
  if (typeof address !== 'string' || typeof token !== 'string' || token.length < 32) {
    throw new Error('oma-projects: control.address and a control.token of at least 32 characters are required')
  }
  // Digests have a fixed length, so the comparison takes the same time whatever the caller sent.
  const tokenDigest = digest(token)
  /** @param {unknown} candidate */
  const isToken = (candidate) => typeof candidate === 'string' && timingSafeEqual(digest(candidate), tokenDigest)
  const unlink = () => {
    if (process.platform === 'win32') return
    try {
      rmSync(address, { force: true })
    } catch {
      // Gone already.
    }
  }

  /** @param {string} line */
  async function handle(line) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      return { ok: false, error: 'not JSON' }
    }
    const id = request?.id
    if (!request || !isToken(request.token)) return { id, ok: false, error: 'unauthorized' }
    try {
      switch (request.op) {
        case 'ping':
          return { id, ok: true }
        case 'activity':
          return { id, ok: true, activity: await activityOf(ctx, requireSession(request.sessionId)) }
        case 'end':
          await end(ctx, requireSession(request.sessionId), Array.isArray(request.sessions) ? request.sessions.filter((s) => typeof s === 'string') : [])
          return { id, ok: true }
        default:
          return { id, ok: false, error: `unknown op ${JSON.stringify(request.op)}` }
      }
    } catch (error) {
      return { id, ok: false, error: String(error?.message ?? error) }
    }
  }

  unlink()
  const server = createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        void handle(line).then((reply) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`)
        })
      }
      if (buffer.length > MAX_LINE_LENGTH) {
        buffer = ''
        socket.destroy()
      }
    })
  })
  // A channel that cannot listen is reported here and found by the service's `ping`.
  server.on('error', (error) => ctx.logger?.warn?.(`oma-projects: the control channel failed: ${error.message}`))
  server.listen(address)
  ctx.effect(() => () => {
    server.close()
    unlink()
  })
}

function requireSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionId is required')
  return sessionId
}

async function activityOf(ctx, sessionId) {
  const families = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  return (Array.isArray(families) ? families : []).map((family) => ({
    kind: String(family?.kind ?? 'unknown'),
    count: Array.isArray(family?.items) ? family.items.length : 1,
  }))
}

/** Run one stop step; a subagent that already ended is not a reason to fail the rest. */
async function quietly(ctx, what, step) {
  try {
    await step()
  } catch (error) {
    ctx.logger?.warn?.(`oma-projects: ${what} failed: ${String(error?.message ?? error)}`)
  }
}

async function end(ctx, sessionId, sessions) {
  const registry = ctx.get('workspaceRegistry')
  if (registry && typeof registry.archiveSession === 'function') {
    await registry.archiveSession(sessionId, { stopActivity: true })
    for (const child of sessions) await quietly(ctx, `stopping ${child}`, () => ctx.parallel('workspace/session-stop', { sessionId: child }))
    return
  }
  const agent = ctx.agents.get(sessionId)
  if (!agent) throw new Error('unknown session')
  if (agent.status === 'running') await agent.cancel({ kind: 'user' })
  for (const child of sessions) await quietly(ctx, `interrupting ${child}`, () => ctx.subagents.interrupt(child, { kind: 'user' }))
}
