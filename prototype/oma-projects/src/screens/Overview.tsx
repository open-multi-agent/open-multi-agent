import { useState } from 'react'
import { ChevronDown, Folder, Maximize2, Plus, Search } from 'lucide-react'
import { LINE_BY_ID, PROJECT, RECENT_SOURCES, type LineId, type LineStatus } from '@/data'
import { activeLines, deliverableStatus, questionLine, snapshot, useStore, visibleDeliverables } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { AgentChip, StatusIcon } from '@/components/common'
import { QuestionCard } from '@/components/Question'
import { LineDetail } from './LineDetail'
import { Deliverables, DeliverablePreview } from './Deliverables'
import { SourceIcon } from './Home'

const GROUPS: { key: string; label: string; match: LineStatus[] }[] = [
  { key: 'waiting', label: '等你处理', match: ['waiting'] },
  { key: 'running', label: '进行中', match: ['running', 'checking', 'paused', 'stopped'] },
  { key: 'queued', label: '排队中', match: ['queued'] },
  { key: 'done', label: '已完成', match: ['done'] },
  { key: 'closed', label: '已关闭', match: ['closed'] },
]

function LineRow({ id }: { id: LineId }) {
  const { s, set } = useStore()
  const l = LINE_BY_ID[id]
  const sn = snapshot(s, id)!
  const total = l.steps.length
  const waitingOn = l.deps.filter((d) => !s.removed.includes(d) && snapshot(s, d)?.status !== 'done').map((d) => LINE_BY_ID[d].name)

  let sub: string
  if (sn.status === 'queued') sub = `等「${waitingOn.join('、')}」做完`
  else if (sn.status === 'waiting') sub = 'Agent 在问你一个问题'
  else if (sn.status === 'done') sub = `验收通过 · ${l.outputs.length} 个成品`
  else if (sn.status === 'stopped') sub = '你停下了这条'
  else if (sn.status === 'paused') sub = '项目已暂停'
  else sub = sn.doing ?? l.steps[Math.min(sn.step, total - 1)].text

  return (
    <div className="rounded-lg hover:bg-accent/60">
      <button type="button" onClick={() => set({ openLine: id })} className="flex w-full items-start gap-2.5 px-2.5 py-2 text-left">
        <StatusIcon status={sn.status} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{l.name}</span>
            <AgentChip id={s.agents[id]} size="xs" className="ml-auto" />
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
            <span className={cn('truncate', sn.retry && 'text-destructive')}>{sub}</span>
            {(sn.status === 'running' || sn.status === 'checking' || sn.status === 'waiting' || sn.status === 'paused') && (
              <span className="ml-auto shrink-0 tabular-nums">
                {sn.step}/{total} 步 · {sn.elapsed}
              </span>
            )}
            {sn.status === 'done' && <span className="ml-auto shrink-0">{sn.elapsed}</span>}
          </div>
        </div>
      </button>
      {sn.status === 'waiting' && (
        <div className="px-2.5 pb-2.5 pl-9">
          <QuestionCard where="overview" compact />
        </div>
      )}
    </div>
  )
}

function LinesTab() {
  const { s, set } = useStore()
  const [collapsed, setCollapsed] = useState<string[]>([])
  if (s.phase === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-10 text-center text-sm text-muted-foreground">
        <p className="font-medium text-foreground">还没有工作线在跑</p>
        <p className="mt-1">在对话里确认建议的工作线后，每条线的进度、当前步骤和用时都在这里。</p>
      </div>
    )
  }
  const lines = activeLines(s)
  const running = lines.filter((l) => ['running', 'checking'].includes(snapshot(s, l.id)!.status)).length
  return (
    <div className="thin-scroll flex-1 overflow-y-auto px-3 pb-4">
      <div className="mb-2 flex items-center gap-2 px-1">
        <div className="flex h-8 flex-1 items-center gap-2 rounded-md bg-muted px-2.5 text-[13px] text-muted-foreground">
          <Search className="size-3.5" /> 搜索工作线
        </div>
      </div>
      <div className="mb-3 flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <span>
          {running} 条在跑 · 并行上限 {s.parallel}
        </span>
        <button type="button" className="ml-auto hover:text-foreground" onClick={() => set({ modal: 'projectSettings', projectSettingsTab: 'agents' })}>
          改上限
        </button>
      </div>
      {GROUPS.map((g) => {
        const ids = lines.filter((l) => g.match.includes(snapshot(s, l.id)!.status)).map((l) => l.id)
        if (!ids.length) return null
        const isCollapsed = collapsed.includes(g.key)
        return (
          <div key={g.key} className="mb-2">
            <button
              type="button"
              onClick={() => setCollapsed(isCollapsed ? collapsed.filter((x) => x !== g.key) : [...collapsed, g.key])}
              className={cn('flex items-center gap-1 px-1 py-1 text-xs font-medium', g.key === 'waiting' ? 'text-warn-ink' : 'text-muted-foreground')}
            >
              {g.label} · {ids.length}
              <ChevronDown className={cn('size-3 transition-transform', isCollapsed && '-rotate-90')} />
            </button>
            {!isCollapsed && ids.map((id) => <LineRow key={id} id={id} />)}
          </div>
        )
      })}
    </div>
  )
}

function ContextTab() {
  const { s, toast } = useStore()
  return (
    <div className="thin-scroll flex-1 space-y-4 overflow-y-auto px-4 pb-4">
      <div className="rounded-xl border bg-card p-3.5">
        <div className="text-xs font-medium text-muted-foreground">项目指令</div>
        <p className="mt-1 text-[13px]">{PROJECT.instructions}</p>
      </div>
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">资料 · 本机</span>
          <Button size="xs" variant="ghost" onClick={() => toast({ text: '原型：这里会打开系统的选择文件窗口' })}>
            <Plus /> 添加文件或文件夹
          </Button>
        </div>
        <div className="divide-y rounded-xl border">
          {RECENT_SOURCES.filter((r) => s.composerSources.includes(r.id)).map((r) => (
            <div key={r.id} className="flex items-center gap-2.5 px-3 py-2.5">
              <SourceIcon kind={r.kind} className="size-4 text-muted-foreground" />
              <div className="min-w-0">
                <div className="text-sm">{r.label}</div>
                <div className="truncate text-xs text-muted-foreground">
                  此电脑 · {r.path} · {r.detail}
                </div>
              </div>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">只记路径，不复制文件。工作线把这些当只读资料读。</p>
      </div>
      <div className="flex items-center gap-2.5 rounded-xl border px-3 py-2.5">
        <Folder className="size-4 text-muted-foreground" />
        <div className="min-w-0">
          <div className="text-sm">项目文件夹</div>
          <div className="truncate text-xs text-muted-foreground">{PROJECT.folder}</div>
        </div>
      </div>
    </div>
  )
}

export function Overview() {
  const { s, set } = useStore()
  const delivered = visibleDeliverables(s).filter((d) => deliverableStatus(s, d.id) === 'delivered').length
  const waiting = s.phase === 2 && questionLine(s) ? 1 : 0
  const tabs: { key: typeof s.rightTab; label: string; badge?: string }[] = [
    { key: 'lines', label: '工作线', badge: waiting ? String(waiting) : undefined },
    { key: 'outputs', label: '成品', badge: s.phase >= 1 ? `${delivered}/${visibleDeliverables(s).length}` : undefined },
    { key: 'context', label: '资料' },
  ]

  let body: React.ReactNode
  if (s.openLine) body = <LineDetail id={s.openLine} />
  else if (s.rightTab === 'outputs' && s.openDeliverable) body = <DeliverablePreview id={s.openDeliverable} />
  else if (s.rightTab === 'outputs') body = <Deliverables />
  else if (s.rightTab === 'context') body = <ContextTab />
  else body = <LinesTab />

  return (
    <aside className="flex min-h-0 w-[460px] shrink-0 flex-col border-l bg-background">
      <div className="flex h-12 shrink-0 items-center gap-1 border-b px-3">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => set({ rightTab: t.key, openLine: null, openDeliverable: null })}
            className={cn(
              'flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm text-muted-foreground hover:text-foreground',
              s.rightTab === t.key && !s.openLine && 'bg-accent font-medium text-foreground',
            )}
          >
            {t.label}
            {t.badge && (
              <span
                className={cn(
                  'rounded px-1 text-[11px] tabular-nums',
                  t.key === 'lines' ? 'bg-warn font-semibold text-white' : 'bg-muted text-muted-foreground',
                )}
              >
                {t.badge}
              </span>
            )}
          </button>
        ))}
        {s.rightTab === 'outputs' && s.openDeliverable && !s.openLine && (
          <Button variant="ghost" size="icon" className="ml-auto" aria-label="放大到全宽" onClick={() => set({ fullPreview: true })}>
            <Maximize2 />
          </Button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col pt-3">{body}</div>
    </aside>
  )
}
