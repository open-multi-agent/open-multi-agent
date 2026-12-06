import { ArrowRight, ArrowUp, File, Folder, FolderGit2, Plus, ShieldExclamationPoint, X } from 'lucide-react'
import { EXAMPLE_GOAL, OTHER_PROJECTS, PROJECT, RECENT_SOURCES, TEMPLATES, type TemplateId } from '@/data'
import { COPY } from '@/copy'
import { useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { AgentChip, Pin } from '@/components/common'

export function SourceIcon({ kind, className }: { kind: 'folder' | 'file' | 'repo'; className?: string }) {
  const c = cn('size-3.5 shrink-0', className)
  if (kind === 'repo') return <FolderGit2 className={c} />
  if (kind === 'file') return <File className={c} />
  return <Folder className={c} />
}

export function TemplateCard({ id, onPick, active }: { id: TemplateId; onPick: () => void; active?: boolean }) {
  const t = TEMPLATES.find((x) => x.id === id)!
  return (
    <button
      type="button"
      onClick={onPick}
      className={cn(
        'group flex flex-col rounded-xl border bg-card p-3.5 text-left shadow-xs transition-colors hover:border-foreground/25',
        active && 'border-brand ring-2 ring-brand/20',
      )}
    >
      <div className="flex items-center justify-between">
        <span className="font-semibold">{t.category}</span>
        <ArrowRight className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
      </div>
      <span className="mt-0.5 text-[13px] text-muted-foreground">{t.name}</span>
      <span className="mt-3 text-xs text-muted-foreground">
        {t.lines.length} 条工作线 · 交 {t.deliverables.length} 个成品
      </span>
    </button>
  )
}

export function Home() {
  const { s, set, createProject, toast } = useStore()
  const template = TEMPLATES.find((t) => t.id === s.composerTemplate)

  const pickTemplate = (id: TemplateId) => {
    if (id !== 'research') {
      set({ composerTemplate: id, composerText: '' })
      return
    }
    set({ composerTemplate: 'research', composerText: EXAMPLE_GOAL, composerSources: ['interviews', 'brands'] })
  }
  const toggleSource = (id: string) =>
    set({ composerSources: s.composerSources.includes(id) ? s.composerSources.filter((x) => x !== id) : [...s.composerSources, id] })

  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-10 pt-[9vh] pb-10">
      <div className="w-full max-w-[760px]">
        <h1 className="flex items-center justify-center gap-2 text-center text-[30px] font-semibold tracking-tight">
          {COPY.homeTitle}
          <Pin id={3} />
        </h1>
        <p className="mt-2 text-center text-[15px] text-muted-foreground">{COPY.homeSub}</p>

        {/* Composer */}
        <div className="relative mt-6 rounded-2xl border bg-card shadow-sm focus-within:border-foreground/25">
          <Pin id={4} className="absolute -top-2 -right-2" />
          {(template || s.composerSources.length > 0) && (
            <div className="flex flex-wrap gap-1.5 px-3.5 pt-3">
              {template && (
                <span className="inline-flex h-6 items-center gap-1 rounded-md bg-brand-soft px-2 text-xs font-medium text-brand-ink">
                  模板：{template.category} · {template.name}
                  <button type="button" aria-label="去掉模板" onClick={() => set({ composerTemplate: null })}>
                    <X className="size-3" />
                  </button>
                </span>
              )}
              {s.composerSources.map((id) => {
                const src = RECENT_SOURCES.find((x) => x.id === id)!
                return (
                  <span key={id} className="inline-flex h-6 items-center gap-1 rounded-md bg-muted px-2 text-xs">
                    <SourceIcon kind={src.kind} />
                    {src.label}
                    <button type="button" aria-label="移除资料" onClick={() => toggleSource(id)}>
                      <X className="size-3" />
                    </button>
                  </span>
                )
              })}
            </div>
          )}
          <textarea
            value={s.composerText}
            onChange={(e) => set({ composerText: e.target.value })}
            placeholder={template && template.id !== 'research' ? `这个模板要你给：${template.inputs.join('；')}` : COPY.homePlaceholder}
            rows={3}
            className="block w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[15px] leading-relaxed outline-none placeholder:text-muted-foreground"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) createProject()
            }}
          />
          <div className="flex items-center gap-2 px-3 pb-3">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="添加资料">
                  <Plus />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem onSelect={() => toast({ text: '原型：这里会打开系统的选择文件窗口' })}>
                  <File /> 文件
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => toast({ text: '原型：这里会打开系统的选择文件夹窗口' })}>
                  <Folder /> 文件夹
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => toast({ text: '原型：这里会列出本机的 git 仓库' })}>
                  <FolderGit2 /> 本机代码仓库
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="text-xs text-muted-foreground">文件、文件夹或本机代码仓库</span>
            <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
              协调者 <AgentChip id="claude" size="xs" />
            </span>
            <Button onClick={createProject} disabled={!s.composerText.trim()} className="ml-1">
              {COPY.homeCta}
              <ArrowUp />
            </Button>
          </div>
        </div>

        {/* Permission cost, short form (PRD 3.4) */}
        <div className="mt-2.5 flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <ShieldExclamationPoint className="size-3.5 text-warn" />
          {COPY.permissionShort}
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="underline underline-offset-2 hover:text-foreground">
                为什么
              </button>
            </PopoverTrigger>
            <PopoverContent className="w-96 text-sm leading-relaxed">
              {COPY.permissionFull}
              <span className="mt-2 block text-xs text-muted-foreground">
                首版不做逐条审批：工作线跑起来不停下来问权限，只在 Agent 主动提问、出错、额度用完时等你。
              </span>
            </PopoverContent>
          </Popover>
          <Pin id={5} />
        </div>

        {/* Recent local folders and repos */}
        <div className="mt-6 flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">最近用过</span>
          {RECENT_SOURCES.map((src) => {
            const on = s.composerSources.includes(src.id)
            return (
              <button
                key={src.id}
                type="button"
                onClick={() => toggleSource(src.id)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs hover:bg-accent',
                  on && 'border-foreground/30 bg-accent',
                )}
                title={src.path}
              >
                {on ? <X className="size-3" /> : <Plus className="size-3" />}
                <SourceIcon kind={src.kind} />
                {src.label}
              </button>
            )
          })}
        </div>

        {/* Templates */}
        <div className="mt-9 flex items-baseline justify-between">
          <h2 className="text-sm font-semibold">从模板开始</h2>
          <button type="button" onClick={() => set({ screen: 'templates' })} className="text-xs text-muted-foreground hover:text-foreground">
            全部模板 →
          </button>
        </div>
        <div className="mt-3 grid grid-cols-4 gap-3">
          {(['software', 'marketing', 'research', 'finance'] as TemplateId[]).map((id) => (
            <TemplateCard key={id} id={id} active={s.composerTemplate === id} onPick={() => pickTemplate(id)} />
          ))}
        </div>

        {/* Recent projects */}
        <h2 className="mt-9 text-sm font-semibold">最近项目</h2>
        <div className="mt-2 divide-y rounded-xl border">
          {s.projectCreated && (
            <button type="button" onClick={() => set({ screen: 'project' })} className="flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent/60">
              <span className="font-medium">{PROJECT.name}</span>
              <span className="text-xs text-muted-foreground">调研咨询</span>
              <span className="ml-auto text-xs text-muted-foreground">刚刚</span>
            </button>
          )}
          {OTHER_PROJECTS.map((p) => (
            <div key={p.name} className="flex items-center gap-3 px-4 py-2.5 text-sm">
              <span>{p.name}</span>
              <span className="text-xs text-muted-foreground">{p.template}</span>
              <span className="ml-auto text-xs text-muted-foreground">{p.state}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
