import { useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import type { AgentStatus } from '@/api/agents'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useI18n } from '@/i18n/I18nProvider'

/**
 * "Sign in" for a signed-out agent. The app never signs in for the user: it
 * shows the agent's own terminal command, and the window re-checks when the
 * user comes back to it.
 */
export function SignInButton({ status }: { status: AgentStatus }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])

  const command = status.next?.action === 'sign_in' ? status.next.command : status.loginCommand
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="xs" aria-label={t('agent.signInFor', { name: status.name })}>
          {t('agent.signIn')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 text-[13px]">
        <p className="text-muted-foreground">{t(status.id === 'dsh' ? 'agent.signInHintDsh' : 'agent.signInHint')}</p>
        <div className="mt-3 flex h-8 items-center gap-2 rounded-md border bg-muted pr-1 pl-2.5">
          <code className="min-w-0 flex-1 truncate font-mono text-xs">{command}</code>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              void navigator.clipboard.writeText(command).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }}
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? t('agent.copied') : t('agent.copy')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** "Install" for an agent that is not installed or cannot run: opens its official install page. */
export function InstallButton({ status }: { status: AgentStatus }) {
  const { t } = useI18n()
  const url = status.next?.action === 'install' ? status.next.url : status.installUrl
  return (
    <Button asChild variant="outline" size="xs">
      <a href={url} target="_blank" rel="noreferrer" aria-label={t('agent.installFor', { name: status.name })}>
        {t('agent.install')}
      </a>
    </Button>
  )
}

/** Plain grey "Experimental" after an agent's name. */
export function ExperimentalTag({ status }: { status: AgentStatus | null }) {
  const { t } = useI18n()
  if (status === null || !status.experimental) return null
  return <span className="text-xs font-normal text-subtle">{t('agent.experimental')}</span>
}
