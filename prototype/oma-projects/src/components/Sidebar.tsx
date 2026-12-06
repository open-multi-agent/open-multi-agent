import { Inbox, LayoutTemplate, PanelLeft, Plus, Search, Settings } from 'lucide-react'
import { OTHER_PROJECTS, PROJECT } from '@/data'
import { asking, inboxItems, useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Logo } from './common'

function Row({
  icon,
  label,
  active,
  onClick,
  trailing,
  dim,
}: {
  icon?: React.ReactNode
  label: string
  active?: boolean
  onClick: () => void
  trailing?: React.ReactNode
  dim?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-accent',
        active ? 'bg-selected font-medium text-foreground hover:bg-selected' : dim ? 'text-foreground/80' : 'text-foreground',
      )}
    >
      {icon && <span className="text-muted-foreground">{icon}</span>}
      <span className="truncate">{label}</span>
      {trailing && <span className="ml-auto flex shrink-0 items-center">{trailing}</span>}
    </button>
  )
}

// Rows only mark exceptions: an amber dot when something waits on you, grey text when paused.
const waitingDot = <span className="size-1.5 rounded-full bg-warn" aria-label="等你处理" />

export function Sidebar() {
  const { s, set, toast } = useStore()
  const inProject = s.screen === 'project'
  const inbox = inboxItems(s).length

  return (
    <aside className="flex w-[220px] shrink-0 flex-col border-r bg-sidebar">
      {/* Window chrome: traffic lights, as on a macOS desktop app. */}
      <div className="flex h-[52px] shrink-0 items-center gap-2 px-4">
        <span className="size-3 rounded-full bg-[#ff5f57]" />
        <span className="size-3 rounded-full bg-[#febc2e]" />
        <span className="size-3 rounded-full bg-[#28c840]" />
        <PanelLeft className="ml-auto size-4 text-subtle" />
      </div>

      <div className="flex items-center gap-2 px-4 pb-3">
        <Logo className="size-5" />
        <span className="text-[13px] font-semibold">OMA Projects</span>
      </div>

      <nav className="space-y-px px-2">
        <Row
          icon={<Plus className="size-4" />}
          label="新建项目"
          onClick={() => set((p) => ({ screen: 'home', modal: null, composerPing: p.composerPing + 1 }))}
        />
        <Row
          icon={<Inbox className="size-4" />}
          label="收件箱"
          active={s.screen === 'home'}
          onClick={() => set({ screen: 'home', modal: null })}
          trailing={inbox > 0 ? <span className="text-xs text-warn-ink tabular-nums">{inbox}</span> : null}
        />
        <Row icon={<Search className="size-4" />} label="搜索" onClick={() => toast({ text: '原型里没做搜索' })} />
        <Row
          icon={<LayoutTemplate className="size-4" />}
          label="模板"
          active={s.screen === 'templates' || s.screen === 'template'}
          onClick={() => set({ screen: 'templates', modal: null })}
        />
      </nav>

      <div className="mt-6 px-4 pb-1 text-[11px] font-semibold text-muted-foreground">项目</div>
      <div className="thin-scroll flex-1 space-y-px overflow-y-auto px-2">
        {/* A fresh install has no projects; the sample projects appear with the first one. */}
        {!s.projectCreated && <p className="px-2 py-1 text-[13px] text-subtle">还没有项目</p>}
        {s.projectCreated && (
          <Row
            label={PROJECT.name}
            active={inProject}
            onClick={() => set({ screen: 'project', modal: null })}
            trailing={asking(s) ? waitingDot : s.paused ? <span className="text-xs text-subtle">已暂停</span> : null}
          />
        )}
        {s.projectCreated &&
          OTHER_PROJECTS.map((p) => (
            <Row
              key={p.name}
              label={p.name}
              dim
              onClick={() => toast({ text: `原型里只能打开「${PROJECT.name}」` })}
              trailing={
                p.waiting > 0 && !s.otherAnswered ? waitingDot : p.state === '已暂停' ? <span className="text-xs text-subtle">已暂停</span> : null
              }
            />
          ))}
      </div>

      <div className="p-2">
        <Row icon={<Settings className="size-4" />} label="设置" onClick={() => set({ modal: 'appSettings', appSettingsTab: 'agents' })} />
      </div>
    </aside>
  )
}
