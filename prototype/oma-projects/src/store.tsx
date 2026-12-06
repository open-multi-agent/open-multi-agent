import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  DELIVERABLES,
  EXAMPLE_GOAL,
  FINAL_PHASE,
  LINES,
  LINE_BY_ID,
  OTHER_QUESTION,
  PROJECT,
  QUESTIONS,
  SCHEDULE,
  type AgentId,
  AGENT_ORDER,
  type DeliverableId,
  type LineId,
  type LineStatus,
  type Snapshot,
  type TemplateId,
} from './data'

export type Screen = 'onboarding' | 'home' | 'project' | 'templates' | 'template'
/** The project page's main area: the plan before the run, the board while it runs, the outputs at the end. */
export type View = 'plan' | 'lines' | 'outputs'
export type Modal = null | 'projectSettings' | 'appSettings' | 'export'
/** Where a question was answered: the home inbox or the card on the board. Never both on one screen. */
export type AnswerWhere = 'inbox' | 'board'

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
  /** Sources the example project was created with; the composer is cleared once the project exists. */
  projectSources: string[]
  /** Bumped by the sidebar's "新建项目": the home composer takes focus. */
  composerPing: number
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
  /** null = follow the run: plan before start, lines while running, outputs when done. Set = the user picked one. */
  view: View | null
  /** The board card opened in place (one at a time). */
  expanded: LineId | null
  /** The line whose full record is open on the right of the project page. */
  openLine: LineId | null
  /** The full coordinator conversation is open on the right of the project page. */
  chatOpen: boolean
  /** The deliverable shown in the outputs view. */
  outputTab: DeliverableId
  /** Bumped by goAnswer(); the waiting card on the board flashes once. */
  questionPing: number
  /** The inbox item selected on the home page; null = the first one. */
  inboxSel: string | null
  /** The user has looked at the finished outputs, so "成品齐了" leaves the inbox. */
  seenDone: boolean
  /** The other project's question was answered from the inbox. */
  otherAnswered: boolean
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
  projectSources: [],
  composerPing: 0,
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
  view: null,
  expanded: null,
  openLine: null,
  chatOpen: false,
  outputTab: 'report',
  questionPing: 0,
  inboxSel: null,
  seenDone: false,
  otherAnswered: false,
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

/** The project page's main area: what the user picked, or what fits the moment. */
export function viewOf(s: State): View {
  if (s.view) return s.view
  if (!s.projectCreated || s.phase === 0) return 'plan'
  return allDone(s) ? 'outputs' : 'lines'
}

export function questionLine(s: State): 'competitors' | 'interviews' | null {
  if (!s.removed.includes('competitors')) return 'competitors'
  if (!s.removed.includes('interviews')) return 'interviews'
  return null
}

/** A question is waiting for an answer right now. */
export function asking(s: State) {
  return s.projectCreated && s.phase === 2 && !!questionLine(s) && !s.answer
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

export function running(s: State) {
  return s.projectCreated && s.phase >= 1 && !allDone(s)
}

export type LineGroup = 'waiting' | 'active' | 'queued' | 'done'

/** The board column a line sits in. Paused and stopped stay with the active ones; closed sits with the done ones. */
export function lineGroup(status: LineStatus): LineGroup {
  if (status === 'waiting') return 'waiting'
  if (status === 'queued' || status === 'proposed') return 'queued'
  if (status === 'done' || status === 'closed') return 'done'
  return 'active'
}

// ---------- Inbox (the home page) ----------

export type InboxKind = 'question' | 'plan' | 'done' | 'other'
export interface InboxItem {
  id: InboxKind
  title: string
  project: string
  sub: string
}

/** Everything that waits on the user, across projects. Empty until the first project exists. */
export function inboxItems(s: State): InboxItem[] {
  if (!s.projectCreated) return []
  const items: InboxItem[] = []
  const q = questionLine(s)
  if (asking(s) && q) items.push({ id: 'question', title: `${LINE_BY_ID[q].name}在问你`, project: PROJECT.name, sub: QUESTIONS[q].text })
  if (s.phase === 0) items.push({ id: 'plan', title: '计划等你点开始', project: PROJECT.name, sub: `协调者建议 ${activeLines(s).length} 条工作线` })
  if (!s.otherAnswered) items.push({ id: 'other', title: `${OTHER_QUESTION.line}在问你`, project: OTHER_QUESTION.project, sub: OTHER_QUESTION.text })
  if (allDone(s) && !s.seenDone) {
    const n = visibleDeliverables(s).length
    items.push({ id: 'done', title: '成品齐了', project: PROJECT.name, sub: `${n} 样都已交付，验收通过` })
  }
  return items
}

// ---------- Store ----------

interface Store {
  s: State
  set: (patch: Partial<State> | ((s: State) => Partial<State>)) => void
  toast: (t: Omit<Toast, 'id'>) => void
  dismissToast: (id: number) => void
  advance: () => void
  answer: (text: string, where: AnswerWhere) => void
  /** "去回答": go to the board and flash the waiting card. */
  goAnswer: () => void
  /** Show a deliverable in the project's outputs view. */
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
    if (asking(cur)) return
    // No toasts here: the inbox, the sidebar dot and the board carry "waiting on you",
    // and the outputs view opening carries "done".
    setS((prev) => ({ ...prev, phase: cur.phase + 1 }))
  }, [])

  const answer = useCallback<Store['answer']>((text, where) => {
    setS((prev) => (prev.phase === 2 ? { ...prev, answer: { text, where }, phase: 3, inboxSel: null } : prev))
  }, [])

  const goAnswer = useCallback(() => {
    setS((prev) => ({
      ...prev,
      screen: 'project',
      view: prev.view && prev.view !== 'lines' ? 'lines' : prev.view,
      openLine: null,
      chatOpen: false,
      questionPing: prev.questionPing + 1,
    }))
  }, [])

  const openPreview = useCallback((id: DeliverableId) => {
    setS((prev) => ({ ...prev, view: 'outputs', outputTab: id, openLine: null, chatOpen: false, expanded: null }))
  }, [])

  const createProject = useCallback(() => {
    setS((prev) => ({
      ...prev,
      screen: 'project',
      projectCreated: true,
      goal: prev.composerText.trim() || EXAMPLE_GOAL,
      projectSources: prev.composerSources,
      composerText: '',
      composerTemplate: null,
      composerSources: [],
      phase: 0,
      view: null,
      expanded: null,
      openLine: null,
      chatOpen: false,
      seenDone: false,
      agents: usableAgents(prev),
    }))
  }, [])

  const reset = useCallback(() => setS({ ...initialState, pins: stateRef.current.pins }), [])

  // Jump to a step of the core flow from the prototype bar.
  const goToStep = useCallback(
    (step: number) => {
      const base = {
        modal: null as Modal,
        openLine: null,
        chatOpen: false,
        expanded: null,
        paused: false,
        stopped: [],
        closed: [],
        rerunning: null,
        view: null,
        inboxSel: null,
      }
      if (step === 1) set({ ...base, screen: 'onboarding' })
      // Step 2 is a fresh install: no projects yet, so the home page shows the inbox introduction.
      if (step === 2)
        set({
          ...base,
          screen: 'home',
          scanned: true,
          projectCreated: false,
          phase: 0,
          answer: null,
          removed: [],
          seenDone: false,
          otherAnswered: false,
          composerTemplate: null,
          composerText: '',
          composerSources: [],
          projectSources: [],
        })
      const project = (p: State) => ({
        ...base,
        screen: 'project' as Screen,
        projectCreated: true,
        scanned: true,
        agents: usableAgents(p),
        projectSources: p.projectSources.length ? p.projectSources : ['interviews', 'brands'],
        composerText: '',
        composerTemplate: null,
        composerSources: [],
      })
      if (step === 3) set((p) => ({ ...project(p), phase: 0, answer: null, seenDone: false }))
      if (step === 4) set((p) => ({ ...project(p), phase: 1, answer: null, seenDone: false }))
      if (step === 5) set((p) => ({ ...project(p), phase: 2, answer: null, seenDone: false }))
      if (step === 6)
        set((p) => ({
          ...project(p),
          phase: FINAL_PHASE,
          answer: p.answer ?? { text: '不算，只比另外 5 家', where: 'board' },
        }))
    },
    [set],
  )

  // The run goes on wherever the user is: walking away is the point of the inbox.
  useEffect(() => {
    if (!s.projectCreated || s.paused || s.screen === 'onboarding') return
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
