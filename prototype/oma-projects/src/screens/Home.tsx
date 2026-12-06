import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ChartLine,
  Check,
  CircleCheck,
  CodeXml,
  File,
  Folder,
  FolderGit2,
  Megaphone,
  Plus,
  Telescope,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  AGENTS,
  LINE_BY_ID,
  OTHER_QUESTION,
  PROJECT,
  QUESTIONS,
  RECENT_SOURCES,
  TEMPLATES,
  TEMPLATE_GOALS,
  type AgentId,
  type TemplateId,
} from '@/data'
import { COPY } from '@/copy'
import {
  activeLines,
  inboxItems,
  lineGroup,
  questionLine,
  running,
  snapshot,
  useStore,
  visibleDeliverables,
  type InboxItem,
  type LineGroup,
} from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { AgentLabel, AgentSelect, FormatIcon, Pin, ProgressRing, StatusIcon } from '@/components/common'
import { AnswerForm, QuestionAnswer } from '@/components/Question'

export function SourceIcon({ kind, className }: { kind: 'folder' | 'file' | 'repo'; className?: string }) {
  const c = cn('size-3.5 shrink-0', className)
  if (kind === 'repo') return <FolderGit2 className={c} />
  if (kind === 'file') return <File className={c} />
  return <Folder className={c} />
}

const CHIPS: { id: TemplateId; icon: LucideIcon; example: string }[] = [
  { id: 'research', icon: Telescope, example: TEMPLATE_GOALS.research },
  { id: 'software', icon: CodeXml, example: TEMPLATE_GOALS.software },
  { id: 'marketing', icon: Megaphone, example: TEMPLATE_GOALS.marketing },
  { id: 'finance', icon: ChartLine, example: TEMPLATE_GOALS.finance },
]

/** Small neutral pill inside the composer: the picked template or an attached source. */
function Pill({ icon, label, onRemove, removeLabel }: { icon: React.ReactNode; label: string; onRemove: () => void; removeLabel: string }) {
  return (
    <span className="inline-flex h-6 max-w-[200px] shrink-0 items-center gap-1 rounded bg-bubble pr-0.5 pl-1.5 text-xs">
      <span className="text-muted-foreground">{icon}</span>
      <span className="truncate">{label}</span>
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="inline-flex size-5 items-center justify-center rounded-sm text-subtle hover:bg-selected hover:text-foreground"
      >
        <X className="size-3" />
      </button>
    </span>
  )
}

// ---------- Composer: the same box in both states; compact once there is an inbox under it ----------

function Composer({ compact = false }: { compact?: boolean }) {
  const { s, set, createProject, toast } = useStore()
  const [coordinator, setCoordinator] = useState<AgentId>('claude')
  const box = useRef<HTMLTextAreaElement>(null)
  const chip = CHIPS.find((c) => c.id === s.composerTemplate)
  const template = TEMPLATES.find((t) => t.id === s.composerTemplate)
  const canStart = s.composerText.trim().length > 0
  const sources = s.composerSources.map((id) => RECENT_SOURCES.find((x) => x.id === id)).filter((x) => !!x)

  // "新建项目" in the sidebar lands here with the cursor in the box.
  const lastPing = useRef(s.composerPing)
  useEffect(() => {
    if (s.composerPing === lastPing.current) return
    lastPing.current = s.composerPing
    box.current?.focus()
  }, [s.composerPing])

  const clearTemplate = () =>
    set({ composerTemplate: null, composerText: chip && s.composerText === chip.example ? '' : s.composerText })
  const toggleSource = (id: string) =>
    set({ composerSources: s.composerSources.includes(id) ? s.composerSources.filter((x) => x !== id) : [...s.composerSources, id] })
  const start = () => {
    if (canStart) createProject()
  }

  const plus = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="添加资料" className="shrink-0 text-muted-foreground data-[state=open]:bg-accent">
          <Plus />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>最近用过</DropdownMenuLabel>
        {RECENT_SOURCES.map((src) => (
          <DropdownMenuItem key={src.id} title={src.path} onSelect={() => toggleSource(src.id)}>
            <SourceIcon kind={src.kind} className="size-4 text-muted-foreground" />
            <span className="truncate">{src.label}</span>
            {s.composerSources.includes(src.id) && <Check className="ml-auto size-3.5" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => toast({ text: '原型：这里会打开系统的选择文件窗口' })}>
          <File className="text-muted-foreground" /> 选择文件…
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => toast({ text: '原型：这里会打开系统的选择文件夹窗口' })}>
          <Folder className="text-muted-foreground" /> 选择文件夹…
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => toast({ text: '原型：这里会列出本机的代码仓库' })}>
          <FolderGit2 className="text-muted-foreground" /> 本机代码仓库…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  const pills = (
    <>
      {template && chip && <Pill icon={<chip.icon className="size-3.5" />} label={template.category} onRemove={clearTemplate} removeLabel="去掉模板" />}
      {sources.map((src) => (
        <Pill key={src.id} icon={<SourceIcon kind={src.kind} />} label={src.label} onRemove={() => toggleSource(src.id)} removeLabel={`移除 ${src.label}`} />
      ))}
    </>
  )

  const agentAndStart = (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex shrink-0">
            <AgentSelect value={coordinator} onChange={setCoordinator} label="协调者" />
          </span>
        </TooltipTrigger>
        <TooltipContent>协调者</TooltipContent>
      </Tooltip>
      <Button onClick={start} disabled={!canStart} title="⌘↩" className="shrink-0 disabled:bg-bubble disabled:text-subtle disabled:opacity-100">
        {COPY.homeCta}
      </Button>
    </>
  )

  const textarea = (
    <textarea
      ref={box}
      value={s.composerText}
      onChange={(e) => set({ composerText: e.target.value })}
      placeholder={chip ? `比如：${chip.example}` : compact ? COPY.homeCompactPlaceholder : COPY.homePlaceholder}
      rows={compact ? 1 : 3}
      aria-label="目标"
      className={cn(
        'block w-full resize-none bg-transparent text-[15px] leading-6 [field-sizing:content] outline-none placeholder:text-subtle',
        compact ? 'max-h-40 min-h-6 py-1.5' : 'max-h-60 min-h-[84px] px-4',
        !compact && (template || sources.length ? 'pt-2' : 'pt-3'),
      )}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          start()
        }
      }}
    />
  )

  if (compact) {
    return (
      <div className="rounded-[10px] border border-input bg-card transition-colors focus-within:border-subtle">
        {(template || sources.length > 0) && <div className="flex gap-1.5 px-3 pt-2">{pills}</div>}
        <div className="flex items-end gap-2 p-1.5 pl-1">
          {plus}
          <div className="min-w-0 flex-1">{textarea}</div>
          {agentAndStart}
        </div>
      </div>
    )
  }

  return (
    <div className="rounded-[10px] border border-input bg-card transition-colors focus-within:border-subtle">
      {template && chip && (
        <div className="flex px-4 pt-3">
          <Pill icon={<chip.icon className="size-3.5" />} label={template.category} onRemove={clearTemplate} removeLabel="去掉模板" />
        </div>
      )}
      {textarea}
      <div className="flex items-center gap-2 p-2">
        {plus}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {sources.map((src) => (
            <Pill key={src.id} icon={<SourceIcon kind={src.kind} />} label={src.label} onRemove={() => toggleSource(src.id)} removeLabel={`移除 ${src.label}`} />
          ))}
        </div>
        {agentAndStart}
      </div>
    </div>
  )
}

// ---------- No projects yet: the composer, then the one picture that explains the inbox ----------

function IntroRow({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <li className="flex items-center gap-3 text-[13px] leading-5">
      <span className="flex w-4 shrink-0 justify-center">{icon}</span>
      <span>{children}</span>
    </li>
  )
}

/** A picture of the inbox, marked as an example. Nothing in it is clickable. */
function ExampleInbox() {
  return (
    <div aria-label="收件箱示例" className="w-[280px] shrink-0 rounded-[10px] border bg-background p-2 shadow-sm">
      <div className="flex items-center justify-between px-1.5 pt-0.5 pb-2">
        <span className="text-xs text-muted-foreground">收件箱</span>
        <span className="rounded-full border px-1.5 text-[11px] leading-4 text-muted-foreground">示例</span>
      </div>
      <div className="rounded-md bg-accent p-2.5">
        <div className="flex items-center gap-2 text-[13px] font-medium">
          <StatusIcon status="waiting" />
          竞品逐家画像在问你
        </div>
        <p className="mt-1 pl-6 text-xs leading-4 text-muted-foreground">名单里有一家主打干粮，要算进对比吗？</p>
        <div className="mt-2 flex gap-1.5 pl-6">
          <span className="inline-flex h-6 items-center rounded-md bg-primary px-2 text-xs text-primary-foreground">不算</span>
          <span className="inline-flex h-6 items-center rounded-md border bg-background px-2 text-xs">算进去</span>
        </div>
      </div>
      <div className="flex flex-col gap-0.5 p-2.5">
        <div className="flex items-center gap-2 text-[13px]">
          <CircleCheck className="size-4 shrink-0 text-brand" />
          成品齐了
        </div>
        <p className="pl-6 text-xs leading-4 text-muted-foreground">5 样都已交付，验收通过</p>
      </div>
      <div className="px-2.5 pt-1 text-[11px] text-subtle">在跑</div>
      <div className="flex flex-col gap-0.5 p-2.5 pt-1.5">
        <div className="flex items-center gap-2 text-[13px]">
          <ProgressRing progress={0.6} />
          宠物鲜食订阅调研
        </div>
        <p className="pl-6 text-xs leading-4 text-muted-foreground">4 条线，2 条在跑</p>
      </div>
    </div>
  )
}

function Intro() {
  return (
    <section aria-label="收件箱是什么" className="mt-12 flex items-center gap-8 rounded-xl border bg-sidebar py-6 pr-6 pl-7">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-muted-foreground">{COPY.introLabel}</div>
        <h2 className="mt-1.5 text-[17px] leading-7 font-semibold">{COPY.introTitle}</h2>
        <ul className="mt-4 space-y-2.5">
          <IntroRow icon={<ProgressRing progress={0.6} />}>{COPY.introRows[0]}</IntroRow>
          <IntroRow icon={<StatusIcon status="waiting" />}>{COPY.introRows[1]}</IntroRow>
          <IntroRow icon={<CircleCheck className="size-4 text-brand" />}>{COPY.introRows[2]}</IntroRow>
        </ul>
      </div>
      <ExampleInbox />
    </section>
  )
}

function FirstOpen() {
  const { s, set } = useStore()
  const template = TEMPLATES.find((t) => t.id === s.composerTemplate)
  const pickTemplate = (id: TemplateId) => set({ composerTemplate: id, composerText: CHIPS.find((c) => c.id === id)!.example })

  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-12 pt-[12vh] pb-12">
      <div className="w-full max-w-[720px]">
        <h1 className="flex items-center justify-center gap-2 text-[22px] leading-7 font-semibold tracking-[-0.01em]">
          {COPY.homeTitle}
          <Pin id={3} />
        </h1>
        <div className="mt-6">
          <Composer />
        </div>
        <p className="mt-3 flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
          {COPY.permission}
          <Pin id={2} />
        </p>
        {!template && (
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            {CHIPS.map((c) => (
              <Button key={c.id} variant="outline" size="sm" onClick={() => pickTemplate(c.id)}>
                <c.icon className="size-3.5 text-muted-foreground" />
                {TEMPLATES.find((t) => t.id === c.id)!.category}
              </Button>
            ))}
          </div>
        )}
        <Intro />
      </div>
    </div>
  )
}

// ---------- The inbox ----------

function GroupLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <h3 className={cn('flex items-center gap-2 px-3 pb-1 text-[11px] font-semibold text-muted-foreground', className)}>{children}</h3>
}

function InboxRow({ item, active, onSelect }: { item: InboxItem; active: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active || undefined}
      className={cn('flex w-full gap-3 rounded-md px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring', active ? 'bg-selected' : 'hover:bg-accent')}
    >
      <span className="mt-0.5">{item.id === 'done' ? <CircleCheck className="size-4 text-brand" /> : <StatusIcon status="waiting" />}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-5 font-medium">{item.title}</span>
        <span className="block truncate text-xs leading-4 text-muted-foreground">
          {item.project} · {item.sub}
        </span>
      </span>
    </button>
  )
}

type Counts = Record<LineGroup, number>

function CountsRow({ c }: { c: Counts }) {
  const parts: [number, ReactNode, string][] = [
    [c.done, <CircleCheck key="d" className="size-3.5 text-brand" />, '完成'],
    [c.active, <ProgressRing key="a" progress={0.6} className="size-3.5" />, '在跑'],
    [c.waiting, <span key="w" className="size-1.5 rounded-full bg-warn" />, '等你'],
    [c.queued, <span key="q" className="size-2.5 rounded-full border-[1.5px] border-subtle" />, '排队'],
  ]
  return (
    <span className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground tabular-nums">
      {parts
        .filter(([n]) => n > 0)
        .map(([n, icon, label]) => (
          <span key={label} className="flex items-center gap-1" title={label}>
            {icon}
            {n} {label}
          </span>
        ))}
    </span>
  )
}

function ProjectRow({ name, sub, counts, onOpen }: { name: string; sub: string; counts: Counts; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="flex w-full items-center gap-4 rounded-md px-3 py-2.5 text-left hover:bg-accent">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-5 font-medium">{name}</span>
        <span className="block truncate text-xs leading-4 text-muted-foreground">{sub}</span>
      </span>
      <CountsRow c={counts} />
    </button>
  )
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-6">
      <h3 className="mb-1.5 text-[11px] font-semibold text-muted-foreground">{title}</h3>
      <div className="text-[13px] leading-5 text-muted-foreground">{children}</div>
    </section>
  )
}

function Steps({ items }: { items: string[] }) {
  return (
    <ul className="space-y-1">
      {items.map((t) => (
        <li key={t} className="flex gap-2">
          <Check className="mt-0.5 size-3.5 shrink-0 text-subtle" />
          {t}
        </li>
      ))}
    </ul>
  )
}

/** The selected inbox item, handled in place. */
function Reading({ item }: { item: InboxItem }) {
  const { s, set, toast } = useStore()
  const openProject = (view?: 'outputs') => set({ screen: 'project', ...(view ? { view } : {}) })
  const meta = 'text-xs text-muted-foreground'
  const title = 'mt-2 text-[17px] leading-7 font-semibold'

  if (item.id === 'question') {
    const q = questionLine(s)!
    const l = LINE_BY_ID[q]
    const sn = snapshot(s, q)!
    return (
      <>
        <div className={meta}>
          {PROJECT.name} › {l.name} · {AGENTS[s.agents[q]].name} · 第 {sn.step}/{l.steps.length} 步
        </div>
        <h2 className={cn(title, 'flex items-start gap-2')}>
          <span>{QUESTIONS[q].text}</span>
          <Pin id={4} className="mt-1.5" />
        </h2>
        <Block title="它为什么问">{QUESTIONS[q].why}</Block>
        <Block title="刚做完的几步">
          <Steps items={l.steps.slice(Math.max(0, sn.step - 3), sn.step).map((x) => x.text)} />
        </Block>
        <div className="mt-6">
          <QuestionAnswer where="inbox" />
        </div>
        <Button variant="link" size="sm" className="mt-4 px-0 text-muted-foreground" onClick={() => openProject()}>
          打开项目
        </Button>
      </>
    )
  }

  if (item.id === 'plan') {
    const lines = activeLines(s)
    const start = () => {
      set({ phase: 1, inboxSel: null })
      toast({ text: `已开始 ${lines.length} 条工作线`, action: { label: '打开项目', run: () => openProject() } })
    }
    return (
      <>
        <div className={meta}>{PROJECT.name}</div>
        <h2 className={title}>协调者建议 {lines.length} 条工作线</h2>
        <ul className="mt-4 divide-y rounded-[10px] border">
          {lines.map((l) => {
            const deps = l.deps.filter((d) => !s.removed.includes(d))
            return (
              <li key={l.id} className="flex items-start gap-3 px-3 py-2.5 text-[13px] leading-5">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{l.name}</div>
                  <div className="text-xs text-muted-foreground">{deps.length ? `等前 ${deps.length} 条做完` : l.reason}</div>
                </div>
                <AgentLabel id={s.agents[l.id]} className="leading-5" />
              </li>
            )
          })}
        </ul>
        <div className="mt-5 flex gap-2">
          <Button onClick={start}>{COPY.startLines(lines.length)}</Button>
          <Button variant="outline" onClick={() => openProject()}>
            打开计划
          </Button>
        </div>
      </>
    )
  }

  if (item.id === 'done') {
    const ds = visibleDeliverables(s)
    return (
      <>
        <div className={meta}>{PROJECT.name}</div>
        <h2 className={title}>
          成品齐了：{ds.length} 样都已交付，验收通过
        </h2>
        <ul className="mt-4 space-y-2">
          {ds.map((d) => (
            <li key={d.id} className="flex items-center gap-2.5 text-[13px]">
              <FormatIcon kind={d.kind} />
              {d.title}
              <span className="text-xs text-subtle">{d.file}</span>
            </li>
          ))}
        </ul>
        <Button className="mt-5" onClick={() => openProject('outputs')}>
          打开成品
        </Button>
      </>
    )
  }

  // A question from another project: answerable here, the project itself is not built in the prototype.
  return (
    <>
      <div className={meta}>
        {OTHER_QUESTION.project} › {OTHER_QUESTION.line} · {AGENTS[OTHER_QUESTION.agent].name} · {OTHER_QUESTION.step}
      </div>
      <h2 className={title}>{OTHER_QUESTION.text}</h2>
      <Block title="它为什么问">{OTHER_QUESTION.why}</Block>
      <Block title="刚做完的几步">
        <Steps items={OTHER_QUESTION.recent} />
      </Block>
      <div className="mt-6">
        <AnswerForm
          options={OTHER_QUESTION.options}
          onAnswer={(t) => {
            set({ otherAnswered: true, inboxSel: null })
            toast({ text: `已转给「${OTHER_QUESTION.line}」：${t}` })
          }}
        />
      </div>
      <Button variant="link" size="sm" className="mt-4 px-0 text-muted-foreground" onClick={() => toast({ text: `原型里只能打开「${PROJECT.name}」` })}>
        打开项目
      </Button>
    </>
  )
}

function InboxPage() {
  const { s, set, toast } = useStore()
  const items = inboxItems(s)
  const sel = items.find((i) => i.id === s.inboxSel) ?? items[0] ?? null

  const petCounts: Counts = { done: 0, active: 0, waiting: 0, queued: 0 }
  for (const l of activeLines(s)) {
    const sn = snapshot(s, l.id)
    if (sn) petCounts[lineGroup(sn.status)] += 1
  }
  const petRunning = running(s)
  const other = OTHER_QUESTION.counts
  const otherCounts: Counts = { done: other.done, active: other.running, waiting: s.otherAnswered ? 0 : 1, queued: other.queued }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="shrink-0 border-b px-6 pt-5 pb-4">
          <Composer compact />
          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            {COPY.permission}
            <Pin id={2} />
          </p>
        </div>
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 py-4">
          <GroupLabel>
            {COPY.inboxWaiting} · {items.length}
            <Pin id={3} />
          </GroupLabel>
          {items.length ? (
            items.map((it) => <InboxRow key={it.id} item={it} active={sel?.id === it.id} onSelect={() => set({ inboxSel: it.id })} />)
          ) : (
            <p className="px-3 py-2 text-[13px] text-subtle">{COPY.inboxEmpty}</p>
          )}

          <GroupLabel className="mt-6">
            {COPY.inboxRunning} · {(petRunning ? 1 : 0) + 1} 个项目
          </GroupLabel>
          {petRunning && (
            <ProjectRow
              name={PROJECT.name}
              sub={s.paused ? '调研咨询 · 已暂停' : '调研咨询'}
              counts={petCounts}
              onOpen={() => set({ screen: 'project' })}
            />
          )}
          <ProjectRow
            name={OTHER_QUESTION.project}
            sub={`软件研发 · ${OTHER_QUESTION.elapsed}`}
            counts={otherCounts}
            onOpen={() => toast({ text: `原型里只能打开「${PROJECT.name}」` })}
          />
        </div>
      </div>
      <section aria-label="选中的事" className="thin-scroll w-[420px] shrink-0 overflow-y-auto border-l px-7 py-6">
        {sel ? (
          <Reading key={sel.id} item={sel} />
        ) : (
          <div className="flex h-full items-center justify-center text-[13px] text-subtle">{COPY.inboxEmpty}</div>
        )}
      </section>
    </div>
  )
}

/** The home page is the inbox. With no projects yet, it is the composer plus the inbox introduction. */
export function Home() {
  const { s } = useStore()
  return s.projectCreated ? <InboxPage /> : <FirstOpen />
}
