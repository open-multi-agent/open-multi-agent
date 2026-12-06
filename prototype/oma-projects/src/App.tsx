import { useState } from 'react'
import { X } from 'lucide-react'
import { StoreProvider, useStore } from './store'
import { TooltipProvider } from './components/ui/tooltip'
import { HintBar, ProtoBar } from './components/ProtoBar'
import { Sidebar } from './components/Sidebar'
import { Onboarding } from './screens/Onboarding'
import { Home } from './screens/Home'
import { Project } from './screens/Project'
import { TemplateDetail, TemplateList } from './screens/Templates'
import { ExportDialog, FullPreview } from './screens/Deliverables'
import { AppSettings, ProjectSettings } from './screens/Settings'

// Toasts are receipts for something the user did (exported, rerun finished): ink, one line, no colour.
function Toasts() {
  const { s, dismissToast } = useStore()
  return (
    <div className="pointer-events-none absolute bottom-5 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
      {s.toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className="fade-up pointer-events-auto flex h-9 items-center gap-3 rounded-lg bg-primary pr-2 pl-3.5 text-[13px] text-primary-foreground shadow-float"
        >
          <span className="whitespace-nowrap">{t.text}</span>
          {t.action && (
            <button
              type="button"
              className="whitespace-nowrap font-medium underline underline-offset-2"
              onClick={() => {
                t.action!.run()
                dismissToast(t.id)
              }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" aria-label="关闭" onClick={() => dismissToast(t.id)} className="opacity-60 hover:opacity-100">
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  )
}

function Window() {
  const { s } = useStore()
  const [win, setWin] = useState<HTMLDivElement | null>(null)
  let main: React.ReactNode
  if (s.screen === 'home') main = <Home />
  else if (s.screen === 'project') main = <Project />
  else if (s.screen === 'templates') main = <TemplateList />
  else if (s.screen === 'template') main = <TemplateDetail />
  return (
    <div ref={setWin} className="relative flex min-h-0 flex-1 overflow-hidden">
      {s.screen === 'onboarding' ? (
        <div className="flex flex-1 flex-col bg-background">
          <div className="flex h-[52px] shrink-0 items-center gap-2 px-4">
            <span className="size-3 rounded-full bg-[#ff5f57]" />
            <span className="size-3 rounded-full bg-[#febc2e]" />
            <span className="size-3 rounded-full bg-[#28c840]" />
          </div>
          <Onboarding />
        </div>
      ) : (
        <>
          <Sidebar />
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">{main}</main>
        </>
      )}
      <FullPreview />
      <ExportDialog container={win} />
      <ProjectSettings container={win} />
      <AppSettings container={win} />
      <Toasts />
    </div>
  )
}

export function App() {
  return (
    <StoreProvider>
      <TooltipProvider delayDuration={300}>
        <div className="flex h-full min-w-[1180px] flex-col">
          <ProtoBar />
          <HintBar />
          <Window />
        </div>
      </TooltipProvider>
    </StoreProvider>
  )
}
