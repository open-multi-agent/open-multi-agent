import { Check, ChevronDown, CircleCheck, CircleExclamationPoint, FileText, Presentation, Table2 } from 'lucide-react'
import { AGENTS, AGENT_ORDER, type AgentId, type DeliverableKind, type LineStatus } from '@/data'
import { DECISIONS } from '@/copy'
import { unavailableReason, useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="60 40 300 260" className={className} aria-hidden>
      <path
        d="M 100 80 C 150 50, 240 45, 300 95 C 350 135, 355 210, 310 250 C 260 290, 170 285, 120 250 C 75 215, 60 150, 75 115 C 82 98, 90 87, 100 80 Z"
        className="fill-foreground"
      />
      <ellipse cx="230" cy="148" rx="32" ry="46" className="fill-brand" transform="rotate(20 230 148)" />
      <circle cx="295" cy="118" r="7" className="fill-brand" />
    </svg>
  )
}

/** Which local CLI agent runs something: plain grey text, no chip, no colour. */
export function AgentLabel({ id, className }: { id: AgentId; className?: string }) {
  return <span className={cn('text-xs whitespace-nowrap text-muted-foreground', className)}>{AGENTS[id].name}</span>
}

/** Borderless agent picker. CLI agents that are not signed in or not installed are listed but disabled. */
export function AgentSelect({
  value,
  onChange,
  className,
  align = 'end',
  label,
}: {
  value: AgentId
  onChange: (id: AgentId) => void
  className?: string
  align?: 'start' | 'end'
  label?: string
}) {
  const { s } = useStore()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label ?? `选择 Agent，当前 ${AGENTS[value].name}`}
          className={cn(
            'group inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent',
            className,
          )}
        >
          {AGENTS[value].name}
          <ChevronDown className="size-3 opacity-0 transition-opacity group-hover:opacity-100 group-data-[state=open]:opacity-100" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-52">
        {AGENT_ORDER.map((id) => {
          const reason = unavailableReason(s, id)
          return (
            <DropdownMenuItem key={id} disabled={!!reason} onSelect={() => onChange(id)} className="data-[disabled]:opacity-50">
              <span className="w-4">{id === value && <Check className="size-3.5" />}</span>
              {AGENTS[id].name}
              {reason && <span className="ml-auto text-xs text-subtle">{reason}</span>}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export const STATUS_LABEL: Record<LineStatus, string> = {
  proposed: '未开始',
  queued: '排队',
  running: '进行中',
  checking: '进行中',
  waiting: '等你处理',
  done: '完成',
  stopped: '已停止',
  closed: '已关闭',
  paused: '已暂停',
}

/** Static ring filled by progress (0–1). Motion is reserved for things that need attention. */
export function ProgressRing({ progress = 0, className }: { progress?: number; className?: string }) {
  const r = 6
  const c = 2 * Math.PI * r
  const p = Math.max(0.15, Math.min(1, progress))
  return (
    <svg viewBox="0 0 16 16" className={cn('size-4 shrink-0 -rotate-90', className)} aria-hidden>
      <circle cx="8" cy="8" r={r} fill="none" strokeWidth="1.5" className="stroke-border" />
      <circle cx="8" cy="8" r={r} fill="none" strokeWidth="1.5" strokeLinecap="round" strokeDasharray={`${c * p} ${c}`} className="stroke-muted-foreground" />
    </svg>
  )
}

/**
 * Four visual states only: in progress (ring), waiting on you (amber dot),
 * done (green check), failed (red). Everything else is a quiet hollow circle.
 */
export function StatusIcon({ status, progress, failed, className }: { status: LineStatus; progress?: number; failed?: boolean; className?: string }) {
  const box = cn('inline-flex size-4 shrink-0 items-center justify-center', className)
  if (failed) return <CircleExclamationPoint className={cn('size-4 shrink-0 text-destructive', className)} />
  switch (status) {
    case 'running':
    case 'checking':
      return <ProgressRing progress={progress} className={className} />
    case 'waiting':
      return (
        <span className={box} aria-label="等你处理">
          <span className="size-2 rounded-full bg-warn" />
        </span>
      )
    case 'done':
      return <CircleCheck className={cn('size-4 shrink-0 text-brand', className)} />
    default:
      return (
        <span className={box}>
          <span className="size-3 rounded-full border-[1.5px] border-subtle" />
        </span>
      )
  }
}

export function FormatIcon({ kind, className }: { kind: DeliverableKind; className?: string }) {
  const c = cn('size-4 shrink-0 text-muted-foreground', className)
  if (kind === 'slides') return <Presentation className={c} />
  if (kind === 'table') return <Table2 className={c} />
  return <FileText className={c} />
}

export function FailedIcon({ className }: { className?: string }) {
  return <CircleExclamationPoint className={cn('size-4 shrink-0 text-destructive', className)} />
}

/** Review marker for Jack (prototype only, off by default): a numbered dot that opens the decision. */
export function Pin({ id, className }: { id: number; className?: string }) {
  const { s } = useStore()
  if (!s.pins) return null
  const d = DECISIONS.find((x) => x.id === id)
  if (!d) return null
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`评审标记 ${id}：${d.title}`}
          className={cn(
            'pin-pulse z-10 inline-flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-full bg-pin align-middle text-[10px] font-semibold text-black',
            className,
          )}
          onClick={(e) => e.stopPropagation()}
        >
          {id}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-96 text-[13px]" align="start">
        <div className="mb-2 flex items-center gap-2">
          <span className="inline-flex size-5 items-center justify-center rounded-full bg-pin text-[11px] font-semibold text-black">{id}</span>
          <span className="font-semibold">{d.title}</span>
          <span className="ml-auto text-xs text-muted-foreground">{d.page} · {d.pending ? '待定' : '已定'}</span>
        </div>
        <dl className="space-y-2">
          <div>
            <dt className="text-xs text-muted-foreground">现在的做法</dt>
            <dd>{d.chose}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">为什么</dt>
            <dd>{d.why}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">另一种做法</dt>
            <dd>{d.alt}</dd>
          </div>
        </dl>
      </PopoverContent>
    </Popover>
  )
}
