import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  DELIVERABLES,
  EXAMPLE_GOAL,
  FINAL_PHASE,
  LINES,
  LINE_BY_ID,
  SCHEDULE,
  type AgentId,
  AGENT_ORDER,
  type DeliverableId,
  type LineId,
  type Snapshot,
  type TemplateId,
} from './data'

export type Screen = 'onboarding' | 'home' | 'project' | 'templates' | 'template'
export type RightTab = 'lines' | 'outputs' | 'context'
export type Modal = null | 'projectSettings' | 'appSettings' | 'export'
/** 'overview' is accepted for compatibility; the design answers only in chat or in the line detail. */
export type AnswerWhere = 'chat' | 'detail' | 'overview'

export interface Toast {
  id: number
  text: string
  /** @deprecated toasts are a single ink style now */
  tone?: 'warn' | 'brand'
  action?: { label: string; run: () => void }
}

export interface State {
  screen: Screen
  templateView: TemplateId
  scanned: boolean
  dshLoggedIn: boolean
  composerText: string
  composerTemplate: TemplateId | null
  composerSources: string[]
  projectCreated: boolean
  goal: string
  phase: number
  removed: LineId[]
  agents: Record<LineId, AgentId>
  stopped: LineId[]
  closed: LineId[]
  paused: boolean
  answer: { text: string; where: AnswerWhere } | null
  rerunning: LineId | null
  chatExtra: { key: number; text: string; reply: string }[]
  lineExtra: Partial<Record<LineId, { text: string; reply: string }[]>>
  /** null = follow the run: outputs before start, lines while running, outputs when done. */
  rightTab: RightTab | null
  openLine: LineId | null
  /** Non-null = the full-width preview of this deliverable is open. */
  openDeliverable: DeliverableId | null
  /** Bumped by goAnswer(); the chat scrolls the docked question card into view. */
  questionPing: number
  modal: Modal
  projectSettingsTab: 'general' | 'memory' | 'run' | 'advanced'
  appSettingsTab: 'agents' | 'general'
  parallel: number
  exported: boolean
  pins: boolean
  toasts: Toast[]
}

const initialAgents = Object.fromEntries(LINES.map((l) => [l.id, l.agent])) as Record<LineId, AgentId>

export const initialState: State = {
  screen: 'onboarding',
  templateView: 'research',
  scanned: false,
  dshLoggedIn: false,
  composerText: '',
  composerTemplate: null,
  composerSources: [],
  projectCreated: false,
  goal: EXAMPLE_GOAL,
  phase: 0,
  removed: [],
  agents: initialAgents,
  stopped: [],
  closed: [],
  paused: false,
  answer: null,
  rerunning: null,
  chatExtra: [],
  lineExtra: {},
  rightTab: null,
  openLine: null,
  openDeliverable: null,
  questionPing: 0,
  modal: null,
  projectSettingsTab: 'general',
  appSettingsTab: 'agents',
  parallel: 3,
  exported: false,
  pins: false,
  toasts: [],
}

// ---------- Derived simulation state ----------

/** Agents the user can pick: DeepSeek Harness only after it is signed in on the onboarding page. */
export function availableAgents(s: Pick<State, 'dshLoggedIn'>): AgentId[] {
  return AGENT_ORDER.filter((a) => a !== 'dsh' || s.dshLoggedIn)
}

/** Replace agents that are not available with one that is (Codex first, then Claude Code). */
function usableAgents(s: Pick<State, 'dshLoggedIn' | 'agents'>): Record<LineId, AgentId> {
  const ok = availableAgents(s)
  const fallback = ok.includes('codex') ? 'codex' : ok[0]
  return Object.fromEntries(Object.entries(s.agents).map(([k, v]) => [k, ok.includes(v) ? v : fallback])) as Record<LineId, AgentId>
}

/** The right panel's tab: what the user picked, or what fits the moment. */
export function rightTabOf(s: State): RightTab {
  if (s.rightTab) return s.rightTab
  if (!s.projectCreated || s.phase === 0) return 'outputs'
  return allDone(s) ? 'outputs' : 'lines'
}

export function questionLine(s: State): 'competitors' | 'interviews' | null {
  if (!s.removed.includes('competitors')) return 'competitors'
  if (!s.removed.includes('interviews')) return 'interviews'
  return null
}

export function activeLines(s: State) {
  return LINES.filter((l) => !s.removed.includes(l.id))
}

export function snapshot(s: State, id: LineId): Snapshot | null {
  if (s.removed.includes(id)) return null
  let sn: Snapshot = { ...SCHEDULE[id][s.phase] }
  const q = questionLine(s)
  if (s.phase === 2 && q === 'interviews' && id === 'interviews') sn = { status: 'waiting', step: 3, elapsed: '5 分钟' }
  if (id === 'report' && s.phase >= 1) {
    const deps = LINE_BY_ID.report.deps.filter((d) => !s.removed.includes(d) && !s.closed.includes(d))
    const blocked = deps.some((d) => snapshot(s, d)?.status !== 'done')
    if (blocked) sn = { status: 'queued', step: 0, elapsed: '' }
  }
  if (s.closed.includes(id)) return { ...sn, status: 'closed' }
  if (s.rerunning === id) return { status: 'running', step: 1, elapsed: '刚刚', doing: '重跑中：读 上一次的成品和验收意见' }
  if (s.stopped.includes(id) && sn.status !== 'done' && sn.status !== 'queued') return { ...sn, status: 'stopped' }
  if (s.paused && (sn.status === 'running' || sn.status === 'checking')) return { ...sn, status: 'paused' }
  return sn
}

export type DeliverableStatus = 'delivered' | 'missing' | 'failed'

export function deliverableStatus(s: State, id: DeliverableId): DeliverableStatus {
  const d = DELIVERABLES.find((x) => x.id === id)!
  if (!s.projectCreated || s.phase === 0) return 'missing'
  const sn = snapshot(s, d.from)
  if (!sn) return 'missing'
  if (id === 'interviews' && sn.retry) return 'failed'
  return sn.status === 'done' ? 'delivered' : 'missing'
}

export function visibleDeliverables(s: State) {
  return DELIVERABLES.filter((d) => !s.removed.includes(d.from))
}

export function allDone(s: State) {
  return s.phase >= 1 && activeLines(s).every((l) => s.closed.includes(l.id) || snapshot(s, l.id)?.status === 'done')
}

// ---------- Store ----------

interface Store {
  s: State
  set: (patch: Partial<State> | ((s: State) => Partial<State>)) => void
  toast: (t: Omit<Toast, 'id'>) => void
  dismissToast: (id: number) => void
  advance: () => void
  answer: (text: string, where: AnswerWhere) => void
  /** "去回答": close the line detail and bring the docked question card into view. */
  goAnswer: () => void
  openPreview: (id: DeliverableId) => void
  createProject: () => void
  goToStep: (step: number) => void
  reset: () => void
}

const Ctx = createContext<Store | null>(null)

export function StoreProvider({ children }: { children: ReactNode }) {
  const [s, setS] = useState<State>(initialState)
  const toastId = useRef(1)
  const stateRef = useRef(s)
  stateRef.current = s

  const set = useCallback<Store['set']>((patch) => {
    setS((prev) => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))
  }, [])

  const toast = useCallback<Store['toast']>((t) => {
    const id = toastId.current++
    setS((prev) => ({ ...prev, toasts: [...prev.toasts.slice(-2), { ...t, id }] }))
    window.setTimeout(() => setS((prev) => ({ ...prev, toasts: prev.toasts.filter((x) => x.id !== id) })), 6000)
  }, [])

  const dismissToast = useCallback((id: number) => {
    setS((prev) => ({ ...prev, toasts: prev.toasts.filter((x) => x.id !== id) }))
  }, [])

  const advance = useCallback(() => {
    const cur = stateRef.current
    if (cur.phase >= FINAL_PHASE) return
    if (cur.phase === 2 && questionLine(cur) && !cur.answer) return
    // No toasts here: the sidebar dot and the docked question card carry "waiting on you",
    // and the outputs tab opening carries "done".
    setS((prev) => ({ ...prev, phase: cur.phase + 1 }))
  }, [])

  const answer = useCallback<Store['answer']>((text, where) => {
    setS((prev) => (prev.phase === 2 ? { ...prev, answer: { text, where }, phase: 3 } : prev))
  }, [])

  const goAnswer = useCallback(() => {
    setS((prev) => ({ ...prev, openLine: null, openDeliverable: null, questionPing: prev.questionPing + 1 }))
  }, [])

  const openPreview = useCallback((id: DeliverableId) => {
    setS((prev) => ({ ...prev, openDeliverable: id }))
  }, [])

  const createProject = useCallback(() => {
    setS((prev) => ({
      ...prev,
      screen: 'project',
      projectCreated: true,
      goal: prev.composerText.trim() || EXAMPLE_GOAL,
      phase: 0,
      rightTab: null,
      openLine: null,
      openDeliverable: null,
      agents: usableAgents(prev),
    }))
  }, [])

  const reset = useCallback(() => setS({ ...initialState, pins: stateRef.current.pins }), [])

  // Jump to a step of the core flow from the prototype bar.
  const goToStep = useCallback(
    (step: number) => {
      const base = { modal: null as Modal, openLine: null, openDeliverable: null, paused: false, stopped: [], closed: [], rerunning: null, rightTab: null }
      if (step === 1) set({ ...base, screen: 'onboarding' })
      if (step === 2) set({ ...base, screen: 'home', composerTemplate: 'research', composerText: EXAMPLE_GOAL, composerSources: [] })
      const project = (p: State) => ({
        ...base,
        screen: 'project' as Screen,
        projectCreated: true,
        scanned: true,
        agents: usableAgents(p),
        composerSources: p.composerSources.length ? p.composerSources : ['interviews', 'brands'],
      })
      if (step === 3) set((p) => ({ ...project(p), phase: 0, answer: null }))
      if (step === 4) set((p) => ({ ...project(p), phase: 1, answer: null }))
      if (step === 5) set((p) => ({ ...project(p), phase: 2, answer: null }))
      if (step === 6)
        set((p) => ({
          ...project(p),
          phase: FINAL_PHASE,
          answer: p.answer ?? { text: '不算，只比另外 5 家', where: 'chat' },
        }))
    },
    [set],
  )

  // Auto-advance the simulation while the project page is open.
  useEffect(() => {
    if (s.screen !== 'project' || s.paused || !s.projectCreated) return
    let delay: number | null = null
    if (s.phase === 1) delay = 4500
    else if (s.phase === 2 && !questionLine(s)) delay = 800
    else if (s.phase >= 3 && s.phase < FINAL_PHASE) delay = 2600
    if (delay == null) return
    const t = window.setTimeout(advance, delay)
    return () => window.clearTimeout(t)
  }, [s.phase, s.screen, s.paused, s.projectCreated, s.removed, advance])

  // A rerun finishes after a moment.
  useEffect(() => {
    if (!s.rerunning) return
    const id = s.rerunning
    const t = window.setTimeout(() => {
      setS((prev) => ({ ...prev, rerunning: null }))
      toast({ text: `${LINE_BY_ID[id].name}重跑完成，验收通过` })
    }, 3200)
    return () => window.clearTimeout(t)
  }, [s.rerunning, toast])

  const value = useMemo(
    () => ({ s, set, toast, dismissToast, advance, answer, goAnswer, openPreview, createProject, goToStep, reset }),
    [s, set, toast, dismissToast, advance, answer, goAnswer, openPreview, createProject, goToStep, reset],
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useStore() {
  const v = useContext(Ctx)
  if (!v) throw new Error('useStore outside StoreProvider')
  return v
}
