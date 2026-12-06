import { afterEach, describe, expect, it, vi } from 'vitest'
import { listAgents, rescanAgents, setPreferredAgent, testAgentConnection, type AgentId, type AgentState, type AgentStatus } from '../web/src/api/agents.js'
import { ApiError } from '../web/src/api/http.js'
import { needsOnboarding, NO_STATUSES, stateKey, statusesOf, usableAgents, type AgentStatuses } from '../web/src/agents/state.js'

function status(id: AgentId, state: AgentState): AgentStatus {
  const installed = state !== 'not_installed'
  return {
    id,
    name: id,
    state,
    installed,
    executable: installed ? { path: `/usr/local/bin/${id}` } : null,
    version: installed ? '1.0.0' : null,
    login: { state: state === 'signed_out' ? 'signed_out' : 'signed_in', method: 'cli' },
    connection: null,
    next: state === 'signed_out' ? { action: 'sign_in', command: `${id} login` } : state === 'not_installed' ? { action: 'install', url: `https://example.com/${id}` } : null,
    detail: null,
    installUrl: `https://example.com/${id}`,
    loginCommand: `${id} login`,
    experimental: id === 'dsh',
    checkedAt: '2026-12-06T00:00:00.000Z',
  }
}

const statuses = (claude: AgentState, codex: AgentState, dsh: AgentState): AgentStatuses =>
  statusesOf({ agents: [status('claude', claude), status('codex', codex), status('dsh', dsh)], defaultAgent: null, preferredAgent: null, scannedAt: '' })

describe('agent statuses', () => {
  it('count only ready agents as usable, in display order', () => {
    expect(usableAgents(statuses('signed_out', 'ready', 'ready'))).toEqual(['codex', 'dsh'])
    expect(usableAgents(statuses('signed_out', 'connection_failed', 'not_runnable'))).toEqual([])
  })

  it('key each status by its agent id, whatever order the service sends', () => {
    const byId = statusesOf({ agents: [status('dsh', 'ready'), status('claude', 'signed_out')], defaultAgent: 'dsh', preferredAgent: null, scannedAt: '' })
    expect(byId.claude?.state).toBe('signed_out')
    expect(byId.dsh?.state).toBe('ready')
    expect(byId.codex).toBeNull()
  })

  it('word every state from the string table', () => {
    expect((['ready', 'signed_out', 'not_installed', 'not_runnable', 'connection_failed'] as const).map((s) => stateKey(status('codex', s)))).toEqual([
      'agent.ready',
      'agent.signedOut',
      'agent.notInstalled',
      'agent.notRunnable',
      'agent.connectionFailed',
    ])
  })
})

describe('needsOnboarding', () => {
  it('holds the app on onboarding until the user has started once', () => {
    expect(needsOnboarding(false, statuses('ready', 'ready', 'ready'))).toBe(true)
  })

  it('after that, sends the user back only when a scan answered and no agent is usable', () => {
    expect(needsOnboarding(true, statuses('signed_out', 'not_installed', 'connection_failed'))).toBe(true)
    expect(needsOnboarding(true, statuses('signed_out', 'ready', 'not_installed'))).toBe(false)
  })

  it('does not block the app before the first scan answers', () => {
    expect(needsOnboarding(true, NO_STATUSES)).toBe(false)
  })
})

describe('agents client', () => {
  afterEach(() => vi.unstubAllGlobals())

  function stubFetch(body: unknown, status = 200) {
    const calls: { url: string; method: string; body: unknown; contentType: string | null }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        contentType: new Headers(init.headers).get('content-type'),
      })
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    })
    return calls
  }

  it('calls the service routes with JSON bodies', async () => {
    const overview = { agents: [], defaultAgent: null, preferredAgent: null, scannedAt: '' }
    const calls = stubFetch(overview)
    await listAgents()
    await rescanAgents()
    await setPreferredAgent('codex')
    await setPreferredAgent(null)
    await testAgentConnection('dsh')
    expect(calls).toEqual([
      { url: '/api/agents', method: 'GET', body: undefined, contentType: null },
      { url: '/api/agents/rescan', method: 'POST', body: {}, contentType: 'application/json' },
      { url: '/api/agents/default', method: 'PUT', body: { agent: 'codex' }, contentType: 'application/json' },
      { url: '/api/agents/default', method: 'PUT', body: { agent: null }, contentType: 'application/json' },
      { url: '/api/agents/dsh/test', method: 'POST', body: {}, contentType: 'application/json' },
    ])
  })

  it('turns the service error body into an ApiError', async () => {
    stubFetch({ error: { code: 'invalid_input', message: '"agent" must be null or one of claude, codex, dsh.' } }, 400)
    const failure = await setPreferredAgent('codex').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({ status: 400, code: 'invalid_input', message: '"agent" must be null or one of claude, codex, dsh.' })
  })
})
