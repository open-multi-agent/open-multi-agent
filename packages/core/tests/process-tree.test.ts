import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { taskkill } = vi.hoisted(() => ({
  taskkill: vi.fn<(command: string, args: string[]) => unknown>(),
}))

// Only taskkill is faked; the caller tests below run real child processes.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (command: string, args: string[], options: object) =>
      command === 'taskkill' ? taskkill(command, args) : actual.spawn(command, args, options),
  }
})

import { createProcessBackend } from '../src/agent/process-backend.js'
import { LocalShellExecutor } from '../src/tool/shell/local.js'
import { killProcessTree, killProcessTreeAndWait } from '../src/utils/process-tree.js'

const TASKKILL_TIMEOUT_MS = 2_000

class FakeProcess extends EventEmitter {
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdout = { destroy: vi.fn() }
  readonly stderr = { destroy: vi.fn() }
  readonly unref = vi.fn()
  readonly kill = vi.fn((signal: NodeJS.Signals) => {
    if (this.exitCode !== null || this.signalCode !== null) return false
    this.signalCode = signal
    queueMicrotask(() => this.emit('exit', null, signal))
    return true
  })

  constructor(readonly pid: number) {
    super()
  }

  finish(code: number): void {
    this.exitCode = code
    this.emit('exit', code, null)
  }
}

const asChild = (fake: FakeProcess) => fake as unknown as ChildProcess
const exitOf = (fake: FakeProcess) => new Promise(resolve => fake.once('exit', resolve))

let killer: FakeProcess
const realPlatform = process.platform

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' })
  killer = new FakeProcess(200)
  taskkill.mockReset().mockImplementation(() => killer)
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform })
  vi.useRealTimers()
})

describe('killProcessTree on Windows', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('leaves the kill to taskkill when it succeeds', async () => {
    const child = new FakeProcess(100)
    killProcessTree(asChild(child))
    killer.finish(0)
    await vi.advanceTimersByTimeAsync(TASKKILL_TIMEOUT_MS * 2)

    expect(taskkill.mock.calls).toEqual([['taskkill', ['/pid', '100', '/T', '/F']]])
    expect(child.kill).not.toHaveBeenCalled()
    expect(child.stdout.destroy).not.toHaveBeenCalled()
    expect(killer.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['exits non-zero', () => killer.finish(1)],
    ['cannot be started', () => killer.emit('error', new Error('ENOENT'))],
  ])('kills the direct child at once when taskkill %s', (_label, fail) => {
    const child = new FakeProcess(100)
    killProcessTree(asChild(child))
    fail()

    expect(child.signalCode).toBe('SIGKILL')
    expect(killer.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('kills the direct child and the hung taskkill at the deadline', async () => {
    const child = new FakeProcess(100)
    killProcessTree(asChild(child))

    await vi.advanceTimersByTimeAsync(TASKKILL_TIMEOUT_MS - 1)
    expect(child.kill).not.toHaveBeenCalled()
    expect(killer.kill).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(child.signalCode).toBe('SIGKILL')
    expect(child.stdout.destroy).toHaveBeenCalledOnce()
    expect(child.stderr.destroy).toHaveBeenCalledOnce()
    expect(killer.signalCode).toBe('SIGKILL')
    expect(killer.unref).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('killProcessTreeAndWait returns only after the fallback ended the child', async () => {
    const child = new FakeProcess(100)
    let returned = false
    const waiting = killProcessTreeAndWait(asChild(child), exitOf(child))
      .then(() => { returned = true })

    await vi.advanceTimersByTimeAsync(TASKKILL_TIMEOUT_MS - 1)
    expect(returned).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await waiting

    expect(child.signalCode).toBe('SIGKILL')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('killProcessTreeAndWait still returns when the child never exits', async () => {
    const child = new FakeProcess(100)
    child.kill.mockReturnValue(false)
    let returned = false
    void killProcessTreeAndWait(asChild(child), exitOf(child)).then(() => { returned = true })

    await vi.advanceTimersByTimeAsync(TASKKILL_TIMEOUT_MS + 999)
    expect(returned).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(returned).toBe(true)
  })
})

describe('callers when taskkill hangs', () => {
  it('process backend abort settles even if a descendant keeps the pipes open', async () => {
    const backend = createProcessBackend({
      command: process.execPath,
      args: ['-e', `
        const { spawn } = require('node:child_process')
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
          stdio: 'inherit',
        })
        process.stdout.write(process.pid + ' ' + child.pid + '\\n')
        setTimeout(() => {}, 30_000)
      `],
      input: 'none',
    })
    const controller = new AbortController()
    let pids: number[] = []
    let aborted: boolean | undefined
    try {
      for await (const event of backend.stream([], { abortSignal: controller.signal })) {
        if (event.type === 'text') {
          pids = String(event.data).trim().split(' ').map(Number)
          controller.abort()
        }
        if (event.type === 'done') aborted = (event.data as { aborted?: boolean }).aborted
      }
      expect(aborted).toBe(true)
      expect(() => process.kill(pids[0]!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally {
      // The documented limit: descendants outlive the fallback.
      if (pids[1]) process.kill(pids[1], 'SIGKILL')
    }
  }, 10_000)

  it('local shell timeout settles with exit code 124', async () => {
    const result = await new LocalShellExecutor().exec('echo started; exec sleep 30', {
      cwd: process.cwd(),
      timeoutMs: 500,
    })

    expect(result.exitCode).toBe(124)
    expect(result.stdout).toBe('started\n')
    expect(killer.signalCode).toBe('SIGKILL')
  }, 10_000)
})
