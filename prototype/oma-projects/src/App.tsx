import { useState } from 'react'
import { X } from 'lucide-react'
import { StoreProvider, useStore } from './store'
import { cn } from './lib/utils'
import { TooltipProvider } from './components/ui/tooltip'
import { HintBar, ProtoBar } from './components/ProtoBar'
import { Sidebar } from './components/Sidebar'
import { Onboarding } from './screens/Onboarding'
import { Home } from './screens/Home'
import { Project } from './screens/Project'
import { TemplateDetail, TemplateList } from './screens/Templates'
import { ExportDialog, FullPreview } from './screens/Deliverables'
import { AppSettings, ProjectSettings } from './screens/Settings'

function Toasts() {
  const { s, dismissToast } = useStore()
  return (
    <div className="pointer-events-none absolute right-4 bottom-4 z-50 flex w-[340px] flex-col gap-2">
      {s.toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className={cn(
            'fade-up pointer-events-auto flex items-start gap-2 rounded-lg border bg-popover px-3.5 py-2.5 text-sm shadow-lg',
            t.tone === 'warn' && 'border-warn/50',
            t.tone === 'brand' && 'border-brand/40',
          )}
        >
          <span className={cn('mt-1.5 size-2 shrink-0 rounded-full', t.tone === 'warn' ? 'bg-warn' : t.tone === 'brand' ? 'bg-brand' : 'bg-muted-foreground')} />
          <span className="flex-1">{t.text}</span>
          {t.action && (
            <button
              type="button"
              className="shrink-0 font-medium text-foreground underline underline-offset-2"
              onClick={() => {
                t.action!.run()
                dismissToast(t.id)
              }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" aria-label="关闭通知" onClick={() => dismissToast(t.id)} className="shrink-0 text-muted-foreground hover:text-foreground">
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
          <div className="flex h-11 shrink-0 items-center gap-2 px-3.5">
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
