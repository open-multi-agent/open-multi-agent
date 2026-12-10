import { useState } from 'react'
import { Check, FileText, LoaderCircle, Minus, Plus, RotateCw, X } from 'lucide-react'
import { AGENTS, CLI_AGENTS, MEMORY_FILES, PROJECT, type AgentId } from '@/data'
import { COPY } from '@/copy'
import { availableAgents, useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AgentSelect, Pin } from '@/components/common'
import { ModelPicker } from '@/components/ModelPicker'

/** A Mac-style settings window: plain-text navigation on the left, grouped rows on the right. */
function Shell({
  title,
  nav,
  active,
  onNav,
  children,
  open,
  onClose,
  container,
}: {
  title: string
  nav: { key: string; label: string }[]
  active: string
  onNav: (k: string) => void
  children: React.ReactNode
  open: boolean
  onClose: () => void
  container: HTMLElement | null
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        container={container}
        aria-describedby={undefined}
        // Focus the window itself, not the first nav item: no ring until the keyboard is used.
        // The prototype bar is not part of the app: using it does not close the window.
        onInteractOutside={(e) => {
          if ((e.target as Element | null)?.closest?.('[data-proto]')) e.preventDefault()
        }}
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement | null)?.focus()
        }}
        className="flex h-[min(520px,calc(100%-48px))] w-[720px] max-w-[calc(100%-48px)] gap-0 overflow-hidden bg-popover p-0"
      >
        <nav className="flex w-[180px] shrink-0 flex-col gap-0.5 border-r bg-sidebar px-2 pb-3">
          <DialogTitle className="flex h-[52px] shrink-0 items-center px-2 text-[13px] font-semibold">{title}</DialogTitle>
          {nav.map((n) => (
            <button
              key={n.key}
              type="button"
              aria-current={active === n.key ? 'page' : undefined}
              onClick={() => onNav(n.key)}
              className={cn(
                'flex h-7 w-full shrink-0 items-center rounded-md px-2 text-left text-[13px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
                active === n.key && 'bg-selected hover:bg-selected',
              )}
            >
              {n.label}
            </button>
          ))}
        </nav>
        <div className="thin-scroll min-w-0 flex-1 overflow-y-auto px-8 pt-[52px] pb-8">{children}</div>
      </DialogContent>
    </Dialog>
  )
}

/** One bordered group of rows; rows are separated by hairlines. */
function Group({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('divide-y rounded-[10px] border dark:border-input', className)}>{children}</div>
}

function Row({ label, desc, children, className }: { label: React.ReactNode; desc?: React.ReactNode; children?: React.ReactNode; className?: string }) {
  return (
    <div className={cn('flex min-h-12 items-center gap-4 px-4 py-2.5', className)}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px]">{label}</div>
        {desc && <div className="mt-0.5 truncate text-xs text-muted-foreground">{desc}</div>}
      </div>
      {children != null && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  )
}

function Stepper({ value, onChange, min, max }: { value: number; onChange: (n: number) => void; min: number; max: number }) {
  return (
    <div className="inline-flex h-7 items-center rounded-md border border-input">
      <button
        type="button"
        aria-label="减一"
        disabled={value <= min}
        onClick={() => onChange(value - 1)}
        className="flex h-full w-7 items-center justify-center rounded-l-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:text-subtle"
      >
        <Minus className="size-3.5" />
      </button>
      <span className="w-7 text-center text-[13px] tabular-nums">{value}</span>
      <button
        type="button"
        aria-label="加一"
        disabled={value >= max}
        onClick={() => onChange(value + 1)}
        className="flex h-full w-7 items-center justify-center rounded-r-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:text-subtle"
      >
        <Plus className="size-3.5" />
      </button>
    </div>
  )
}

export function ProjectSettings({ container }: { container: HTMLElement | null }) {
  const { s, set, toast } = useStore()
  const [memory, setMemory] = useState(MEMORY_FILES)
  const [note, setNote] = useState('')
  const tab = s.projectSettingsTab
  const addNote = () => {
    if (!note.trim()) return
    setMemory([...memory, { name: `note-${memory.length}.md`, note: note.trim(), date: '刚刚' }])
    setNote('')
  }
  return (
    <Shell
      title="项目设置"
      open={s.modal === 'projectSettings'}
      onClose={() => set({ modal: null })}
      container={container}
      active={tab}
      onNav={(k) => set({ projectSettingsTab: k as typeof tab })}
      nav={[
        { key: 'general', label: '常规' },
        { key: 'memory', label: '记忆' },
        { key: 'run', label: '运行' },
        { key: 'advanced', label: '高级' },
      ]}
    >
      {tab === 'general' && (
        <Group>
          <Row label="名称">
            <Input defaultValue={PROJECT.name} aria-label="名称" className="w-[260px]" />
          </Row>
          <Row label="模板">
            <span className="text-[13px] text-muted-foreground">调研咨询</span>
          </Row>
          <Row label="项目文件夹" desc={PROJECT.folder}>
            <Button variant="outline" size="sm" onClick={() => toast({ text: '原型：会在访达中打开这个文件夹' })}>
              在访达中显示
            </Button>
          </Row>
        </Group>
      )}

      {tab === 'memory' && (
        <div>
          <p className="mb-3 text-xs text-muted-foreground">协调者自己记的笔记。</p>
          <Group>
            {memory.map((m) => (
              <div key={m.name} className="group flex h-11 items-center gap-3 px-4">
                <FileText className="size-4 shrink-0 text-subtle" />
                <span className="shrink-0 text-[13px]">{m.name}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{m.note}</span>
                <span className="shrink-0 text-xs text-subtle tabular-nums">{m.date}</span>
                {m.name === 'MEMORY.md' ? (
                  <span className="w-6 shrink-0" />
                ) : (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`删除 ${m.name}`}
                    onClick={() => setMemory(memory.filter((x) => x.name !== m.name))}
                    className="size-6 shrink-0 text-subtle opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
                  >
                    <X className="size-3.5" />
                  </Button>
                )}
              </div>
            ))}
            <form
              className="flex h-11 items-center gap-3 px-4"
              onSubmit={(e) => {
                e.preventDefault()
                addNote()
              }}
            >
              <Plus className="size-4 shrink-0 text-subtle" />
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                aria-label="记一条"
                placeholder="记一条，比如：老板只看前三页"
                className="h-8 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-subtle"
              />
              {note.trim() && (
                <Button type="submit" variant="outline" size="xs">
                  记下
                </Button>
              )}
            </form>
          </Group>
        </div>
      )}

      {tab === 'run' && (
        <Group>
          <Row label="协调者" desc="拆目标、派工作线、验收">
            <span className="text-[13px] text-muted-foreground">
              {AGENTS.dsh.name} · <span className="font-mono">{s.model?.model}</span>
            </span>
          </Row>
          <Row label="同时运行" desc="越多越耗 Agent 额度">
            <Stepper value={s.parallel} min={1} max={8} onChange={(n) => set({ parallel: n })} />
          </Row>
        </Group>
      )}

      {tab === 'advanced' && (
        <Group>
          <Row label="重启协调者" desc="协调者无响应时使用，不影响工作线。">
            <Button variant="outline" size="sm" onClick={() => toast({ text: '协调者已重启' })}>
              重启
            </Button>
          </Row>
          <Row label="归档项目" desc="文件和成品都会保留。">
            <Button variant="outline" size="sm" onClick={() => toast({ text: '原型：这里会归档项目' })}>
              归档
            </Button>
          </Row>
          <Row label="删除项目" desc="项目文件夹会移到废纸篓，可以找回。">
            <Button variant="destructive" size="sm" onClick={() => toast({ text: '原型：这里会先确认，再移到废纸篓' })}>
              移到废纸篓
            </Button>
          </Row>
        </Group>
      )}
    </Shell>
  )
}

export function AppSettings({ container }: { container: HTMLElement | null }) {
  const { s, set, toast } = useStore()
  const [checking, setChecking] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [lang, setLang] = useState('zh')
  const ok = availableAgents(s)
  // The default agent is the first available one (PRD 3.1) until the user picks another.
  const [picked, setPicked] = useState<AgentId | null>(null)
  const fallback = picked && ok.includes(picked) ? picked : ok[0]
  const tab = s.appSettingsTab
  const recheck = () => {
    setChecking(true)
    window.setTimeout(() => {
      setChecking(false)
      const found = CLI_AGENTS.map((id) => `${AGENTS[id].name}${s.cli[id] === 'ok' ? '可用' : s.cli[id] === 'missing' ? '未安装' : '未登录'}`)
      toast({ text: `检测完：${found.join('，')}` })
    }, 1100)
  }
  const checkUpdate = () => {
    setUpdating(true)
    window.setTimeout(() => setUpdating(false), 900)
  }
  const m = s.model
  const via = m?.via === 'account' ? COPY.accountLabel : 'API key'
  return (
    <Shell
      title="设置"
      open={s.modal === 'appSettings'}
      onClose={() => set({ modal: null, modelEditing: false, modelStep: 'choose', keyError: false })}
      container={container}
      active={tab}
      onNav={(k) => set({ appSettingsTab: k as typeof tab })}
      nav={[
        { key: 'agents', label: 'Agent' },
        { key: 'general', label: '通用' },
      ]}
    >
      {tab === 'agents' && (
        <div>
          <div className="-mt-1 mb-2 flex h-7 items-center gap-2">
            <h3 className="text-[13px] font-semibold">{COPY.settingsBuiltIn}</h3>
            <Pin id={14} />
          </div>
          <Group>
            <Row
              className="min-h-[52px]"
              label={<span className="font-medium">{AGENTS.dsh.name}</span>}
              desc={
                <span>
                  <span className="font-mono">{AGENTS.dsh.version}</span> · <span className="font-mono">{m?.model}</span> · {via}
                </span>
              }
            >
              {!s.modelEditing && (
                <Button variant="outline" size="xs" onClick={() => set({ modelEditing: true, modelStep: 'choose', keyError: false })}>
                  {COPY.settingsChangeModel}
                </Button>
              )}
            </Row>
            {s.modelEditing && (
              <div className="divide-y text-[13px]">
                <ModelPicker onCancel={() => set({ modelEditing: false })} />
              </div>
            )}
          </Group>

          <div className="mt-6 mb-2 flex h-7 items-center">
            <h3 className="text-[13px] font-semibold">{COPY.settingsCli}</h3>
            <Button variant="ghost" size="sm" className="-mr-2 ml-auto text-muted-foreground" onClick={recheck} disabled={checking}>
              {checking ? <LoaderCircle className="animate-spin" /> : <RotateCw />}
              {COPY.recheck}
            </Button>
          </div>
          <Group>
            {CLI_AGENTS.map((id) => {
              const a = AGENTS[id]
              const state = s.cli[id]
              return (
                <Row
                  key={id}
                  className="min-h-[52px]"
                  label={<span className="font-medium">{a.name}</span>}
                  desc={
                    state === 'missing' ? (
                      COPY.settingsNotFound(id)
                    ) : (
                      <span className="font-mono">
                        {a.version} · {a.path}
                      </span>
                    )
                  }
                >
                  {checking ? (
                    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <LoaderCircle className="size-3.5 animate-spin text-subtle" />
                      {COPY.cliChecking}
                    </span>
                  ) : state === 'ok' ? (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Check className="size-3.5 text-brand" />
                      {COPY.cliOk}
                    </span>
                  ) : (
                    <>
                      <span className="text-xs text-muted-foreground">{state === 'missing' ? COPY.cliMissing : COPY.cliSignedOut}</span>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          if (state === 'missing') {
                            toast({ text: `原型：这里会打开 ${a.name} 的官方安装页` })
                            return
                          }
                          set((p) => ({ cli: { ...p.cli, [id]: 'ok' } }))
                          toast({ text: `${a.name} 已登录，可以用了` })
                        }}
                      >
                        {state === 'missing' ? COPY.cliInstall : COPY.cliSignIn}
                      </Button>
                    </>
                  )}
                </Row>
              )
            })}
          </Group>
          <Group className="mt-6">
            <Row label={COPY.settingsDefault}>
              <AgentSelect value={fallback} onChange={setPicked} label={COPY.settingsDefault} className="h-7 text-[13px] [&_svg]:opacity-100" />
            </Row>
          </Group>
        </div>
      )}

      {tab === 'general' && (
        <Group>
          <Row label="语言" desc="成品用你写目标时的语言。">
            <Select value={lang} onValueChange={setLang}>
              <SelectTrigger size="sm" aria-label="语言" className="w-[132px] data-[size=sm]:h-7">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="zh">简体中文</SelectItem>
                <SelectItem value="en">English</SelectItem>
              </SelectContent>
            </Select>
          </Row>
          <Row label="更新" desc={updating ? '正在检查…' : '0.1.0，已是最新'}>
            <Button variant="outline" size="sm" onClick={checkUpdate} disabled={updating}>
              检查更新
            </Button>
          </Row>
        </Group>
      )}
    </Shell>
  )
}
