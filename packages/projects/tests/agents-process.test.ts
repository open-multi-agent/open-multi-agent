// Detection and connection tests against real child processes: a fake agent
// script behind a launcher, a `.cmd` shim on Windows and a shebang script
// elsewhere, so the Windows CI run exercises the cmd.exe path for real.
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { detectAgent, testAgentConnection, type AgentExecutable, type AgentId } from '../src/index.js'

const IS_WIN = process.platform === 'win32'
const FIXTURE = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url))

let base: string
let launchers: Record<AgentId, string>
let broken: string
let logFile: string

/** A launcher named like the agent, in a folder whose name has a space. */
async function makeLauncher(dir: string, name: string, script: string): Promise<string> {
  if (IS_WIN) {
    const file = path.join(dir, `${name}.cmd`)
    await writeFile(file, `@"${process.execPath}" "${script}" %*\r\n`)
    return file
  }
  const file = path.join(dir, name)
  await writeFile(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  await chmod(file, 0o755)
  return file
}

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'oma agents '))
  const script = path.join(base, 'fake-agent.mjs')
  await copyFile(FIXTURE, script)
  launchers = {
    claude: await makeLauncher(base, 'claude', script),
    codex: await makeLauncher(base, 'codex', script),
    dsh: await makeLauncher(base, 'dsh', script),
  }
  if (IS_WIN) {
    // An npm shim whose package was uninstalled: node starts, the script is gone.
    broken = await makeLauncher(base, 'broken', path.join(base, 'missing.mjs'))
  } else {
    broken = path.join(base, 'broken')
    await writeFile(broken, '#!/nonexistent/interpreter\n')
    await chmod(broken, 0o755)
  }
  logFile = path.join(base, 'calls.log')
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

/** Environment with the agent pinned by its override variable and no real keys. */
function envFor(id: AgentId, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'DEEPSEEK_API_KEY']) delete env[key]
  Object.assign(env, { FAKE_LOG: logFile }, extra)
  env[{ claude: 'CLAUDE_BIN', codex: 'CODEX_BIN', dsh: 'DSH_BIN' }[id]] = launchers[id]
  return env
}

const exe = (id: AgentId): AgentExecutable => ({ path: launchers[id], source: 'env', viaCmd: IS_WIN })

// Each case starts several Node processes; CI machines, Windows above all, are slow at that.
const SLOW = { timeout: 60_000 }

describe('detectAgent', SLOW, () => {
  it('reports version and a signed-out Claude Code with its login command data', async () => {
    const detection = await detectAgent('claude', { env: envFor('claude') })
    expect(detection).toMatchObject({
      id: 'claude',
      executable: { path: launchers.claude, source: 'env', viaCmd: IS_WIN },
      runnable: true,
      version: '1.2.3-rc.4',
      login: { state: 'signed_out', method: null },
    })
    expect(detection.detail).toContain('"loggedIn": false')
  })

  it('reports signed in through the CLI or through an API key in the environment', async () => {
    expect((await detectAgent('codex', { env: envFor('codex', { FAKE_LOGGED_IN: '1' }) })).login).toEqual({ state: 'signed_in', method: 'cli' })
    expect((await detectAgent('codex', { env: envFor('codex') })).login).toEqual({ state: 'signed_out', method: null })
    // The fake would say signed out; the key wins without asking it.
    expect((await detectAgent('claude', { env: envFor('claude', { ANTHROPIC_API_KEY: 'sk-ant-test-0000' }) })).login).toEqual({
      state: 'signed_in',
      method: 'api_key',
    })
  })

  it('leaves DeepSeek Harness login unknown until a connection test runs', async () => {
    const detection = await detectAgent('dsh', { env: envFor('dsh') })
    expect(detection).toMatchObject({ runnable: true, version: '1.2.3-rc.4', login: { state: 'unknown', method: null } })
  })

  it('finishes even when the agent leaves a child holding its output open', async () => {
    const started = Date.now()
    const detection = await detectAgent('dsh', { env: envFor('dsh', { FAKE_ORPHAN: '1' }) })
    expect(detection).toMatchObject({ runnable: true, version: '1.2.3-rc.4' })
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it('marks a found file that cannot start as not runnable', async () => {
    const detection = await detectAgent('codex', { env: { ...envFor('codex'), CODEX_BIN: broken } })
    expect(detection.executable?.path).toBe(broken)
    expect(detection.runnable).toBe(false)
    expect(detection.login.state).toBe('unknown')
  })
})

describe('testAgentConnection', SLOW, () => {
  it('passes when Claude Code, Codex, and DeepSeek Harness each reply ok to the smoke prompt', async () => {
    await writeFile(logFile, '')
    for (const id of ['claude', 'codex', 'dsh'] as const) {
      const result = await testAgentConnection(id, exe(id), { env: envFor(id, { FAKE_LOGGED_IN: '1' }) })
      expect(result).toMatchObject({ agent: id, ok: true, outcome: 'ok', reply: 'ok', detail: null, executablePath: launchers[id] })
      expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    }
    const log = await readFile(logFile, 'utf8')
    expect(log).toContain('claude "Reply with only: ok"')
    expect(log).toContain('codex "Reply with only: ok"')
    expect(log).toContain('"--sandbox","read-only"')
    expect(log).toContain('dsh "Reply with only: ok"')
    // The connection test rejects every permission the agent asks for.
    expect(log).toContain('permission {"outcome":{"outcome":"selected","optionId":"r"}}')
  })

  it('reports signed out, with the agent message as detail, when the agent is not signed in', async () => {
    const claude = await testAgentConnection('claude', exe('claude'), { env: envFor('claude') })
    expect(claude).toMatchObject({ ok: false, outcome: 'signed_out', detail: 'Not logged in · Please run /login' })
    const codex = await testAgentConnection('codex', exe('codex'), { env: envFor('codex') })
    expect(codex).toMatchObject({ ok: false, outcome: 'signed_out' })
    expect(codex.detail).toContain('401 Unauthorized')
    const dsh = await testAgentConnection('dsh', exe('dsh'), { env: envFor('dsh') })
    expect(dsh).toMatchObject({ ok: false, outcome: 'signed_out' })
    expect(dsh.detail).toContain('no API key')
  })

  it('passes when Codex reports a transient error and then completes the turn', async () => {
    const result = await testAgentConnection('codex', exe('codex'), { env: envFor('codex', { FAKE_LOGGED_IN: '1', FAKE_RECONNECT: '1' }) })
    expect(result).toMatchObject({ ok: true, outcome: 'ok', reply: 'ok' })
  })

  it('reports an answer other than ok, a timeout, and a missing executable', async () => {
    const chatty = await testAgentConnection('codex', exe('codex'), { env: envFor('codex', { FAKE_LOGGED_IN: '1', FAKE_REPLY: 'Sure! ok.' }) })
    expect(chatty).toMatchObject({ ok: false, outcome: 'unexpected_reply', reply: 'Sure! ok.' })
    const hung = await testAgentConnection('dsh', exe('dsh'), { env: envFor('dsh', { FAKE_HANG: '1' }), timeoutMs: 1500 })
    expect(hung).toMatchObject({ ok: false, outcome: 'timeout' })
    expect(hung.latencyMs).toBeLessThan(10_000)
    expect(await testAgentConnection('claude', null)).toMatchObject({ ok: false, outcome: 'not_installed', executablePath: null })
  })
})
