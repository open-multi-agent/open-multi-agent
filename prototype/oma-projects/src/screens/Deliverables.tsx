import { useCallback, useEffect, useState, type ReactNode } from 'react'
import * as SheetPrimitive from '@radix-ui/react-dialog'
import { ChevronLeft, CircleCheck, Ellipsis, Folder } from 'lucide-react'
import {
  COMPETITOR_HEAD,
  COMPETITOR_ROWS,
  DELIVERABLES,
  DOCS,
  LINE_BY_ID,
  PROJECT,
  SLIDES,
  type Deliverable,
  type DeliverableId,
  type LineId,
} from '@/data'
import { COPY } from '@/copy'
import { activeLines, allDone, deliverableStatus, snapshot, useStore, visibleDeliverables } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { FormatIcon, Pin } from '@/components/common'

// What passed acceptance, in the reader's words. data.ts keeps the checker's wording
// ("评审清单：… ✓"); two lines read better rewritten, the rest are cleaned up.
const ACCEPTANCE_TEXT: Partial<Record<LineId, string>> = {
  report: '先结论后依据；幻灯片 10 页；报告和幻灯片数字一致',
  interviews: '每条结论都有纪要出处（重做一次后通过）',
}

function acceptanceOf(line: LineId) {
  return (
    ACCEPTANCE_TEXT[line] ??
    LINE_BY_ID[line].acceptance
      .replace(/^[^：]*：/, '')
      .replace(/\s*✓/g, '')
      .split('，')
      .join('；')
  )
}

function revealInFinder(toast: ReturnType<typeof useStore>['toast']) {
  toast({ text: `原型：会在访达中打开 ${PROJECT.folder}outputs/` })
}

// ---------- 成品 tab (right panel, 360 wide) ----------

export function Deliverables() {
  const { s, set, toast, openPreview } = useStore()
  const ds = visibleDeliverables(s)
  const started = s.projectCreated && s.phase > 0
  const delivered = ds.filter((d) => deliverableStatus(s, d.id) === 'delivered').length
  const complete = started && delivered === ds.length
  const heading = !started ? `开始后会交这 ${ds.length} 项` : complete ? `${ds.length} 项都已交付，验收通过` : `已交 ${delivered} / ${ds.length}`

  let summary: string | null = null
  if (allDone(s)) {
    const lines = activeLines(s).filter((l) => !s.closed.includes(l.id))
    const minutes = lines.reduce((n, l) => n + (parseInt(snapshot(s, l.id)?.elapsed ?? '', 10) || 0), 0)
    const retried = lines.some((l) => l.id === 'interviews')
    summary = [`${lines.length} 条工作线`, `共 ${minutes} 分钟`, retried && '访谈要点重做一次后通过'].filter(Boolean).join(' · ')
  }

  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-6">
      <div className="flex h-8 items-center gap-2">
        {complete && <CircleCheck className="size-4 shrink-0 text-brand" />}
        <h2 className="truncate text-[13px] font-medium">{heading}</h2>
        <Pin id={8} />
        {delivered > 0 && (
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button size="sm" onClick={() => set({ modal: 'export' })}>
              {COPY.exportAll}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="更多">
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => revealInFinder(toast)}>在访达中显示</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      {summary && <p className="mt-1 text-xs text-muted-foreground">{summary}</p>}

      <ul className="-mx-2 mt-4">
        {ds.map((d) => {
          const st = deliverableStatus(s, d.id)
          const ready = st === 'delivered'
          const pending = started && !ready
          return (
            <li key={d.id}>
              <button
                type="button"
                disabled={!ready}
                onClick={() => openPreview(d.id)}
                className="flex w-full items-start gap-3 rounded-md px-2 py-2 text-left enabled:hover:bg-accent disabled:cursor-default"
              >
                <FormatIcon kind={d.kind} className={cn('mt-0.5', pending && 'text-subtle')} />
                <span className="min-w-0 flex-1">
                  <span className={cn('flex items-baseline gap-2 text-[13px] leading-5 font-medium', pending && 'text-subtle')}>
                    <span className="truncate">{d.title}</span>
                    {!d.required && <span className="shrink-0 text-[11px] font-normal text-subtle">可选</span>}
                  </span>
                  <span className={cn('block truncate text-xs leading-4', pending ? 'text-subtle' : 'text-muted-foreground')}>{d.file}</span>
                  {st === 'failed' && <span className="mt-1 block text-xs leading-4 text-destructive">缺 2 条出处，重做中</span>}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

// ---------- Preview bodies ----------

function Markdown({ src }: { src: string }) {
  const out: ReactNode[] = []
  const lines = src.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('|')) {
      const rows: string[][] = []
      while (i < lines.length && lines[i].startsWith('|')) {
        const cells = lines[i].split('|').slice(1, -1).map((c) => c.trim())
        if (!cells.every((c) => /^-+$/.test(c))) rows.push(cells)
        i++
      }
      i--
      out.push(
        <table key={i}>
          <thead>
            <tr>
              {rows[0].map((c, ci) => (
                <th key={c} className={ci > 0 ? 'num' : undefined}>
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(1).map((r, ri) => (
              <tr key={ri}>
                {r.map((c, ci) => (
                  <td key={ci} className={ci > 0 ? 'num' : undefined}>
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      )
    } else if (line.startsWith('# ')) out.push(<h1 key={i}>{line.slice(2)}</h1>)
    else if (line.startsWith('## ')) out.push(<h2 key={i}>{line.slice(3)}</h2>)
    else if (line.startsWith('> '))
      out.push(
        <blockquote key={i} className="text-[15px] leading-[26px]">
          {line.slice(2)}
        </blockquote>,
      )
    else if (line.startsWith('- ')) {
      const items: string[] = []
      while (i < lines.length && lines[i].startsWith('- ')) items.push(lines[i++].slice(2))
      i--
      out.push(
        <ul key={i}>
          {items.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>,
      )
    } else if (line.trim()) out.push(<p key={i}>{line}</p>)
  }
  return <div className="prose-doc">{out}</div>
}

/** One 16:9 page. The cover is ink; content pages are plain, with a quiet bar chart where the slide has numbers. */
function Slide({ slide, n }: { slide: (typeof SLIDES)[number]; n: number }) {
  const cover = n === 1
  const bars = slide.bars ?? null
  const max = bars ? Math.max(...bars) : 1
  return (
    <figure
      aria-label={`第 ${n} 页`}
      className={cn(
        'relative flex aspect-video w-full gap-12 overflow-hidden rounded-[10px] border p-12',
        cover
          ? 'items-end border-transparent bg-primary text-primary-foreground dark:border-border dark:bg-black dark:text-foreground'
          : 'bg-card',
        !cover && !bars && 'items-center',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className={cn('font-semibold', cover ? 'text-[24px] leading-8' : 'text-[22px] leading-8')}>{slide.title}</div>
        <div className={cn('mt-2 text-[15px] leading-6', cover ? 'text-primary-foreground/60 dark:text-muted-foreground' : 'text-muted-foreground')}>{slide.sub}</div>
      </div>
      {bars && (
        <div className="flex h-full w-[44%] shrink-0 items-end gap-6 pb-4">
          {bars.map((b, i) => (
            <div key={i} className="flex h-full flex-1 flex-col items-center justify-end gap-2">
              <span className="text-[13px] font-medium tabular-nums">{b}</span>
              <div
                className={cn('w-full rounded-t', i === bars.length - 1 ? 'bg-foreground' : 'bg-subtle/50')}
                style={{ height: `${(b / max) * 72}%` }}
              />
              <span className="text-xs text-muted-foreground tabular-nums">{2024 + i}</span>
            </div>
          ))}
        </div>
      )}
      <span className={cn('absolute right-6 bottom-5 text-xs tabular-nums', cover ? 'text-primary-foreground/40 dark:text-subtle' : 'text-subtle')}>{n}</span>
    </figure>
  )
}

function Slides() {
  return (
    <div className="space-y-6">
      {SLIDES.map((sl, i) => (
        <Slide key={sl.title} slide={sl} n={i + 1} />
      ))}
    </div>
  )
}

const NUMERIC_COLS = new Set([2, 5])

function Table() {
  return (
    <table className="w-full border-collapse text-[13px]">
      <thead>
        <tr>
          {COMPETITOR_HEAD.map((h, i) => (
            <th
              key={h}
              className={cn(
                'border-b border-input py-2 pr-6 align-bottom text-xs font-medium text-muted-foreground last:pr-0',
                NUMERIC_COLS.has(i) ? 'text-right' : 'text-left',
              )}
            >
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {COMPETITOR_ROWS.map((r) => (
          <tr key={r[0]} className="border-b">
            {r.map((c, i) => (
              <td
                key={i}
                className={cn('py-3 pr-6 align-top last:pr-0', i === 0 && 'font-medium', NUMERIC_COLS.has(i) && 'text-right tabular-nums')}
              >
                {c}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function PreviewBody({ d }: { d: Deliverable }) {
  if (d.kind === 'slides') return <Slides />
  if (d.kind === 'table') return <Table />
  return <Markdown src={DOCS[d.id as 'report' | 'market' | 'interviews']} />
}

/** The file itself, as it will be exported: document, slides or table. */
export function DeliverablePreview({ id }: { id: DeliverableId }) {
  const d = DELIVERABLES.find((x) => x.id === id)!
  return <PreviewBody d={d} />
}

// ---------- Full-width preview ----------

export function FullPreview() {
  const { s, set, toast } = useStore()
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const [saving, setSaving] = useState(false)
  const [scrolled, setScrolled] = useState(false)
  const id = s.openDeliverable

  useEffect(() => {
    setScrolled(false)
    setSaving(false)
  }, [id])

  useEffect(() => {
    if (!id || saving || s.modal) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') set({ openDeliverable: null })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [id, saving, s.modal, set])

  if (!id) return null
  const d = DELIVERABLES.find((x) => x.id === id)!
  const passed = deliverableStatus(s, id) === 'delivered'

  return (
    <div ref={setRoot} className="absolute top-0 right-0 bottom-0 left-[220px] z-40 flex flex-col bg-background">
      <header
        className={cn(
          'grid h-[52px] shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-4 border-b px-4 transition-colors',
          scrolled ? 'border-border' : 'border-transparent',
        )}
      >
        <Button variant="ghost" size="sm" className="justify-self-start text-muted-foreground hover:text-foreground" onClick={() => set({ openDeliverable: null })}>
          <ChevronLeft /> 返回
        </Button>
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-[13px] font-semibold">{d.title}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{d.file}</span>
        </div>
        <Button variant="outline" size="sm" className="justify-self-end" onClick={() => setSaving(true)}>
          导出这份
        </Button>
      </header>

      <div key={d.id} className="thin-scroll min-h-0 flex-1 overflow-y-auto" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}>
        <div className="mx-auto w-full max-w-[784px] px-8 pt-6 pb-24">
          {passed && (
            <p className="mb-8 flex items-start gap-1.5 text-xs text-muted-foreground">
              <CircleCheck className="mt-px size-3.5 shrink-0 text-brand" />
              <span>验收通过：{acceptanceOf(d.from)}</span>
            </p>
          )}
          <PreviewBody d={d} />
        </div>
      </div>

      <SaveSheet
        open={saving}
        onOpenChange={setSaving}
        container={root}
        title="导出这份"
        fileName={d.file}
        onSave={() => {
          setSaving(false)
          toast({ text: '已导出', action: { label: '在访达中显示', run: () => toast({ text: `原型：会在访达中选中 ${d.file}` }) } })
        }}
      />
    </div>
  )
}

// ---------- Save sheet (macOS style: drops from the top centre of the window) ----------

const PLACES = [
  { value: 'downloads', label: '下载' },
  { value: 'desktop', label: '桌面' },
  { value: 'documents', label: '文稿' },
  { value: 'project', label: '项目文件夹' },
]

function SaveSheet({
  open,
  onOpenChange,
  container,
  title,
  fileName,
  onSave,
  canSave = true,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  container: HTMLElement | null
  title: string
  fileName: string
  onSave: () => void
  canSave?: boolean
  children?: ReactNode
}) {
  const [name, setName] = useState(fileName)
  const [place, setPlace] = useState('downloads')

  useEffect(() => {
    if (open) setName(fileName)
  }, [open, fileName])

  // Stable callback so the drop plays once per open, not on every keystroke.
  const drop = useCallback((el: HTMLDivElement | null) => {
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    el.animate([{ opacity: 0, transform: 'translateY(-12px)' }, { opacity: 1, transform: 'none' }], {
      duration: 220,
      easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    })
  }, [])

  return (
    <SheetPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <SheetPrimitive.Portal container={container ?? undefined}>
        <SheetPrimitive.Overlay className="absolute inset-0 z-50 bg-black/10" />
        <SheetPrimitive.Content
          ref={drop}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            // Like Finder: focus the name and select it without the extension.
            e.preventDefault()
            const input = document.getElementById('save-sheet-name') as HTMLInputElement | null
            const dot = fileName.lastIndexOf('.')
            input?.focus()
            input?.setSelectionRange(0, dot > 0 ? dot : fileName.length)
          }}
          className="absolute top-[52px] left-1/2 z-50 w-[440px] -translate-x-1/2 rounded-xl bg-popover p-5 text-popover-foreground shadow-dialog outline-none"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (canSave && name.trim()) onSave()
            }}
          >
            <SheetPrimitive.Title className="text-[13px] font-semibold">{title}</SheetPrimitive.Title>
            <div className="mt-4 grid grid-cols-[56px_1fr] items-center gap-x-3 gap-y-2">
              <label htmlFor="save-sheet-name" className="text-right text-[13px] text-muted-foreground">
                存储为
              </label>
              <Input id="save-sheet-name" value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} />
              <span className="text-right text-[13px] text-muted-foreground">位置</span>
              <Select value={place} onValueChange={setPlace}>
                <SelectTrigger size="sm" className="w-full" aria-label="位置">
                  <span className="flex items-center gap-2">
                    <Folder className="size-4 text-muted-foreground" />
                    <SelectValue />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  {PLACES.map((p) => (
                    <SelectItem key={p.value} value={p.value}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {children && <div className="col-start-2 mt-1 space-y-1 text-xs">{children}</div>}
            </div>
            <div className="mt-6 flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={!canSave || !name.trim()}>
                导出
              </Button>
            </div>
          </form>
        </SheetPrimitive.Content>
      </SheetPrimitive.Portal>
    </SheetPrimitive.Root>
  )
}

export function ExportDialog({ container }: { container: HTMLElement | null }) {
  const { s, set, toast } = useStore()
  const ds = visibleDeliverables(s)
  const ready = ds.filter((d) => deliverableStatus(s, d.id) === 'delivered')
  const missing = ds.filter((d) => deliverableStatus(s, d.id) !== 'delivered')
  return (
    <SaveSheet
      open={s.modal === 'export'}
      onOpenChange={(o) => !o && set({ modal: null })}
      container={container}
      title={COPY.exportAll}
      fileName={`${PROJECT.name}-2026-12-06.zip`}
      canSave={ready.length > 0}
      onSave={() => {
        set({ modal: null, exported: true })
        toast({ text: '已导出', action: { label: '在访达中显示', run: () => toast({ text: '原型：会在访达中选中这个 zip' }) } })
      }}
    >
      <p className="text-muted-foreground">{ready.length} 个文件，另附一份文件说明</p>
      {missing.length > 0 && (
        <p className="text-warn-ink">{missing.length <= 2 ? missing.map((d) => d.title).join('、') : `${missing.length} 项`}未交，本次不含</p>
      )}
    </SaveSheet>
  )
}
