import type { ReactNode } from 'react'
import { Inbox, LayoutTemplate, Plus, Search, Settings } from 'lucide-react'
import { matchRoute, useLocation, useRouter } from 'wouter'
import { Logo } from '@/components/common'
import { useI18n } from '@/i18n/I18nProvider'
import { cn } from '@/lib/utils'
import { pageRoutes } from './routes'
import { useShell } from './shell'

function Row({
  icon,
  label,
  active,
  disabled,
  onClick,
  trailing,
}: {
  icon?: ReactNode
  label: string
  active?: boolean
  disabled?: boolean
  onClick?: () => void
  trailing?: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-foreground hover:bg-accent disabled:pointer-events-none disabled:text-subtle',
        active && 'bg-selected font-medium hover:bg-selected',
      )}
    >
      {icon && <span className={disabled ? 'text-subtle' : 'text-muted-foreground'}>{icon}</span>}
      <span className="truncate">{label}</span>
      {trailing && <span className="ml-auto flex shrink-0 items-center">{trailing}</span>}
    </button>
  )
}

export function Sidebar() {
  const { t } = useI18n()
  const [location, navigate] = useLocation()
  const { projects, openSettings, requestNewProject } = useShell()
  const { parser } = useRouter()
  // A row whose screen is not built yet stays disabled instead of bouncing back to the inbox.
  const opens = (path: string) => pageRoutes.some((route) => matchRoute(parser, route.path, path)[0])

  return (
    <aside className="flex w-[220px] shrink-0 flex-col border-r bg-sidebar">
      {/* Room for the window's title bar, where the desktop shell draws its controls. */}
      <div className="h-[52px] shrink-0" />

      <div className="flex items-center gap-2 px-4 pb-3">
        <Logo className="size-5" />
        <span className="text-[13px] font-semibold">{t('app.name')}</span>
      </div>

      <nav className="space-y-px px-2">
        <Row
          icon={<Plus className="size-4" />}
          label={t('nav.newProject')}
          onClick={() => {
            navigate('/')
            requestNewProject()
          }}
        />
        <Row icon={<Inbox className="size-4" />} label={t('nav.inbox')} active={location === '/'} onClick={() => navigate('/')} />
        <Row icon={<Search className="size-4" />} label={t('nav.search')} disabled={!opens('/search')} onClick={() => navigate('/search')} />
        <Row
          icon={<LayoutTemplate className="size-4" />}
          label={t('nav.templates')}
          active={location === '/templates' || location.startsWith('/templates/')}
          disabled={!opens('/templates')}
          onClick={() => navigate('/templates')}
        />
      </nav>

      <div className="mt-6 px-4 pb-1 text-[11px] font-semibold text-muted-foreground">{t('nav.projects')}</div>
      <div className="thin-scroll flex-1 space-y-px overflow-y-auto px-2">
        {projects.status === 'ready' && projects.projects.length === 0 && <p className="px-2 py-1 text-[13px] text-subtle">{t('nav.noProjects')}</p>}
        {projects.status === 'ready' &&
          projects.projects.map((project) => {
            const path = `/projects/${encodeURIComponent(project.id)}`
            return (
              <Row
                key={project.id}
                label={project.name}
                active={location === path || location.startsWith(`${path}/`)}
                disabled={!opens(path)}
                onClick={() => navigate(path)}
              />
            )
          })}
      </div>

      <div className="p-2">
        <Row icon={<Settings className="size-4" />} label={t('nav.settings')} onClick={() => openSettings('agents')} />
      </div>
    </aside>
  )
}
