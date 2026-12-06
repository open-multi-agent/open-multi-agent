import { useState } from 'react'
import { Archive, ArrowUp, Bot, Brain, Check, Cog, Globe, LoaderCircle, Minus, Plus, RefreshCw, RotateCw, Pause, Trash, Wrench, X } from 'lucide-react'
import { AGENT_ORDER, AGENTS, MEMORY_FILES, PROJECT, EXAMPLE_GOAL } from '@/data'
import { COPY } from '@/copy'
import { useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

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
  nav: { key: string; label: string; icon: React.ReactNode }[]
  active: string
  onNav: (k: string) => void
  children: React.ReactNode
  open: boolean
  onClose: () => void
  container: HTMLElement | null
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent container={container} className="flex h-[min(640px,86%)] max-w-[760px] gap-0 overflow-hidden p-0">
        <div className="w-[190px] shrink-0 border-r bg-sidebar p-3">
          <DialogTitle className="mb-3 px-2 pt-1 text-sm">{title}</DialogTitle>
          {nav.map((n) => (
            <button
              key={n.key}
              type="button"
              onClick={() => onNav(n.key)}
              className={cn('flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm hover:bg-accent', active === n.key && 'bg-accent font-medium')}
            >
              {n.icon}
              {n.label}
            </button>
          ))}
        </div>
        <div className="thin-scroll min-w-0 flex-1 overflow-y-auto p-6 pr-10">{children}</div>
      </DialogContent>
    </Dialog>
  )
}

function Row({ label, desc, children }: { label: string; desc?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-6 border-b py-4 last:border-0">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{label}</div>
        {desc && <div className="mt-0.5 text-[13px] text-muted-foreground">{desc}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

export function ProjectSettings({ container }: { container: HTMLElement | null }) {
  const { s, set, toast } = useStore()
  const [instructions, setInstructions] = useState(PROJECT.instructions)
  const [memory, setMemory] = useState(MEMORY_FILES)
  const [note, setNote] = useState('')
  const tab = s.projectSettingsTab
  return (
    <Shell
      title="项目设置"
      open={s.modal === 'projectSettings'}
      onClose={() => set({ modal: null })}
      container={container}
      active={tab}
      onNav={(k) => set({ projectSettingsTab: k as typeof tab })}
      nav={[
        { key: 'general', label: '常规', icon: <Cog className="size-4" /> },
        { key: 'memory', label: '指令与记忆', icon: <Brain className="size-4" /> },
        { key: 'agents', label: 'Agent 与并行', icon: <Bot className="size-4" /> },
        { key: 'advanced', label: '高级', icon: <Wrench className="size-4" /> },
      ]}
    >
      {tab === 'general' && (
        <div className="space-y-5">
          <h3 className="font-semibold">常规</h3>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">名字</span>
            <Input defaultValue={PROJECT.name} />
            <span className="text-xs text-muted-foreground">AI 按目标起的，可以改。</span>
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">目标</span>
            <Textarea defaultValue={s.goal || EXAMPLE_GOAL} rows={4} />
            <span className="block text-right text-xs text-muted-foreground">{(s.goal || EXAMPLE_GOAL).length} / 8,000</span>
          </label>
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <div className="text-xs text-muted-foreground">模板</div>
              <div>调研咨询 · Market entry research</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">项目文件夹</div>
              <div className="truncate">{PROJECT.folder}</div>
            </div>
          </div>
        </div>
      )}

      {tab === 'memory' && (
        <div className="space-y-5">
          <h3 className="font-semibold">指令与记忆</h3>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">项目指令</span>
            <span className="block text-[13px] text-muted-foreground">你写的规则，协调者和每条工作线都会读。</span>
            <Textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={3} />
            <span className="block text-right text-xs text-muted-foreground">{instructions.length} / 16,000</span>
          </label>
          <div>
            <div className="text-sm font-medium">记忆</div>
            <div className="text-[13px] text-muted-foreground">协调者在这个项目里自己记的笔记，放在项目文件夹的 memory/ 下。</div>
            <ul className="mt-2 divide-y rounded-lg border">
              {memory.map((m) => (
                <li key={m.name} className="flex items-center gap-3 px-3 py-2 text-[13px]">
                  <span className="font-mono">{m.name}</span>
                  <span className="truncate text-muted-foreground">{m.note}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">更新于 {m.date}</span>
                  {m.name !== 'MEMORY.md' && (
                    <button type="button" aria-label={`删除 ${m.name}`} onClick={() => setMemory(memory.filter((x) => x.name !== m.name))} className="text-muted-foreground hover:text-destructive">
                      <Trash className="size-3.5" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <form
              className="mt-3 flex items-center gap-2 rounded-xl border py-1 pr-1 pl-3"
              onSubmit={(e) => {
                e.preventDefault()
                if (!note.trim()) return
                setMemory([...memory, { name: `note-${memory.length}.md`, note: note.trim(), date: '刚刚' }])
                setNote('')
              }}
            >
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="让它记住一条，比如：老板只看前三页"
                className="h-8 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
              />
              <Button type="submit" size="icon" className="size-7 rounded-full" disabled={!note.trim()} aria-label="记下">
                <ArrowUp className="size-3.5" />
              </Button>
            </form>
          </div>
        </div>
      )}

      {tab === 'agents' && (
        <div>
          <h3 className="mb-1 font-semibold">Agent 与并行</h3>
          <Row label="协调者" desc="拆目标、派活、汇总。用低一档的 effort，省你的额度。">
            <Select defaultValue="claude">
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AGENT_ORDER.filter((id) => id !== 'dsh').map((id) => (
                  <SelectItem key={id} value={id}>
                    {AGENTS[id].name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          <Row label="新工作线默认用" desc="协调者建议时用这家；建议卡片上每行还能单独换。">
            <Select defaultValue="template">
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="template">按模板</SelectItem>
                {AGENT_ORDER.map((id) => (
                  <SelectItem key={id} value={id}>
                    {AGENTS[id].name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          <Row label="同时最多跑几条" desc="超出的排队。烧的是你自己 Agent 的额度。">
            <div className="flex items-center gap-1">
              <Button variant="outline" size="icon" aria-label="减一" onClick={() => set({ parallel: Math.max(1, s.parallel - 1) })}>
                <Minus />
              </Button>
              <span className="w-8 text-center tabular-nums">{s.parallel}</span>
              <Button variant="outline" size="icon" aria-label="加一" onClick={() => set({ parallel: Math.min(8, s.parallel + 1) })}>
                <Plus />
              </Button>
            </div>
          </Row>
          <p className="mt-3 text-xs text-muted-foreground">{COPY.permissionFull}</p>
        </div>
      )}

      {tab === 'advanced' && (
        <div>
          <h3 className="mb-1 font-semibold">高级</h3>
          <Row label="暂停项目" desc="所有工作线停下来，恢复后接着跑。">
            <Button variant="outline" size="sm" onClick={() => set({ paused: !s.paused, modal: null })}>
              <Pause /> {s.paused ? '继续' : '暂停'}
            </Button>
          </Row>
          <Row label="重启协调者" desc="协调者不回应时用。正在写的回复会丢，工作线不受影响。">
            <Button variant="outline" size="sm" onClick={() => toast({ text: '协调者已重启，工作线照常在跑' })}>
              <RotateCw /> 重启
            </Button>
          </Row>
          <Row label="归档项目" desc="从侧栏收起，项目文件夹和成品都留着。">
            <Button variant="outline" size="sm" onClick={() => toast({ text: '原型：这里会归档项目' })}>
              <Archive /> 归档
            </Button>
          </Row>
          <div className="mt-4 rounded-lg border border-destructive/30 p-4">
            <div className="text-sm font-medium text-destructive">删除项目</div>
            <div className="mt-0.5 flex items-center gap-4">
              <p className="flex-1 text-[13px] text-muted-foreground">项目文件夹连同成品、记忆、运行记录一起移到系统回收站，可以从回收站找回。</p>
              <Button variant="destructive" size="sm" onClick={() => toast({ text: '原型：这里会先确认，再移到回收站' })}>
                <Trash /> 删除
              </Button>
            </div>
          </div>
        </div>
      )}
    </Shell>
  )
}

export function AppSettings({ container }: { container: HTMLElement | null }) {
  const { s, set, toast } = useStore()
  const [checking, setChecking] = useState(false)
  const [lang, setLang] = useState<'zh' | 'en'>('zh')
  const tab = s.appSettingsTab
  const recheck = () => {
    setChecking(true)
    window.setTimeout(() => {
      setChecking(false)
      set({ dshLoggedIn: true })
      toast({ text: '重新检测完成：三家都能用' })
    }, 1100)
  }
  return (
    <Shell
      title="应用设置"
      open={s.modal === 'appSettings'}
      onClose={() => set({ modal: null })}
      container={container}
      active={tab}
      onNav={(k) => set({ appSettingsTab: k as typeof tab })}
      nav={[
        { key: 'agents', label: 'Agent', icon: <Bot className="size-4" /> },
        { key: 'language', label: '语言', icon: <Globe className="size-4" /> },
        { key: 'update', label: '更新', icon: <RefreshCw className="size-4" /> },
      ]}
    >
      {tab === 'agents' && (
        <div className="space-y-4">
          <div className="flex items-center">
            <h3 className="font-semibold">本机 Agent</h3>
            <Button variant="outline" size="sm" className="ml-auto" onClick={recheck} disabled={checking}>
              {checking ? <LoaderCircle className="animate-spin" /> : <RotateCw />} 重新检测
            </Button>
          </div>
          <div className="divide-y rounded-lg border">
            {AGENT_ORDER.map((id) => {
              const a = AGENTS[id]
              const ok = id !== 'dsh' || s.dshLoggedIn
              return (
                <div key={id} className="flex items-center gap-3 px-3.5 py-3">
                  <span className={cn('size-2 rounded-full', ok ? 'bg-brand' : 'bg-warn')} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">
                      {a.name} <span className="font-normal text-muted-foreground">{a.version}</span>
                    </div>
                    <div className="truncate font-mono text-xs text-muted-foreground">{a.path}</div>
                  </div>
                  <span className={cn('flex items-center gap-1 text-xs', ok ? 'text-brand-ink' : 'text-warn-ink')}>
                    {ok ? <Check className="size-3.5" /> : <X className="size-3.5" />}
                    {ok ? '已登录 · 连接正常' : '未登录'}
                  </span>
                </div>
              )
            })}
          </div>
          <Row label="默认 Agent" desc="自动取第一个可用的。协调者和新工作线默认用它。">
            <Select defaultValue="claude">
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AGENT_ORDER.map((id) => (
                  <SelectItem key={id} value={id} disabled={id === 'dsh' && !s.dshLoggedIn}>
                    {AGENTS[id].name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          <p className="text-xs text-muted-foreground">应用回到前台时会自动重新检测。{COPY.permissionShort}</p>
        </div>
      )}
      {tab === 'language' && (
        <div className="space-y-3">
          <h3 className="font-semibold">界面语言</h3>
          {(
            [
              ['zh', '简体中文'],
              ['en', 'English'],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className={cn('flex cursor-pointer items-center gap-3 rounded-lg border px-3.5 py-3', lang === k && 'border-foreground/40')}>
              <input type="radio" name="lang" checked={lang === k} onChange={() => setLang(k)} className="accent-[var(--brand)]" />
              <span className="text-sm">{label}</span>
            </label>
          ))}
          {lang === 'en' && <p className="text-[13px] text-warn-ink">原型只出了中文。英文跟文案表走，定稿后再出。</p>}
          <p className="text-xs text-muted-foreground">模板说明是英文的；成品用你写目标时的语言。</p>
        </div>
      )}
      {tab === 'update' && (
        <div>
          <h3 className="mb-1 font-semibold">更新</h3>
          <Row label="当前版本" desc="OMA Projects 0.1.0">
            <Button variant="outline" size="sm" onClick={() => toast({ text: '已是最新版本' })}>
              检查更新
            </Button>
          </Row>
          <p className="mt-2 text-[13px] text-muted-foreground">有新版时会在这里提示，去 GitHub Release 下载安装包。</p>
        </div>
      )}
    </Shell>
  )
}
