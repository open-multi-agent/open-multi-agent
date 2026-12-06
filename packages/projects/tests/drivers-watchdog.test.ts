// The no-output watchdog in WorklineSession, with limits of a few hundred
// milliseconds instead of ten minutes.
import { describe, expect, it } from 'vitest'
import { DEFAULT_STALL_AFTER_MS } from '../src/index.js'
import { WorklineSession } from '../src/drivers/session.js'
import type { WorklineEventRecord } from '../src/index.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function session(stallAfterMs?: number) {
  const events: WorklineEventRecord[] = []
  const s = new WorklineSession({
    agent: 'codex',
    prompt: 'x',
    cwd: '/nonexistent',
    trackFiles: false,
    ...(stallAfterMs !== undefined ? { stallAfterMs } : {}),
    onEvent: (e) => events.push(e),
  })
  const labels = () => events.map((e) => (e.type === 'status' ? `status:${e.status}` : e.type))
  return { s, events, labels }
}

describe('stall watchdog', () => {
  it('defaults to ten minutes', () => {
    expect(DEFAULT_STALL_AFTER_MS).toBe(600_000)
  })

  it('reports a stall once after the limit without output, and running again when output resumes', async () => {
    const { s, events, labels } = session(150)
    s.emit({ type: 'status', status: 'connecting' })
    s.startWatchdog()
    s.activity()
    s.emit({ type: 'message', text: 'working' })
    await sleep(450)
    const stalls = events.filter((e) => e.type === 'stalled')
    expect(stalls).toHaveLength(1)
    expect((stalls[0] as { silentMs: number }).silentMs).toBeGreaterThanOrEqual(150)
    s.activity()
    s.emit({ type: 'message', text: 'back' })
    await s.finish({ ok: true, reason: 'completed', output: '' })
    expect(labels()).toEqual(['status:connecting', 'status:running', 'message', 'stalled', 'status:running', 'message', 'done'])
  })

  it('does not report a stall while output keeps arriving', async () => {
    const { s, events } = session(150)
    s.startWatchdog()
    for (let i = 0; i < 6; i++) {
      await sleep(60)
      s.activity()
    }
    await s.finish({ ok: true, reason: 'completed', output: '' })
    expect(events.some((e) => e.type === 'stalled')).toBe(false)
  })

  it('gives a reconnect one extra window, and still reports an agent that never comes back', async () => {
    const { s, events } = session(200)
    s.emit({ type: 'status', status: 'connecting' })
    s.startWatchdog()
    s.activity()
    s.emit({ type: 'error', message: 'Reconnecting... 1/5', retrying: true, category: 'signed_out', next: 'sign_in' })
    s.emit({ type: 'status', status: 'connecting', detail: 'Reconnecting... 1/5' })
    await sleep(300)
    expect(events.some((e) => e.type === 'stalled')).toBe(false)
    await sleep(500)
    expect(events.filter((e) => e.type === 'stalled')).toHaveLength(1)
    await s.finish({ ok: false, reason: 'stopped', output: '' })
  })

  it('counts silence normally once the agent is back from reconnecting', async () => {
    const { s, events } = session(200)
    s.emit({ type: 'status', status: 'connecting' })
    s.startWatchdog()
    s.activity()
    s.emit({ type: 'status', status: 'connecting', detail: 'Reconnecting... 1/5' })
    await sleep(100)
    s.activity()
    s.emit({ type: 'message', text: 'reconnected' })
    // The stall is due 200 ms after the message; the wait leaves room for a busy machine.
    await sleep(600)
    expect(events.filter((e) => e.type === 'stalled')).toHaveLength(1)
    await s.finish({ ok: true, reason: 'completed', output: '' })
  })

  it('counts a start that never produces output', async () => {
    const { s, events } = session(100)
    s.emit({ type: 'status', status: 'connecting' })
    s.startWatchdog()
    await sleep(300)
    expect(events.filter((e) => e.type === 'stalled')).toHaveLength(1)
    await s.finish({ ok: false, reason: 'stopped', output: '' })
  })

  it('is off with 0, and silent after the run finished', async () => {
    const off = session(0)
    off.s.startWatchdog()
    await sleep(100)
    await off.s.finish({ ok: true, reason: 'completed', output: '' })
    expect(off.events.some((e) => e.type === 'stalled')).toBe(false)

    const done = session(100)
    done.s.startWatchdog()
    await done.s.finish({ ok: true, reason: 'completed', output: '' })
    await sleep(250)
    expect(done.events.at(-1)?.type).toBe('done')
  })
})
