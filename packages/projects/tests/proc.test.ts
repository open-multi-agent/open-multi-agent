// Process helpers: how a command is prepared for each platform, how the
// Windows process table is read and walked, and stopping everything at once.
// The Windows logic is pure and runs on every OS; tests/drivers-process.test.ts
// exercises it for real on the Windows CI runner.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { commandInvocation, resolveCommand, startProcess, stopAllProcesses, stopProcessTree, waitForExit } from '../src/index.js'
import { noteProcessTree, parsePsRows, parseWindowsProcessRows, processTreeDescendants } from '../src/proc.js'

describe('resolveCommand', () => {
  const env = { Path: 'C:\\Windows;"C:\\Program Files\\nodejs";C:\\Users\\me\\AppData\\Roaming\\npm', PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  const onDisk = (files: string[]) => (file: string) => files.includes(file)

  it('finds an npm .cmd shim for a bare name on Windows, through PATH and PATHEXT', () => {
    expect(resolveCommand('codex', env, 'win32', onDisk(['C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd'])))
      .toBe('C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd')
  })

  it('prefers the PATHEXT order and unquotes quoted PATH entries', () => {
    expect(resolveCommand('node', env, 'win32', onDisk(['C:\\Program Files\\nodejs\\node.cmd', 'C:\\Program Files\\nodejs\\node.exe'])))
      .toBe('C:\\Program Files\\nodejs\\node.exe')
  })

  it('leaves paths, names with an extension, unknown names, and other platforms alone', () => {
    const all = () => true
    expect(resolveCommand('C:\\tools\\codex', env, 'win32', all)).toBe('C:\\tools\\codex')
    expect(resolveCommand('codex.exe', env, 'win32', all)).toBe('codex.exe')
    expect(resolveCommand('codex', env, 'win32', () => false)).toBe('codex')
    expect(resolveCommand('codex', { PATH: '/usr/bin' }, 'darwin', all)).toBe('codex')
  })
})

describe('commandInvocation', () => {
  it('runs a Windows .cmd shim through cmd.exe with every risky argument quoted and % made literal', () => {
    const invocation = commandInvocation(
      'C:\\Users\\First Last\\npm\\claude.cmd',
      ['-p', '--model', '100% %PATH% & more'],
      { ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
      'win32',
    )
    expect(invocation).toEqual({
      command: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Users\\First Last\\npm\\claude.cmd" -p --model "100"^%" "^%"PATH"^%" & more""'],
      windowsVerbatimArguments: true,
    })
  })

  it('keeps an empty argument through cmd.exe', () => {
    const invocation = commandInvocation('C:\\bin\\claude.cmd', ['--tools', '', '-p'], { ComSpec: 'cmd.exe' }, 'win32')
    expect(invocation.args.at(-1)).toBe('"C:\\bin\\claude.cmd --tools "" -p"')
  })

  it('starts an .exe and anything on POSIX directly', () => {
    expect(commandInvocation('C:\\bin\\codex.exe', ['app-server'], {}, 'win32')).toEqual({ command: 'C:\\bin\\codex.exe', args: ['app-server'] })
    expect(commandInvocation('/usr/local/bin/claude.cmd', ['-p'], {}, 'darwin')).toEqual({ command: '/usr/local/bin/claude.cmd', args: ['-p'] })
  })
})

describe('process table', () => {
  it('parses `ps` rows, turning elapsed time into a creation time', () => {
    const now = Date.parse('2026-12-06T12:00:00Z')
    expect(parsePsRows('    1     0 3-04:05:06\n  812   1   01:02:03\n 9000 812      00:07\nPID PPID ELAPSED\n', now)).toEqual([
      { pid: 1, parentPid: 0, created: now - ((3 * 24 + 4) * 3600 + 5 * 60 + 6) * 1000 },
      { pid: 812, parentPid: 1, created: now - (3600 + 2 * 60 + 3) * 1000 },
      { pid: 9000, parentPid: 812, created: now - 7000 },
    ])
  })

  it('parses `pid parentPid filetime` lines into epoch milliseconds', () => {
    // 133000000000000000 FILETIME ticks = 2022-06-18T04:26:40Z
    expect(parseWindowsProcessRows('4 0 0\r\n1200 4 133000000000000000\r\n\r\nnot a row\r\n')).toEqual([
      { pid: 4, parentPid: 0, created: 0 },
      { pid: 1200, parentPid: 4, created: Date.parse('2022-06-18T04:26:40Z') },
    ])
  })

  const start = 1_000_000
  const rows = [
    { pid: 10, parentPid: 1, created: start }, // cmd.exe, the root
    { pid: 11, parentPid: 10, created: start + 10 }, // node (the agent)
    { pid: 12, parentPid: 11, created: start + 20 }, // a child of the agent
    { pid: 13, parentPid: 12, created: start + 30 }, // its child
    { pid: 20, parentPid: 1, created: start + 5 }, // unrelated
  ]

  it('walks the whole tree below the root', () => {
    expect([...processTreeDescendants(rows, 10, start).keys()].sort()).toEqual([11, 12, 13])
  })

  it('still reaches children whose parent has exited, through the descendants noted earlier', () => {
    const noted = processTreeDescendants(rows, 10, start)
    // The root and the agent exit; the agent's child is orphaned but keeps its parent PID.
    const later = rows.filter((r) => r.pid !== 10 && r.pid !== 11)
    expect([...processTreeDescendants(later, 10, start).keys()]).toEqual([])
    expect([...processTreeDescendants(later, 10, start, noted).keys()].sort()).toEqual([12, 13])
  })

  it('tolerates the second-level rounding of creation times from `ps`', () => {
    const noted = new Map([[12, start + 20]])
    expect([...processTreeDescendants([{ pid: 12, parentPid: 1, created: start + 900 }], 10, start, noted).keys()]).toEqual([12])
  })

  it('skips a process whose PID was reused: created before the root, or with another creation time', () => {
    const reused = [
      { pid: 10, parentPid: 1, created: start },
      { pid: 11, parentPid: 10, created: start - 60_000 },
    ]
    expect(processTreeDescendants(reused, 10, start).size).toBe(0)
    const noted = new Map([[12, start + 20]])
    expect(processTreeDescendants([{ pid: 12, parentPid: 99, created: start + 90_000 }], 10, start, noted).size).toBe(0)
  })

  it('does not walk below a root PID that now belongs to a newer process', () => {
    const reusedRoot = [
      { pid: 10, parentPid: 1, created: start + 60_000 },
      { pid: 11, parentPid: 10, created: start + 60_010 },
    ]
    expect(processTreeDescendants(reusedRoot, 10, start).size).toBe(0)
  })
})

describe('stopAllProcesses', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'oma-proc-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('stops every running process started with startProcess', async () => {
    const script = join(dir, 'idle.mjs')
    await writeFile(script, 'setInterval(() => {}, 1000)\n')
    const children = [1, 2].map(() => startProcess(process.execPath, [script], { cwd: dir, env: process.env }))
    expect(children.every((c) => c.pid !== undefined && c.exitCode === null)).toBe(true)
    await stopAllProcesses({ graceMs: 500 })
    const exits = await Promise.all(children.map((c) => waitForExit(c)))
    expect(exits.every((e) => e.code !== null || e.signal !== null)).toBe(true)
  })
})

describe('stopProcessTree', () => {
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it('stops the process and its last seen descendants when the process table cannot be read', async () => {
    // WMI, behind the process table on Windows, can stall; the same happens here when neither `ps` nor PowerShell is found.
    const script = `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true, windowsHide: true }); console.log(c.pid); setTimeout(() => {}, 60000)`
    const child = startProcess(process.execPath, ['-e', script], { cwd: tmpdir(), env: process.env })
    const grandchild = await new Promise<number>((resolve) => child.stdout.once('data', (chunk: Buffer) => resolve(Number(chunk.toString()))))
    expect(isAlive(grandchild)).toBe(true)
    await noteProcessTree(child)
    const searchPath = process.env.PATH
    process.env.PATH = ''
    try {
      await stopProcessTree(child, { graceMs: 500 })
    } finally {
      process.env.PATH = searchPath
    }
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    expect(isAlive(grandchild)).toBe(false)
  }, 30_000)
})
