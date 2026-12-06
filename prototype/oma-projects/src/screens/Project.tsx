import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, Check, ChevronDown, CircleCheck, CornerDownRight, Play, Plus, RotateCcw, RotateCw, Square, X } from 'lucide-react'
import { DELIVERABLES, LINES, LINE_BY_ID, PROJECT, QUESTIONS, RECENT_SOURCES, type Line, type LineId } from '@/data'
import { COPY } from '@/copy'
import {
  activeLines,
  allDone,
  asking,
  deliverableStatus,
  lineGroup,
  questionLine,
  running,
  snapshot,
  useStore,
  viewOf,
  visibleDeliverables,
  type LineGroup,
  type View,
} from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { AgentLabel, AgentSelect, FormatIcon, Logo, Pin, ProgressRing, StatusIcon, STATUS_LABEL } from '@/components/common'
import { QuestionAnswer } from '@/components/Question'
import { LineDetail, lineNow, waitingOn } from './LineDetail'
import { Outputs } from './Deliverables'
import { SourceIcon } from './Home'

// ---------- The conversation (bottom line + full log on the right) ----------

function UserBubble({ children, sources }: { children: ReactNode; sources?: typeof RECENT_SOURCES }) {
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="max-w-[85%] rounded-[10px] bg-bubble px-3.5 py-2 text-[13px] leading-5 whitespace-pre-wrap">{children}</div>
      {sources && sources.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1">
          {sources.map((r) => (
            <span key={r.id} className="inline-flex h-6 items-center gap-1 rounded bg-bubble px-2 text-xs text-muted-foreground">
              <SourceIcon kind={r.kind} className="size-3.5" />
              {r.label}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

/** A coordinator turn: the logo in the gutter marks who speaks; no name, no agent label. */
function Turn({ children }: { children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <Logo className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1 text-[13px] leading-5">{children}</div>
    </div>
  )
}

/** One line in the log: a small status icon in the gutter, then quiet text. */
function Event({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-[13px] leading-5 text-muted-foreground">
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">{icon}</span>
      <p className="min-w-0 flex-1">{children}</p>
    </div>
  )
}

function LineName({ id }: { id: LineId }) {
  const { set } = useStore()
  return (
    <button
      type="button"
      onClick={() => set({ openLine: id, chatOpen: false, expanded: null })}
      className="mr-2 font-medium text-foreground underline-offset-2 hover:underline"
    >
      {LINE_BY_ID[id].name}
    </button>
  )
}

type Item = { key: number; kind: 'msg' | 'event'; who: 'user' | 'coordinator'; text: string; node: ReactNode }

/** The conversation, ordered by the phase each entry belongs to: events and decisions only. */
function useConversation(): Item[] {
  const { s, goAnswer } = useStore()
  const q = questionLine(s)
  const done = allDone(s)
  const n = activeLines(s).length
  const items: Item[] = [
    {
      key: 0,
      kind: 'msg',
      who: 'user',
      text: s.goal,
      node: <UserBubble sources={RECENT_SOURCES.filter((r) => s.projectSources.includes(r.id))}>{s.goal}</UserBubble>,
    },
  ]
  const plan = `按调研咨询模板拆成 ${n} 条工作线，前 3 条同时做，第 4 条等它们做完再汇总。`
  items.push({
    key: 0.1,
    kind: 'msg',
    who: 'coordinator',
    text: s.phase === 0 ? `${plan}看看要不要换 Agent 或删一条。` : plan,
    node: (
      <Turn>
        <p>{plan}</p>
      </Turn>
    ),
  })
  if (s.phase >= 1) {
    items.push({
      key: 1,
      kind: 'event',
      who: 'coordinator',
      text: `已开始 ${n} 条工作线。`,
      node: <Event icon={<Play className="size-3.5 text-subtle" />}>已开始 {n} 条工作线</Event>,
    })
  }
  if (asking(s) && q) {
    items.push({
      key: 2,
      kind: 'event',
      who: 'coordinator',
      text: `「${LINE_BY_ID[q].name}」在问你：${QUESTIONS[q].text}`,
      node: (
        <Event icon={<StatusIcon status="waiting" />}>
          <LineName id={q} />
          在问你
          <Button variant="link" size="xs" className="ml-2 h-5 px-0" onClick={goAnswer}>
            去回答
          </Button>
        </Event>
      ),
    })
  }
  if (s.answer && q) {
    items.push({
      key: 3,
      kind: 'event',
      who: 'user',
      text: `你回答了：${s.answer.text}`,
      node: (
        <Event icon={<CornerDownRight className="size-3.5 text-subtle" />}>
          <LineName id={q} />
          你回答了：{s.answer.text}
        </Event>
      ),
    })
  }
  const finished: [LineId, number][] = [
    ['market', 4],
    ['interviews', 5],
    ['competitors', 6],
    ['report', 7],
  ]
  for (const [id, at] of finished) {
    if (s.phase >= at && snapshot(s, id)?.status === 'done') {
      items.push({
        key: at,
        kind: 'event',
        who: 'coordinator',
        text: `「${LINE_BY_ID[id].name}」做完了：${LINE_BY_ID[id].conclusion}`,
        node: (
          <Event icon={<StatusIcon status="done" className="size-3.5" />}>
            <LineName id={id} />
            {/* The report's conclusion is the closing message's second line; don't say it twice. */}
            {!(id === 'report' && done) && LINE_BY_ID[id].conclusion}
          </Event>
        ),
      })
    }
  }
  if (s.phase >= 4 && snapshot(s, 'interviews') && !s.closed.includes('interviews')) {
    items.push({
      key: 4.1,
      kind: 'event',
      who: 'coordinator',
      text: '「访谈纪要提炼」验收没过，正在重做。',
      node: (
        <Event icon={<RotateCcw className="size-3.5 text-subtle" />}>
          <LineName id="interviews" />
          验收没过，正在重做
        </Event>
      ),
    })
  }
  if (done) {
    const k = activeLines(s).filter((l) => !s.closed.includes(l.id)).length
    const summary = `${k} 条都做完了，${visibleDeliverables(s).length} 项成品都已交付，验收通过。`
    items.push({
      key: 7.2,
      kind: 'msg',
      who: 'coordinator',
      text: summary,
      node: (
        <Turn>
          <p className="font-semibold">{summary}</p>
          {!s.removed.includes('report') && <p className="mt-2">{LINE_BY_ID.report.conclusion}</p>}
        </Turn>
      ),
    })
  }
  for (const m of s.chatExtra) {
    items.push({ key: m.key, kind: 'msg', who: 'user', text: m.text, node: <UserBubble>{m.text}</UserBubble> })
    items.push({
      key: m.key + 0.001,
      kind: 'msg',
      who: 'coordinator',
      text: m.reply,
      node: (
        <Turn>
          <p>{m.reply}</p>
        </Turn>
      ),
    })
  }
  return items.sort((a, b) => a.key - b.key)
}

function ChatPanel({ items }: { items: Item[] }) {
  const { set } = useStore()
  const scroller = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [items.length])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center justify-between border-b pr-2 pl-5">
        <span className="text-[13px] font-semibold">对话</span>
        <Button variant="ghost" size="icon" aria-label="收起对话" onClick={() => set({ chatOpen: false })}>
          <X />
        </Button>
      </div>
      <div ref={scroller} className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-6">
        {items.map((it, i) => (
          <div key={it.key} className={cn(i > 0 && (it.kind === 'event' && items[i - 1].kind === 'event' ? 'mt-2' : 'mt-5'))}>
            {it.node}
          </div>
        ))}
      </div>
    </div>
  )
}

function Composer() {
  const { s, set } = useStore()
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)
  const done = allDone(s)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }, [text])

  const send = () => {
    const t = text.trim()
    if (!t) return
    const reply = s.phase === 0 ? '好，开始前我按这个调整工作线。' : done ? '好，我开一条工作线来改，改完告诉你。' : '记下了，会转给相关的工作线。'
    set({ chatExtra: [...s.chatExtra, { key: s.phase + 0.5 + s.chatExtra.length * 0.01, text: t, reply }] })
    setText('')
  }

  const placeholder = s.phase === 0 ? '对协调者说：加一条线、改依赖、换 Agent……' : done ? '还想改什么？比如：幻灯片压到 6 页' : '对协调者说，或问问进度'

  return (
    <div className="flex items-end gap-2 rounded-[10px] border border-input bg-card py-1.5 pr-1.5 pl-4 focus-within:border-foreground/25">
      <textarea
        ref={ref}
        value={text}
        rows={1}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
        placeholder={placeholder}
        aria-label="对协调者说"
        className="block min-w-0 flex-1 resize-none bg-transparent py-1 text-[15px] leading-6 outline-none placeholder:text-subtle"
      />
      <Button size="icon" className="mb-0.5" disabled={!text.trim()} onClick={send} aria-label="发送">
        <ArrowUp />
      </Button>
    </div>
  )
}

/** The coordinator's latest line above the input; the whole log opens on the right. */
function BottomBar({ items }: { items: Item[] }) {
  const { s, set, goAnswer } = useStore()
  const latest = [...items].reverse().find((it) => it.who === 'coordinator')
  return (
    <div className="shrink-0 border-t px-6 pt-2.5 pb-4">
      <div className="mb-2 flex items-center gap-2 text-[13px] leading-5">
        <Logo className="size-4 shrink-0" />
        <p className="min-w-0 flex-1 truncate text-muted-foreground">{latest?.text}</p>
        {asking(s) && viewOf(s) !== 'lines' && (
          <Button variant="link" size="xs" className="px-0" onClick={goAnswer}>
            去回答
          </Button>
        )}
        <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => set({ chatOpen: !s.chatOpen, openLine: null })}>
          {s.chatOpen ? '收起对话' : '看完整对话'}
        </Button>
        <Pin id={6} />
      </div>
      <Composer />
    </div>
  )
}

// ---------- Plan ----------

function PlanCard({ l }: { l: Line }) {
  const { s, set } = useStore()
  const started = s.phase > 0
  const gone = s.removed.includes(l.id)
  const sn = snapshot(s, l.id)
  const outs = DELIVERABLES.filter((d) => d.from === l.id)
    .map((d) => d.title)
    .join('、')
  const canRemove = activeLines(s).length > 1

  return (
    <div className={cn('group rounded-[10px] border bg-card p-3.5', gone && 'border-dashed bg-transparent')}>
      <div className="flex items-start gap-2">
        {started && sn && <StatusIcon status={sn.status} progress={sn.step / l.steps.length} className="mt-0.5" />}
        <span className={cn('min-w-0 flex-1 text-[13px] leading-5 font-medium', gone && 'text-subtle line-through')}>{l.name}</span>
        {!started &&
          (gone ? (
            <Button variant="ghost" size="xs" className="-my-0.5 text-muted-foreground" onClick={() => set({ removed: s.removed.filter((x) => x !== l.id) })}>
              撤销
            </Button>
          ) : (
            <button
              type="button"
              aria-label={`删掉${l.name}`}
              disabled={!canRemove}
              onClick={() => set({ removed: [...s.removed, l.id] })}
              className="-my-0.5 inline-flex size-6 items-center justify-center rounded-md text-subtle opacity-0 group-hover:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:invisible"
            >
              <X className="size-3.5" />
            </button>
          ))}
      </div>
      {!gone && (
        <>
          <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">{l.reason}</p>
          <div className="mt-2.5 flex min-w-0 items-center gap-2">
            {started ? (
              <AgentLabel id={s.agents[l.id]} />
            ) : (
              <AgentSelect
                value={s.agents[l.id]}
                onChange={(v) => set({ agents: { ...s.agents, [l.id]: v } })}
                label={`${l.name}用哪家 Agent`}
                align="start"
                className="-ml-0.5 border border-input"
              />
            )}
            <span className="truncate text-xs text-subtle">交：{outs}</span>
          </div>
        </>
      )}
    </div>
  )
}

function PlanView() {
  const { s, set, toast } = useStore()
  const started = s.phase > 0
  const active = activeLines(s)
  const rows = started ? active : LINES
  const dependent = (l: Line) => l.deps.some((d) => !s.removed.includes(d))
  const first = rows.filter((l) => !dependent(l))
  const then = rows.filter((l) => dependent(l))
  const parallel = first.filter((l) => !s.removed.includes(l.id)).length
  const after = then.filter((l) => !s.removed.includes(l.id))
  const ds = visibleDeliverables(s)
  const sources = RECENT_SOURCES.filter((r) => s.projectSources.includes(r.id))

  let summary = after.length ? `前 ${parallel} 条同时做，「${after.map((l) => l.name).join('」「')}」等它们做完再汇总。` : `${parallel} 条同时做。`
  if (!started) summary += '可以换 Agent、删一条，或在下面告诉协调者怎么改。'

  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
      <div className="flex gap-10 px-8 pt-6 pb-10">
        <div className="min-w-0 flex-1">
          <h2 className="text-[17px] leading-7 font-semibold">{started ? `按这个计划开了 ${active.length} 条工作线` : `协调者建议拆成 ${active.length} 条工作线`}</h2>
          <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{summary}</p>
          {!started && (
            <p className="mt-1 text-xs text-subtle">
              用了「调研咨询」模板 ·{' '}
              <button type="button" className="underline-offset-2 hover:text-foreground hover:underline" onClick={() => toast({ text: '原型：会按空白项目重新拆' })}>
                改成空白
              </button>
            </p>
          )}

          <div className="mt-6 flex items-stretch">
            <div className="flex w-[300px] shrink-0 flex-col gap-3">
              {first.map((l) => (
                <PlanCard key={l.id} l={l} />
              ))}
            </div>
            {then.length > 0 && (
              <>
                <div aria-hidden className="flex w-20 shrink-0 items-center">
                  <div className="h-[calc(100%-56px)] w-3 rounded-r-lg border-y-[1.5px] border-r-[1.5px] border-input" />
                  <div className="flex flex-1 flex-col items-center gap-1">
                    <span className="text-[11px] text-muted-foreground">都做完后</span>
                    <div className="h-[1.5px] w-full bg-input" />
                  </div>
                </div>
                <div className="flex w-[260px] shrink-0 flex-col justify-center gap-3">
                  {then.map((l) => (
                    <PlanCard key={l.id} l={l} />
                  ))}
                </div>
              </>
            )}
          </div>

          {!started && (
            <div className="mt-6">
              <Button size="lg" onClick={() => set({ phase: 1 })}>
                {COPY.startLines(active.length)}
              </Button>
            </div>
          )}
        </div>

        <aside className="w-[240px] shrink-0">
          <h3 className="text-[13px] font-semibold">会交的 {ds.length} 样</h3>
          <ul className="mt-2">
            {ds.map((d) => (
              <li key={d.id} className="flex gap-2.5 border-t py-2.5">
                <FormatIcon kind={d.kind} className="mt-0.5" />
                <div className="min-w-0">
                  <div className="text-[13px] leading-5">
                    {d.title}
                    {!d.required && <span className="ml-1.5 text-[11px] text-subtle">可选</span>}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {d.format} · {d.file}
                  </div>
                </div>
              </li>
            ))}
          </ul>

          <div className="mt-8 flex items-center justify-between">
            <h3 className="text-[13px] font-semibold">资料</h3>
            <Button variant="ghost" size="xs" className="-mr-2 text-muted-foreground" onClick={() => toast({ text: '原型：这里会打开系统的选择文件窗口' })}>
              <Plus className="size-3.5" /> 添加
            </Button>
          </div>
          {sources.length ? (
            <ul className="mt-1">
              {sources.map((r) => (
                <li key={r.id} className="flex items-center gap-2.5 border-t py-2.5">
                  <SourceIcon kind={r.kind} className="size-4 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="truncate text-[13px] leading-5">{r.label}</div>
                    <div className="truncate text-xs text-muted-foreground">{r.path}</div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 border-t py-2.5 text-[13px] text-subtle">还没有资料</p>
          )}
        </aside>
      </div>
    </div>
  )
}

// ---------- Board ----------

const COLUMNS: { key: LineGroup; label: string; tone: string }[] = [
  { key: 'waiting', label: '等你处理', tone: 'text-warn-ink' },
  { key: 'active', label: '进行中', tone: 'text-muted-foreground' },
  { key: 'queued', label: '排队中', tone: 'text-muted-foreground' },
  { key: 'done', label: '已完成', tone: 'text-brand-ink' },
]

function CardHead({ l, trailing }: { l: Line; trailing?: ReactNode }) {
  const { s } = useStore()
  return (
    <div className="flex items-start gap-2">
      <span className="min-w-0 flex-1 text-[13px] leading-5 font-medium">{l.name}</span>
      <AgentLabel id={s.agents[l.id]} className="leading-5" />
      {trailing}
    </div>
  )
}

function WaitingCard({ l }: { l: Line }) {
  const { s } = useStore()
  const [flash, setFlash] = useState(false)
  const lastPing = useRef(s.questionPing)
  const sn = snapshot(s, l.id)!
  const q = questionLine(s)

  // "去回答" elsewhere bumps questionPing: flash the border once so the eye lands here.
  useEffect(() => {
    if (s.questionPing === lastPing.current) return
    lastPing.current = s.questionPing
    setFlash(false)
    const raf = requestAnimationFrame(() => setFlash(true))
    return () => cancelAnimationFrame(raf)
  }, [s.questionPing])

  return (
    <div
      data-question-card
      role="group"
      aria-label={`${l.name}在等你回答`}
      onAnimationEnd={() => setFlash(false)}
      className={cn('rounded-[10px] border border-warn/40 bg-card p-3', flash && 'flash-border')}
    >
      <CardHead l={l} />
      <p className="mt-0.5 truncate text-xs text-muted-foreground">
        第 {sn.step}/{l.steps.length} 步 · {l.steps[Math.max(0, sn.step - 1)].text}
      </p>
      {q === l.id && (
        <>
          <p className="mt-2.5 flex items-start gap-1.5 text-[13px] leading-5">
            <span>{QUESTIONS[q].text}</span>
            <Pin id={4} className="mt-0.5" />
          </p>
          <div className="mt-3">
            <QuestionAnswer where="board" size="sm" />
          </div>
        </>
      )}
    </div>
  )
}

function ActiveCard({ l }: { l: Line }) {
  const { s, set } = useStore()
  const [text, setText] = useState('')
  const sn = snapshot(s, l.id)!
  const st = sn.status
  const total = l.steps.length
  const done = Math.min(sn.step, total)
  const live = st === 'running' || st === 'checking'
  const open = s.expanded === l.id
  const extra = s.lineExtra[l.id] ?? []
  const sub = live ? `第 ${done}/${total} 步 · ${lineNow(s, l.id)}` : `${STATUS_LABEL[st]} · 第 ${done}/${total} 步`

  const send = () => {
    const t = text.trim()
    if (!t) return
    set({ lineExtra: { ...s.lineExtra, [l.id]: [...extra, { text: t, reply: '收到，按这个改。' }] } })
    setText('')
  }

  return (
    <div className={cn('rounded-[10px] border bg-card', open && 'border-subtle/60 shadow-sm', s.openLine === l.id && 'border-foreground/40')}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => set({ expanded: open ? null : l.id, openLine: null })}
        className="block w-full rounded-[10px] p-3 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <CardHead l={l} trailing={<ChevronDown className={cn('mt-0.5 size-4 shrink-0 text-subtle transition-transform', open && 'rotate-180')} />} />
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{sub}</p>
        <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-border">
          <div className="h-full rounded-full bg-muted-foreground/60" style={{ width: `${Math.max(6, (done / total) * 100)}%` }} />
        </div>
      </button>
      {open && (
        <div className="border-t px-3 pt-2.5 pb-3">
          <ol className="space-y-1">
            {l.steps.slice(Math.max(0, done - 4), done).map((step) => (
              <li key={step.text} className="flex gap-2 text-xs leading-4 text-muted-foreground">
                <Check className="mt-px size-3 shrink-0 text-subtle" />
                {step.text}
              </li>
            ))}
            {live && (
              <li className="flex gap-2 text-xs leading-4">
                <ProgressRing progress={done / total} className="size-3" />
                {lineNow(s, l.id, true)}
              </li>
            )}
          </ol>
          {extra.map((m, i) => (
            <p key={i} className="mt-2 text-xs leading-4">
              <span className="text-muted-foreground">你：</span>
              {m.text}
            </p>
          ))}
          {st === 'stopped' ? (
            <div className="mt-3 flex gap-2">
              <Button size="xs" variant="outline" onClick={() => set({ stopped: s.stopped.filter((x) => x !== l.id) })}>
                <Play /> 继续
              </Button>
              <Button size="xs" variant="outline" onClick={() => set({ rerunning: l.id, stopped: s.stopped.filter((x) => x !== l.id) })}>
                <RotateCw /> 重跑
              </Button>
            </div>
          ) : (
            <form
              className="mt-3 flex items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                send()
              }}
            >
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="插话"
                aria-label={`对${l.name}说`}
                className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none placeholder:text-subtle focus:border-subtle"
              />
              <Button type="button" size="xs" variant="outline" onClick={() => set({ stopped: [...s.stopped, l.id] })}>
                <Square className="size-2.5 fill-current" /> 停止
              </Button>
            </form>
          )}
          <button
            type="button"
            className="mt-2.5 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => set({ openLine: l.id, expanded: null, chatOpen: false })}
          >
            看完整记录和派给它的说明
          </button>
          <Pin id={7} className="ml-2" />
        </div>
      )}
    </div>
  )
}

function QueuedCard({ l }: { l: Line }) {
  const { s } = useStore()
  const deps = l.deps.filter((d) => !s.removed.includes(d))
  return (
    <div className="rounded-[10px] border border-dashed p-3">
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 text-[13px] leading-5 font-medium text-muted-foreground">{l.name}</span>
        <AgentLabel id={s.agents[l.id]} className="leading-5" />
      </div>
      <p className="mt-0.5 text-xs text-subtle">{waitingOn(s, l.id) ?? '排队中'}</p>
      {deps.length > 0 && (
        <ul className="mt-2.5 space-y-1.5">
          {deps.map((d) => {
            const sn = snapshot(s, d)!
            return (
              <li key={d} className="flex items-center gap-2 text-xs">
                <StatusIcon status={sn.status} progress={sn.step / LINE_BY_ID[d].steps.length} className="size-3.5" />
                <span className={cn(sn.status === 'done' ? 'text-muted-foreground' : 'text-foreground')}>{LINE_BY_ID[d].name}</span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function DoneCard({ l }: { l: Line }) {
  const { s, set } = useStore()
  const closed = snapshot(s, l.id)?.status === 'closed'
  return (
    <button
      type="button"
      onClick={() => set({ openLine: l.id, expanded: null, chatOpen: false })}
      aria-current={s.openLine === l.id || undefined}
      className={cn(
        'block w-full rounded-[10px] border bg-card p-3 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring',
        s.openLine === l.id && 'border-foreground/40 bg-accent/60',
        closed && 'opacity-60',
      )}
    >
      <CardHead l={l} />
      {closed ? (
        <p className="mt-0.5 text-xs text-subtle">已关闭</p>
      ) : (
        <>
          <p className="mt-1 line-clamp-3 text-xs leading-4 text-muted-foreground">{l.conclusion}</p>
          <p className="mt-2 flex items-center gap-1 text-xs text-brand-ink">
            <CircleCheck className="size-3.5" />
            验收通过
          </p>
        </>
      )}
    </button>
  )
}

function Board() {
  const { s } = useStore()
  const groups: Record<LineGroup, Line[]> = { waiting: [], active: [], queued: [], done: [] }
  for (const l of activeLines(s)) groups[lineGroup(snapshot(s, l.id)!.status)].push(l)
  // Closed lines sit at the end of the done column.
  groups.done.sort((a, b) => Number(s.closed.includes(a.id)) - Number(s.closed.includes(b.id)))

  return (
    <div className="thin-scroll grid min-h-0 flex-1 grid-cols-4 items-start gap-4 overflow-y-auto px-6 pt-5 pb-8">
      {COLUMNS.map((c) => (
        <section key={c.key} aria-label={c.label} className="flex min-w-0 flex-col gap-3">
          <h3 className={cn('text-xs font-medium', c.tone)}>
            {c.label} · {groups[c.key].length}
          </h3>
          {groups[c.key].map((l) => {
            if (c.key === 'waiting') return <WaitingCard key={l.id} l={l} />
            if (c.key === 'active') return <ActiveCard key={l.id} l={l} />
            if (c.key === 'queued') return <QueuedCard key={l.id} l={l} />
            return <DoneCard key={l.id} l={l} />
          })}
        </section>
      ))}
    </div>
  )
}

// ---------- Page ----------

const VIEWS: { key: View; label: string }[] = [
  { key: 'plan', label: '计划' },
  { key: 'lines', label: '工作线' },
  { key: 'outputs', label: '成品' },
]

export function Project() {
  const { s, set } = useStore()
  const items = useConversation()
  const view = viewOf(s)
  const done = allDone(s)
  const ds = visibleDeliverables(s)
  const delivered = ds.filter((d) => deliverableStatus(s, d.id) === 'delivered').length

  // Looking at the finished outputs takes "成品齐了" out of the inbox.
  useEffect(() => {
    if (view === 'outputs' && done && !s.seenDone) set({ seenDone: true })
  }, [view, done, s.seenDone, set])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-[52px] shrink-0 items-center gap-3 border-b px-4">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="flex h-7 items-center gap-1 rounded-md px-2 text-[13px] font-semibold hover:bg-accent data-[state=open]:bg-accent">
              {PROJECT.name}
              <ChevronDown className="size-3.5 text-subtle" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            {running(s) && (
              <>
                <DropdownMenuItem onSelect={() => set({ paused: !s.paused })}>{s.paused ? '继续' : '暂停所有工作线'}</DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={() => set({ modal: 'projectSettings', projectSettingsTab: 'general' })}>项目设置…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <div role="group" aria-label="视图" className="flex rounded-lg bg-accent p-0.5">
          {VIEWS.map((v) => {
            const on = view === v.key
            return (
              <button
                key={v.key}
                type="button"
                aria-pressed={on}
                onClick={() => set({ view: v.key })}
                className={cn(
                  'flex h-7 items-center gap-1.5 rounded-md px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  on ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {v.label}
                {v.key === 'lines' && asking(s) && <span aria-label="有工作线等你处理" className="size-1.5 rounded-full bg-warn" />}
                {v.key === 'outputs' && running(s) && (
                  <span className="text-xs text-subtle tabular-nums">
                    {delivered}/{ds.length}
                  </span>
                )}
              </button>
            )
          })}
        </div>
        {/* While the view follows the run, say so; a manual pick turns it off and the words go. */}
        {s.view === null && (
          <span className="flex items-center gap-1.5 text-xs text-subtle">
            {COPY.viewAuto}
            <Pin id={5} />
          </span>
        )}
        {s.paused && <span className="ml-auto text-xs text-muted-foreground">已暂停</span>}
      </header>

      {/* The side panel pushes the main area over rather than covering it, so the card you clicked stays in view. */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {view === 'plan' && <PlanView />}
          {view === 'lines' && (s.phase === 0 ? <NotStarted /> : <Board />)}
          {view === 'outputs' && <Outputs />}
        </div>

        {(s.openLine || s.chatOpen) && (
          <aside className="flex w-[400px] shrink-0 flex-col border-l bg-background">
            {s.openLine ? <LineDetail key={s.openLine} id={s.openLine} /> : <ChatPanel items={items} />}
          </aside>
        )}
      </div>

      <BottomBar items={items} />
    </div>
  )
}

function NotStarted() {
  const { s } = useStore()
  return (
    <div className="flex flex-1 items-center justify-center px-8 pb-12 text-[13px] text-muted-foreground">
      点「{COPY.startLines(activeLines(s).length)}」后，每条线的进度在这里
    </div>
  )
}
