import { RotateCw } from 'lucide-react'
import { useLocation } from 'wouter'
import { AGENT_IDS, AGENT_NAMES, type AgentId } from '@/api/agents'
import { ExperimentalTag, InstallButton, SignInButton } from '@/agents/AgentActions'
import { useAgents } from '@/agents/AgentsProvider'
import { stateKey } from '@/agents/state'
import { Logo, ProgressRing, StatusIcon } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n/I18nProvider'

/** P01: first launch. One row per agent with only the outcome; versions, paths, and connection tests live in settings. */
export function Onboarding() {
  const { t } = useI18n()
  const [, navigate] = useLocation()
  const { statuses, usable, checking, failed, recheck, finishOnboarding } = useAgents()

  const recheckButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={t('agent.recheck')} className="-mr-2" onClick={() => recheck()}>
          <RotateCw className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t('agent.recheck')}</TooltipContent>
    </Tooltip>
  )

  const outcome = (id: AgentId) => {
    const status = statuses[id]
    if (checking || (status === null && !failed)) {
      return (
        <>
          <ProgressRing progress={0.3} className="size-3.5 animate-spin" />
          {t('agent.checking')}
        </>
      )
    }
    if (status === null) {
      return (
        <>
          {t('agent.checkFailed')}
          {recheckButton}
        </>
      )
    }
    if (status.state === 'ready') {
      return (
        <>
          <StatusIcon status="done" />
          {t('agent.ready')}
        </>
      )
    }
    return (
      <>
        {t(stateKey(status))}
        {status.next?.action === 'sign_in' && (
          <span className="ml-1">
            <SignInButton status={status} />
          </span>
        )}
        {status.next?.action === 'install' && (
          <span className="ml-1">
            <InstallButton status={status} />
          </span>
        )}
        {recheckButton}
      </>
    )
  }

  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-12 pb-[52px]">
      <div className="my-auto flex w-full max-w-[520px] flex-col items-center py-12">
        <Logo className="size-10" />
        <h1 className="mt-4 text-[22px] leading-7 font-semibold tracking-[-0.01em]">{t('onboarding.title')}</h1>
        <p className="mt-2 text-muted-foreground">{t('onboarding.subtitle')}</p>

        <ul className="mt-8 w-full divide-y rounded-[10px] border bg-card">
          {AGENT_IDS.map((id) => (
            <li key={id} data-agent={id} className="flex h-[52px] items-center gap-3 px-4">
              <span className="flex items-baseline gap-2 font-medium">
                {statuses[id]?.name ?? AGENT_NAMES[id]}
                <ExperimentalTag status={statuses[id]} />
              </span>
              <div className="ml-auto flex items-center gap-2 text-muted-foreground">{outcome(id)}</div>
            </li>
          ))}
        </ul>

        <p className="mt-6 text-xs text-muted-foreground">{t('common.permissionCost')}</p>

        <Button
          size="lg"
          className="mt-6 min-w-[128px]"
          disabled={usable.length === 0}
          onClick={() => {
            finishOnboarding()
            navigate('/', { replace: true })
          }}
        >
          {t('onboarding.start')}
        </Button>
      </div>
    </div>
  )
}
