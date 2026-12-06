import { ArrowLeft, ExternalLink, FileText, GitPullRequest, Presentation, Puzzle, Table2 } from 'lucide-react'
import { EXAMPLE_GOAL, TEMPLATES, type Template, type TemplateId } from '@/data'
import { useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Pin } from '@/components/common'
import { TemplateCard } from './Home'

// Workline graph: columns by dependency depth, arrows from each dependency.
function LineGraph({ t }: { t: Template }) {
  const depth: number[] = []
  t.lines.forEach((l, i) => {
    depth[i] = l.deps.length ? Math.max(...l.deps.map((d) => depth[d - 1] + 1)) : 0
  })
  const cols = Math.max(...depth) + 1
  const W = 640
  const nodeW = 150
  const nodeH = 40
  const colGap = cols > 1 ? (W - nodeW) / (cols - 1) : 0
  const byCol: number[][] = Array.from({ length: cols }, () => [])
  depth.forEach((d, i) => byCol[d].push(i))
  const rows = Math.max(...byCol.map((c) => c.length))
  const H = rows * 56 + 8
  const pos = t.lines.map((_, i) => {
    const c = depth[i]
    const idx = byCol[c].indexOf(i)
    const n = byCol[c].length
    const y = H / 2 + (idx - (n - 1) / 2) * 56 - nodeH / 2
    return { x: c * colGap, y }
  })
  return (
    <svg viewBox={`-2 0 ${W + 4} ${H}`} className="w-full max-w-[680px]" role="img" aria-label="工作线依赖图">
      <defs>
        <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M0,0 L8,4 L0,8 z" className="fill-muted-foreground" />
        </marker>
      </defs>
      {t.lines.map((l, i) =>
        l.deps.map((d) => {
          const a = pos[d - 1]
          const b = pos[i]
          const x1 = a.x + nodeW
          const y1 = a.y + nodeH / 2
          const x2 = b.x - 2
          const y2 = b.y + nodeH / 2
          const mx = (x1 + x2) / 2
          return (
            <path
              key={`${d}-${i}`}
              d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`}
              className="fill-none stroke-muted-foreground/60"
              strokeWidth={1.3}
              markerEnd="url(#arrow)"
            />
          )
        }),
      )}
      {t.lines.map((l, i) => (
        <g key={l.name} transform={`translate(${pos[i].x},${pos[i].y})`}>
          <rect width={nodeW} height={nodeH} rx={8} className="fill-card stroke-border" strokeWidth={1.2} />
          <circle cx={18} cy={nodeH / 2} r={9} className="fill-muted" />
          <text x={18} y={nodeH / 2 + 4} textAnchor="middle" className="fill-foreground text-[11px] font-semibold">
            {i + 1}
          </text>
          <text x={34} y={nodeH / 2 + 4.5} className="fill-foreground text-[13px]">
            {l.name}
          </text>
        </g>
      ))}
    </svg>
  )
}

export function TemplateList() {
  const { set } = useStore()
  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-10 py-9">
      <div className="mx-auto max-w-[920px]">
        <h1 className="text-[26px] font-semibold tracking-tight">模板库</h1>
        <p className="mt-1.5 text-[15px] text-muted-foreground">每个模板是一份可以重放的项目计划：拆哪几条线、谁依赖谁、交付什么、怎么验收。</p>
        <div className="mt-6 grid grid-cols-4 gap-3">
          {(['software', 'marketing', 'research', 'finance'] as TemplateId[]).map((id) => (
            <TemplateCard key={id} id={id} onPick={() => set({ screen: 'template', templateView: id })} />
          ))}
        </div>
        <div className="mt-4 flex items-center gap-3 rounded-xl border border-dashed p-4 text-sm">
          <GitPullRequest className="size-5 text-muted-foreground" />
          <div>
            <div className="font-medium">想加别的行业？</div>
            <div className="text-muted-foreground">模板是一个文件夹，照着格式在 GitHub 上提 PR，合并后随下一版安装包带上。</div>
          </div>
          <Button variant="outline" size="sm" className="ml-auto">
            <ExternalLink /> 看模板格式
          </Button>
        </div>
      </div>
    </div>
  )
}

export function TemplateDetail() {
  const { s, set } = useStore()
  const t = TEMPLATES.find((x) => x.id === s.templateView)!
  const use = () =>
    set({
      screen: 'home',
      composerTemplate: t.id,
      composerText: t.id === 'research' ? EXAMPLE_GOAL : '',
      composerSources: t.id === 'research' ? ['interviews', 'brands'] : [],
    })
  const kindIcon = (f: string) => (f === '幻灯片' || f === 'PDF' ? Presentation : f === '表格' ? Table2 : FileText)

  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-10 py-8">
      <div className="mx-auto max-w-[920px]">
        <button type="button" onClick={() => set({ screen: 'templates' })} className="mb-4 flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" /> 模板库
        </button>
        <div className="flex items-start gap-6">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-brand-soft px-1.5 py-0.5 text-xs font-medium text-brand-ink">{t.category}</span>
              <span className="text-xs text-muted-foreground">内置 · v1.0 · MIT</span>
            </div>
            <h1 className="mt-2 flex items-center gap-2 text-[26px] font-semibold tracking-tight">
              {t.name}
              <Pin id={12} />
            </h1>
            <p className="mt-1.5 max-w-[620px] text-[15px] text-muted-foreground" lang="en">
              {t.description}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-2 pt-6">
            <Button size="lg" onClick={use}>
              用这个模板
            </Button>
            <span className="text-xs text-muted-foreground">需要：{t.agentNeed}</span>
          </div>
        </div>

        <section className="mt-7 rounded-xl border p-5">
          <h2 className="mb-3 text-sm font-semibold">工作线</h2>
          <LineGraph t={t} />
          <p className="mt-2 text-xs text-muted-foreground">结构固定；每条线具体做什么，协调者按你的目标写。</p>
        </section>

        <div className="mt-4 grid grid-cols-2 gap-4">
          <section className="rounded-xl border p-5">
            <h2 className="mb-3 text-sm font-semibold">交付物清单</h2>
            <ul className="space-y-2 text-sm">
              {t.deliverables.map((d) => {
                const Icon = kindIcon(d.format)
                return (
                  <li key={d.title} className="flex items-center gap-2">
                    <Icon className="size-4 text-muted-foreground" />
                    {d.title}
                    <span className="text-xs text-muted-foreground">{d.file}</span>
                    <span className={cn('ml-auto text-xs', d.required ? 'text-foreground/70' : 'text-muted-foreground')}>{d.required ? '必交' : '选交'}</span>
                  </li>
                )
              })}
            </ul>
          </section>
          <section className="rounded-xl border p-5">
            <h2 className="mb-3 text-sm font-semibold">验收规则</h2>
            <ul className="space-y-2 text-sm">
              {t.acceptance.map((a) => (
                <li key={a.line + a.rule}>
                  <span className="text-xs text-muted-foreground">
                    {a.line} · {a.kind}
                  </span>
                  <div>{a.rule}</div>
                </li>
              ))}
            </ul>
          </section>
          <section className="rounded-xl border p-5">
            <h2 className="mb-3 text-sm font-semibold">要你给</h2>
            <ul className="list-disc space-y-1 pl-4 text-sm">
              {t.inputs.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          </section>
          <section className="rounded-xl border p-5">
            <h2 className="mb-3 text-sm font-semibold">自带的 skill</h2>
            <div className="flex flex-wrap gap-1.5">
              {t.skills.map((k) => (
                <span key={k} className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 font-mono text-xs">
                  <Puzzle className="size-3" /> {k}
                </span>
              ))}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">SKILL.md 格式，开跑时装进每条线的目录。</p>
          </section>
        </div>

        <section className="mt-4 rounded-xl border p-5">
          <h2 className="mb-3 text-sm font-semibold">样例成品</h2>
          <div className="grid grid-cols-3 gap-3">
            {['样例报告（中文）', 'Sample report (English)', '样例幻灯片'].map((x, i) => (
              <div key={x} className="overflow-hidden rounded-lg border">
                <div className={cn('flex aspect-[16/9] items-end p-3 text-xs', i === 2 ? 'bg-[#0b2a22] text-white/85' : 'bg-muted/70 text-muted-foreground')}>
                  <div className="space-y-1.5">
                    <div className={cn('h-2 w-24 rounded', i === 2 ? 'bg-white/60' : 'bg-foreground/20')} />
                    <div className={cn('h-1.5 w-32 rounded', i === 2 ? 'bg-white/30' : 'bg-foreground/10')} />
                    <div className={cn('h-1.5 w-20 rounded', i === 2 ? 'bg-white/30' : 'bg-foreground/10')} />
                  </div>
                </div>
                <div className="px-3 py-2 text-xs">{x}</div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}
