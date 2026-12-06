/**
 * The service's view of the agents on this computer: cached detection, the
 * last connection test per agent, and the default agent. The HTTP routes and
 * the run machinery share one instance, so a workline starts with the same
 * executable the settings page shows.
 */
import { SettingsStore } from '../settings.js'
import { AGENT_IDS, AGENTS, type AgentId } from './catalog.js'
import { testAgentConnection } from './connection.js'
import { detectAgent } from './detect.js'
import type { AgentExecutable } from './discovery.js'
import { composeStatus, type AgentDetection, type AgentStatus, type ConnectionTestResult } from './status.js'

export interface AgentsOverview {
  /** Every known agent, in default-pick order: Claude Code, Codex, DeepSeek Harness. */
  readonly agents: readonly AgentStatus[]
  /** Agent new worklines use: the preferred one when ready, else the first ready one, else null. */
  readonly defaultAgent: AgentId | null
  /** Agent the person picked, or null when the default is automatic. */
  readonly preferredAgent: AgentId | null
  readonly scannedAt: string
}

export interface ConnectionTestResponse {
  readonly result: ConnectionTestResult
  readonly agent: AgentStatus
}

export interface AgentRegistryOptions {
  /** App settings file; see `defaultConfigDir`. */
  readonly settingsFile: string
  /** Environment agents are found and run in. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /** Replaces detection, for tests. */
  readonly detect?: (id: AgentId, env: NodeJS.ProcessEnv) => Promise<AgentDetection>
  /** Replaces the connection test, for tests. */
  readonly testConnection?: (id: AgentId, executable: AgentExecutable | null, env: NodeJS.ProcessEnv) => Promise<ConnectionTestResult>
}

/** Thrown by {@link AgentRegistry.requireExecutable} when the agent cannot run a workline. */
export class AgentUnavailableError extends Error {
  constructor(readonly status: AgentStatus) {
    super(`${status.name} is not ready (${status.state}).`)
    this.name = 'AgentUnavailableError'
  }
}

interface Scan {
  readonly detections: ReadonlyMap<AgentId, AgentDetection>
  readonly scannedAt: string
}

export class AgentRegistry {
  readonly settings: SettingsStore
  private readonly env: NodeJS.ProcessEnv
  private readonly detect: NonNullable<AgentRegistryOptions['detect']>
  private readonly runTest: NonNullable<AgentRegistryOptions['testConnection']>
  private scan: Scan | undefined
  private scanning: Promise<Scan> | undefined
  private readonly connections = new Map<AgentId, ConnectionTestResult>()
  private readonly testing = new Map<AgentId, Promise<ConnectionTestResponse>>()

  constructor(options: AgentRegistryOptions) {
    this.settings = new SettingsStore(options.settingsFile)
    this.env = options.env ?? process.env
    this.detect = options.detect ?? ((id, env) => detectAgent(id, { env }))
    this.runTest = options.testConnection ?? ((id, executable, env) => testAgentConnection(id, executable, { env }))
  }

  /** Statuses from the last scan; scans first if none has run. */
  async list(): Promise<AgentsOverview> {
    return this.overview(this.scan ?? (await this.rescanOnce()))
  }

  /** Detect every agent again, for example when the app comes back to the foreground. Concurrent calls share one scan. */
  async rescan(): Promise<AgentsOverview> {
    return this.overview(await this.rescanOnce())
  }

  /** One agent's status from the last scan; scans first if none has run. */
  async resolve(id: AgentId): Promise<AgentStatus> {
    const scan = this.scan ?? (await this.rescanOnce())
    return this.statusOf(id, scan)
  }

  /**
   * The executable to start for a workline. Throws {@link AgentUnavailableError}
   * unless the agent is `ready`. Pass `fresh` to detect again first.
   */
  async requireExecutable(id: AgentId, options: { fresh?: boolean } = {}): Promise<AgentExecutable> {
    if (options.fresh) await this.rescanOnce()
    const status = await this.resolve(id)
    if (status.state !== 'ready' || status.executable === null) throw new AgentUnavailableError(status)
    return status.executable
  }

  /** The default agent, or null when none is ready. */
  async defaultAgent(): Promise<AgentId | null> {
    return (await this.list()).defaultAgent
  }

  /** Set the preferred default agent; null returns to automatic. */
  async setPreferredAgent(id: AgentId | null): Promise<AgentsOverview> {
    await this.settings.update({ defaultAgent: id })
    return this.list()
  }

  /** Ask one agent to reply "ok". Concurrent calls for the same agent share one test. */
  async testConnection(id: AgentId): Promise<ConnectionTestResponse> {
    const running = this.testing.get(id)
    if (running) return running
    const test = (async () => {
      const before = await this.resolve(id)
      const result = await this.runTest(id, before.executable, this.env)
      this.connections.set(id, result)
      return { result, agent: await this.resolve(id) }
    })()
    this.testing.set(id, test)
    try {
      return await test
    } finally {
      this.testing.delete(id)
    }
  }

  private rescanOnce(): Promise<Scan> {
    if (this.scanning) return this.scanning
    const previous = this.scan
    this.scanning = (async () => {
      const detections = await Promise.all(AGENT_IDS.map((id) => this.detect(id, this.env)))
      const scan: Scan = { detections: new Map(detections.map((d) => [d.id, d])), scannedAt: new Date().toISOString() }
      for (const id of AGENT_IDS) {
        // A failed test is dropped on every rescan: the person may have signed in or fixed the
        // problem meanwhile, and only a new test can tell. A passing one stays while the agent is unchanged.
        const kept = this.connections.get(id)
        if (kept && (!kept.ok || !previous || !sameAgent(previous.detections.get(id), scan.detections.get(id)))) this.connections.delete(id)
      }
      this.scan = scan
      return scan
    })()
    return this.scanning.finally(() => {
      this.scanning = undefined
    })
  }

  private statusOf(id: AgentId, scan: Scan): AgentStatus {
    const detection = scan.detections.get(id) ?? missing(id)
    const connection = this.connections.get(id) ?? null
    // A test only describes the executable it ran.
    const applies = connection !== null && connection.executablePath === detection.executable?.path
    return composeStatus(detection, applies ? connection : null, scan.scannedAt)
  }

  private async overview(scan: Scan): Promise<AgentsOverview> {
    const agents = AGENT_IDS.map((id) => this.statusOf(id, scan))
    const { defaultAgent: preferredAgent } = await this.settings.read()
    return { agents, defaultAgent: pickDefaultAgent(agents, preferredAgent), preferredAgent, scannedAt: scan.scannedAt }
  }
}

/** The preferred agent when it is ready, else the first ready agent in catalog order, else null. */
export function pickDefaultAgent(agents: readonly Pick<AgentStatus, 'id' | 'state'>[], preferred: AgentId | null): AgentId | null {
  const ready = new Set(agents.filter((a) => a.state === 'ready').map((a) => a.id))
  if (preferred !== null && ready.has(preferred)) return preferred
  return AGENT_IDS.find((id) => ready.has(id)) ?? null
}

/** A passing connection test stays valid while the executable, version, and login state are unchanged. */
function sameAgent(a: AgentDetection | undefined, b: AgentDetection | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.executable?.path === b.executable?.path &&
    a.version === b.version &&
    a.login.state === b.login.state
  )
}

function missing(id: AgentId): AgentDetection {
  return { id, executable: null, runnable: false, version: null, login: { state: 'unknown', method: null }, detail: `${AGENTS[id].name} was not checked.` }
}
