import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ChevronDown, CornerDownRight, RotateCcw, X } from 'lucide-react'
import { LINES, LINE_BY_ID, PROJECT, RECENT_SOURCES, type LineId } from '@/data'
import { COPY } from '@/copy'
import { activeLines, allDone, questionLine, snapshot, useStore, visibleDeliverables } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { AgentLabel, AgentSelect, Logo, Pin, StatusIcon } from '@/components/common'
import { QuestionCard } from '@/components/Question'
import { Overview } from './Overview'
import { SourceIcon } from './Home'

// ---------- Message pieces ----------

function UserBubble({ children, sources }: { children: ReactNode; sources?: typeof RECENT_SOURCES }) {
  return (
    <div className="fade-up flex flex-col items-end gap-2">
      <div className="max-w-[80%] rounded-[10px] bg-bubble px-4 py-2 text-[15px] leading-6 whitespace-pre-wrap">{children}</div>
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
    <div className="fade-up flex gap-3">
      <Logo className="mt-1 size-4 shrink-0" />
      <div className="min-w-0 flex-1 text-[15px] leading-6">{children}</div>
    </div>
  )
}

/** One line in the log: a small status icon in the gutter, then quiet text. */
function Event({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="fade-up flex gap-3 text-[13px] leading-5 text-muted-foreground">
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
      onClick={() => set({ openLine: id, openDeliverable: null })}
      className="mr-2 font-medium text-foreground underline-offset-2 hover:underline"
    >
      {LINE_BY_ID[id].name}
    </button>
  )
}

// ---------- The proposed plan ----------

/** Before the run: the one place to change the lines. After it: a read-only record of what was started. */
function PlanCard({ readOnly = false }: { readOnly?: boolean }) {
  const { s, set, toast } = useStore()
  const active = activeLines(s)
  const rows = readOnly ? active : LINES

  const waitText = (deps: LineId[]) => {
    const nos = deps.filter((d) => !s.removed.includes(d)).map((d) => LINE_BY_ID[d].no)
    return nos.length ? `等 ${nos.join('、')} 做完` : null
  }

  return (
    <div className="rounded-[10px] border bg-card">
      <ul className="divide-y">
        {rows.map((l) => {
          const gone = s.removed.includes(l.id)
          const wait = waitText(l.deps)
          return (
            <li key={l.id} className="group flex items-start gap-3 px-4 py-3 text-[13px] leading-5">
              <span className="w-3 shrink-0 text-subtle tabular-nums">{l.no}</span>
              <div className="min-w-0 flex-1">
                {gone ? (
                  <span className="text-subtle line-through">{l.name}</span>
                ) : (
                  <>
                    <div className="font-medium">{l.name}</div>
                    <div className="text-muted-foreground">{l.reason}</div>
                    {wait && <div className="mt-1 text-xs text-subtle">{wait}</div>}
                  </>
                )}
              </div>
              {readOnly ? (
                <AgentLabel id={s.agents[l.id]} className="leading-5" />
              ) : gone ? (
                <Button variant="ghost" size="xs" className="-my-0.5 text-muted-foreground" onClick={() => set({ removed: s.removed.filter((x) => x !== l.id) })}>
                  撤销
                </Button>
              ) : (
                <div className="-my-0.5 flex shrink-0 items-center gap-1">
                  <AgentSelect value={s.agents[l.id]} onChange={(v) => set({ agents: { ...s.agents, [l.id]: v } })} label={`${l.name}用哪家 Agent`} />
                  <button
                    type="button"
                    aria-label={`删掉${l.name}`}
                    disabled={active.length <= 1}
                    onClick={() => set({ removed: [...s.removed, l.id] })}
                    className="inline-flex size-6 items-center justify-center rounded-md text-subtle opacity-0 group-hover:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:invisible"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {!readOnly && (
        <div className="flex items-center justify-between border-t px-4 py-3">
          <Button variant="link" size="sm" className="px-0 text-muted-foreground hover:text-foreground" onClick={() => toast({ text: '原型：会按空白项目重新拆' })}>
            不用模板
          </Button>
          <div className="flex items-center gap-2">
            <Pin id={6} />
            <Button onClick={() => set({ phase: 1 })}>{COPY.startLines(active.length)}</Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** After the run starts the card folds into one line; it can be opened to see what was started. */
function StartedRow() {
  const { s } = useStore()
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="-mx-1 inline-flex h-6 items-center gap-1 rounded-md px-1 text-[13px] text-muted-foreground hover:text-foreground"
        >
          已开始 {activeLines(s).length} 条工作线
          <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
        </button>
        <Pin id={6} />
      </div>
      {open && (
        <div className="fade-up mt-2">
          <PlanCard readOnly />
        </div>
      )}
    </div>
  )
}

// ---------- Composer ----------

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
    const reply = s.phase === 0 ? '好，开始前我按这个调整工作线。' : done ? '好，我开一条工作线来改，改完在这里告诉你。' : '记下了，会转给相关的工作线。'
    set({ chatExtra: [...s.chatExtra, { key: s.phase + 0.5 + s.chatExtra.length * 0.01, text: t, reply }] })
    setText('')
  }

  const placeholder = s.phase === 0 ? '想改哪条，直接说' : done ? '还想改什么？比如：幻灯片压到 6 页' : '追加要求，或问问进度'

  return (
    <div className="flex items-end gap-2 rounded-[10px] border border-input bg-card py-2 pr-2 pl-4 focus-within:border-foreground/25">
      <textarea
        id="chat-input"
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
        aria-label="给协调者发消息"
        className="block min-w-0 flex-1 resize-none bg-transparent py-1 text-[15px] leading-6 outline-none placeholder:text-subtle"
      />
      <Button size="icon" className="mb-0.5" disabled={!text.trim()} onClick={send} aria-label="发送">
        <ArrowUp />
      </Button>
    </div>
  )
}

// ---------- Page ----------

export function Project() {
  const { s, set } = useStore()
  const scroller = useRef<HTMLDivElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  const q = questionLine(s)
  const done = allDone(s)
  const running = s.phase >= 1 && !done
  const asking = s.phase === 2 && !!q && !s.answer

  // Conversation, ordered by the phase each entry belongs to. Only events and decisions; live state is in the right panel.
  const items: { key: number; kind: 'msg' | 'event'; node: ReactNode }[] = [
    { key: 0, kind: 'msg', node: <UserBubble sources={RECENT_SOURCES.filter((r) => s.composerSources.includes(r.id))}>{s.goal}</UserBubble> },
    {
      key: 0.1,
      kind: 'msg',
      node: (
        <Turn>
          <p>按调研咨询模板拆成 4 条工作线，前 3 条同时做，第 4 条等它们做完再汇总。</p>
          {s.phase === 0 ? (
            <div className="mt-4">
              <PlanCard />
            </div>
          ) : (
            <StartedRow />
          )}
        </Turn>
      ),
    },
  ]

  if (s.answer && q) {
    items.push({
      key: 3,
      kind: 'event',
      node: (
        <Event icon={<CornerDownRight className="size-3.5 text-subtle" />}>
          <LineName id={q} />
          你回答了：{s.answer.text}
        </Event>
      ),
    })
  }

  const isDone = (id: LineId) => snapshot(s, id)?.status === 'done'
  const finished: [LineId, number][] = [
    ['market', 4],
    ['interviews', 5],
    ['competitors', 6],
    ['report', 7],
  ]
  for (const [id, at] of finished) {
    if (s.phase >= at && isDone(id)) {
      items.push({
        key: at,
        kind: 'event',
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
      node: (
        <Event icon={<RotateCcw className="size-3.5 text-subtle" />}>
          <LineName id="interviews" />
          验收没过，正在重做
        </Event>
      ),
    })
  }

  if (done) {
    const n = activeLines(s).filter((l) => !s.closed.includes(l.id)).length
    items.push({
      key: 7.2,
      kind: 'msg',
      node: (
        <Turn>
          <p className="font-semibold">
            {n} 条都做完了，{visibleDeliverables(s).length} 项成品都已交付，验收通过。
          </p>
          {!s.removed.includes('report') && <p className="mt-2">{LINE_BY_ID.report.conclusion}</p>}
        </Turn>
      ),
    })
  }

  for (const m of s.chatExtra) {
    items.push({ key: m.key, kind: 'msg', node: <UserBubble>{m.text}</UserBubble> })
    items.push({
      key: m.key + 0.001,
      kind: 'msg',
      node: (
        <Turn>
          <p>{m.reply}</p>
        </Turn>
      ),
    })
  }
  items.sort((a, b) => a.key - b.key)

  // Follow new entries, and the question card docking above the input.
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [items.length, asking])

  // "去回答" from the right panel or a line detail: bring the docked card into view (the card flashes itself).
  const lastPing = useRef(s.questionPing)
  useEffect(() => {
    if (s.questionPing === lastPing.current) return
    lastPing.current = s.questionPing
    dock.current?.querySelector('[data-question-card]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [s.questionPing])

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className={cn('flex h-[52px] shrink-0 items-center gap-2 border-b px-4 transition-colors', scrolled ? 'border-border' : 'border-transparent')}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex h-7 items-center gap-1 rounded-md px-2 text-[13px] font-semibold hover:bg-accent data-[state=open]:bg-accent"
              >
                {PROJECT.name}
                <ChevronDown className="size-3.5 text-subtle" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-48">
              {running && (
                <>
                  <DropdownMenuItem onSelect={() => set({ paused: !s.paused })}>{s.paused ? '继续' : '暂停所有工作线'}</DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem onSelect={() => set({ modal: 'projectSettings', projectSettingsTab: 'general' })}>项目设置…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {s.paused && <span className="text-xs text-muted-foreground">已暂停</span>}
        </header>

        <div ref={scroller} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)} className="thin-scroll min-h-0 flex-1 overflow-y-auto px-6">
          <div className="mx-auto max-w-[680px] pt-4 pb-8">
            {items.map((it, i) => (
              <div key={it.key} className={cn(i > 0 && (it.kind === 'event' && items[i - 1].kind === 'event' ? 'mt-2' : 'mt-6'))}>
                {it.node}
              </div>
            ))}
          </div>
        </div>

        <div ref={dock} className="shrink-0 px-6 pb-6">
          <div className="mx-auto flex max-w-[680px] flex-col gap-3">
            <QuestionCard where="chat" />
            <Composer />
          </div>
        </div>
      </section>

      <Overview />
    </div>
  )
}
