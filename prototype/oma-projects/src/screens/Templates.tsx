import { useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { TEMPLATE_GOALS, TEMPLATES, type Template, type TemplateId } from '@/data'
import type { DeliverableKind } from '@/data'
import { useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { FormatIcon, Pin } from '@/components/common'

const ORDER: TemplateId[] = ['research', 'software', 'marketing', 'finance']


const kindOf = (format: string): DeliverableKind => (format === '幻灯片' || format === 'PDF' ? 'slides' : format === '表格' ? 'table' : 'md')

/** Page frame shared by the list and the detail: a 52px toolbar zone, then a 760px column. */
function Page({ toolbar, children }: { toolbar?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[824px] px-8 pb-12">
        <div className="flex h-[52px] items-center">{toolbar}</div>
        <div className="pt-4">{children}</div>
      </div>
    </div>
  )
}

function TemplateTile({ t, onPick }: { t: Template; onPick: () => void }) {
  const outputs = t.deliverables.filter((d) => d.required).map((d) => d.title)
  const shown = outputs.slice(0, 3).join('、') + (outputs.length > 3 ? '…' : '')
  return (
    <button
      type="button"
      onClick={onPick}
      className="group flex flex-col items-start rounded-[10px] border p-4 text-left transition-colors hover:bg-accent"
    >
      <span className="flex w-full items-center text-[15px] font-semibold">
        {t.category}
        <ChevronRight className="ml-auto text-subtle opacity-0 transition-opacity group-hover:opacity-100" />
      </span>
      <span className="mt-1 text-xs text-muted-foreground tabular-nums">{t.lines.length} 条工作线</span>
      <span className="mt-3 text-[13px]">交：{shown}</span>
    </button>
  )
}

export function TemplateList() {
  const { set } = useStore()
  return (
    <Page>
      <h1 className="text-[22px] font-semibold tracking-[-0.01em]">模板</h1>
      <div className="mt-6 grid grid-cols-2 gap-4">
        {ORDER.map((id) => (
          <TemplateTile key={id} t={TEMPLATES.find((x) => x.id === id)!} onPick={() => set({ screen: 'template', templateView: id })} />
        ))}
      </div>
    </Page>
  )
}

// Workline graph: columns by dependency depth, a curve from each dependency.
function LineGraph({ t }: { t: Template }) {
  const depth: number[] = []
  t.lines.forEach((l, i) => {
    depth[i] = l.deps.length ? Math.max(...l.deps.map((d) => depth[d - 1] + 1)) : 0
  })
  const cols = Math.max(...depth) + 1
  const nodeW = 148
  const nodeH = 36
  const pitch = 48
  const colGap = 240
  const W = nodeW + (cols - 1) * colGap
  const byCol: number[][] = Array.from({ length: cols }, () => [])
  depth.forEach((d, i) => byCol[d].push(i))
  const rows = Math.max(...byCol.map((c) => c.length))
  const H = (rows - 1) * pitch + nodeH + 2
  const pos = t.lines.map((_, i) => {
    const c = depth[i]
    const n = byCol[c].length
    const idx = byCol[c].indexOf(i)
    return { x: c * colGap, y: H / 2 + (idx - (n - 1) / 2) * pitch - nodeH / 2 }
  })
  return (
    <svg width={W + 2} height={H} viewBox={`-1 0 ${W + 2} ${H}`} className="block max-w-full" role="img" aria-label="工作线和依赖">
      <defs>
        <marker id="tpl-arrow" viewBox="0 0 6 6" refX="5.5" refY="3" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0,0 L6,3 L0,6 z" className="fill-subtle" />
        </marker>
      </defs>
      {t.lines.map((l, i) =>
        l.deps.map((d) => {
          const a = pos[d - 1]
          const b = pos[i]
          const x1 = a.x + nodeW
          const y1 = a.y + nodeH / 2
          const x2 = b.x - 1
          const y2 = b.y + nodeH / 2
          const mx = (x1 + x2) / 2
          return (
            <path
              key={`${d}-${i}`}
              d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`}
              className="fill-none stroke-subtle"
              strokeWidth={1}
              markerEnd="url(#tpl-arrow)"
            />
          )
        }),
      )}
      {t.lines.map((l, i) => (
        <g key={l.name} transform={`translate(${pos[i].x},${pos[i].y})`}>
          <rect x={0.5} y={0.5} width={nodeW - 1} height={nodeH - 1} rx={6} className="fill-card stroke-input" strokeWidth={1} />
          <text x={nodeW / 2} y={nodeH / 2} textAnchor="middle" dominantBaseline="central" className="fill-foreground text-[13px]">
            {l.name}
          </text>
        </g>
      ))}
    </svg>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-[13px] font-semibold">{title}</h2>
      {children}
    </section>
  )
}

export function TemplateDetail() {
  const { s, set } = useStore()
  const [more, setMore] = useState(false)
  const t = TEMPLATES.find((x) => x.id === s.templateView)!
  const use = () => set({ screen: 'home', composerTemplate: t.id, composerText: TEMPLATE_GOALS[t.id], composerSources: [] })

  return (
    <Page
      toolbar={
        <Button variant="ghost" size="sm" className="-ml-2 gap-0.5 pl-1 text-muted-foreground" onClick={() => set({ screen: 'templates' })}>
          <ChevronLeft /> 模板
        </Button>
      }
    >
      <header className="flex items-start gap-6">
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-[22px] font-semibold tracking-[-0.01em]">
            {t.category}
            <Pin id={9} />
          </h1>
          <p className="mt-1 max-w-[560px] text-[13px] text-muted-foreground" lang="en">
            {t.description}
          </p>
        </div>
        <Button className="mt-0.5 shrink-0" onClick={use}>
          用这个模板
        </Button>
      </header>

      <div className="mt-8 space-y-8">
        <Section title="工作线">
          <div className="pt-2">
            <LineGraph t={t} />
          </div>
        </Section>

        <Section title="交付物">
          <ul>
            {t.deliverables.map((d) => (
              <li key={d.title} className="flex h-8 items-center gap-2">
                <FormatIcon kind={kindOf(d.format)} className="text-subtle" />
                <span>{d.title}</span>
                <span className="text-xs text-muted-foreground">{d.file}</span>
                {!d.required && <span className="text-[11px] text-subtle">可选</span>}
              </li>
            ))}
          </ul>
        </Section>

        <Section title="准备材料">
          <ul>
            {t.inputs.map((x) => (
              <li key={x} className="flex min-h-8 items-center gap-2">
                <span className="flex size-4 shrink-0 items-center justify-center">
                  <span className="size-1 rounded-full bg-subtle" />
                </span>
                {x}
              </li>
            ))}
          </ul>
        </Section>

        <Section title="验收">
          <dl>
            {t.acceptance.map((a) => (
              <div key={a.line + a.rule} className="flex items-baseline gap-4 py-1.5">
                <dt className="w-[132px] shrink-0 text-xs text-muted-foreground">{a.line}</dt>
                <dd>{a.rule}</dd>
              </div>
            ))}
          </dl>
        </Section>

        <section>
          <button
            type="button"
            aria-expanded={more}
            onClick={() => setMore(!more)}
            className="-ml-1 flex items-center gap-0.5 rounded-md py-1 pr-2 pl-1 text-[13px] font-semibold hover:bg-accent"
          >
            <ChevronRight className={cn('size-4 text-subtle transition-transform', more && 'rotate-90')} />
            更多
          </button>
          {more && (
            <div className="mt-3 space-y-6 pl-5">
              <div>
                <div className="mb-2 text-xs text-muted-foreground">自带 skill</div>
                <div className="flex flex-wrap gap-1.5">
                  {t.skills.map((k) => (
                    <span key={k} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                      {k}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="mb-2 text-xs text-muted-foreground">样例成品</div>
                <div className="grid grid-cols-3 gap-4">
                  {['报告', '英文报告', '幻灯片'].map((x, i) => {
                    const slide = i === 2
                    return (
                      <div key={x}>
                        <div className={cn('flex aspect-[16/10] flex-col justify-end gap-1.5 rounded-md border p-3', slide ? 'border-transparent bg-primary' : 'bg-sidebar')}>
                          <div className={cn('h-1.5 w-20 rounded-full', slide ? 'bg-primary-foreground/70' : 'bg-foreground/25')} />
                          <div className={cn('h-1 w-28 rounded-full', slide ? 'bg-primary-foreground/30' : 'bg-foreground/10')} />
                          <div className={cn('h-1 w-16 rounded-full', slide ? 'bg-primary-foreground/30' : 'bg-foreground/10')} />
                        </div>
                        <div className="mt-1.5 text-xs text-muted-foreground">{x}</div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </Page>
  )
}
