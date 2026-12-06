import { useCallback, useEffect, useState, type ReactNode } from 'react'
import * as SheetPrimitive from '@radix-ui/react-dialog'
import { CircleCheck, Ellipsis, Folder } from 'lucide-react'
import {
  AGENTS,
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
import { waitingOn } from './LineDetail'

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

// ---------- 成品 view (the project page's main area) ----------

export function Outputs() {
  const { s, set, toast, openPreview } = useStore()
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const [saving, setSaving] = useState(false)
  const ds = visibleDeliverables(s)
  const started = s.projectCreated && s.phase > 0
  const delivered = ds.filter((d) => deliverableStatus(s, d.id) === 'delivered').length
  const complete = started && delivered === ds.length
  const heading = !started ? `开始后会交这 ${ds.length} 样` : complete ? `${ds.length} 样都已交付，验收通过` : `已交 ${delivered} / ${ds.length}`
  const cur = ds.find((d) => d.id === s.outputTab) ?? ds[0]
  const curStatus = deliverableStatus(s, cur.id)

  let summary: string | null = null
  if (allDone(s)) {
    const lines = activeLines(s).filter((l) => !s.closed.includes(l.id))
    const minutes = lines.reduce((n, l) => n + (parseInt(snapshot(s, l.id)?.elapsed ?? '', 10) || 0), 0)
    const retried = lines.some((l) => l.id === 'interviews')
    summary = [`${lines.length} 条工作线`, `共 ${minutes} 分钟`, retried && '访谈要点重做一次后通过'].filter(Boolean).join(' · ')
  }

  return (
    <div ref={setRoot} className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-6">
        {complete && <CircleCheck className="size-4 shrink-0 text-brand" />}
        <h2 className="truncate text-[13px] font-medium">{heading}</h2>
        <Pin id={8} />
        {summary && <span className="truncate text-xs text-muted-foreground">{summary}</span>}
        {delivered > 0 && (
          <div className="ml-auto flex shrink-0 items-center gap-1">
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
            <Button size="sm" onClick={() => set({ modal: 'export' })}>
              {COPY.exportAll}
            </Button>
          </div>
        )}
      </div>

      {!started ? (
        <ul className="thin-scroll min-h-0 flex-1 overflow-y-auto px-6 pt-2 pb-8">
          {ds.map((d) => (
            <li key={d.id} className="flex max-w-[560px] items-start gap-3 border-b py-3">
              <FormatIcon kind={d.kind} className="mt-0.5" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2 text-[13px] leading-5 font-medium">
                  {d.title}
                  {!d.required && <span className="text-[11px] font-normal text-subtle">可选</span>}
                </span>
                <span className="block text-xs leading-4 text-muted-foreground">
                  {d.file} · 由「{LINE_BY_ID[d.from].name}」交
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-1 border-b px-6 py-2">
            {ds.map((d) => {
              const st = deliverableStatus(s, d.id)
              const on = d.id === cur.id
              return (
                <button
                  key={d.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => openPreview(d.id)}
                  className={cn(
                    'flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    on ? 'bg-selected font-medium text-foreground' : 'hover:bg-accent',
                    !on && (st === 'delivered' ? 'text-muted-foreground hover:text-foreground' : 'text-subtle'),
                  )}
                >
                  <FormatIcon kind={d.kind} className={cn('size-3.5', st !== 'delivered' && 'text-subtle')} />
                  {d.title}
                  {st === 'failed' && <span aria-label="验收没过" className="size-1.5 rounded-full bg-destructive" />}
                </button>
              )
            })}
            {curStatus === 'delivered' && (
              <Button variant="outline" size="sm" className="ml-auto" onClick={() => setSaving(true)}>
                导出这份
              </Button>
            )}
          </div>

          <div key={cur.id} className="thin-scroll min-h-0 flex-1 overflow-y-auto">
            {curStatus === 'delivered' ? (
              <div className="mx-auto flex max-w-[1040px] gap-10 px-8 pt-6 pb-16">
                <article className="min-w-0 max-w-[784px] flex-1">
                  <PreviewBody d={cur} />
                </article>
                <aside aria-label="验收结果" className="w-[190px] shrink-0 pt-1 text-xs leading-4">
                  <div className="flex items-center gap-1 text-brand-ink">
                    <CircleCheck className="size-3.5" />
                    验收通过
                  </div>
                  <p className="mt-1.5 text-muted-foreground">{acceptanceOf(cur.from)}</p>
                  <div className="mt-5 text-subtle">出自</div>
                  <button
                    type="button"
                    className="mt-1 text-left text-foreground underline-offset-2 hover:underline"
                    onClick={() => set({ openLine: cur.from, chatOpen: false })}
                  >
                    {LINE_BY_ID[cur.from].name}
                  </button>
                  <div className="mt-0.5 text-muted-foreground">{AGENTS[s.agents[cur.from]].name}</div>
                </aside>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center px-8 text-[13px] text-muted-foreground">
                {curStatus === 'failed'
                  ? `「${LINE_BY_ID[cur.from].name}」验收没过：缺 2 条出处，正在重做`
                  : `还没交：「${LINE_BY_ID[cur.from].name}」${waitingOn(s, cur.from) ?? '还在做'}`}
              </div>
            )}
          </div>
        </>
      )}

      <SaveSheet
        open={saving}
        onOpenChange={setSaving}
        container={root}
        title="导出这份"
        fileName={cur.file}
        onSave={() => {
          setSaving(false)
          toast({ text: '已导出', action: { label: '在访达中显示', run: () => toast({ text: `原型：会在访达中选中 ${cur.file}` }) } })
        }}
      />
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
