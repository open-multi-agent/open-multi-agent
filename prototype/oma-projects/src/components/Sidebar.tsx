import { LayoutTemplate, PanelLeft, Plus, Search, Settings } from 'lucide-react'
import { AGENT_ORDER, AGENTS, OTHER_PROJECTS, PROJECT } from '@/data'
import { questionLine, useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Logo } from './common'

function NavItem({ icon, label, active, onClick }: { icon: React.ReactNode; label: string; active?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm text-foreground/85 hover:bg-accent',
        active && 'bg-accent font-medium text-foreground',
      )}
    >
      {icon}
      {label}
    </button>
  )
}

export function Sidebar() {
  const { s, set, toast } = useStore()
  const waiting = s.projectCreated && s.phase === 2 && questionLine(s) ? 1 : 0
  const inProject = s.screen === 'project'
  const dshOk = s.dshLoggedIn

  return (
    <aside className="flex w-[240px] shrink-0 flex-col border-r bg-sidebar">
      {/* Window chrome: traffic lights, as on a macOS desktop app. */}
      <div className="flex h-11 items-center gap-2 px-3.5">
        <span className="size-3 rounded-full bg-[#ff5f57]" />
        <span className="size-3 rounded-full bg-[#febc2e]" />
        <span className="size-3 rounded-full bg-[#28c840]" />
        <PanelLeft className="ml-auto size-4 text-muted-foreground" />
      </div>

      <div className="flex items-center gap-2 px-3.5 pb-3">
        <Logo className="size-6" />
        <span className="text-[15px] font-semibold tracking-tight">OMA Projects</span>
      </div>

      <nav className="space-y-0.5 px-2">
        <NavItem icon={<Plus className="size-4" />} label="新建项目" active={s.screen === 'home'} onClick={() => set({ screen: 'home', modal: null })} />
        <NavItem
          icon={<LayoutTemplate className="size-4" />}
          label="模板库"
          active={s.screen === 'templates' || s.screen === 'template'}
          onClick={() => set({ screen: 'templates', modal: null })}
        />
        <NavItem icon={<Search className="size-4" />} label="搜索" onClick={() => toast({ text: '原型里没做搜索' })} />
      </nav>

      <div className="mt-5 px-3.5 pb-1 text-xs text-muted-foreground">项目</div>
      <div className="thin-scroll flex-1 space-y-0.5 overflow-y-auto px-2">
        {s.projectCreated && (
          <button
            type="button"
            onClick={() => set({ screen: 'project', modal: null })}
            className={cn('flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent', inProject && 'bg-accent font-medium')}
          >
            <span className="truncate">{PROJECT.name}</span>
            {waiting > 0 && (
              <span className="ml-auto inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-warn px-1 text-[11px] font-semibold text-white">
                {waiting}
              </span>
            )}
          </button>
        )}
        {OTHER_PROJECTS.map((p) => (
          <button
            key={p.name}
            type="button"
            onClick={() => toast({ text: `「${p.name}」是示例项目，原型里只能点开「${PROJECT.name}」` })}
            className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-foreground/80 hover:bg-accent"
          >
            <span className="truncate">{p.name}</span>
            {p.waiting > 0 ? (
              <span className="ml-auto inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-warn px-1 text-[11px] font-semibold text-white">
                {p.waiting}
              </span>
            ) : (
              <span className="ml-auto text-[11px] text-muted-foreground">{p.state}</span>
            )}
          </button>
        ))}
      </div>

      {/* Which local agents are connected: the first difference, always in sight. */}
      <button
        type="button"
        onClick={() => set({ modal: 'appSettings', appSettingsTab: 'agents' })}
        className="m-2 rounded-lg border bg-background p-2.5 text-left hover:bg-accent/60"
      >
        <div className="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
          <span>本机 Agent</span>
          <Settings className="size-3.5" />
        </div>
        <div className="space-y-1">
          {AGENT_ORDER.map((id) => {
            const ok = id !== 'dsh' || dshOk
            return (
              <div key={id} className="flex items-center gap-2 text-xs">
                <span className={cn('size-1.5 rounded-full', ok ? 'bg-brand' : 'bg-warn')} />
                <span className="text-foreground/85">{AGENTS[id].name}</span>
                <span className="ml-auto text-muted-foreground">{ok ? '可用' : '未登录'}</span>
              </div>
            )
          })}
        </div>
      </button>
    </aside>
  )
}
