import { useState } from 'react'
import { ArrowUp, Check, ChevronLeft, CircleCheck, CircleSlash, Ellipsis, LoaderCircle, Play, RotateCw, Square, TriangleAlert } from 'lucide-react'
import { DELIVERABLES, LINE_BY_ID, type LineId } from '@/data'
import { questionLine, snapshot, useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { AgentChip, FormatIcon, Pin, StatusIcon, STATUS_LABEL, StepIcon } from '@/components/common'
import { QuestionCard } from '@/components/Question'

export function LineDetail({ id }: { id: LineId }) {
  const { s, set } = useStore()
  const [text, setText] = useState('')
  const [briefOpen, setBriefOpen] = useState(true)
  const l = LINE_BY_ID[id]
  const sn = snapshot(s, id)
  if (!sn) return null
  const q = questionLine(s)
  const isRunning = sn.status === 'running' || sn.status === 'checking'
  const canRerun = sn.status === 'done' || sn.status === 'stopped'
  const extra = s.lineExtra[id] ?? []
  const outs = DELIVERABLES.filter((d) => d.from === id)
  const deps = l.deps.filter((d) => !s.removed.includes(d))
  const stepsShown = sn.status === 'queued' || sn.status === 'proposed' ? 0 : sn.step

  const send = () => {
    const t = text.trim()
    if (!t) return
    set({ lineExtra: { ...s.lineExtra, [id]: [...extra, { text: t, reply: '收到，按这个改。（原型不会真的执行）' }] } })
    setText('')
  }
  const stop = () => set({ stopped: [...s.stopped, id] })
  const resume = () => set({ stopped: s.stopped.filter((x) => x !== id) })
  const rerun = () => set({ rerunning: id, stopped: s.stopped.filter((x) => x !== id) })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 px-3 pb-2">
        <Button variant="ghost" size="icon" aria-label="回到工作线列表" onClick={() => set({ openLine: null })}>
          <ChevronLeft />
        </Button>
        <StatusIcon status={sn.status} />
        <span className="truncate font-semibold">{l.name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{STATUS_LABEL[sn.status]}</span>
        <AgentChip id={s.agents[id]} size="xs" className="ml-auto" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="更多操作">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {isRunning && (
              <DropdownMenuItem onSelect={stop}>
                <Square /> 停止这条
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={rerun} disabled={!canRerun}>
              <RotateCw /> 重跑这条
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => set({ closed: [...s.closed, id], openLine: null })} disabled={sn.status === 'done'}>
              <CircleSlash /> 标为不再需要
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="thin-scroll flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        {/* The full brief the coordinator handed to this workline (P04). */}
        <div className="rounded-xl border bg-muted/40 p-3.5">
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            协调者交给这条线的说明
            <Pin id={9} />
            <button type="button" onClick={() => setBriefOpen(!briefOpen)} className="ml-auto hover:text-foreground">
              {briefOpen ? '收起' : '展开'}
            </button>
          </div>
          <p className={cn('mt-1.5 text-[13px] leading-relaxed', !briefOpen && 'line-clamp-2')}>{l.brief}</p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>依赖：{deps.length ? deps.map((d) => LINE_BY_ID[d].name).join('、') : '无'}</span>
            <span>工作目录：outputs/{id}/</span>
            <span>资料：只读</span>
          </div>
        </div>

        {sn.status === 'queued' && (
          <p className="text-sm text-muted-foreground">
            还没开始：等「{deps.filter((d) => snapshot(s, d)?.status !== 'done').map((d) => LINE_BY_ID[d].name).join('、')}」做完。
          </p>
        )}

        {stepsShown > 0 && (
          <div className="rounded-xl border p-3">
            <div className="mb-2 flex items-center text-xs text-muted-foreground">
              步骤
              <span className="ml-auto tabular-nums">
                {Math.min(stepsShown, l.steps.length)}/{l.steps.length}
                {sn.elapsed && ` · ${sn.elapsed}`}
              </span>
            </div>
            <ol className="space-y-1.5">
              {l.steps.slice(0, Math.min(stepsShown + (isRunning && stepsShown < l.steps.length ? 1 : 0), l.steps.length)).map((st, i) => {
                const current = isRunning && i === stepsShown
                return (
                  <li key={st.text} className={cn('flex items-center gap-2 text-[13px]', !current && 'text-muted-foreground')}>
                    {current ? <LoaderCircle className="size-3.5 animate-spin text-brand" /> : <Check className="size-3.5 text-brand" />}
                    <StepIcon kind={st.kind} className="text-muted-foreground" />
                    <span className={cn(current && 'text-foreground')}>{st.text}</span>
                  </li>
                )
              })}
            </ol>
            {sn.doing && (
              <p className={cn('mt-2 text-xs', sn.retry ? 'text-destructive' : 'text-muted-foreground')}>
                {sn.retry && <TriangleAlert className="mr-1 inline size-3.5" />}
                {sn.doing}
              </p>
            )}
          </div>
        )}

        {/* Agent question: same card as the chat and the overview row. */}
        {q === id && s.phase >= 2 && (
          <div className="space-y-2">
            {id === 'competitors' && (
              <p className="text-[14px]">名单 6 家我都看了一遍。「谷谷宠粮」的鲜食只是副线，放进对比表会拉低平均值，先问一下你。</p>
            )}
            <QuestionCard where="detail" />
          </div>
        )}

        {sn.status === 'done' && (
          <div className="rounded-xl border p-3.5">
            <div className="flex items-center gap-2 text-sm font-medium">
              <CircleCheck className="size-4 text-brand" /> 做完了
            </div>
            <p className="mt-1.5 text-[14px]">{l.conclusion}</p>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {outs.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => set({ openLine: null, rightTab: 'outputs', openDeliverable: d.id })}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs hover:bg-accent"
                >
                  <FormatIcon kind={d.kind} className="size-3.5" /> {d.file}
                </button>
              ))}
            </div>
            <p className="mt-2.5 text-xs text-muted-foreground">验收：{l.acceptance}</p>
          </div>
        )}

        {extra.map((m, i) => (
          <div key={i} className="space-y-2">
            <div className="flex justify-end">
              <div className="max-w-[85%] rounded-2xl bg-bubble px-3.5 py-2 text-[14px]">{m.text}</div>
            </div>
            <p className="text-[14px]">{m.reply}</p>
          </div>
        ))}
      </div>

      <div className="px-4 pb-4">
        {canRerun || sn.status === 'stopped' ? (
          <div className="mb-2 flex items-center gap-2">
            {sn.status === 'stopped' && (
              <Button size="sm" variant="outline" onClick={resume}>
                <Play /> 继续
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={rerun}>
              <RotateCw /> 重跑这条
            </Button>
            <span className="text-xs text-muted-foreground">重跑会带上上一次的成品和验收意见</span>
          </div>
        ) : null}
        <div className="flex items-center gap-2 rounded-xl border bg-card py-1.5 pr-1.5 pl-3">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && send()}
            placeholder={`插话给这条线，${s.agents[id] === 'codex' ? 'Codex' : s.agents[id] === 'dsh' ? 'DeepSeek Harness' : 'Claude Code'} 会接着按你说的做…`}
            className="h-8 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
          />
          {isRunning && !text.trim() ? (
            <Button size="icon" variant="outline" className="size-7 rounded-full" onClick={stop} aria-label="停止这条">
              <Square className="size-3 fill-current" />
            </Button>
          ) : (
            <Button size="icon" className="size-7 rounded-full" disabled={!text.trim()} onClick={send} aria-label="发送">
              <ArrowUp className="size-3.5" />
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
