import { useRef, useState } from 'react'
import { ChartLine, Check, CodeXml, File, Folder, FolderGit2, Megaphone, Plus, Telescope, X, type LucideIcon } from 'lucide-react'
import { RECENT_SOURCES, TEMPLATES, TEMPLATE_GOALS, type AgentId, type TemplateId } from '@/data'
import { COPY } from '@/copy'
import { useStore } from '@/store'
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
import { AgentSelect, Pin } from '@/components/common'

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

export function Home() {
  const { s, set, createProject, toast } = useStore()
  const [coordinator, setCoordinator] = useState<AgentId>('claude')
  const box = useRef<HTMLTextAreaElement>(null)
  const chip = CHIPS.find((c) => c.id === s.composerTemplate)
  const template = TEMPLATES.find((t) => t.id === s.composerTemplate)
  const canStart = s.composerText.trim().length > 0

  const pickTemplate = (id: TemplateId) => {
    const text = CHIPS.find((c) => c.id === id)!.example
    set({ composerTemplate: id, composerText: text })
    requestAnimationFrame(() => {
      box.current?.focus()
      box.current?.setSelectionRange(text.length, text.length)
    })
  }
  // Dropping the template also drops its example goal, unless the user has started editing it.
  const clearTemplate = () =>
    set({ composerTemplate: null, composerText: chip && s.composerText === chip.example ? '' : s.composerText })
  const toggleSource = (id: string) =>
    set({ composerSources: s.composerSources.includes(id) ? s.composerSources.filter((x) => x !== id) : [...s.composerSources, id] })
  const start = () => {
    if (canStart) createProject()
  }

  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-12 pt-[22vh] pb-12">
      <div className="w-full max-w-[640px]">
        <h1 className="flex items-center justify-center gap-2 text-[22px] leading-7 font-semibold tracking-[-0.01em]">
          {COPY.homeTitle}
          <Pin id={3} />
        </h1>

        <div className="mt-6 rounded-[10px] border border-input bg-card transition-colors focus-within:border-subtle">
          {template && chip && (
            <div className="flex px-4 pt-3">
              <Pill icon={<chip.icon className="size-3.5" />} label={template.category} onRemove={clearTemplate} removeLabel="去掉模板" />
            </div>
          )}
          <textarea
            ref={box}
            value={s.composerText}
            onChange={(e) => set({ composerText: e.target.value })}
            placeholder={chip ? `比如：${chip.example}` : COPY.homePlaceholder}
            rows={3}
            className={cn(
              'block max-h-60 min-h-[84px] w-full resize-none bg-transparent px-4 text-[15px] leading-6 [field-sizing:content] outline-none placeholder:text-subtle',
              template ? 'pt-2' : 'pt-3',
            )}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                start()
              }
            }}
          />
          <div className="flex items-center gap-2 p-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="添加资料" className="text-muted-foreground data-[state=open]:bg-accent">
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

            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              {s.composerSources.map((id) => {
                const src = RECENT_SOURCES.find((x) => x.id === id)
                if (!src) return null
                return <Pill key={id} icon={<SourceIcon kind={src.kind} />} label={src.label} onRemove={() => toggleSource(id)} removeLabel={`移除 ${src.label}`} />
              })}
            </div>

            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex">
                  <AgentSelect value={coordinator} onChange={setCoordinator} label="协调者" />
                </span>
              </TooltipTrigger>
              <TooltipContent>协调者</TooltipContent>
            </Tooltip>
            <Button
              onClick={start}
              disabled={!canStart}
              title="⌘↩"
              className="disabled:bg-bubble disabled:text-subtle disabled:opacity-100"
            >
              {COPY.homeCta}
            </Button>
          </div>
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
      </div>
    </div>
  )
}
