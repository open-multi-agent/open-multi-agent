import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { listProjects, type ProjectSummary } from '@/api/projects'

export type ProjectsState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly root: string; readonly projects: readonly ProjectSummary[] }
  | { readonly status: 'unavailable' }

/** Tabs of the app settings window (P08). */
export type AppSettingsTab = 'agents' | 'general'

interface ShellValue {
  /** The project list the sidebar shows. */
  readonly projects: ProjectsState
  /** Read the project list again, for example after creating a project. */
  readonly refreshProjects: () => void
  readonly settings: { readonly open: boolean; readonly tab: AppSettingsTab }
  readonly openSettings: (tab?: AppSettingsTab) => void
  readonly closeSettings: () => void
  readonly setSettingsTab: (tab: AppSettingsTab) => void
  /** Goes up by one each time the user picks "New project"; the home screen focuses its composer when it changes. */
  readonly newProjectRequest: number
  readonly requestNewProject: () => void
}

const ShellContext = createContext<ShellValue | null>(null)

/** App-wide state that lives outside any one screen: the project list, the settings window, and sidebar requests. */
export function ShellProvider({ children }: { children: ReactNode }) {
  const [projects, setProjects] = useState<ProjectsState>({ status: 'loading' })
  const [reload, setReload] = useState(0)
  const [settings, setSettings] = useState<{ open: boolean; tab: AppSettingsTab }>({ open: false, tab: 'agents' })
  const [newProjectRequest, setNewProjectRequest] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    listProjects(controller.signal)
      .then((list) => setProjects({ status: 'ready', root: list.root, projects: list.projects }))
      .catch(() => {
        if (!controller.signal.aborted) setProjects({ status: 'unavailable' })
      })
    return () => controller.abort()
  }, [reload])

  const refreshProjects = useCallback(() => setReload((n) => n + 1), [])
  const openSettings = useCallback((tab?: AppSettingsTab) => setSettings((cur) => ({ open: true, tab: tab ?? cur.tab })), [])
  const closeSettings = useCallback(() => setSettings((cur) => ({ ...cur, open: false })), [])
  const setSettingsTab = useCallback((tab: AppSettingsTab) => setSettings((cur) => ({ ...cur, tab })), [])
  const requestNewProject = useCallback(() => setNewProjectRequest((n) => n + 1), [])

  const value = useMemo<ShellValue>(
    () => ({ projects, refreshProjects, settings, openSettings, closeSettings, setSettingsTab, newProjectRequest, requestNewProject }),
    [projects, refreshProjects, settings, openSettings, closeSettings, setSettingsTab, newProjectRequest, requestNewProject],
  )
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>
}

export function useShell(): ShellValue {
  const value = useContext(ShellContext)
  if (value === null) throw new Error('useShell() must be called inside <ShellProvider>.')
  return value
}
