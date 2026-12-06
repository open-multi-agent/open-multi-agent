import { LOCALES, translate } from './i18n'
import { useI18n } from './i18n/I18nProvider'

/** Each language is labelled in its own language, so either reader can find theirs. */
export function LanguageSwitch() {
  const { locale, setLocale, t } = useI18n()
  return (
    <div className="language-switch" role="group" aria-label={t('language.switch')}>
      {LOCALES.map((option) => (
        <button
          key={option}
          type="button"
          lang={option}
          aria-pressed={option === locale}
          onClick={() => setLocale(option)}
        >
          {translate(option, 'language.name')}
        </button>
      ))}
    </div>
  )
}
