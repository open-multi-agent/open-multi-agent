import { useEffect, useState } from 'react'
import { listProjects } from './api'
import { useI18n } from './i18n/I18nProvider'
import { LanguageSwitch } from './LanguageSwitch'

type ServiceState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly root: string; readonly count: number }
  | { readonly status: 'unavailable' }

/** Placeholder home page. The real home page follows the approved prototype. */
export function App() {
  const { t } = useI18n()
  const [service, setService] = useState<ServiceState>({ status: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    listProjects(controller.signal)
      .then((list) => setService({ status: 'ready', root: list.root, count: list.projects.length }))
      .catch(() => {
        if (!controller.signal.aborted) setService({ status: 'unavailable' })
      })
    return () => controller.abort()
  }, [])

  const serviceLabel =
    service.status === 'ready'
      ? t('home.serviceConnected')
      : service.status === 'unavailable'
        ? t('home.serviceUnavailable')
        : t('home.serviceLoading')

  return (
    <div className="page">
      <header className="top-bar">
        <LanguageSwitch />
      </header>
      <main className="home">
        <h1>{t('app.name')}</h1>
        <p className="muted">{t('home.placeholder')}</p>
        <dl className="facts">
          <dt>{t('home.service')}</dt>
          <dd data-status={service.status}>{serviceLabel}</dd>
          {service.status === 'ready' && (
            <>
              <dt>{t('home.projectsFolder')}</dt>
              <dd>
                <code>{service.root}</code>
              </dd>
              <dt>{t('home.projectCount')}</dt>
              <dd>{service.count}</dd>
            </>
          )}
        </dl>
      </main>
    </div>
  )
}
