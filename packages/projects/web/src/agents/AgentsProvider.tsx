import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { listAgents, rescanAgents, setPreferredAgent, testAgentConnection, type AgentId, type AgentsOverview } from '@/api/agents'
import { needsOnboarding, NO_STATUSES, statusesOf, usableAgents, type AgentStatuses } from './state'

const ONBOARDED_KEY = 'oma-projects.onboarded'
/** Coming back to the window re-checks at most this often. */
const FOCUS_RECHECK_MS = 3000

interface AgentsValue {
  readonly statuses: AgentStatuses
  readonly usable: readonly AgentId[]
  /** True while a scan runs whose result should replace what is on screen: the first one, or one the user asked for. */
  readonly checking: boolean
  /** True when the service could not be reached and there is no earlier result. */
  readonly failed: boolean
  /** Detect every agent again. `quiet` keeps the last results on screen while it runs. */
  readonly recheck: (options?: { quiet?: boolean }) => void
  /** The agent new work uses, as the service decides it. */
  readonly defaultAgent: AgentId | null
  /** The agent the user picked, or null for automatic. */
  readonly preferredAgent: AgentId | null
  readonly setPreferredAgent: (id: AgentId | null) => void
  /** Agents whose connection test is running. */
  readonly testing: readonly AgentId[]
  readonly testConnection: (id: AgentId) => void
  /** Whether the app shows onboarding instead of the screen asked for. */
  readonly needsOnboarding: boolean
  /** Record that the user pressed "Get started". */
  readonly finishOnboarding: () => void
}

const AgentsContext = createContext<AgentsValue | null>(null)

function readOnboarded(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDED_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Asks the service for the agents on this computer when the app opens, scans
 * again when the window comes back to the front, and when the user asks.
 */
export function AgentsProvider({ children }: { children: ReactNode }) {
  const [overview, setOverview] = useState<AgentsOverview | null>(null)
  const [checking, setChecking] = useState(true)
  const [failed, setFailed] = useState(false)
  const [testing, setTesting] = useState<readonly AgentId[]>([])
  const [onboarded, setOnboarded] = useState(readOnboarded)
  const round = useRef(0)
  const controller = useRef<AbortController | null>(null)
  const lastCheck = useRef(0)

  const load = useCallback((request: (signal: AbortSignal) => Promise<AgentsOverview>, quiet: boolean) => {
    controller.current?.abort()
    const abort = new AbortController()
    controller.current = abort
    const current = ++round.current
    lastCheck.current = Date.now()
    if (!quiet) setChecking(true)
    request(abort.signal).then(
      (next) => {
        if (round.current !== current) return
        setOverview(next)
        setFailed(false)
        setChecking(false)
      },
      () => {
        if (round.current !== current || abort.signal.aborted) return
        setFailed(true)
        setChecking(false)
      },
    )
  }, [])

  const recheck = useCallback(({ quiet = false }: { quiet?: boolean } = {}) => load(rescanAgents, quiet), [load])

  useEffect(() => {
    load(listAgents, false)
    const onFront = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastCheck.current < FOCUS_RECHECK_MS) return
      load(rescanAgents, true)
    }
    window.addEventListener('focus', onFront)
    document.addEventListener('visibilitychange', onFront)
    return () => {
      controller.current?.abort()
      window.removeEventListener('focus', onFront)
      document.removeEventListener('visibilitychange', onFront)
    }
  }, [load])

  const choosePreferred = useCallback((id: AgentId | null) => {
    setPreferredAgent(id).then(setOverview, () => {
      // The choice did not save; the list keeps showing the service's default.
    })
  }, [])

  const testConnection = useCallback((id: AgentId) => {
    setTesting((cur) => (cur.includes(id) ? cur : [...cur, id]))
    testAgentConnection(id)
      .then(
        ({ agent }) => setOverview((cur) => (cur === null ? cur : { ...cur, agents: cur.agents.map((a) => (a.id === id ? agent : a)) })),
        () => {
          // The test request itself failed; the row keeps its last status.
        },
      )
      .finally(() => setTesting((cur) => cur.filter((x) => x !== id)))
  }, [])

  const finishOnboarding = useCallback(() => {
    setOnboarded(true)
    try {
      window.localStorage.setItem(ONBOARDED_KEY, '1')
    } catch {
      // Not remembered; onboarding shows again on the next launch.
    }
  }, [])

  const value = useMemo<AgentsValue>(() => {
    const statuses = overview === null ? NO_STATUSES : statusesOf(overview)
    return {
      statuses,
      usable: usableAgents(statuses),
      checking,
      failed: failed && overview === null,
      recheck,
      defaultAgent: overview?.defaultAgent ?? null,
      preferredAgent: overview?.preferredAgent ?? null,
      setPreferredAgent: choosePreferred,
      testing,
      testConnection,
      needsOnboarding: needsOnboarding(onboarded, statuses),
      finishOnboarding,
    }
  }, [overview, checking, failed, recheck, choosePreferred, testing, testConnection, onboarded, finishOnboarding])
  return <AgentsContext.Provider value={value}>{children}</AgentsContext.Provider>
}

export function useAgents(): AgentsValue {
  const value = useContext(AgentsContext)
  if (value === null) throw new Error('useAgents() must be called inside <AgentsProvider>.')
  return value
}
