import { useEffect, useState } from 'react'
import { RotateCw } from 'lucide-react'
import { AGENTS, CLI_AGENTS, type CliAgentId } from '@/data'
import { COPY } from '@/copy'
import { useStore } from '@/store'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Logo, Pin, ProgressRing, StatusIcon } from '@/components/common'
import { ModelDoneRow, ModelPicker } from '@/components/ModelPicker'

/**
 * P01 first run (12-10). The only thing to do is give the built-in agent a model.
 * Claude Code and Codex are optional: each shows one line with what the scan found
 * and never blocks "开始使用".
 */
export function Onboarding() {
  const { s, set, toast } = useStore()
  const [scanning, setScanning] = useState<CliAgentId[]>(s.scanned ? [] : [...CLI_AGENTS])
  const [rechecking, setRechecking] = useState<CliAgentId | null>(null)

  // First open: the two CLI agents report one after another, about half a second apart.
  useEffect(() => {
    if (s.scanned) return
    const timers = CLI_AGENTS.map((id, i) =>
      window.setTimeout(() => setScanning((cur) => cur.filter((x) => x !== id)), 600 + i * 500),
    )
    const done = window.setTimeout(() => set({ scanned: true }), 600 + CLI_AGENTS.length * 500)
    return () => [...timers, done].forEach((t) => window.clearTimeout(t))
  }, [s.scanned, set])

  // Prototype: checking again finds the agent ready.
  const recheck = (id: CliAgentId) => {
    setRechecking(id)
    window.setTimeout(() => {
      setRechecking(null)
      set((p) => ({ cli: { ...p.cli, [id]: 'ok' } }))
    }, 900)
  }

  const showPicker = !s.model || s.modelEditing
  const name = AGENTS.dsh.name

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-12">
        <div className="my-auto flex w-full max-w-[520px] flex-col items-center py-12">
          <Logo className="size-10" />
          <h1 className="mt-4 flex items-center gap-2 text-[22px] leading-7 font-semibold tracking-[-0.01em]">
            {COPY.onboardingTitle}
            <Pin id={10} />
          </h1>
          <p className="mt-2 flex items-center gap-1.5 text-center text-muted-foreground">
            {COPY.onboardingSub(name)}
            <Pin id={11} />
          </p>
          {s.baseLine === 'sub' && (
            <p className="mt-1 flex items-center gap-1.5 text-xs text-subtle">
              {COPY.builtOn}
              <Pin id={12} />
            </p>
          )}

          <div className="mt-8 w-full divide-y rounded-[10px] border bg-card">
            {showPicker ? (
              <ModelPicker onCancel={s.model ? () => set({ modelEditing: false }) : undefined} />
            ) : (
              <ModelDoneRow onChange={() => set({ modelEditing: true, modelStep: 'choose', keyError: false })} />
            )}
          </div>

          <div className="mt-6 mb-2 flex w-full items-baseline gap-2 px-1">
            <h2 className="text-xs font-medium text-muted-foreground">{COPY.cliHeading}</h2>
            <span className="text-xs text-subtle">{COPY.cliNote}</span>
          </div>
          <ul className="w-full divide-y rounded-[10px] border bg-card">
            {CLI_AGENTS.map((id) => {
              const state = s.cli[id]
              const checking = scanning.includes(id) || rechecking === id
              return (
                <li key={id} className="flex h-[52px] items-center gap-3 px-4">
                  <span className="font-medium">{AGENTS[id].name}</span>
                  <div className="ml-auto flex items-center gap-2 text-muted-foreground">
                    {checking ? (
                      <>
                        <ProgressRing progress={0.3} className="size-3.5 animate-spin" />
                        {COPY.cliChecking}
                      </>
                    ) : state === 'ok' ? (
                      <>
                        <StatusIcon status="done" />
                        {COPY.cliOk}
                      </>
                    ) : (
                      <>
                        {state === 'missing' ? COPY.cliMissing : COPY.cliSignedOut}
                        <Button
                          variant="outline"
                          size="xs"
                          className="ml-1"
                          onClick={() =>
                            toast({
                              text:
                                state === 'missing'
                                  ? `原型：这里会打开 ${AGENTS[id].name} 的官方安装页`
                                  : `原型：这里会给出 ${AGENTS[id].name} 在终端里的登录命令`,
                            })
                          }
                        >
                          {state === 'missing' ? COPY.cliInstall : COPY.cliSignIn}
                        </Button>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button variant="ghost" size="icon" aria-label={COPY.recheck} className="-mr-2" onClick={() => recheck(id)}>
                              <RotateCw className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{COPY.recheck}</TooltipContent>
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

          <Button size="lg" className="mt-6 min-w-[128px]" disabled={!s.model} onClick={() => set({ screen: 'home', modelEditing: false, modelStep: 'choose' })}>
            {COPY.onboardingCta}
          </Button>
        </div>
      </div>
      {/* Same height as the window's top strip, so the content stays centred. */}
      <div className="flex h-[52px] shrink-0 items-center justify-center gap-1.5 text-xs text-subtle">
        {s.baseLine === 'footer' && (
          <>
            {COPY.builtOn}
            <Pin id={12} />
          </>
        )}
      </div>
    </div>
  )
}
