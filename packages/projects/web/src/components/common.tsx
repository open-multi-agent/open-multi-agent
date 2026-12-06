import { CircleCheck, CircleExclamationPoint } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { cn } from '@/lib/utils'

/** The OMA mark. Ink body with an emerald eye; follows the theme. */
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

/** Where a workline (or anything shown with a status icon) stands. */
export type LineStatus = 'proposed' | 'queued' | 'running' | 'checking' | 'waiting' | 'done' | 'stopped' | 'closed' | 'paused'

/**
 * Four visual states only: in progress (ring), waiting on you (amber dot),
 * done (green check), failed (red). Everything else is a quiet hollow circle.
 */
export function StatusIcon({ status, progress, failed, className }: { status: LineStatus; progress?: number; failed?: boolean; className?: string }) {
  const { t } = useI18n()
  const box = cn('inline-flex size-4 shrink-0 items-center justify-center', className)
  if (failed) {
    return (
      <span role="img" aria-label={t('status.failed')} className={box}>
        <FailedIcon />
      </span>
    )
  }
  switch (status) {
    case 'running':
    case 'checking':
      return (
        <span role="img" aria-label={t('status.running')} className={box}>
          <ProgressRing progress={progress} />
        </span>
      )
    case 'waiting':
      return (
        <span role="img" aria-label={t('status.waiting')} className={box}>
          <span className="size-2 rounded-full bg-warn" />
        </span>
      )
    case 'done':
      return (
        <span role="img" aria-label={t('status.done')} className={box}>
          <CircleCheck className="size-4 shrink-0 text-brand" />
        </span>
      )
    default:
      // The quiet states are named by the text beside the icon.
      return (
        <span className={box} aria-hidden>
          <span className="size-3 rounded-full border-[1.5px] border-subtle" />
        </span>
      )
  }
}

export function FailedIcon({ className }: { className?: string }) {
  return <CircleExclamationPoint className={cn('size-4 shrink-0 text-destructive', className)} />
}
