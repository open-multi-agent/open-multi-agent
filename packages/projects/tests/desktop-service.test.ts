import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ServiceStartError, startService, type RunningService } from '../desktop/src/service.js'

// The desktop app starts the real service CLI as a child over IPC. These
// tests run src/cli.ts the same way, through tsx's loader, with core resolved
// to its sources so the tests need no build first.
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const tsxLoader = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve('tsx/cli')), 'loader.mjs')).href
const coreSource = new URL('./fixtures/desktop/core-source.mjs', import.meta.url).href
const execArgv = ['--import', tsxLoader, '--import', coreSource]

let base: string
let running: RunningService | undefined

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'oma-desktop-service-'))
})

afterEach(async () => {
  await running?.stop(2_000)
  running = undefined
  await rm(base, { recursive: true, force: true })
})

const env = () => ({ ...process.env, OMA_PROJECTS_CONFIG_DIR: join(base, 'config') })
const args = () => ['--dir', join(base, 'projects')]

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return check()
}

describe('desktop service lifecycle', () => {
  it('starts the service on a port the system picks and stops it through its own stop path', async () => {
    let output = ''
    running = await startService({ execPath: process.execPath, execArgv, cliPath, port: 0, env: env(), args: args(), onOutput: (c) => (output += c) })
    expect(running.url).toBe(`http://127.0.0.1:${running.port}`)
    expect(running.port).toBeGreaterThan(0)
    expect(output).toContain(`OMA Projects is running at ${running.url}`)

    const created = await fetch(`${running.url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'From the desktop' }),
    })
    expect(created.status).toBe(201)

    const { pid, url } = running
    const stoppedCleanly = await running.stop()
    running = undefined
    expect(stoppedCleanly).toBe(true)
    expect(isAlive(pid)).toBe(false)
    await expect(fetch(`${url}/api/health`)).rejects.toThrow()
  }, 30_000)

  it('settles exited with exit code 0 after a stop', async () => {
    running = await startService({ execPath: process.execPath, execArgv, cliPath, port: 0, env: env(), args: args() })
    const { exited } = running
    await running.stop()
    running = undefined
    await expect(exited).resolves.toBe(0)
  }, 30_000)

  it('reports a port that is taken as EADDRINUSE, so the caller can fall back to another', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const port = (blocker.address() as AddressInfo).port
    try {
      const attempt = startService({ execPath: process.execPath, execArgv, cliPath, port, env: env(), args: args() })
      await expect(attempt).rejects.toBeInstanceOf(ServiceStartError)
      await expect(attempt).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      blocker.close()
    }
  }, 30_000)

  it('stops by itself when the app that started it dies without stopping it', async () => {
    // A stand-in for the desktop app: it starts the service, prints its pid,
    // and is then killed outright.
    const parentScript = join(base, 'parent.mjs')
    await writeFile(
      parentScript,
      `import { fork } from 'node:child_process'
const child = fork(${JSON.stringify(cliPath)}, ['--port', '0', ...${JSON.stringify(args())}], { execArgv: ${JSON.stringify(execArgv)}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
child.on('message', (m) => { if (m.type === 'ready') process.stdout.write(child.pid + '\\n') })
`,
    )
    const parent = spawn(process.execPath, [parentScript], { env: env(), stdio: ['ignore', 'pipe', 'inherit'] })
    const servicePid = await new Promise<number>((resolve, reject) => {
      let text = ''
      parent.stdout.setEncoding('utf8')
      parent.stdout.on('data', (chunk: string) => {
        text += chunk
        if (text.includes('\n')) resolve(Number(text.trim()))
      })
      parent.once('exit', () => reject(new Error('parent exited before the service started')))
    })
    expect(isAlive(servicePid)).toBe(true)
    parent.kill('SIGKILL')
    expect(await waitUntil(() => !isAlive(servicePid), 10_000)).toBe(true)
  }, 30_000)
})
