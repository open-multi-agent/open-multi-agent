import { useState } from 'react'
import { ArrowUp, CircleCheck, MessageCircleQuestionMark } from 'lucide-react'
import { AGENTS, LINE_BY_ID, QUESTIONS } from '@/data'
import { questionLine, useStore, type AnswerWhere } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

const WHERE_LABEL: Record<AnswerWhere, string> = { chat: '在对话里', overview: '在右侧总览里', detail: '在工作线详情里' }

// The same agent question shows in three places; an answer in any of them counts (PRD 3.4).
export function QuestionCard({ where, compact = false }: { where: AnswerWhere; compact?: boolean }) {
  const { s, answer } = useStore()
  const [text, setText] = useState('')
  const q = questionLine(s)
  if (!q || s.phase < 2) return null
  const line = LINE_BY_ID[q]
  const agent = AGENTS[s.agents[q]]
  const question = QUESTIONS[q]

  if (s.answer) {
    return (
      <div className={cn('rounded-xl border bg-card', compact ? 'p-2.5' : 'p-3.5')}>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <CircleCheck className="size-3.5 text-brand" />
          {line.name} 问过：
        </div>
        <p className={cn('mt-1 text-muted-foreground', compact ? 'text-xs' : 'text-[13px]')}>{question.text}</p>
        <p className={cn('mt-1.5', compact ? 'text-xs' : 'text-sm')}>
          你{WHERE_LABEL[s.answer.where]}回答了：<span className="font-medium">「{s.answer.text}」</span>
          <span className="text-muted-foreground"> · 已传给 {agent.name}</span>
        </p>
      </div>
    )
  }

  const send = (t: string) => t.trim() && answer(t.trim(), where)

  return (
    <div className={cn('rounded-xl border border-warn/50 bg-warn-soft/60', compact ? 'p-2.5' : 'p-3.5')}>
      {!compact && (
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-warn-ink">
          <MessageCircleQuestionMark className="size-3.5" />
          {line.name} · {agent.name} 在等你回答
        </div>
      )}
      <p className={compact ? 'text-[13px]' : 'text-sm'}>{question.text}</p>
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {question.options.map((o) => (
          <Button key={o} size={compact ? 'xs' : 'sm'} variant="outline" onClick={() => send(o)}>
            {o}
          </Button>
        ))}
      </div>
      <form
        className="mt-2 flex items-center gap-1.5 rounded-lg border bg-background pr-1 pl-2.5"
        onSubmit={(e) => {
          e.preventDefault()
          send(text)
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="或者直接写你的回答…"
          className="h-8 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
        />
        <Button type="submit" size="icon" variant="ghost" className="size-6" disabled={!text.trim()} aria-label="发送回答">
          <ArrowUp className="size-3.5" />
        </Button>
      </form>
      {!compact && <p className="mt-2 text-xs text-muted-foreground">在这里、右侧总览或工作线详情里回答都行。没回答它会一直等，不会替你答。</p>}
    </div>
  )
}
