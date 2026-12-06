import { useState } from 'react'
import { Check, LoaderCircle, RotateCw } from 'lucide-react'
import { AGENT_IDS, AGENT_NAMES, type AgentId } from '@/api/agents'
import { APP_VERSION, checkForUpdate, type UpdateCheck } from '@/api/updates'
import { ExperimentalTag, InstallButton, SignInButton } from '@/agents/AgentActions'
import { useAgents } from '@/agents/AgentsProvider'
import { stateKey } from '@/agents/state'
import { useShell, type AppSettingsTab } from '@/app/shell'
import { AgentSelect } from '@/components/agent-select'
import { SettingsGroup, SettingsRow, SettingsWindow } from '@/components/settings-window'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { isLocale, LOCALES, translate } from '@/i18n'
import { useI18n } from '@/i18n/I18nProvider'

function AgentsPane() {
  const { t } = useI18n()
  const { statuses, checking, recheck, defaultAgent, setPreferredAgent, testing, testConnection } = useAgents()

  const outcome = (id: AgentId) => {
    const status = statuses[id]
    if (checking || testing.includes(id)) {
      return (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <LoaderCircle className="size-3.5 animate-spin text-subtle" />
          {testing.includes(id) ? t('agent.testing') : t('agent.checking')}
        </span>
      )
    }
    if (status === null) return <span className="text-xs text-muted-foreground">{t('agent.checkFailed')}</span>
    const testButton = (
      <Button variant="outline" size="xs" onClick={() => testConnection(id)}>
        {t('agent.test')}
      </Button>
    )
    if (status.state === 'ready') {
      // Signed in as far as anyone can tell without a connection test (DeepSeek Harness has no login check).
      if (status.login.state === 'unknown') {
        return (
          <>
            <span className="text-xs text-muted-foreground">{t('agent.unverified')}</span>
            {testButton}
          </>
        )
      }
      return (
        <>
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Check className="size-3.5 text-brand" />
            {t('agent.ready')}
          </span>
          {testButton}
        </>
      )
    }
    return (
      <>
        <span className="text-xs text-muted-foreground">{t(stateKey(status))}</span>
        {status.next?.action === 'sign_in' && <SignInButton status={status} />}
        {status.next?.action === 'install' && <InstallButton status={status} />}
        {(status.next?.action === 'retry' || status.next?.action === 'test_connection') && testButton}
      </>
    )
  }

  const details = (id: AgentId): string | null => {
    const status = statuses[id]
    if (status === null || status.executable === null) return null
    const parts = [status.version, status.executable.path]
    const connection = status.connection
    if (connection !== null) {
      parts.push(connection.ok ? t('agent.testPassed', { ms: connection.latencyMs }) : t('agent.testFailed'))
    }
    return parts.filter((part) => part !== null).join(' · ')
  }

  return (
    <div>
      <div className="-mt-1 mb-2 flex h-7 items-center">
        <h3 className="text-[13px] font-semibold">{t('settings.agentsTitle')}</h3>
        <Button variant="ghost" size="sm" className="-mr-2 ml-auto text-muted-foreground" onClick={() => recheck()} disabled={checking}>
          {checking ? <LoaderCircle className="animate-spin" /> : <RotateCw />}
          {t('agent.recheck')}
        </Button>
      </div>
      <SettingsGroup>
        {AGENT_IDS.map((id) => {
          const status = statuses[id]
          const desc = details(id)
          return (
            <SettingsRow
              key={id}
              className="min-h-[52px]"
              label={
                <span className="flex items-baseline gap-2 font-medium" data-agent={id}>
                  {status?.name ?? AGENT_NAMES[id]}
                  <ExperimentalTag status={status} />
                </span>
              }
              desc={desc !== null ? <span className="font-mono">{desc}</span> : undefined}
            >
              {outcome(id)}
            </SettingsRow>
          )
        })}
      </SettingsGroup>
      <SettingsGroup className="mt-6">
        <SettingsRow label={t('settings.defaultAgent')}>
          <AgentSelect value={defaultAgent} onChange={setPreferredAgent} label={t('settings.defaultAgent')} className="h-7 text-[13px] [&_svg]:opacity-100" />
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}

type UpdateState = { readonly phase: 'idle' } | { readonly phase: 'checking' } | { readonly phase: 'done'; readonly result: UpdateCheck } | { readonly phase: 'failed' }

function UpdateRow() {
  const { t } = useI18n()
  const [update, setUpdate] = useState<UpdateState>({ phase: 'idle' })
  const check = () => {
    setUpdate({ phase: 'checking' })
    checkForUpdate().then(
      (result) => setUpdate({ phase: 'done', result }),
      () => setUpdate({ phase: 'failed' }),
    )
  }
  const latest = update.phase === 'done' ? update.result.latest : null
  const desc =
    update.phase === 'checking'
      ? t('settings.updateChecking')
      : update.phase === 'failed'
        ? t('settings.updateFailed', { version: APP_VERSION })
        : latest !== null
          ? t('settings.updateAvailable', { version: APP_VERSION, latest: latest.version })
          : update.phase === 'done'
            ? t('settings.updateLatest', { version: APP_VERSION })
            : t('settings.updateVersion', { version: APP_VERSION })
  return (
    <SettingsRow label={t('settings.update')} desc={desc}>
      {latest !== null ? (
        <Button asChild variant="outline" size="sm">
          <a href={latest.url} target="_blank" rel="noreferrer">
            {t('settings.updateDownload')}
          </a>
        </Button>
      ) : (
        <Button variant="outline" size="sm" onClick={check} disabled={update.phase === 'checking'}>
          {t('settings.updateCheck')}
        </Button>
      )}
    </SettingsRow>
  )
}

/** P08: the app settings window, opened from the sidebar. */
export function AppSettings() {
  const { t, locale, setLocale } = useI18n()
  const { settings, closeSettings, setSettingsTab } = useShell()
  const nav: { key: AppSettingsTab; label: string }[] = [
    { key: 'agents', label: t('settings.nav.agents') },
    { key: 'general', label: t('settings.nav.general') },
  ]

  return (
    <SettingsWindow title={t('settings.title')} open={settings.open} onClose={closeSettings} nav={nav} active={settings.tab} onNav={setSettingsTab}>
      {settings.tab === 'agents' && <AgentsPane />}
      {settings.tab === 'general' && (
        <SettingsGroup>
          <SettingsRow label={t('settings.language')} desc={t('settings.languageDesc')}>
            <Select value={locale} onValueChange={(value) => isLocale(value) && setLocale(value)}>
              <SelectTrigger size="sm" aria-label={t('settings.language')} className="w-[132px] data-[size=sm]:h-7">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {/* Each language is named in its own language, so either reader can find theirs. */}
                {LOCALES.map((option) => (
                  <SelectItem key={option} value={option} lang={option}>
                    {translate(option, 'language.name')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
          <UpdateRow />
        </SettingsGroup>
      )}
    </SettingsWindow>
  )
}
