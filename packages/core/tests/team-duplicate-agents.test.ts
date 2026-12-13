import { describe, expect, it } from 'vitest'
import { Team } from '../src/team/team.js'
import type { AgentConfig } from '../src/types.js'

const worker = { name: 'worker', model: 'mock-model' } as AgentConfig

describe('Team agent roster uniqueness', () => {
  it('rejects duplicate agent names instead of silently keeping the last config', () => {
    expect(() => new Team({
      name: 'team',
      agents: [worker, { ...worker, model: 'other-model' }],
    })).toThrow('more than one agent named "worker"')
  })

  it('still accepts a unique roster', () => {
    const team = new Team({
      name: 'team',
      agents: [worker, { ...worker, name: 'reviewer' }],
    })
    expect(team.getAgents().map((agent) => agent.name)).toEqual(['worker', 'reviewer'])
  })
})
