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
  DEEPSEEK_ACCOUNT,
  DSH_NAMES,
  type DshName,
  type ModelSetting,
  type ProviderId,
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

/**
 * Where the model setup is: picking a way, the browser sign-in (waiting, or how it ended
 * without a model), filling the key form, or checking the key. The sign-in endings follow
 * DSH's own account sign-in: a failure with no response from the platform reads as a
 * network problem, any other failure as a plain retry, and an attempt left open for
 * 10 minutes expires.
 */
export type ModelStep = 'choose' | 'signingIn' | 'signInFailed' | 'signInNoResponse' | 'signInExpired' | 'key' | 'checking'
/** What sits where a line used to show which agent runs it; under review. */
export type RunsOnSlot = 'none' | 'model'
/** Where the "基于 DeepSeek Harness" line sits on the onboarding page; under review. */
export type BaseLine = 'footer' | 'sub' | 'none'

export interface KeyDraft {
  provider: ProviderId
  key: string
  model: string
  url: string
}

export interface State {
  screen: Screen
  templateView: TemplateId
  /** The model everything runs on. Onboarding cannot finish without one. */
  model: ModelSetting | null
  modelStep: ModelStep
  /** The model setup is open over an existing model ("换一个" on onboarding, "换模型" in settings). */
  modelEditing: boolean
  /** The browser sign-in completes by itself only when it was started with the button, not from the prototype bar. */
  signInAuto: boolean
  keyDraft: KeyDraft
  keyError: boolean
  /** Review options for the open naming and placement questions. */
  dshName: DshName
  baseLine: BaseLine
  runsOn: RunsOnSlot
  /** P08's page name: 模型 (proposal) or the PRD's Agent. */
  settingsName: 'model' | 'agent'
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
  appSettingsTab: 'model' | 'general'
  parallel: number
  exported: boolean
  pins: boolean
  toasts: Toast[]
}

export const initialState: State = {
  screen: 'onboarding',
  templateView: 'research',
  model: null,
  modelStep: 'choose',
  modelEditing: false,
  signInAuto: false,
  keyDraft: { provider: 'deepseek', key: '', model: 'deepseek-v4-pro', url: '' },
  keyError: false,
  dshName: 'a',
  baseLine: 'footer',
  runsOn: 'none',
  settingsName: 'model',
  composerText: '',
  composerTemplate: null,
  composerSources: [],
  projectSources: [],
  composerPing: 0,
  projectCreated: false,
  goal: EXAMPLE_GOAL,
  phase: 0,
  removed: [],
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
  appSettingsTab: 'model',
  parallel: 3,
  exported: false,
  pins: false,
  toasts: [],
}

export const ACCOUNT_MODEL: ModelSetting = { via: 'account', provider: 'deepseek', model: DEEPSEEK_ACCOUNT.models[0], who: DEEPSEEK_ACCOUNT.masked }
export const KEY_MODEL: ModelSetting = { via: 'key', provider: 'openai', model: 'gpt-5.5', who: '7Qx2' }
const WRONG_KEY: KeyDraft = { provider: 'deepseek', key: 'sk-3f9a••••••••••••••••c21e', model: 'deepseek-v4-pro', url: '' }

/** Model-setup presets for the prototype bar and deep links. `keep` keeps the current model and opens the setup over it (settings). */
export type ModelPreset = 'none' | 'signingIn' | 'signInFailed' | 'signInNoResponse' | 'signInExpired' | 'key' | 'keyError' | 'account' | 'apiKey'
export function modelPreset(p: ModelPreset, keep: ModelSetting | null): Partial<State> {
  const editing = { model: keep, modelEditing: !!keep, keyError: false, signInAuto: false }
  const draft = { provider: 'deepseek' as ProviderId, key: '', model: 'deepseek-v4-pro', url: '' }
  if (p === 'none') return { model: null, modelEditing: false, modelStep: 'choose', keyError: false, keyDraft: draft }
  if (p === 'signingIn' || p === 'signInFailed' || p === 'signInNoResponse' || p === 'signInExpired') return { ...editing, modelStep: p }
  if (p === 'key') return { ...editing, modelStep: 'key', keyDraft: draft }
  if (p === 'keyError') return { ...editing, modelStep: 'key', keyError: true, keyDraft: WRONG_KEY }
  if (p === 'account') return { model: ACCOUNT_MODEL, modelEditing: false, modelStep: 'choose', keyError: false }
  return { model: KEY_MODEL, modelEditing: false, modelStep: 'choose', keyError: false }
}

/** Single-page deep links (`#page=p03a`), the same in the before and after builds of the review screenshots. */
function pageFromHash(page: string | null): Partial<State> {
  if (!page) return {}
  const project = { screen: 'project' as Screen, projectCreated: true, projectSources: ['interviews', 'brands'], model: ACCOUNT_MODEL }
  const done = { phase: FINAL_PHASE, answer: { text: '不算，只比另外 5 家', where: 'board' as AnswerWhere } }
  const pages: Record<string, Partial<State>> = {
    p02f: { screen: 'home', model: ACCOUNT_MODEL },
    p02a: { ...project, screen: 'home', phase: 0 },
    p02q: { ...project, screen: 'home', phase: 2 },
    p02o: { ...project, screen: 'home', phase: 2, inboxSel: 'other' },
    p03a: { ...project, phase: 0 },
    p03b: { ...project, phase: 2 },
    p04: { ...project, phase: 2, openLine: 'market' },
    p05: { ...project, ...done },
    p06d: { screen: 'template', model: ACCOUNT_MODEL, templateView: 'research' },
  }
  return pages[page] ?? {}
}

/**
 * Deep links for review screenshots, e.g. `#p01&model=signInExpired` or `#page=p03a&slot=model`.
 * Unknown keys are ignored; with no hash the clickable flow starts from the beginning.
 */
function stateFromHash(): Partial<State> {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const out: Partial<State> = pageFromHash(params.get('page'))
  const settings = params.has('p08')
  if (params.has('p01')) Object.assign(out, { screen: 'onboarding' })
  if (params.has('p07'))
    Object.assign(out, {
      screen: 'project',
      projectCreated: true,
      projectSources: ['interviews', 'brands'],
      model: ACCOUNT_MODEL,
      modal: 'projectSettings',
      projectSettingsTab: 'run',
    })
  if (settings) Object.assign(out, { screen: 'home', modal: 'appSettings', appSettingsTab: 'model', model: ACCOUNT_MODEL })
  const m = params.get('model') as ModelPreset | null
  if (m) Object.assign(out, modelPreset(m, settings ? ACCOUNT_MODEL : null))
  const name = params.get('name') as DshName | null
  if (name && name in DSH_NAMES) out.dshName = name
  const base = params.get('base') as BaseLine | null
  if (base) out.baseLine = base
  if (params.get('slot') === 'model') out.runsOn = 'model'
  if (params.get('page8') === 'agent') out.settingsName = 'agent'
  return out
}

// ---------- Derived simulation state ----------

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
  const [s, setS] = useState<State>(() => ({ ...initialState, ...stateFromHash() }))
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
      // Past onboarding there is always a model.
      const withModel = (p: State) => ({ model: p.model ?? ACCOUNT_MODEL, modelStep: 'choose' as ModelStep, modelEditing: false, keyError: false })
      if (step === 1) set({ ...base, screen: 'onboarding' })
      // Step 2 is a fresh install: no projects yet, so the home page shows the inbox introduction.
      if (step === 2)
        set((p) => ({
          ...base,
          ...withModel(p),
          screen: 'home',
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
        }))
      const project = (p: State) => ({
        ...base,
        ...withModel(p),
        screen: 'project' as Screen,
        projectCreated: true,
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

  // The browser sign-in comes back after a moment (prototype: it always succeeds).
  useEffect(() => {
    if (s.modelStep !== 'signingIn' || !s.signInAuto) return
    const t = window.setTimeout(() => {
      const had = stateRef.current.model
      setS((prev) => ({ ...prev, model: ACCOUNT_MODEL, modelStep: 'choose', modelEditing: false, signInAuto: false }))
      if (had) toast({ text: `已换成 DeepSeek 账号 · ${ACCOUNT_MODEL.model}` })
    }, 2600)
    return () => window.clearTimeout(t)
  }, [s.modelStep, s.signInAuto, toast])

  // Checking a key: one small request to the provider. Prototype: a key shorter than 20 characters is refused.
  useEffect(() => {
    if (s.modelStep !== 'checking') return
    const t = window.setTimeout(() => {
      const { keyDraft: d, model: had } = stateRef.current
      const key = d.key.trim()
      if (key.length < 20) {
        setS((prev) => ({ ...prev, modelStep: 'key', keyError: true }))
        return
      }
      const next: ModelSetting = { via: 'key', provider: d.provider, model: d.model.trim(), who: key.slice(-4) }
      setS((prev) => ({ ...prev, model: next, modelStep: 'choose', modelEditing: false, keyError: false }))
      if (had) toast({ text: `已换成 ${next.model}` })
    }, 1000)
    return () => window.clearTimeout(t)
  }, [s.modelStep, toast])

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
