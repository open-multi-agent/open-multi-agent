import { claudeDriver } from './claude.mts'
import { codexDriver } from './codex.mts'
import { dshDriver } from './acp.mts'
import type { AgentDriver, AgentId } from './types.mts'

export const DRIVERS: Record<AgentId, AgentDriver> = {
  claude: claudeDriver,
  codex: codexDriver,
  dsh: dshDriver,
}

export function getDriver(id: AgentId): AgentDriver {
  const d = DRIVERS[id]
  if (!d) throw new Error(`unknown agent ${id}; expected one of ${Object.keys(DRIVERS).join(', ')}`)
  return d
}
