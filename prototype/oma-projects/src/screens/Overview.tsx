import { useState } from 'react'
import { Plus } from 'lucide-react'
import { LINE_BY_ID, PROJECT, RECENT_SOURCES, type LineId, type LineStatus } from '@/data'
import { activeLines, rightTabOf, snapshot, useStore, type RightTab } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { AgentLabel, Pin, StatusIcon, STATUS_LABEL } from '@/components/common'
import { LineDetail, lineNow, waitingOn } from './LineDetail'
import { Deliverables } from './Deliverables'
import { SourceIcon } from './Home'

/** Waiting on you first, then in progress, queued, done, closed. */
const RANK: Record<LineStatus, number> = {
  waiting: 0,
  running: 1,
  checking: 1,
  paused: 2,
  stopped: 2,
  queued: 3,
  proposed: 3,
  done: 4,
  closed: 5,
}

const TABS: { key: RightTab; label: string }[] = [
  { key: 'lines', label: '工作线' },
  { key: 'outputs', label: '成品' },
  { key: 'context', label: '资料' },
]

function LineRow({ id }: { id: LineId }) {
  const { s, set, goAnswer } = useStore()
  const l = LINE_BY_ID[id]
  const sn = snapshot(s, id)!
  const st = sn.status
  const total = l.steps.length
  const open = () => set({ openLine: id })

  let right = ''
  if (st === 'done') right = sn.elapsed
  else if (st !== 'queued' && st !== 'proposed' && st !== 'closed') right = `${Math.min(sn.step, total)}/${total}`

  let sub: string
  if (st === 'queued' || st === 'proposed') sub = waitingOn(s, id) ?? STATUS_LABEL[st]
  else if (st === 'running' || st === 'checking') sub = lineNow(s, id)
  else if (st === 'done') sub = ''
  else sub = STATUS_LABEL[st]

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        open()
      }}
      className="flex gap-3 rounded-md px-3 py-2 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      <StatusIcon status={st} progress={sn.step / total} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] leading-5 font-medium">{l.name}</span>
          {right && <span className="ml-auto shrink-0 text-xs text-subtle tabular-nums">{right}</span>}
        </div>
        {st === 'waiting' ? (
          <div className="flex items-center text-xs leading-4">
            <span className="text-warn-ink">等你回答</span>
            <Button
              variant="link"
              size="xs"
              className="ml-auto h-4 px-0"
              onKeyDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                goAnswer()
              }}
            >
              去回答
            </Button>
          </div>
        ) : (
          <div className="flex min-w-0 items-center text-xs leading-4 text-muted-foreground">
            <AgentLabel id={s.agents[id]} />
            {sub && (
              <>
                <span className="px-1">·</span>
                <span className="truncate">{sub}</span>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function LinesTab() {
  const { s } = useStore()
  if (s.phase === 0) {
    return <div className="flex flex-1 items-center justify-center px-8 pb-12 text-[13px] text-muted-foreground">开始后，每条线的进度在这里</div>
  }
  const ids = activeLines(s)
    .map((l) => l.id)
    .sort((a, b) => RANK[snapshot(s, a)!.status] - RANK[snapshot(s, b)!.status])
  return (
    <div className="thin-scroll flex-1 overflow-y-auto px-2 pb-4">
      {ids.map((id) => (
        <LineRow key={id} id={id} />
      ))}
    </div>
  )
}

function GroupTitle({ children, action }: { children: string; action?: React.ReactNode }) {
  return (
    <div className="mb-1 flex h-6 items-center justify-between">
      <h3 className="text-[11px] font-semibold text-muted-foreground">{children}</h3>
      {action}
    </div>
  )
}

function ContextTab({ instructions, onSave }: { instructions: string; onSave: (t: string) => void }) {
  const { s, toast } = useStore()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(instructions)
  const sources = RECENT_SOURCES.filter((r) => s.composerSources.includes(r.id))

  return (
    <div className="thin-scroll flex-1 space-y-6 overflow-y-auto px-5 pb-6">
      <section>
        <GroupTitle
          action={
            !editing && (
              <Button
                variant="ghost"
                size="xs"
                className="-mr-2 text-muted-foreground"
                onClick={() => {
                  setDraft(instructions)
                  setEditing(true)
                }}
              >
                编辑
              </Button>
            )
          }
        >
          项目指令
        </GroupTitle>
        {editing ? (
          <div>
            <Textarea autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} className="min-h-24 text-[13px] leading-5" />
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="ghost" size="xs" onClick={() => setEditing(false)}>
                取消
              </Button>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  onSave(draft.trim() || instructions)
                  setEditing(false)
                }}
              >
                完成
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-[13px] leading-5">{instructions}</p>
        )}
      </section>

      <section>
        <GroupTitle
          action={
            <Button variant="ghost" size="xs" className="-mr-2 text-muted-foreground" onClick={() => toast({ text: '原型：这里会打开系统的选择文件窗口' })}>
              <Plus className="size-3.5" /> 添加
            </Button>
          }
        >
          资料
        </GroupTitle>
        {sources.length ? (
          <ul>
            {sources.map((r) => (
              <li key={r.id} className="flex items-center gap-3 py-2">
                <SourceIcon kind={r.kind} className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="truncate text-[13px] leading-5">{r.label}</div>
                  <div className="truncate text-xs leading-4 text-muted-foreground">{r.path}</div>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="py-2 text-[13px] text-subtle">还没有资料</p>
        )}
      </section>
    </div>
  )
}

export function Overview() {
  const { s, set } = useStore()
  const [instructions, setInstructions] = useState(PROJECT.instructions)
  const tab = rightTabOf(s)
  const current: RightTab = s.openLine ? 'lines' : tab
  const waiting = s.phase >= 1 && activeLines(s).some((l) => snapshot(s, l.id)?.status === 'waiting')

  let body: React.ReactNode
  if (s.openLine) body = <LineDetail key={s.openLine} id={s.openLine} />
  else if (tab === 'outputs') body = <Deliverables />
  else if (tab === 'context') body = <ContextTab instructions={instructions} onSave={setInstructions} />
  else body = <LinesTab />

  return (
    <aside className="flex min-h-0 w-[360px] shrink-0 flex-col border-l bg-background">
      <div className="flex h-[52px] shrink-0 items-center gap-1 px-3" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={current === t.key}
            onClick={() => set({ rightTab: t.key, openLine: null })}
            className={cn(
              'flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
              current === t.key ? 'bg-selected text-foreground' : 'hover:bg-accent',
            )}
          >
            {t.label}
            {t.key === 'lines' && waiting && <span aria-label="有工作线等你处理" className="size-1.5 rounded-full bg-warn" />}
          </button>
        ))}
        <Pin id={5} className="ml-auto" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col">{body}</div>
    </aside>
  )
}
