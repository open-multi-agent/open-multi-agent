import { useEffect, useState } from 'react'
import { RotateCw } from 'lucide-react'
import { AGENT_ORDER, AGENTS, type AgentId } from '@/data'
import { COPY } from '@/copy'
import { useStore } from '@/store'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Logo, Pin, ProgressRing, StatusIcon } from '@/components/common'

type Check = 'checking' | 'ok' | 'signedOut'

export function Onboarding() {
  const { s, set, toast } = useStore()
  const [scanning, setScanning] = useState<AgentId[]>(s.scanned ? [] : [...AGENT_ORDER])
  const [rechecking, setRechecking] = useState(false)

  // First open: the three agents report one after another, about half a second apart.
  useEffect(() => {
    if (s.scanned) return
    const timers = AGENT_ORDER.map((id, i) =>
      window.setTimeout(() => setScanning((cur) => cur.filter((x) => x !== id)), 600 + i * 500),
    )
    const done = window.setTimeout(() => set({ scanned: true }), 600 + AGENT_ORDER.length * 500)
    return () => [...timers, done].forEach((t) => window.clearTimeout(t))
  }, [s.scanned, set])

  const recheck = () => {
    setRechecking(true)
    window.setTimeout(() => {
      setRechecking(false)
      set({ dshLoggedIn: true })
    }, 900)
  }

  const checkOf = (id: AgentId): Check => {
    if (scanning.includes(id) || (id === 'dsh' && rechecking)) return 'checking'
    return id !== 'dsh' || s.dshLoggedIn ? 'ok' : 'signedOut'
  }
  const usable = AGENT_ORDER.filter((id) => checkOf(id) === 'ok').length

  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-12 pb-[52px]">
      <div className="my-auto flex w-full max-w-[520px] flex-col items-center py-12">
        <Logo className="size-10" />
        <h1 className="mt-4 flex items-center gap-2 text-[22px] leading-7 font-semibold tracking-[-0.01em]">
          {COPY.onboardingTitle}
          <Pin id={1} />
        </h1>
        <p className="mt-2 text-muted-foreground">{COPY.onboardingSub}</p>

        <ul className="mt-8 w-full divide-y rounded-[10px] border bg-card">
          {AGENT_ORDER.map((id) => {
            const check = checkOf(id)
            return (
              <li key={id} className="flex h-[52px] items-center gap-3 px-4">
                <span className="font-medium">{AGENTS[id].name}</span>
                <div className="ml-auto flex items-center gap-2 text-muted-foreground">
                  {check === 'checking' && (
                    <>
                      <ProgressRing progress={0.3} className="size-3.5 animate-spin" />
                      检测中
                    </>
                  )}
                  {check === 'ok' && (
                    <>
                      <StatusIcon status="done" />
                      可用
                    </>
                  )}
                  {check === 'signedOut' && (
                    <>
                      未登录
                      <Button
                        variant="outline"
                        size="xs"
                        className="ml-1"
                        onClick={() => toast({ text: `原型：这里会打开 ${AGENTS[id].name} 登录` })}
                      >
                        去登录
                      </Button>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button variant="ghost" size="icon" aria-label="重新检测" className="-mr-2" onClick={recheck}>
                            <RotateCw className="size-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>重新检测</TooltipContent>
                      </Tooltip>
                    </>
                  )}
                </div>
              </li>
            )
          })}
        </ul>

        <p className="mt-6 flex items-center gap-1.5 text-xs text-muted-foreground">
          {COPY.permission}
          <Pin id={2} />
        </p>

        <Button size="lg" className="mt-6 min-w-[128px]" disabled={usable === 0} onClick={() => set({ screen: 'home' })}>
          {COPY.onboardingCta}
        </Button>
      </div>
    </div>
  )
}
