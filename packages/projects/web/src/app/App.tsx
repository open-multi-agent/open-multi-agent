import type { ReactNode } from 'react'
import { matchRoute, Redirect, Route, useLocation, useRouter } from 'wouter'
import { AgentsProvider, useAgents } from '@/agents/AgentsProvider'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ONBOARDING_PATH } from '@/pages/onboarding/routes'
import { AppSettings } from '@/settings/AppSettings'
import { pageRoutes, type PageRoute } from './routes'
import { ShellProvider } from './shell'
import { Sidebar } from './Sidebar'
import { ToastProvider } from './toast'

/** The sidebar beside the current screen. The sidebar stays mounted while screens change. */
function AppLayout({ children }: { children: ReactNode }) {
  return (
    <div className="relative flex h-full min-w-[1180px] overflow-hidden">
      <Sidebar />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</main>
    </div>
  )
}

/** A screen that takes the whole window, such as onboarding. */
function BareLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-w-[1180px] flex-col bg-background">
      {/* Room for the window's title bar, where the desktop shell draws its controls. */}
      <div className="h-[52px] shrink-0" />
      {children}
    </div>
  )
}

function Screens() {
  const [location] = useLocation()
  const { parser } = useRouter()
  const { needsOnboarding } = useAgents()
  // No screen opens until an agent can run work; onboarding is where that gets fixed.
  if (needsOnboarding && location !== ONBOARDING_PATH) return <Redirect to={ONBOARDING_PATH} replace />
  const route: PageRoute | undefined = pageRoutes.find((candidate) => matchRoute(parser, candidate.path, location)[0])
  if (route === undefined) return <Redirect to="/" replace />
  const screen = <Route path={route.path} component={route.component} />
  return route.layout === 'bare' ? <BareLayout>{screen}</BareLayout> : <AppLayout>{screen}</AppLayout>
}

export function App() {
  return (
    <TooltipProvider delayDuration={300}>
      <ToastProvider>
        <ShellProvider>
          <AgentsProvider>
            <Screens />
            {/* Outside the layouts, so any screen can open it. */}
            <AppSettings />
          </AgentsProvider>
        </ShellProvider>
      </ToastProvider>
    </TooltipProvider>
  )
}
