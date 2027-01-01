/** What every session test file sets up and clears away. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect } from 'vitest'
import { OpenMultiAgent, type OpenMultiAgentOptions } from '../../src/session/open-multi-agent.js'
import type { SessionTiming } from '../../src/session/session.js'
import { outOfTurn, startModel, type Model } from './session-kit.js'

export interface Lab {
  readonly file: string
  model(...script: Parameters<typeof startModel>): Promise<Model>
  /** A program with the file of this test open, in a hurry. Close it to play a restart. */
  program(timing?: Partial<SessionTiming>, options?: OpenMultiAgentOptions): OpenMultiAgent
}

export function useLab(): Lab {
  let dir = ''
  const models: Model[] = []
  const programs: OpenMultiAgent[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oma-session-'))
  })

  afterEach(async () => {
    for (const oma of programs.splice(0)) await oma.close()
    const all = models.splice(0)
    await Promise.all(all.map((model) => model.close()))
    rmSync(dir, { recursive: true, force: true })
    // Providers refuse two messages in a row from the same side, so in every test there is.
    for (const model of all) expect(outOfTurn(model.requests)).toEqual([])
  })

  return {
    get file() { return join(dir, 'oma.db') },
    async model(...script) {
      const model = await startModel(...script)
      models.push(model)
      return model
    },
    program(timing = {}, options = {}) {
      const oma = new OpenMultiAgent(
        { store: join(dir, 'oma.db'), ...options }, { retryDelaysMs: [10, 20, 30, 40], stopWaitMs: 300, ...timing },
      )
      programs.push(oma)
      return oma
    },
  }
}

/** Something to wait for, and how to let it go on. */
export function gate(): { readonly passed: Promise<void>; open(): void } {
  let open!: () => void
  const passed = new Promise<void>((resolve) => { open = resolve })
  return { passed, open }
}
