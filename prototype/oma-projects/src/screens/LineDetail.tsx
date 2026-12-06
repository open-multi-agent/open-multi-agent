import { useState, type ReactNode } from 'react'
import { ArrowUp, Check, ChevronLeft, CircleCheck, Ellipsis, Play, RotateCw, Square } from 'lucide-react'
import { DELIVERABLES, LINE_BY_ID, type LineId } from '@/data'
import { snapshot, useStore, type State } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { AgentLabel, FormatIcon, Pin, StatusIcon, STATUS_LABEL } from '@/components/common'

/** What a line in progress is doing right now. `full` keeps the retry reason (the detail has room for it). */
export function lineNow(s: State, id: LineId, full = false): string {
  const l = LINE_BY_ID[id]
  const sn = snapshot(s, id)
  if (!sn) return ''
  if (s.rerunning === id) return '重跑中'
  if (sn.retry) return full && sn.doing ? sn.doing : '验收没过，重做中'
  if (sn.status === 'checking') return '验收中'
  return l.steps[Math.min(sn.step, l.steps.length - 1)].text
}

/** "等另外 3 条做完" (or the one line's name) while a line waits on others, null when nothing blocks it. */
export function waitingOn(s: State, id: LineId): string | null {
  const open = LINE_BY_ID[id].deps.filter((d) => !s.removed.includes(d) && !s.closed.includes(d) && snapshot(s, d)?.status !== 'done')
  if (!open.length) return null
  return open.length === 1 ? `等「${LINE_BY_ID[open[0]].name}」做完` : `等另外 ${open.length} 条做完`
}

function Node({ icon, last, children }: { icon: ReactNode; last?: boolean; children: ReactNode }) {
  return (
    <li className={cn('flex gap-3', !last && 'pb-2')}>
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">{icon}</span>
      <div className="min-w-0 flex-1 text-[13px] leading-5">{children}</div>
    </li>
  )
}

function Section({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex h-5 items-center gap-2">
        <h3 className="text-[11px] font-semibold text-muted-foreground">{title}</h3>
        {extra}
      </div>
      {children}
    </section>
  )
}

export function LineDetail({ id }: { id: LineId }) {
  const { s, set, goAnswer, openPreview } = useStore()
  const [text, setText] = useState('')
  const [briefOpen, setBriefOpen] = useState(false)
  const l = LINE_BY_ID[id]
  const sn = snapshot(s, id)
  if (!sn) return null

  const st = sn.status
  const total = l.steps.length
  const live = st === 'running' || st === 'checking'
  const notStarted = st === 'queued' || st === 'proposed'
  const doneSteps = notStarted ? 0 : Math.min(sn.step, total)
  const extra = s.lineExtra[id] ?? []
  const outs = DELIVERABLES.filter((d) => d.from === id)

  const meta = [STATUS_LABEL[st]]
  if (!notStarted && st !== 'done' && st !== 'closed') meta.push(`${doneSteps}/${total} 步`)
  if (sn.elapsed && !notStarted) meta.push(sn.elapsed)

  const send = () => {
    const t = text.trim()
    if (!t) return
    set({ lineExtra: { ...s.lineExtra, [id]: [...extra, { text: t, reply: '收到，按这个改。' }] } })
    setText('')
  }
  const stop = () => set({ stopped: [...s.stopped, id] })
  const resume = () => set({ stopped: s.stopped.filter((x) => x !== id) })
  const rerun = () => set({ rerunning: id, stopped: s.stopped.filter((x) => x !== id) })

  let tail: ReactNode
  if (notStarted) {
    tail = (
      <Node icon={<StatusIcon status={st} />} last>
        <span className="text-muted-foreground">{waitingOn(s, id) ?? STATUS_LABEL[st]}</span>
      </Node>
    )
  } else if (live) {
    tail = (
      <Node icon={<StatusIcon status={st} progress={sn.step / total} />} last>
        {lineNow(s, id, true)}
      </Node>
    )
  } else if (st === 'waiting') {
    tail = (
      <Node icon={<StatusIcon status="waiting" />} last>
        <div className="flex items-center gap-3">
          <span className="text-warn-ink">在等你回答</span>
          <Button variant="link" size="xs" className="ml-auto h-5 px-0 text-[13px]" onClick={goAnswer}>
            去回答
          </Button>
        </div>
      </Node>
    )
  } else if (st === 'done') {
    tail = (
      <Node icon={<CircleCheck className="size-4 text-brand" />} last>
        <div className="font-medium">验收通过</div>
        <p className="mt-1">{l.conclusion}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {outs.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => openPreview(d.id)}
              className="inline-flex h-7 items-center gap-1.5 rounded border bg-background px-2 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              <FormatIcon kind={d.kind} className="size-3.5" />
              {d.file}
            </button>
          ))}
        </div>
      </Node>
    )
  } else {
    tail = (
      <Node icon={<StatusIcon status={st} />} last>
        <span className="text-muted-foreground">{STATUS_LABEL[st]}</span>
      </Node>
    )
  }

  const talkable = live || st === 'waiting' || st === 'paused' || st === 'stopped'

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-5 pb-4">
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" className="-ml-2" aria-label="返回" onClick={() => set({ openLine: null })}>
            <ChevronLeft />
          </Button>
          <h2 className="min-w-0 flex-1 truncate text-[17px] font-semibold">{l.name}</h2>
          {st !== 'done' && st !== 'closed' && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="-mr-2" aria-label="更多">
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => set({ closed: [...s.closed, id], openLine: null })}>标为不再需要</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        <div className="mt-0.5 truncate pl-6 text-xs text-muted-foreground">
          <AgentLabel id={s.agents[id]} />
          {' · '}
          {meta.join(' · ')}
        </div>
      </div>

      <div className="thin-scroll min-h-0 flex-1 space-y-6 overflow-y-auto px-5 pb-6">
        <Section
          title="协调者的说明"
          extra={
            <>
              <Pin id={7} />
              <button type="button" onClick={() => setBriefOpen(!briefOpen)} className="ml-auto text-xs text-muted-foreground hover:text-foreground">
                {briefOpen ? '收起' : '展开'}
              </button>
            </>
          }
        >
          <p className={cn('text-[13px] leading-5', !briefOpen && 'line-clamp-2')}>{l.brief}</p>
        </Section>

        <Section title="步骤">
          <ol>
            {l.steps.slice(0, doneSteps).map((step) => (
              <Node key={step.text} icon={<Check className="size-3.5 text-subtle" />}>
                <span className="text-muted-foreground">{step.text}</span>
              </Node>
            ))}
            {tail}
          </ol>
        </Section>

        {extra.length > 0 && (
          <div className="space-y-4">
            {extra.map((m, i) => (
              <div key={i} className="space-y-2 text-[13px] leading-5">
                <div className="ml-auto w-fit max-w-[85%] rounded-[10px] bg-bubble px-3 py-2">{m.text}</div>
                <p>{m.reply}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      {(talkable || st === 'done') && (
        <div className="shrink-0 px-5 pt-2 pb-4">
          {st === 'done' ? (
            <Button size="sm" variant="outline" onClick={rerun}>
              <RotateCw /> 重跑这条
            </Button>
          ) : (
            <>
              {st === 'stopped' && (
                <div className="mb-2 flex gap-2">
                  <Button size="sm" variant="outline" onClick={resume}>
                    <Play /> 继续
                  </Button>
                  <Button size="sm" variant="outline" onClick={rerun}>
                    <RotateCw /> 重跑
                  </Button>
                </div>
              )}
              <div className="flex items-center gap-2 rounded-[10px] border border-input bg-card py-1 pr-1 pl-3 focus-within:border-subtle">
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && send()}
                  placeholder="对这条线说…"
                  className="h-7 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-subtle"
                />
                {live && !text.trim() ? (
                  <Button size="icon" variant="outline" className="rounded-full" onClick={stop} aria-label="停止" title="停止">
                    <Square className="size-2.5 fill-current" />
                  </Button>
                ) : (
                  <Button size="icon" className="rounded-full" disabled={!text.trim()} onClick={send} aria-label="发送">
                    <ArrowUp className="size-3.5" />
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
