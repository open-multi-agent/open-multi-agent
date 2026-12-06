import { useEffect, useRef, useState } from 'react'
import { ArrowUp, ChevronDown, CircleCheck, Package, Pause, Play, Plus, Settings, Trash, Undo2 } from 'lucide-react'
import { AGENT_ORDER, AGENTS, DELIVERABLES, LINES, LINE_BY_ID, PROJECT, type AgentId, type LineId } from '@/data'
import { COPY } from '@/copy'
import { activeLines, allDone, questionLine, snapshot, useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { AgentChip, FormatIcon, Logo, Pin, StatusIcon, STATUS_LABEL } from '@/components/common'
import { QuestionCard } from '@/components/Question'
import { Overview } from './Overview'
import { RECENT_SOURCES } from '@/data'
import { SourceIcon } from './Home'

function UserBubble({ children }: { children: React.ReactNode }) {
  return (
    <div className="fade-up flex justify-end">
      <div className="max-w-[80%] rounded-2xl bg-bubble px-4 py-2.5 text-[15px] leading-relaxed">{children}</div>
    </div>
  )
}

function Coordinator({ children, pin }: { children: React.ReactNode; pin?: number }) {
  return (
    <div className="fade-up">
      <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Logo className="size-4" />
        <span className="font-medium text-foreground/80">协调者</span>
        <span>·</span>
        <span>跑在</span>
        <AgentChip id="claude" size="xs" />
        {pin && <Pin id={pin} />}
      </div>
      <div className="space-y-3 text-[15px] leading-relaxed">{children}</div>
    </div>
  )
}

function SuggestionCard() {
  const { s, set, toast } = useStore()
  const started = s.phase >= 1
  const lines = activeLines(s)
  const removed = LINES.filter((l) => s.removed.includes(l.id))

  const depText = (id: LineId) => {
    const deps = LINE_BY_ID[id].deps.filter((d) => !s.removed.includes(d))
    return deps.length ? deps.map((d) => `${LINE_BY_ID[d].no} ${LINE_BY_ID[d].name}`).join('、') : '无，马上开始'
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        用了「调研咨询」模板 ·
        <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => toast({ text: '原型：改成空白后，由协调者自己拆工作线' })}>
          改成空白
        </button>
      </div>
      <div className="relative rounded-xl border bg-card shadow-xs">
        <Pin id={7} className="absolute -top-2 -right-2" />
        <div className="flex items-center justify-between border-b px-4 py-2.5">
          <span className="text-sm font-semibold">{started ? `已开始 ${lines.length} 条工作线` : `建议的工作线 · ${lines.length}`}</span>
          {!started && <span className="text-xs text-muted-foreground">并行上限 {s.parallel}，依赖没做完的会排队</span>}
        </div>
        <ul className="divide-y">
          {lines.map((l) => {
            const sn = snapshot(s, l.id)!
            return (
              <li key={l.id} className="flex gap-3 px-4 py-3">
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold">{l.no}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{l.name}</span>
                    {started && (
                      <button
                        type="button"
                        onClick={() => set({ openLine: l.id, rightTab: 'lines', openDeliverable: null })}
                        className="ml-1 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                      >
                        <StatusIcon status={sn.status} className="size-3.5" />
                        {STATUS_LABEL[sn.status]}
                      </button>
                    )}
                  </div>
                  <p className="mt-0.5 text-[13px] text-muted-foreground">{l.reason}</p>
                  <p className="mt-1 text-xs text-muted-foreground">依赖：{depText(l.id)}</p>
                </div>
                <div className="flex shrink-0 items-start gap-1">
                  {started ? (
                    <AgentChip id={s.agents[l.id]} />
                  ) : (
                    <Select value={s.agents[l.id]} onValueChange={(v) => set({ agents: { ...s.agents, [l.id]: v as AgentId } })}>
                      <SelectTrigger size="sm" className="h-7 gap-1 px-2 text-xs" aria-label={`${l.name} 用哪家 Agent`}>
                        <span className="flex items-center gap-1.5">
                          <span className={cn('size-1.5 rounded-full', AGENTS[s.agents[l.id]].dot)} />
                          {AGENTS[s.agents[l.id]].name}
                        </span>
                      </SelectTrigger>
                      <SelectContent>
                        {AGENT_ORDER.map((id) => (
                          <SelectItem key={id} value={id} disabled={id === 'dsh' && !s.dshLoggedIn}>
                            {AGENTS[id].name}
                            {id === 'dsh' && !s.dshLoggedIn ? '（未登录）' : ''}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  {!started && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      aria-label={`删掉 ${l.name}`}
                      disabled={lines.length <= 1}
                      onClick={() => set({ removed: [...s.removed, l.id] })}
                    >
                      <Trash className="size-3.5" />
                    </Button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
        {!started && removed.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
            删掉了：
            {removed.map((l) => (
              <button
                key={l.id}
                type="button"
                className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 hover:text-foreground"
                onClick={() => set({ removed: s.removed.filter((x) => x !== l.id) })}
              >
                <Undo2 className="size-3" /> {l.name}
              </button>
            ))}
          </div>
        )}
        {!started && (
          <div className="flex items-center justify-end gap-2 border-t px-4 py-3">
            <Button variant="ghost" size="sm" onClick={() => document.getElementById('chat-input')?.focus()}>
              在对话里改
            </Button>
            <Button size="sm" onClick={() => set({ phase: 1 })}>
              {COPY.startLines(lines.length)}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

function ResultCard({ id }: { id: LineId }) {
  const { s, set } = useStore()
  const l = LINE_BY_ID[id]
  const sn = snapshot(s, id)
  if (!sn) return null
  const outs = DELIVERABLES.filter((d) => d.from === id)
  return (
    <div className="fade-up rounded-xl border bg-card p-3.5">
      <div className="flex items-center gap-2">
        <CircleCheck className="size-4 text-brand" />
        <button type="button" className="font-medium hover:underline" onClick={() => set({ openLine: id, rightTab: 'lines', openDeliverable: null })}>
          {l.name}
        </button>
        <span className="text-xs text-muted-foreground">做完了 · 用时 {sn.elapsed}</span>
        <AgentChip id={s.agents[id]} size="xs" className="ml-auto" />
      </div>
      <p className="mt-1.5 text-[14px]">{l.conclusion}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {outs.map((d) => (
          <button
            key={d.id}
            type="button"
            onClick={() => set({ rightTab: 'outputs', openDeliverable: d.id, openLine: null })}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border bg-background px-2 text-xs hover:bg-accent"
          >
            <FormatIcon kind={d.kind} className="size-3.5" />
            {d.file}
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">验收：{l.acceptance}</p>
    </div>
  )
}

export function Project() {
  const { s, set, toast } = useStore()
  const [text, setText] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const q = questionLine(s)
  const done = allDone(s)

  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [s.phase, s.chatExtra.length, s.answer])

  const doneAt = (id: LineId) => {
    const sn = snapshot(s, id)
    return sn?.status === 'done'
  }

  const send = () => {
    const t = text.trim()
    if (!t) return
    const reply =
      s.phase === 0
        ? '好的。原型里改卡片请直接换每行的 Agent 或删掉一行；真产品里我会按你的话重出一张卡片。'
        : '收到，记下了。我会把这条要求转给相关的工作线，汇报时一起说明。（原型不会真的执行）'
    set({ chatExtra: [...s.chatExtra, { key: s.phase + 0.5 + s.chatExtra.length * 0.01, text: t, reply }] })
    setText('')
  }

  // Conversation, ordered by the phase each message belongs to.
  const items: { key: number; node: React.ReactNode }[] = [
    { key: 0, node: <UserBubble>{s.goal}</UserBubble> },
    {
      key: 0.1,
      node: (
        <Coordinator pin={6}>
          <p>
            这是个调研项目，我按「调研咨询」模板拆成 4 条工作线：前三条互不依赖，可以同时开始；「报告与汇报幻灯片」要等它们做完。你给的两份资料（访谈纪要、品牌名单）已经加进项目，工作线只读不改。
          </p>
          <SuggestionCard />
        </Coordinator>
      ),
    },
  ]
  if (s.phase >= 1) {
    // What happened at the moment of starting, not the live state.
    const hasDeps = (l: (typeof LINES)[number]) => l.deps.some((d) => !s.removed.includes(d))
    const running = activeLines(s).filter((l) => !hasDeps(l)).map((l) => `「${l.name}」`)
    const queued = activeLines(s).filter(hasDeps)
    items.push({
      key: 1,
      node: (
        <Coordinator>
          <p>
            开始了。{running.join('')}在并行跑
            {queued.length > 0 && <>，「{queued.map((l) => l.name).join('、')}」等它依赖的线做完再开始</>}。做完或卡住时我会在这里告诉你，进度在右边看。
          </p>
        </Coordinator>
      ),
    })
  }
  if (s.phase >= 2 && q) {
    items.push({
      key: 2,
      node: (
        <Coordinator pin={8}>
          <p>「{LINE_BY_ID[q].name}」停下来问你一个问题，其他线照常在跑：</p>
          <QuestionCard where="chat" />
        </Coordinator>
      ),
    })
  }
  const order: [LineId, number][] = [
    ['market', 4],
    ['interviews', 5],
    ['competitors', 6],
    ['report', 7],
  ]
  for (const [id, at] of order) {
    if (s.phase >= at && doneAt(id)) items.push({ key: at, node: <ResultCard id={id} /> })
  }
  if (done) {
    items.push({
      key: 7.2,
      node: (
        <Coordinator>
          <p>
            {activeLines(s).length} 条工作线都做完了，项目验收通过：交付物清单 {DELIVERABLES.filter((d) => !s.removed.includes(d.from)).length} 项都交了。结论是<strong>建议进入，先在两个城市做三个月的订阅试点</strong>，依据和数字在报告里。
          </p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => set({ rightTab: 'outputs', openDeliverable: null, openLine: null })}>
              打开成品页
            </Button>
            <Button size="sm" variant="outline" onClick={() => set({ modal: 'export' })}>
              <Package /> {COPY.exportAll}
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">还想改什么直接说，比如「幻灯片压到 6 页」，我会开新的工作线或交给已有的线。</p>
        </Coordinator>
      ),
    })
  }
  for (const m of s.chatExtra) {
    items.push({ key: m.key, node: <UserBubble>{m.text}</UserBubble> })
    items.push({
      key: m.key + 0.001,
      node: (
        <Coordinator>
          <p>{m.reply}</p>
        </Coordinator>
      ),
    })
  }
  items.sort((a, b) => a.key - b.key)

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {/* Center: coordinator conversation */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="flex items-center gap-1 rounded-md px-1.5 py-1 font-semibold hover:bg-accent">
                {PROJECT.name}
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => set({ modal: 'projectSettings', projectSettingsTab: 'general' })}>重命名</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => toast({ text: '原型：这里会在访达中打开项目文件夹' })}>在访达中打开项目文件夹</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => set({ modal: 'projectSettings', projectSettingsTab: 'general' })}>项目设置</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="rounded-md bg-brand-soft px-1.5 py-0.5 text-xs font-medium text-brand-ink">模板：调研咨询</span>
          {s.paused && <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs">已暂停</span>}
          <div className="ml-auto flex items-center gap-1">
            {s.phase >= 1 && !done && (
              <Button variant="ghost" size="sm" onClick={() => set({ paused: !s.paused })}>
                {s.paused ? <Play /> : <Pause />}
                {s.paused ? '继续项目' : '暂停项目'}
              </Button>
            )}
            <Button variant="ghost" size="icon" aria-label="项目设置" onClick={() => set({ modal: 'projectSettings', projectSettingsTab: 'general' })}>
              <Settings />
            </Button>
          </div>
        </header>

        <div ref={scroller} className="thin-scroll min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[720px] space-y-6 px-6 py-6">
            {items.map((it) => (
              <div key={it.key}>{it.node}</div>
            ))}
          </div>
        </div>

        <div className="mx-auto w-full max-w-[720px] px-6 pb-5">
          <div className="rounded-2xl border bg-card shadow-xs focus-within:border-foreground/25">
            <textarea
              id="chat-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  send()
                }
              }}
              rows={1}
              placeholder={s.phase === 0 ? '想怎么改工作线，直接说…' : '追加要求，或问问进度…'}
              className="block w-full resize-none bg-transparent px-4 pt-3 pb-1 text-[15px] outline-none placeholder:text-muted-foreground"
            />
            <div className="flex items-center gap-2 px-2.5 pb-2.5">
              <Button variant="ghost" size="icon" aria-label="添加资料" onClick={() => set({ rightTab: 'context', openLine: null, openDeliverable: null })}>
                <Plus />
              </Button>
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                {RECENT_SOURCES.filter((r) => s.composerSources.includes(r.id)).map((r) => (
                  <span key={r.id} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                    <SourceIcon kind={r.kind} className="size-3" />
                    {r.label}
                  </span>
                ))}
              </span>
              <span className="ml-auto text-xs text-muted-foreground">协调者 · Claude Code</span>
              <Button size="icon" className="size-8 rounded-full" disabled={!text.trim()} onClick={send} aria-label="发送">
                <ArrowUp />
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* Right: overview panel */}
      <Overview />
    </div>
  )
}
