import { useState } from 'react'
import { ChevronLeft, CircleCheck, CircleDashed, Download, FileText, FolderOpen, Minimize2, Package, TriangleAlert, X } from 'lucide-react'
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
} from '@/data'
import { COPY } from '@/copy'
import { activeLines, deliverableStatus, snapshot, useStore, visibleDeliverables, type DeliverableStatus } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { FormatIcon, Pin } from '@/components/common'

const STATUS_TEXT: Record<DeliverableStatus, string> = { delivered: '已交', missing: '没交', failed: '验收没过' }

function StatusMark({ status }: { status: DeliverableStatus }) {
  if (status === 'delivered') return <CircleCheck className="size-4 text-brand" />
  if (status === 'failed') return <TriangleAlert className="size-4 text-destructive" />
  return <CircleDashed className="size-4 text-muted-foreground" />
}

// Activity summary on top of the deliverables page (PRD 3.6).
function Activity() {
  const { s } = useStore()
  const lines = activeLines(s)
  const doneLines = lines.filter((l) => snapshot(s, l.id)?.status === 'done').length
  const ds = visibleDeliverables(s)
  const delivered = ds.filter((d) => deliverableStatus(s, d.id) === 'delivered').length
  const failed = ds.filter((d) => deliverableStatus(s, d.id) === 'failed').length
  const stats = [
    { n: `${doneLines}/${lines.length}`, label: '完成的工作线' },
    { n: `${delivered}/${ds.length}`, label: '已交成品' },
    { n: failed ? `${failed} 项没过` : delivered ? '全部通过' : '—', label: '验收' },
    { n: '无', label: '代码改动' },
  ]
  return (
    <div className="grid grid-cols-4 gap-2">
      {stats.map((x) => (
        <div key={x.label} className="rounded-lg bg-muted/60 px-2.5 py-2">
          <div className="text-[17px] font-semibold tabular-nums">{x.n}</div>
          <div className="text-[11px] leading-tight text-muted-foreground">{x.label}</div>
        </div>
      ))}
    </div>
  )
}

export function Deliverables() {
  const { s, set, toast } = useStore()
  const ds = visibleDeliverables(s)
  return (
    <div className="thin-scroll flex-1 space-y-4 overflow-y-auto px-4 pb-4">
      <Activity />

      <div className="flex items-center gap-2">
        <Button size="sm" onClick={() => set({ modal: 'export' })} disabled={s.phase === 0}>
          <Package /> {COPY.exportAll}
        </Button>
        <Button size="sm" variant="outline" onClick={() => toast({ text: `原型：这里会在访达中打开 ${PROJECT.folder}outputs/` })}>
          <FolderOpen /> 打开文件夹
        </Button>
        <Pin id={11} />
      </div>

      <div>
        <div className="mb-1.5 flex items-baseline justify-between">
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            交付物清单 <Pin id={10} />
          </span>
          <span className="text-xs text-muted-foreground">按「调研咨询」模板</span>
        </div>
        <ul className="divide-y rounded-xl border">
          {ds.map((d) => {
            const st = deliverableStatus(s, d.id)
            return (
              <li key={d.id}>
                <button
                  type="button"
                  disabled={st === 'missing'}
                  onClick={() => set({ openDeliverable: d.id })}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left enabled:hover:bg-accent/60 disabled:cursor-default"
                >
                  <StatusMark status={st} />
                  <FormatIcon kind={d.kind} className="text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className={cn('text-sm', st === 'missing' && 'text-muted-foreground')}>
                      {d.title}
                      {!d.required && <span className="ml-1.5 text-xs text-muted-foreground">选交</span>}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {d.file} · {d.format} · 来自「{LINE_BY_ID[d.from].name}」
                    </div>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 text-xs',
                      st === 'delivered' && 'text-brand-ink',
                      st === 'failed' && 'text-destructive',
                      st === 'missing' && 'text-muted-foreground',
                    )}
                  >
                    {STATUS_TEXT[st]}
                  </span>
                </button>
                {st === 'failed' && <p className="px-3 pb-2.5 pl-[60px] text-xs text-destructive">2 条结论缺纪要出处，已带着原因自动重做一次</p>}
              </li>
            )
          })}
        </ul>
      </div>
      {s.phase === 0 && <p className="text-xs text-muted-foreground">清单来自模板。工作线开跑后，交一项勾一项。</p>}
    </div>
  )
}

function Markdown({ src }: { src: string }) {
  const out: React.ReactNode[] = []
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
            <tr>{rows[0].map((c) => <th key={c}>{c}</th>)}</tr>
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
    else if (line.startsWith('> ')) out.push(<blockquote key={i}>{line.slice(2)}</blockquote>)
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

function Slides({ large }: { large?: boolean }) {
  const [cur, setCur] = useState(0)
  const sl = SLIDES[cur]
  return (
    <div className="space-y-3">
      <div className="relative aspect-video w-full overflow-hidden rounded-lg border bg-[#0b2a22] p-[6%] text-white shadow-sm">
        <div className={cn('font-semibold leading-tight', large ? 'text-3xl' : 'text-lg')}>{sl.title}</div>
        <div className={cn('mt-2 text-white/70', large ? 'text-lg' : 'text-xs')}>{sl.sub}</div>
        {sl.bars && (
          <div className="absolute right-[6%] bottom-[10%] left-[6%] flex h-[45%] items-end gap-[6%]">
            {sl.bars.map((b, i) => (
              <div key={i} className="flex flex-1 flex-col items-center gap-1">
                <span className={cn('tabular-nums text-white/85', large ? 'text-sm' : 'text-[10px]')}>{b}</span>
                <div className="w-full rounded-t bg-emerald-400" style={{ height: `${(b / Math.max(...sl.bars!)) * 100}%` }} />
                <span className={cn('text-white/60', large ? 'text-xs' : 'text-[9px]')}>{2024 + i}</span>
              </div>
            ))}
          </div>
        )}
        <div className={cn('absolute right-[4%] bottom-[4%] text-white/40', large ? 'text-xs' : 'text-[9px]')}>
          {cur + 1} / {SLIDES.length}
        </div>
      </div>
      <div className="grid grid-cols-5 gap-1.5">
        {SLIDES.map((x, i) => (
          <button
            key={x.title}
            type="button"
            onClick={() => setCur(i)}
            className={cn(
              'aspect-video overflow-hidden rounded border bg-[#0b2a22] p-1 text-left text-[7px] leading-tight text-white/80',
              i === cur && 'ring-2 ring-brand',
            )}
            aria-label={`第 ${i + 1} 页`}
          >
            {x.title}
          </button>
        ))}
      </div>
    </div>
  )
}

function Table() {
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-[13px]">
        <thead className="bg-muted text-left">
          <tr>
            {COMPETITOR_HEAD.map((h, i) => (
              <th key={h} className={cn('border-b px-2.5 py-2 font-medium whitespace-nowrap', (i === 2 || i === 5) && 'text-right')}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {COMPETITOR_ROWS.map((r) => (
            <tr key={r[0]} className="border-b last:border-0">
              {r.map((c, i) => (
                <td key={i} className={cn('px-2.5 py-2 whitespace-nowrap', (i === 2 || i === 5) && 'text-right tabular-nums')}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PreviewBody({ d, large }: { d: Deliverable; large?: boolean }) {
  if (d.kind === 'slides') return <Slides large={large} />
  if (d.kind === 'table') return <Table />
  return <Markdown src={DOCS[d.id as 'report' | 'market' | 'interviews']} />
}

export function DeliverablePreview({ id }: { id: DeliverableId }) {
  const { s, set, toast } = useStore()
  const d = DELIVERABLES.find((x) => x.id === id)!
  const st = deliverableStatus(s, id)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 px-3 pb-2">
        <Button variant="ghost" size="icon" aria-label="回到交付物清单" onClick={() => set({ openDeliverable: null })}>
          <ChevronLeft />
        </Button>
        <FormatIcon kind={d.kind} />
        <span className="truncate font-semibold">{d.title}</span>
        <span className="truncate text-xs text-muted-foreground">{d.file}</span>
        <Button size="xs" variant="outline" className="ml-auto" onClick={() => toast({ text: `原型：这里会弹出另存为，保存 ${d.file}` })}>
          <Download /> 导出
        </Button>
      </div>
      <div className="mx-4 mb-3 flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs">
        <StatusMark status={st} />
        <span className="shrink-0 whitespace-nowrap">{STATUS_TEXT[st]}</span>
        <span className="min-w-0 text-muted-foreground">验收：{LINE_BY_ID[d.from].acceptance}</span>
      </div>
      <div className="thin-scroll flex-1 overflow-y-auto px-5 pb-6">
        <PreviewBody d={d} />
      </div>
    </div>
  )
}

// Full-width preview: deliverable list on the left, the file large on the right.
export function FullPreview() {
  const { s, set, toast } = useStore()
  if (!s.fullPreview || !s.openDeliverable) return null
  const d = DELIVERABLES.find((x) => x.id === s.openDeliverable)!
  const ds = visibleDeliverables(s).filter((x) => deliverableStatus(s, x.id) !== 'missing')
  return (
    <div className="absolute inset-0 z-40 flex bg-black/30 p-4">
      <div className="flex flex-1 overflow-hidden rounded-xl border bg-background shadow-xl">
        <div className="w-[240px] shrink-0 border-r bg-sidebar p-3">
          <div className="mb-2 px-1 text-xs font-medium text-muted-foreground">交付物</div>
          {ds.map((x) => (
            <button
              key={x.id}
              type="button"
              onClick={() => set({ openDeliverable: x.id })}
              className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent', x.id === d.id && 'bg-accent font-medium')}
            >
              <FormatIcon kind={x.kind} className="text-muted-foreground" />
              <span className="truncate">{x.title}</span>
            </button>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium">{d.format}</span>
            <span className="font-semibold">{d.file}</span>
            <span className="text-xs text-muted-foreground">{d.size}</span>
            <div className="ml-auto flex items-center gap-1">
              <Button size="sm" variant="outline" onClick={() => toast({ text: `原型：这里会弹出另存为，保存 ${d.file}` })}>
                <Download /> 导出
              </Button>
              <Button size="sm" onClick={() => set({ modal: 'export' })}>
                <Package /> {COPY.exportAll}
              </Button>
              <Button variant="ghost" size="icon" aria-label="缩回右栏" onClick={() => set({ fullPreview: false })}>
                <Minimize2 />
              </Button>
              <Button variant="ghost" size="icon" aria-label="关闭" onClick={() => set({ fullPreview: false, openDeliverable: null })}>
                <X />
              </Button>
            </div>
          </div>
          <div className="thin-scroll flex-1 overflow-y-auto">
            <div className="mx-auto max-w-[760px] px-8 py-8">
              <PreviewBody d={d} large />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function ExportDialog({ container }: { container: HTMLElement | null }) {
  const { s, set, toast } = useStore()
  const ds = visibleDeliverables(s)
  const ready = ds.filter((d) => deliverableStatus(s, d.id) === 'delivered')
  const missing = ds.length - ready.length
  const name = `${PROJECT.name}-2026-12-06.zip`
  const doExport = () => {
    set({ modal: null, exported: true })
    toast({
      text: `已导出 ${name}`,
      tone: 'brand',
      action: { label: '在访达中显示', run: () => toast({ text: '原型：这里会在访达中选中这个 zip' }) },
    })
  }
  return (
    <Dialog open={s.modal === 'export'} onOpenChange={(o) => !o && set({ modal: null })}>
      <DialogContent container={container} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{COPY.exportAll}</DialogTitle>
          <DialogDescription>把交了的成品打成一个 zip，附一份 README.md 说明每个文件是什么。</DialogDescription>
        </DialogHeader>
        <div className="rounded-lg border">
          <div className="flex items-center gap-2 border-b px-3 py-2 text-sm font-medium">
            <Package className="size-4" /> {name}
          </div>
          <ul className="space-y-1 px-3 py-2 text-[13px]">
            <li className="flex items-center gap-2">
              <FileText className="size-3.5 text-muted-foreground" /> README.md
              <span className="ml-auto text-xs text-muted-foreground">自动生成</span>
            </li>
            {ready.map((d) => (
              <li key={d.id} className="flex items-center gap-2">
                <FormatIcon kind={d.kind} className="size-3.5 text-muted-foreground" /> {d.file}
                <span className="ml-auto text-xs text-muted-foreground">{d.size}</span>
              </li>
            ))}
          </ul>
        </div>
        {missing > 0 && (
          <p className="flex items-center gap-1.5 text-[13px] text-warn-ink">
            <TriangleAlert className="size-4" /> 还有 {missing} 项没交，只打包已交的 {ready.length} 项。
          </p>
        )}
        <div className="flex items-center justify-between text-[13px]">
          <span className="text-muted-foreground">存到</span>
          <span className="flex items-center gap-2">
            ~/Downloads
            <Button size="xs" variant="ghost">
              更改
            </Button>
          </span>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => set({ modal: null })}>
            取消
          </Button>
          <Button onClick={doExport} disabled={ready.length === 0}>
            导出
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
