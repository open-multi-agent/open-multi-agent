import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import type { ToolUseContext } from '../src/types.js'

// Fake `rg`: `--version` succeeds, a search prints two matching lines per
// file for five files, as `--max-count` (a per-file cap) really does.
const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('child_process', () => ({ spawn: spawnMock }))

function fakeRg(args: string[]): EventEmitter {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  setImmediate(() => {
    const target = args[args.length - 1]!
    if (target.endsWith('.txt')) {
      // Like real rg, a single file target prints no file name unless
      // --with-filename is passed.
      const prefix = args.includes('--with-filename') ? `${target}:` : ''
      child.stdout.emit('data', Buffer.from(`${prefix}1:hit\n`))
    } else if (!args.includes('--version')) {
      const lines: string[] = []
      for (let f = 1; f <= 5; f++) {
        for (let n = 1; n <= 2; n++) lines.push(`f${f}.txt:${n}:hit`)
      }
      child.stdout.emit('data', Buffer.from(lines.join('\n') + '\n'))
    }
    child.emit('close', 0)
  })
  return child
}

// Fake `rg` that prints the given output and exits with 2, as real rg does
// when it cannot read a path or the pattern is invalid.
function fakeFailingRg(args: string[], stdout: string, stderr: string): EventEmitter {
  if (args.includes('--version')) return fakeRg(args)
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from(stdout))
    child.stderr.emit('data', Buffer.from(stderr))
    child.emit('close', 2)
  })
  return child
}

const { grepTool } = await import('../src/tool/built-in/grep.js')

let tmpDir: string
let context: ToolUseContext

beforeEach(async () => {
  spawnMock.mockImplementation((_cmd: string, args: string[]) => fakeRg(args))
  tmpDir = await mkdtemp(join(tmpdir(), 'oma-grep-rg-'))
  context = { agent: { name: 'test-agent', role: 'tester', model: 'test' }, cwd: tmpDir }
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('grep (ripgrep path)', () => {
  it('caps the total number of matching lines at maxResults', async () => {
    const result = await grepTool.execute({ pattern: 'hit', path: tmpDir, maxResults: 3 }, context)

    expect(result.isError).toBe(false)
    const matchLines = result.data.split('\n').filter((line) => line.endsWith(':hit'))
    expect(matchLines).toEqual(['f1.txt:1:hit', 'f1.txt:2:hit', 'f2.txt:1:hit'])
    expect(result.data).toContain('results capped at 3')
  })

  it('names the file when path is a single file', async () => {
    const file = join(tmpDir, 'only.txt')
    await writeFile(file, 'hit\n')
    const result = await grepTool.execute({ pattern: 'hit', path: file }, context)

    expect(result.isError).toBe(false)
    expect(result.data).toBe('only.txt:1:hit')
  })

  it('reports a search that was killed, before or after it began, and not what it had found', async () => {
    const controller = new AbortController()
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) return fakeRg(args)
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        // What Node reports for a process that died from a signal.
        kill: () => child.emit('close', null),
      })
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('f1.txt:1:hit\n'))
        controller.abort()
      })
      return child
    })
    const interrupted = { data: expect.stringContaining('interrupted before it had looked at every file'), isError: true }
    const aborting = { ...context, abortSignal: controller.signal }
    expect(await grepTool.execute({ pattern: 'hit', path: tmpDir }, aborting)).toEqual(interrupted)
    spawnMock.mockClear()
    expect(await grepTool.execute({ pattern: 'hit', path: tmpDir }, aborting)).toEqual(interrupted)
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('leaves output below the cap unchanged', async () => {
    const result = await grepTool.execute({ pattern: 'hit', path: tmpDir, maxResults: 50 }, context)

    expect(result.data.split('\n')).toHaveLength(10)
    expect(result.data).not.toContain('results capped')
  })

  it('returns the matches it found when some paths could not be read', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => fakeFailingRg(
      args,
      'src/a.ts:1:hit\n',
      'rg: ./data: Permission denied (os error 13)\nrg: ./logs: Permission denied (os error 13)\n',
    ))
    const result = await grepTool.execute({ pattern: 'hit', path: tmpDir }, context)

    expect(result.isError).toBe(false)
    expect(result.data).toBe(
      'src/a.ts:1:hit\n\n'
      + '(some paths could not be searched: rg: ./data: Permission denied (os error 13))',
    )
  })

  it('reports an error when ripgrep fails without output', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => fakeFailingRg(
      args,
      '',
      'rg: regex parse error\n',
    ))
    const result = await grepTool.execute({ pattern: 'hit', path: tmpDir }, context)

    expect(result.isError).toBe(true)
    expect(result.data).toBe('ripgrep failed (exit 2): rg: regex parse error')
  })
})
