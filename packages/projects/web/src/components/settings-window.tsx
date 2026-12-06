import type { ReactNode } from 'react'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

export interface SettingsNavItem<K extends string> {
  readonly key: K
  readonly label: string
}

/**
 * A Mac-style settings window: plain-text navigation on the left, grouped rows
 * on the right. App settings (P08) and project settings (P07) both use it.
 */
export function SettingsWindow<K extends string>({
  title,
  nav,
  active,
  onNav,
  open,
  onClose,
  children,
}: {
  title: string
  nav: readonly SettingsNavItem<K>[]
  active: K
  onNav: (key: K) => void
  open: boolean
  onClose: () => void
  children: ReactNode
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        // Focus the window itself, not the first nav item: no ring until the keyboard is used.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement | null)?.focus()
        }}
        className="flex h-[min(520px,calc(100%-48px))] w-[720px] max-w-[calc(100%-48px)] gap-0 overflow-hidden bg-popover p-0"
      >
        <nav className="flex w-[180px] shrink-0 flex-col gap-0.5 border-r bg-sidebar px-2 pb-3">
          <DialogTitle className="flex h-[52px] shrink-0 items-center px-2 text-[13px] font-semibold">{title}</DialogTitle>
          {nav.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-current={active === item.key ? 'page' : undefined}
              onClick={() => onNav(item.key)}
              className={cn(
                'flex h-7 w-full shrink-0 items-center rounded-md px-2 text-left text-[13px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
                active === item.key && 'bg-selected hover:bg-selected',
              )}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="thin-scroll min-w-0 flex-1 overflow-y-auto px-8 pt-[52px] pb-8">{children}</div>
      </DialogContent>
    </Dialog>
  )
}

/** One bordered group of rows; rows are separated by hairlines. */
export function SettingsGroup({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('divide-y rounded-[10px] border dark:border-input', className)}>{children}</div>
}

/** A label (with an optional one-line description) on the left, controls on the right. */
export function SettingsRow({ label, desc, children, className }: { label: ReactNode; desc?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex min-h-12 items-center gap-4 px-4 py-2.5', className)}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px]">{label}</div>
        {desc && <div className="mt-0.5 truncate text-xs text-muted-foreground">{desc}</div>}
      </div>
      {children != null && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  )
}
