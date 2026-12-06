import { useEffect, useRef, useState } from 'react'
import { ArrowUp } from 'lucide-react'
import { LINE_BY_ID, QUESTIONS } from '@/data'
import { questionLine, useStore, type AnswerWhere } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Pin } from '@/components/common'

/**
 * An unanswered agent question. In the project page it docks above the chat input
 * and is the one place to answer; once answered it disappears and the chat keeps a
 * one-line record. `compact` is a smaller variant for narrow places.
 */
export function QuestionCard({ where, compact = false }: { where: AnswerWhere; compact?: boolean }) {
  const { s, answer } = useStore()
  const [text, setText] = useState('')
  const [flash, setFlash] = useState(false)
  const lastPing = useRef(s.questionPing)

  // "去回答" elsewhere bumps questionPing: flash the border once so the eye lands here.
  useEffect(() => {
    if (where !== 'chat' || s.questionPing === lastPing.current) return
    lastPing.current = s.questionPing
    setFlash(false)
    const raf = requestAnimationFrame(() => setFlash(true))
    return () => cancelAnimationFrame(raf)
  }, [s.questionPing, where])

  const q = questionLine(s)
  if (!q || s.phase !== 2 || s.answer) return null
  const line = LINE_BY_ID[q]
  const question = QUESTIONS[q]
  const send = (t: string) => {
    if (t.trim()) answer(t.trim(), where)
  }

  return (
    <div
      data-question-card
      role="group"
      aria-label={`${line.name}在等你回答`}
      onAnimationEnd={() => setFlash(false)}
      className={cn('rounded-[10px] border border-warn/40 bg-card', compact ? 'p-3' : 'p-4', flash && 'flash-border')}
    >
      <div className="flex items-center gap-2 text-xs font-medium text-warn-ink">
        <span className="size-2 shrink-0 rounded-full bg-warn" aria-hidden />
        {line.name}
        <Pin id={4} />
      </div>
      <p className={cn('mt-2', compact ? 'text-[13px]' : 'text-[15px] leading-6')}>{question.text}</p>
      <div className={cn('flex flex-wrap gap-2', compact ? 'mt-3' : 'mt-4')}>
        {question.options.map((o) => (
          <Button key={o} variant="outline" size={compact ? 'sm' : 'default'} onClick={() => send(o)}>
            {o}
          </Button>
        ))}
      </div>
      <form
        className={cn('flex items-center gap-2 border-t', compact ? '-mx-3 mt-3 -mb-3 px-3' : '-mx-4 mt-4 -mb-4 px-4')}
        onSubmit={(e) => {
          e.preventDefault()
          send(text)
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="或者自己写…"
          aria-label="自己写回答"
          className={cn('min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-subtle', compact ? 'h-9' : 'h-11')}
        />
        {text.trim() && (
          <Button type="submit" size="icon" className="size-6" aria-label="发送回答">
            <ArrowUp className="size-3.5" />
          </Button>
        )}
      </form>
    </div>
  )
}
