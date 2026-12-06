import { useEffect, useState } from 'react'
import { Check, ExternalLink, LoaderCircle, RotateCw, ShieldExclamationPoint, Terminal, X } from 'lucide-react'
import { AGENT_ORDER, AGENTS, type AgentId } from '@/data'
import { COPY } from '@/copy'
import { useStore } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Logo, Pin } from '@/components/common'

type Row = { label: string; ok: boolean | 'pending'; value: string }

function rowsFor(id: AgentId, loggedIn: boolean): Row[] {
  const a = AGENTS[id]
  const login = id === 'dsh' ? loggedIn : true
  return [
    { label: '安装', ok: true, value: a.path },
    { label: '版本', ok: true, value: a.version },
    { label: '登录', ok: login, value: login ? (id === 'codex' ? '已登录（ChatGPT 账号）' : '已登录') : '未登录' },
    { label: '连接测试', ok: login, value: login ? '回复正常，1.4 秒' : '登录后才能测' },
  ]
}

export function Onboarding() {
  const { s, set } = useStore()
  const [scanning, setScanning] = useState<AgentId[]>(s.scanned ? [] : [...AGENT_ORDER])
  const [rechecking, setRechecking] = useState(false)

  // First open: scan PATH and common folders automatically (PRD 3.1).
  useEffect(() => {
    if (s.scanned) return
    const timers = AGENT_ORDER.map((id, i) =>
      window.setTimeout(() => setScanning((cur) => cur.filter((x) => x !== id)), 700 + i * 450),
    )
    const done = window.setTimeout(() => set({ scanned: true }), 700 + AGENT_ORDER.length * 450)
    return () => [...timers, done].forEach((t) => window.clearTimeout(t))
  }, [s.scanned, set])

  const recheck = () => {
    setRechecking(true)
    window.setTimeout(() => {
      setRechecking(false)
      set({ dshLoggedIn: true })
    }, 1100)
  }

  const usable = AGENT_ORDER.filter((id) => !scanning.includes(id) && (id !== 'dsh' || s.dshLoggedIn)).length

  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-10 py-10">
      <div className="w-full max-w-[920px]">
        <div className="mb-7 flex items-start gap-3">
          <Logo className="mt-1 size-9" />
          <div>
            <h1 className="flex items-center gap-2 text-[28px] font-semibold leading-tight tracking-tight">
              {COPY.onboardingTitle}
              <Pin id={1} />
            </h1>
            <p className="mt-1.5 max-w-[620px] text-[15px] text-muted-foreground">{COPY.onboardingSub}</p>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-4">
          {AGENT_ORDER.map((id) => {
            const a = AGENTS[id]
            const isScanning = scanning.includes(id)
            const rows = rowsFor(id, s.dshLoggedIn)
            const ready = rows.every((r) => r.ok === true)
            return (
              <div key={id} className={cn('rounded-xl border bg-card p-4 shadow-xs', !isScanning && !ready && 'border-warn/50')}>
                <div className="mb-3 flex items-center gap-2">
                  <span className="flex size-8 items-center justify-center rounded-lg bg-muted">
                    <Terminal className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="font-semibold">{a.name}</div>
                    <div className="text-xs text-muted-foreground">命令行 Agent</div>
                  </div>
                  <span className="ml-auto">
                    {isScanning ? (
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <LoaderCircle className="size-3.5 animate-spin" /> 检测中
                      </span>
                    ) : ready ? (
                      <span className="rounded-md bg-brand-soft px-1.5 py-0.5 text-xs font-medium text-brand-ink">可以用</span>
                    ) : (
                      <span className="rounded-md bg-warn-soft px-1.5 py-0.5 text-xs font-medium text-warn-ink">还差一步</span>
                    )}
                  </span>
                </div>

                <dl className="space-y-1.5 text-[13px]">
                  {rows.map((r) => (
                    <div key={r.label} className="flex items-center gap-2">
                      {isScanning ? (
                        <span className="size-3.5 rounded-full bg-muted" />
                      ) : r.ok ? (
                        <Check className="size-3.5 text-brand" />
                      ) : (
                        <X className="size-3.5 text-warn" />
                      )}
                      <dt className="w-14 shrink-0 text-muted-foreground">{r.label}</dt>
                      <dd className={cn('truncate', isScanning && 'text-muted-foreground/50')} title={r.value}>
                        {isScanning ? '…' : r.value}
                      </dd>
                    </div>
                  ))}
                </dl>

                {!isScanning && !ready && (
                  <div className="mt-3 rounded-lg bg-warn-soft p-2.5 text-[13px]">
                    <p className="text-warn-ink">打开 DeepSeek Harness 登录你的账号，回来点「重新检测」。</p>
                    <div className="mt-2 flex gap-2">
                      <Button size="xs" variant="outline" onClick={recheck} disabled={rechecking}>
                        {rechecking ? <LoaderCircle className="animate-spin" /> : <RotateCw />}
                        重新检测
                      </Button>
                      <Button size="xs" variant="ghost">
                        <ExternalLink /> 登录说明
                      </Button>
                    </div>
                  </div>
                )}
                {!isScanning && ready && id === 'claude' && <p className="mt-3 text-xs text-muted-foreground">第一个可用的，设为默认 Agent。设置里能改。</p>}
              </div>
            )
          })}
        </div>

        <p className="mt-3 text-xs text-muted-foreground">
          没装的 Agent 会给官方安装页；应用回到前台时会自动重新检测。一家都不能用就不能继续。
        </p>

        <div className="mt-8 flex items-start gap-3 rounded-xl border bg-muted/50 p-4">
          <ShieldExclamationPoint className="mt-0.5 size-5 shrink-0 text-warn" />
          <p className="flex-1 text-[14px] leading-relaxed">
            {COPY.permissionFull}
            <Pin id={2} className="ml-1.5" />
          </p>
        </div>

        <div className="mt-5 flex items-center justify-end gap-3">
          <span className="text-sm text-muted-foreground">{scanning.length ? '正在检测…' : `${usable} 家可以用`}</span>
          <Button size="lg" variant="default" disabled={scanning.length > 0 || usable === 0} onClick={() => set({ screen: 'home' })}>
            {COPY.onboardingCta}
          </Button>
        </div>
      </div>
    </div>
  )
}
