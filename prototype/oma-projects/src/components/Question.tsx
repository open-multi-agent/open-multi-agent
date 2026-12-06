import { useState } from 'react'
import { ArrowUp } from 'lucide-react'
import { QUESTIONS } from '@/data'
import { asking, questionLine, useStore, type AnswerWhere } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

/** Option buttons plus a one-line field for a written answer. */
export function AnswerForm({
  options,
  onAnswer,
  size = 'md',
  placeholder = '或者写一句…',
}: {
  options: string[]
  onAnswer: (text: string) => void
  size?: 'sm' | 'md'
  placeholder?: string
}) {
  const [text, setText] = useState('')
  const send = (t: string) => {
    if (t.trim()) onAnswer(t.trim())
  }
  return (
    <div className={cn('flex flex-col', size === 'sm' ? 'gap-2' : 'gap-3')}>
      <div className="flex flex-wrap gap-2">
        {options.map((o, i) => (
          <Button key={o} variant={i === 0 ? 'default' : 'outline'} size={size === 'sm' ? 'sm' : 'default'} onClick={() => send(o)}>
            {o}
          </Button>
        ))}
      </div>
      <form
        className="flex items-center gap-2 rounded-md border border-input bg-background pr-1 pl-2.5 focus-within:border-subtle"
        onSubmit={(e) => {
          e.preventDefault()
          send(text)
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={placeholder}
          aria-label="自己写回答"
          className={cn('min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-subtle', size === 'sm' ? 'h-8' : 'h-9')}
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

/** The example project's open question, answerable from the inbox or from its card on the board. */
export function QuestionAnswer({ where, size = 'md' }: { where: AnswerWhere; size?: 'sm' | 'md' }) {
  const { s, answer } = useStore()
  const q = questionLine(s)
  if (!q || !asking(s)) return null
  return <AnswerForm options={QUESTIONS[q].options} onAnswer={(t) => answer(t, where)} size={size} />
}
