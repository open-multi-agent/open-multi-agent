import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AGENT_IDS, detectAgent, getPreferences, updatePreferences, type AgentId } from '@/api/agents'
import { effectiveDefault, INITIAL_ROWS, needsOnboarding, usableAgents, type AgentRow, type AgentRows } from './state'

const ONBOARDED_KEY = 'oma-projects.onboarded'
/** Coming back to the window re-checks at most this often. */
const FOCUS_RECHECK_MS = 3000

interface AgentsValue {
  readonly rows: AgentRows
  readonly usable: readonly AgentId[]
  /** True while a re-check the user asked for is running. */
  readonly rechecking: boolean
  /** Detect every agent again. `quiet` keeps the last results on screen while it runs. */
  readonly recheck: (options?: { quiet?: boolean }) => void
  /** The agent used when nothing else is chosen: the saved choice if usable, else the first usable agent. */
  readonly defaultAgent: AgentId | null
  readonly setDefaultAgent: (id: AgentId) => void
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
 * Detects the agents on this computer when the app opens, again when the
 * window comes back to the front, and when the user asks. Each agent reports
 * on its own, so a usable agent shows as soon as it is found.
 */
export function AgentsProvider({ children }: { children: ReactNode }) {
  const [rows, setRows] = useState<AgentRows>(INITIAL_ROWS)
  const [rechecking, setRechecking] = useState(false)
  const [preferred, setPreferred] = useState<AgentId | null>(null)
  const [onboarded, setOnboarded] = useState(readOnboarded)
  const round = useRef(0)
  const controller = useRef<AbortController | null>(null)
  const lastCheck = useRef(0)

  const setRow = useCallback((id: AgentId, row: AgentRow) => setRows((cur) => ({ ...cur, [id]: row })), [])

  const recheck = useCallback(
    ({ quiet = false }: { quiet?: boolean } = {}) => {
      controller.current?.abort()
      const abort = new AbortController()
      controller.current = abort
      const current = ++round.current
      lastCheck.current = Date.now()
      if (!quiet) setRechecking(true)
      setRows((cur) => {
        const next = { ...cur }
        for (const id of AGENT_IDS) {
          const row = cur[id]
          const previous = row.phase === 'done' ? row.status : row.phase === 'checking' ? row.previous : null
          next[id] = { phase: 'checking', previous: quiet ? previous : null }
        }
        return next
      })
      const checks = AGENT_IDS.map((id) =>
        detectAgent(id, { fresh: true, signal: abort.signal }).then(
          (status) => {
            if (round.current === current) setRow(id, { phase: 'done', status })
          },
          () => {
            if (round.current === current && !abort.signal.aborted) setRow(id, { phase: 'failed' })
          },
        ),
      )
      void Promise.all(checks).then(() => {
        if (round.current === current) setRechecking(false)
      })
    },
    [setRow],
  )

  useEffect(() => {
    recheck({ quiet: true })
    const abort = new AbortController()
    getPreferences(abort.signal)
      .then((prefs) => setPreferred(prefs.defaultAgent))
      .catch(() => {
        // Without saved preferences the first usable agent is the default.
      })
    const onFront = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastCheck.current < FOCUS_RECHECK_MS) return
      recheck({ quiet: true })
    }
    window.addEventListener('focus', onFront)
    document.addEventListener('visibilitychange', onFront)
    return () => {
      abort.abort()
      controller.current?.abort()
      window.removeEventListener('focus', onFront)
      document.removeEventListener('visibilitychange', onFront)
    }
  }, [recheck])

  const setDefaultAgent = useCallback((id: AgentId) => {
    setPreferred(id)
    updatePreferences({ defaultAgent: id })
      .then((prefs) => setPreferred(prefs.defaultAgent))
      .catch(() => {
        // Kept for this session; the next launch falls back to the first usable agent.
      })
  }, [])

  const finishOnboarding = useCallback(() => {
    setOnboarded(true)
    try {
      window.localStorage.setItem(ONBOARDED_KEY, '1')
    } catch {
      // Not remembered; onboarding shows again on the next launch.
    }
  }, [])

  const value = useMemo<AgentsValue>(
    () => ({
      rows,
      usable: usableAgents(rows),
      rechecking,
      recheck,
      defaultAgent: effectiveDefault(preferred, rows),
      setDefaultAgent,
      needsOnboarding: needsOnboarding(onboarded, rows),
      finishOnboarding,
    }),
    [rows, rechecking, recheck, preferred, setDefaultAgent, onboarded, finishOnboarding],
  )
  return <AgentsContext.Provider value={value}>{children}</AgentsContext.Provider>
}

export function useAgents(): AgentsValue {
  const value = useContext(AgentsContext)
  if (value === null) throw new Error('useAgents() must be called inside <AgentsProvider>.')
  return value
}
