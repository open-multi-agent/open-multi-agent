/**
 * The service's side of the plugin's control channel (`dsh-plugin/control.js`):
 * one connection per request, one JSON line each way.
 */
import { connect } from 'node:net'
import type { DshControlEndpoint } from './home.js'

/** One kind of work DSH still counts for a session, such as `turn`, `subagent`, or `job`. */
export interface DshActivity {
  readonly kind: string
  readonly count: number
}

/** The control channel refused a request or did not answer in time. */
export class DshControlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DshControlError'
  }
}

function request(endpoint: DshControlEndpoint, op: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint.address)
    let buffer = ''
    let settled = false
    const settle = (error: Error | undefined, reply?: Record<string, unknown>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(reply ?? {})
    }
    const timer = setTimeout(() => settle(new DshControlError(`The DSH runtime did not answer "${op}" within ${timeoutMs} ms.`)), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('error', (error) => settle(new DshControlError(`Cannot reach the DSH runtime: ${error.message}`)))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      let reply: Record<string, unknown>
      try {
        reply = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>
      } catch {
        settle(new DshControlError('The DSH runtime answered with something that is not JSON.'))
        return
      }
      if (reply.ok === true) settle(undefined, reply)
      else settle(new DshControlError(`The DSH runtime refused "${op}": ${String(reply.error ?? 'no reason given')}`))
    })
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ ...params, token: endpoint.token, id: 1, op })}\n`)
    })
  })
}

/** Check that the plugin is listening. */
export async function pingControl(endpoint: DshControlEndpoint, timeoutMs = 5_000): Promise<void> {
  await request(endpoint, 'ping', {}, timeoutMs)
}

/** The work DSH still counts for a session; empty when it has none. */
export async function sessionActivity(endpoint: DshControlEndpoint, sessionId: string, timeoutMs = 5_000): Promise<DshActivity[]> {
  const reply = await request(endpoint, 'activity', { sessionId }, timeoutMs)
  return Array.isArray(reply.activity) ? (reply.activity as DshActivity[]) : []
}

/**
 * End a workline's sessions: archive the root with everything it runs
 * (turn, subagents, background jobs) stopped and later wakes blocked, and
 * stop the background jobs of each subagent session in `sessions`. The
 * root's `turn/end` and `session.status` events follow when a turn was
 * running.
 */
export async function endSessions(endpoint: DshControlEndpoint, sessionId: string, sessions: readonly string[] = [], timeoutMs = 5_000): Promise<void> {
  await request(endpoint, 'end', { sessionId, sessions }, timeoutMs)
}
