import { describe, expect, it } from 'vitest'
import type { AgentId, AgentStatus } from '../web/src/api/agents.js'
import { allSettled, effectiveDefault, INITIAL_ROWS, needsOnboarding, shownStatus, usableAgents, type AgentRows } from '../web/src/agents/state.js'

function status(id: AgentId, state: AgentStatus['state']): AgentStatus {
  return {
    id,
    state,
    version: state === 'notInstalled' ? null : '1.0.0',
    path: state === 'notInstalled' ? null : `/usr/local/bin/${id}`,
    loginCommand: state === 'signedOut' ? `${id} login` : null,
    installUrl: `https://example.com/${id}`,
    experimental: id === 'dsh',
  }
}

const done = (id: AgentId, state: AgentStatus['state']) => ({ phase: 'done' as const, status: status(id, state) })

describe('agent rows', () => {
  it('count only ready agents as usable, in display order', () => {
    const rows: AgentRows = { claude: done('claude', 'signedOut'), codex: done('codex', 'ready'), dsh: done('dsh', 'ready') }
    expect(usableAgents(rows)).toEqual(['codex', 'dsh'])
  })

  it('keep the previous result usable during a quiet re-check', () => {
    const rows: AgentRows = { ...INITIAL_ROWS, codex: { phase: 'checking', previous: status('codex', 'ready') } }
    expect(shownStatus(rows.codex)?.state).toBe('ready')
    expect(usableAgents(rows)).toEqual(['codex'])
  })

  it('are settled only when every agent has a result or a failure', () => {
    expect(allSettled(INITIAL_ROWS)).toBe(false)
    const rows: AgentRows = { claude: done('claude', 'signedOut'), codex: { phase: 'failed' }, dsh: { phase: 'checking', previous: null } }
    expect(allSettled(rows)).toBe(false)
    expect(allSettled({ ...rows, dsh: done('dsh', 'notInstalled') })).toBe(true)
  })
})

describe('needsOnboarding', () => {
  const noneUsable: AgentRows = { claude: done('claude', 'signedOut'), codex: done('codex', 'notInstalled'), dsh: { phase: 'failed' } }

  it('holds the app on onboarding until the user has started once', () => {
    expect(needsOnboarding(false, { ...noneUsable, codex: done('codex', 'ready') })).toBe(true)
  })

  it('after that, sends the user back only when detection finished and no agent is usable', () => {
    expect(needsOnboarding(true, noneUsable)).toBe(true)
    expect(needsOnboarding(true, { ...noneUsable, codex: done('codex', 'ready') })).toBe(false)
  })

  it('does not block the app while the first detection is still running', () => {
    expect(needsOnboarding(true, INITIAL_ROWS)).toBe(false)
    expect(needsOnboarding(true, { ...noneUsable, dsh: { phase: 'checking', previous: null } })).toBe(false)
  })
})

describe('effectiveDefault', () => {
  const rows: AgentRows = { claude: done('claude', 'signedOut'), codex: done('codex', 'ready'), dsh: done('dsh', 'ready') }

  it('uses the saved agent when it is usable', () => {
    expect(effectiveDefault('dsh', rows)).toBe('dsh')
  })

  it('falls back to the first usable agent when the saved one is not usable or none is saved', () => {
    expect(effectiveDefault('claude', rows)).toBe('codex')
    expect(effectiveDefault(null, rows)).toBe('codex')
  })

  it('is null when no agent is usable', () => {
    expect(effectiveDefault('codex', { ...rows, codex: done('codex', 'signedOut'), dsh: { phase: 'failed' } })).toBeNull()
  })
})
