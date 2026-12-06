import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLoginState } from '../src/agents/detect.js'
import { classifyVersionProbeFailure } from '../src/third_party/open-design/detection.js'
import {
  AgentRegistry,
  AgentUnavailableError,
  composeStatus,
  defaultConfigDir,
  pickDefaultAgent,
  SettingsStore,
  type AgentDetection,
  type AgentId,
  type ConnectionTestResult,
} from '../src/index.js'

const at = '2026-12-06T00:00:00.000Z'
const exe = (id: AgentId, dir = '/opt/homebrew/bin') => ({ path: `${dir}/${id}`, source: 'tool-dir' as const, viaCmd: false })

function detection(id: AgentId, overrides: Partial<AgentDetection> = {}): AgentDetection {
  return { id, executable: exe(id), runnable: true, version: '1.0.0', login: { state: 'signed_in', method: 'cli' }, detail: null, ...overrides }
}

function connection(id: AgentId, overrides: Partial<ConnectionTestResult> = {}): ConnectionTestResult {
  return { agent: id, ok: true, outcome: 'ok', latencyMs: 10, reply: 'ok', detail: null, executablePath: exe(id).path, testedAt: at, ...overrides }
}

describe('composeStatus', () => {
  it('sends a missing agent to its install page', () => {
    const status = composeStatus(detection('codex', { executable: null, runnable: false, login: { state: 'unknown', method: null } }), null, at)
    expect(status).toMatchObject({
      id: 'codex',
      name: 'Codex',
      state: 'not_installed',
      installed: false,
      next: { action: 'install', url: 'https://developers.openai.com/codex/cli' },
    })
  })

  it('sends a broken install to the install page too', () => {
    const status = composeStatus(detection('dsh', { runnable: false, detail: 'env: node: No such file or directory' }), null, at)
    expect(status).toMatchObject({ state: 'not_runnable', installed: false, next: { action: 'install' }, detail: 'env: node: No such file or directory' })
  })

  it('gives the login command when the login check says signed out', () => {
    const status = composeStatus(detection('claude', { login: { state: 'signed_out', method: null } }), null, at)
    expect(status).toMatchObject({ state: 'signed_out', installed: true, next: { action: 'sign_in', command: 'claude auth login' } })
  })

  it('treats a connection test that hit a login error as signed out', () => {
    const dsh = detection('dsh', { login: { state: 'unknown', method: null } })
    const status = composeStatus(dsh, connection('dsh', { ok: false, outcome: 'signed_out', reply: null, detail: 'no API key' }), at)
    expect(status).toMatchObject({ state: 'signed_out', login: { state: 'signed_out' }, next: { action: 'sign_in', command: 'dsh web' }, detail: 'no API key' })
  })

  it('reports other connection failures with a retry and the error', () => {
    const status = composeStatus(detection('codex'), connection('codex', { ok: false, outcome: 'timeout', reply: null, detail: 'No answer before the time limit.' }), at)
    expect(status).toMatchObject({ state: 'connection_failed', next: { action: 'retry' }, detail: 'No answer before the time limit.' })
  })

  it('trusts a passing connection test over a login check that says signed out', () => {
    const status = composeStatus(detection('claude', { login: { state: 'signed_out', method: null } }), connection('claude'), at)
    expect(status).toMatchObject({ state: 'ready', login: { state: 'signed_in' }, next: null })
  })

  it('suggests a connection test while the login state is unknown, and learns it from a passing one', () => {
    const dsh = detection('dsh', { login: { state: 'unknown', method: null } })
    expect(composeStatus(dsh, null, at)).toMatchObject({ state: 'ready', next: { action: 'test_connection' } })
    expect(composeStatus(dsh, connection('dsh'), at)).toMatchObject({ state: 'ready', login: { state: 'signed_in' }, next: null })
  })
})

describe('readLoginState', () => {
  const probe = (exitCode: number | null, stdout: string, stderr = '', timedOut = false) => ({ exitCode, stdout, stderr, timedOut })

  it('reads claude auth status JSON whatever the exit code', () => {
    expect(readLoginState('claude', probe(1, '{"loggedIn": false, "authMethod": "none"}'))).toBe('signed_out')
    expect(readLoginState('claude', probe(0, '{"loggedIn": false}'))).toBe('signed_out')
    expect(readLoginState('claude', probe(0, '{"loggedIn": true, "authMethod": "claude.ai"}'))).toBe('signed_in')
    expect(readLoginState('claude', probe(1, 'something broke'))).toBe('unknown')
  })

  it('reads codex login status text', () => {
    expect(readLoginState('codex', probe(0, 'Logged in using ChatGPT'))).toBe('signed_in')
    expect(readLoginState('codex', probe(0, 'Logged in using an API key - sk-***'))).toBe('signed_in')
    expect(readLoginState('codex', probe(1, '', 'Not logged in'))).toBe('signed_out')
    expect(readLoginState('codex', probe(null, '', '', true))).toBe('unknown')
  })
})

describe('classifyVersionProbeFailure', () => {
  it('tells a launcher that cannot reach its program from a CLI that dislikes --version', () => {
    expect(classifyVersionProbeFailure({ spawnErrorCode: 'ENOENT' })).toEqual({ kind: 'not-invocable', cause: 'missing-target' })
    expect(classifyVersionProbeFailure({ spawnErrorCode: 'EACCES' })).toEqual({ kind: 'not-invocable', cause: 'not-executable' })
    expect(classifyVersionProbeFailure({ exitCode: 127 })).toEqual({ kind: 'not-invocable', cause: 'missing-target' })
    expect(classifyVersionProbeFailure({ exitCode: 9009 })).toEqual({ kind: 'not-invocable', cause: 'missing-target' })
    expect(classifyVersionProbeFailure({ exitCode: 1, stderr: "Error: Cannot find module 'C:\\npm\\node_modules\\x\\bin.js'" })).toEqual({
      kind: 'not-invocable',
      cause: 'missing-target',
    })
    expect(classifyVersionProbeFailure({ exitCode: 1, stderr: 'unknown option --version' })).toEqual({ kind: 'spawned' })
  })
})

describe('pickDefaultAgent', () => {
  const agents = (states: Record<AgentId, 'ready' | 'not_installed' | 'signed_out'>) =>
    (Object.keys(states) as AgentId[]).map((id) => ({ id, state: states[id] }))

  it('picks the first ready agent in the order Claude Code, Codex, DeepSeek Harness', () => {
    expect(pickDefaultAgent(agents({ claude: 'ready', codex: 'ready', dsh: 'ready' }), null)).toBe('claude')
    expect(pickDefaultAgent(agents({ claude: 'signed_out', codex: 'ready', dsh: 'ready' }), null)).toBe('codex')
    expect(pickDefaultAgent(agents({ claude: 'not_installed', codex: 'not_installed', dsh: 'ready' }), null)).toBe('dsh')
    expect(pickDefaultAgent(agents({ claude: 'not_installed', codex: 'signed_out', dsh: 'not_installed' }), null)).toBeNull()
  })

  it('uses the preferred agent while it is ready', () => {
    expect(pickDefaultAgent(agents({ claude: 'ready', codex: 'ready', dsh: 'ready' }), 'dsh')).toBe('dsh')
    expect(pickDefaultAgent(agents({ claude: 'ready', codex: 'ready', dsh: 'signed_out' }), 'dsh')).toBe('claude')
  })
})

describe('AgentRegistry', () => {
  let base: string
  let settingsFile: string
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'oma-projects-agents-'))
    settingsFile = path.join(base, 'config', 'settings.json')
  })
  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  function registry(detections: Partial<Record<AgentId, AgentDetection>>, tests: ConnectionTestResult[] = []) {
    const calls = { detect: 0, test: 0 }
    const current = { ...detections }
    const agents = new AgentRegistry({
      settingsFile,
      detect: async (id) => {
        calls.detect++
        await new Promise((r) => setTimeout(r, 5))
        return current[id] ?? detection(id, { executable: null, runnable: false, login: { state: 'unknown', method: null } })
      },
      testConnection: async (id) => {
        calls.test++
        return tests.find((t) => t.agent === id) ?? connection(id)
      },
    })
    return { agents, calls, current }
  }

  it('scans once on first use, shares concurrent rescans, and rescans on request', async () => {
    const { agents, calls } = registry({ codex: detection('codex') })
    const [first, second] = await Promise.all([agents.list(), agents.rescan()])
    expect(calls.detect).toBe(3)
    expect(first.agents.map((a) => [a.id, a.state])).toEqual([
      ['claude', 'not_installed'],
      ['codex', 'ready'],
      ['dsh', 'not_installed'],
    ])
    expect(second.scannedAt).toBe(first.scannedAt)
    await agents.list()
    expect(calls.detect).toBe(3)
    await agents.rescan()
    expect(calls.detect).toBe(6)
  })

  it('picks the default automatically and keeps a preferred agent in the settings file', async () => {
    const { agents } = registry({ claude: detection('claude'), codex: detection('codex') })
    expect(await agents.list()).toMatchObject({ defaultAgent: 'claude', preferredAgent: null })
    expect(await agents.setPreferredAgent('codex')).toMatchObject({ defaultAgent: 'codex', preferredAgent: 'codex' })
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual({ defaultAgent: 'codex', schemaVersion: 1 })
    expect(await agents.setPreferredAgent(null)).toMatchObject({ defaultAgent: 'claude', preferredAgent: null })
  })

  it('drops a failed connection result on rescan, so signing in and coming back clears it', async () => {
    const dsh = detection('dsh', { login: { state: 'unknown', method: null } })
    const { agents } = registry({ dsh }, [connection('dsh', { ok: false, outcome: 'signed_out', reply: null })])
    const tested = await agents.testConnection('dsh')
    expect(tested.result.outcome).toBe('signed_out')
    expect(tested.agent).toMatchObject({ state: 'signed_out', next: { action: 'sign_in', command: 'dsh web' } })
    expect((await agents.list()).agents[2].state).toBe('signed_out')
    expect((await agents.rescan()).agents[2]).toMatchObject({ state: 'ready', connection: null, next: { action: 'test_connection' } })
  })

  it('keeps a passing connection result across rescans while the executable, version, and login are unchanged', async () => {
    const dsh = detection('dsh', { login: { state: 'unknown', method: null } })
    const { agents, current } = registry({ dsh })
    await agents.testConnection('dsh')
    expect((await agents.rescan()).agents[2]).toMatchObject({ state: 'ready', login: { state: 'signed_in' }, connection: { outcome: 'ok' } })
    current.dsh = { ...dsh, version: '1.0.1' }
    expect((await agents.rescan()).agents[2]).toMatchObject({ state: 'ready', connection: null })
  })

  it('hands out executables only for ready agents', async () => {
    const { agents } = registry({ codex: detection('codex'), claude: detection('claude', { login: { state: 'signed_out', method: null } }) })
    expect(await agents.requireExecutable('codex')).toEqual(exe('codex'))
    const error = await agents.requireExecutable('claude').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentUnavailableError)
    expect((error as AgentUnavailableError).status).toMatchObject({ id: 'claude', state: 'signed_out' })
  })
})

describe('settings', () => {
  it('lives in the per-user app-data folder of each platform', () => {
    expect(defaultConfigDir({}, 'darwin', '/Users/me')).toBe('/Users/me/Library/Application Support/OMA Projects')
    expect(defaultConfigDir({ APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'win32', 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Roaming\\OMA Projects')
    expect(defaultConfigDir({}, 'win32', 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Roaming\\OMA Projects')
    expect(defaultConfigDir({}, 'linux', '/home/me')).toBe('/home/me/.config/oma-projects')
    expect(defaultConfigDir({ XDG_CONFIG_HOME: '/xdg' }, 'linux', '/home/me')).toBe('/xdg/oma-projects')
    expect(defaultConfigDir({ OMA_PROJECTS_CONFIG_DIR: '/tmp/oma' }, 'darwin', '/Users/me')).toBe('/tmp/oma')
  })

  it('reads a missing or broken file as defaults and keeps fields it does not know on write', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oma-projects-settings-'))
    try {
      const store = new SettingsStore(path.join(dir, 'settings.json'))
      expect(await store.read()).toEqual({ schemaVersion: 1, defaultAgent: null })
      await writeFile(store.file, '{ not json')
      expect(await store.read()).toEqual({ schemaVersion: 1, defaultAgent: null })
      await writeFile(store.file, JSON.stringify({ schemaVersion: 1, defaultAgent: 'gemini', theme: 'dark' }))
      expect(await store.read()).toEqual({ schemaVersion: 1, defaultAgent: null })
      await store.update({ defaultAgent: 'dsh' })
      expect(JSON.parse(await readFile(store.file, 'utf8'))).toEqual({ schemaVersion: 1, defaultAgent: 'dsh', theme: 'dark' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
