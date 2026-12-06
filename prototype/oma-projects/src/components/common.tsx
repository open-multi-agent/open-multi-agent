import {
  BookOpen,
  Check,
  CircleCheck,
  CircleDashed,
  CircleExclamationPoint,
  CirclePause,
  CircleSlash,
  CircleStop,
  Clock,
  FilePen,
  FileText,
  LoaderCircle,
  MessageCircleQuestionMark,
  Presentation,
  Search,
  SquareTerminal,
  Table2,
  Terminal,
} from 'lucide-react'
import { AGENTS, type AgentId, type DeliverableKind, type LineStatus, type StepKind } from '@/data'
import { DECISIONS } from '@/copy'
import { useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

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

// Which local CLI agent runs something. Neutral dots, no vendor logos.
export function AgentChip({ id, className, size = 'sm' }: { id: AgentId; className?: string; size?: 'sm' | 'xs' }) {
  const a = AGENTS[id]
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md border bg-background font-medium text-foreground/80 whitespace-nowrap',
        size === 'sm' ? 'h-6 px-1.5 text-xs' : 'h-5 px-1 text-[11px]',
        className,
      )}
    >
      <Terminal className={size === 'sm' ? 'size-3' : 'size-2.5'} />
      <span className={cn('size-1.5 rounded-full', a.dot)} />
      {a.name}
    </span>
  )
}

export const STATUS_LABEL: Record<LineStatus, string> = {
  proposed: '待开始',
  queued: '排队中',
  running: '进行中',
  checking: '验收中',
  waiting: '等你处理',
  done: '已完成',
  stopped: '已停止',
  closed: '已关闭',
  paused: '已暂停',
}

export function StatusIcon({ status, className }: { status: LineStatus; className?: string }) {
  const c = cn('size-4 shrink-0', className)
  switch (status) {
    case 'running':
      return <LoaderCircle className={cn(c, 'animate-spin text-brand')} />
    case 'checking':
      return <LoaderCircle className={cn(c, 'animate-spin text-sky-600 dark:text-sky-400')} />
    case 'waiting':
      return <MessageCircleQuestionMark className={cn(c, 'text-warn')} />
    case 'queued':
      return <Clock className={cn(c, 'text-muted-foreground')} />
    case 'done':
      return <CircleCheck className={cn(c, 'text-brand')} />
    case 'stopped':
      return <CircleStop className={cn(c, 'text-muted-foreground')} />
    case 'paused':
      return <CirclePause className={cn(c, 'text-muted-foreground')} />
    case 'closed':
      return <CircleSlash className={cn(c, 'text-muted-foreground')} />
    default:
      return <CircleDashed className={cn(c, 'text-muted-foreground')} />
  }
}

export function StepIcon({ kind, className }: { kind: StepKind; className?: string }) {
  const c = cn('size-3.5 shrink-0', className)
  if (kind === 'read') return <BookOpen className={c} />
  if (kind === 'search') return <Search className={c} />
  if (kind === 'write') return <FilePen className={c} />
  if (kind === 'run') return <SquareTerminal className={c} />
  return <CircleDashed className={c} />
}

export function FormatIcon({ kind, className }: { kind: DeliverableKind; className?: string }) {
  const c = cn('size-4 shrink-0', className)
  if (kind === 'slides') return <Presentation className={c} />
  if (kind === 'table') return <Table2 className={c} />
  return <FileText className={c} />
}

export function FailedIcon({ className }: { className?: string }) {
  return <CircleExclamationPoint className={cn('size-4 shrink-0 text-destructive', className)} />
}

export function DoneMark() {
  return <Check className="size-3.5 text-brand" />
}

// "要你定" marker: a numbered amber dot that opens the decision's reasoning.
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
          aria-label={`要你定 ${id}：${d.title}`}
          className={cn(
            'pin-pulse z-10 inline-flex size-[18px] shrink-0 items-center justify-center rounded-full bg-pin text-[10px] font-bold text-black align-middle cursor-pointer',
            className,
          )}
          onClick={(e) => e.stopPropagation()}
        >
          {id}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-96 text-sm" align="start">
        <div className="mb-2 flex items-center gap-2">
          <span className="inline-flex size-5 items-center justify-center rounded-full bg-pin text-[11px] font-bold text-black">{id}</span>
          <span className="font-semibold">要你定：{d.title}</span>
          <span className="ml-auto text-xs text-muted-foreground">{d.page}</span>
        </div>
        <dl className="space-y-2">
          <div>
            <dt className="text-xs text-muted-foreground">我选了</dt>
            <dd>{d.chose}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">为什么</dt>
            <dd>{d.why}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">没选的</dt>
            <dd>{d.alt}</dd>
          </div>
        </dl>
      </PopoverContent>
    </Popover>
  )
}
