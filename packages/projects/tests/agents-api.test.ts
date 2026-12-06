import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentRegistry, startServer, type AgentDetection, type AgentId, type RunningServer } from '../src/index.js'

let base: string
let service: RunningServer
let detectCalls: number
let testCalls: AgentId[]

const detections: Record<AgentId, AgentDetection> = {
  claude: { id: 'claude', executable: { path: '/Users/me/.local/bin/claude', source: 'tool-dir', viaCmd: false }, runnable: true, version: '2.1.0', login: { state: 'signed_out', method: null }, detail: '{"loggedIn": false}' },
  codex: { id: 'codex', executable: { path: '/opt/homebrew/bin/codex', source: 'tool-dir', viaCmd: false }, runnable: true, version: '0.162.1', login: { state: 'signed_in', method: 'cli' }, detail: null },
  dsh: { id: 'dsh', executable: null, runnable: false, version: null, login: { state: 'unknown', method: null }, detail: null },
}

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'oma-projects-agents-api-'))
  detectCalls = 0
  testCalls = []
  const agents = new AgentRegistry({
    settingsFile: path.join(base, 'settings.json'),
    detect: async (id) => {
      detectCalls++
      return detections[id]
    },
    testConnection: async (id, executable) => {
      testCalls.push(id)
      return {
        agent: id,
        ok: id === 'codex',
        outcome: id === 'codex' ? 'ok' : executable === null ? 'not_installed' : 'signed_out',
        latencyMs: 5,
        reply: id === 'codex' ? 'ok' : null,
        detail: id === 'claude' ? 'Not logged in · Please run /login' : null,
        executablePath: executable?.path ?? null,
        testedAt: new Date().toISOString(),
      }
    },
  })
  service = await startServer({ port: 0, projectsRoot: path.join(base, 'projects'), agents })
})

afterEach(async () => {
  await service.close()
  await rm(base, { recursive: true, force: true })
})

const json = async (response: Response): Promise<any> => response.json()
const send = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${service.url}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

describe('GET /api/agents', () => {
  it('lists every agent with state, next step, and the default agent', async () => {
    const response = await fetch(`${service.url}/api/agents`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await json(response)
    expect(body.defaultAgent).toBe('codex')
    expect(body.preferredAgent).toBeNull()
    expect(typeof body.scannedAt).toBe('string')
    expect(body.agents.map((a: any) => [a.id, a.state])).toEqual([
      ['claude', 'signed_out'],
      ['codex', 'ready'],
      ['dsh', 'not_installed'],
    ])
    expect(body.agents[0]).toMatchObject({
      name: 'Claude Code',
      installed: true,
      version: '2.1.0',
      login: { state: 'signed_out', method: null },
      next: { action: 'sign_in', command: 'claude auth login' },
      installUrl: 'https://code.claude.com/docs/en/setup',
      loginCommand: 'claude auth login',
      experimental: false,
    })
    expect(body.agents[2].experimental).toBe(true)
    expect(body.agents[2].next).toEqual({ action: 'install', url: 'https://github.com/deepseek-ai/deepseek-harness' })
    await fetch(`${service.url}/api/agents`)
    expect(detectCalls).toBe(3)
  })
})

describe('POST /api/agents/rescan', () => {
  it('detects again', async () => {
    await fetch(`${service.url}/api/agents`)
    const response = await send('POST', '/api/agents/rescan', {})
    expect(response.status).toBe(200)
    expect((await json(response)).agents).toHaveLength(3)
    expect(detectCalls).toBe(6)
  })

  it('needs a JSON body and the service origin, like every write', async () => {
    expect((await send('POST', '/api/agents/rescan', {}, { 'content-type': 'text/plain' })).status).toBe(415)
    const crossSite = await send('POST', '/api/agents/rescan', {}, { origin: 'https://example.com' })
    expect(crossSite.status).toBe(403)
    expect(await json(crossSite)).toEqual({ error: { code: 'forbidden_origin', message: 'Cross-origin writes are not allowed.' } })
    expect((await send('GET', '/api/agents/rescan')).status).toBe(405)
    expect(detectCalls).toBe(0)
  })
})

describe('PUT /api/agents/default', () => {
  it('sets and clears the preferred agent', async () => {
    const set = await json(await send('PUT', '/api/agents/default', { agent: 'claude' }))
    // Claude Code is preferred but signed out, so new worklines still go to Codex.
    expect(set).toMatchObject({ preferredAgent: 'claude', defaultAgent: 'codex' })
    expect(await service.agents.settings.read()).toEqual({ schemaVersion: 1, defaultAgent: 'claude' })
    const cleared = await json(await send('PUT', '/api/agents/default', { agent: null }))
    expect(cleared).toMatchObject({ preferredAgent: null, defaultAgent: 'codex' })
  })

  it('rejects unknown agents', async () => {
    for (const body of [{ agent: 'gemini' }, {}, null, ['codex']]) {
      const response = await send('PUT', '/api/agents/default', body)
      expect(response.status).toBe(400)
      expect((await json(response)).error.code).toBe('invalid_input')
    }
    expect(await service.agents.settings.read()).toEqual({ schemaVersion: 1, defaultAgent: null })
  })
})

describe('POST /api/agents/:id/test', () => {
  it('runs a connection test and returns the result with the updated status', async () => {
    const ok = await json(await send('POST', '/api/agents/codex/test', {}))
    expect(ok.result).toMatchObject({ agent: 'codex', ok: true, outcome: 'ok', reply: 'ok', executablePath: '/opt/homebrew/bin/codex' })
    expect(ok.agent).toMatchObject({ id: 'codex', state: 'ready', connection: { outcome: 'ok' } })

    const signedOut = await json(await send('POST', '/api/agents/claude/test', {}))
    expect(signedOut.result).toMatchObject({ ok: false, outcome: 'signed_out', detail: 'Not logged in · Please run /login' })
    expect(signedOut.agent).toMatchObject({ state: 'signed_out', next: { action: 'sign_in', command: 'claude auth login' } })

    const missing = await json(await send('POST', '/api/agents/dsh/test', {}))
    expect(missing.result).toMatchObject({ ok: false, outcome: 'not_installed' })
    expect(missing.agent.next).toEqual({ action: 'install', url: 'https://github.com/deepseek-ai/deepseek-harness' })

    // The list shows the last result.
    const listed = await json(await fetch(`${service.url}/api/agents`))
    expect(listed.agents[1].connection).toMatchObject({ outcome: 'ok' })
    expect(testCalls).toEqual(['codex', 'claude', 'dsh'])
  })

  it('answers 404 for an unknown agent and 405 for GET', async () => {
    const unknown = await send('POST', '/api/agents/gemini/test', {})
    expect(unknown.status).toBe(404)
    expect((await json(unknown)).error.code).toBe('agent_not_found')
    expect((await send('GET', '/api/agents/codex/test')).status).toBe(405)
    expect(testCalls).toEqual([])
  })
})
