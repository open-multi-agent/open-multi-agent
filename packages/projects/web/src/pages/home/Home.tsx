import { useShell } from '@/app/shell'
import { useI18n } from '@/i18n/I18nProvider'

/** Placeholder home page. The real home page (P02) follows the approved prototype. */
export function Home() {
  const { t } = useI18n()
  const { projects } = useShell()

  const serviceLabel =
    projects.status === 'ready' ? t('home.serviceConnected') : projects.status === 'unavailable' ? t('home.serviceUnavailable') : t('home.serviceLoading')

  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-12">
      <div className="mx-auto mt-[15vh] w-full max-w-[520px]">
        <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.01em]">{t('app.name')}</h1>
        <p className="mt-2 text-muted-foreground">{t('home.placeholder')}</p>
        <dl className="mt-8 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2">
          <dt className="text-muted-foreground">{t('home.service')}</dt>
          <dd data-status={projects.status}>{serviceLabel}</dd>
          {projects.status === 'ready' && (
            <>
              <dt className="text-muted-foreground">{t('home.projectsFolder')}</dt>
              <dd className="font-mono break-all">{projects.root}</dd>
              <dt className="text-muted-foreground">{t('home.projectCount')}</dt>
              <dd className="tabular-nums">{projects.projects.length}</dd>
            </>
          )}
        </dl>
      </div>
    </div>
  )
}
