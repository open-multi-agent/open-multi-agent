import { useShell, type AppSettingsTab } from '@/app/shell'
import { SettingsGroup, SettingsRow, SettingsWindow } from '@/components/settings-window'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { isLocale, LOCALES, translate } from '@/i18n'
import { useI18n } from '@/i18n/I18nProvider'

/** P08: the app settings window, opened from the sidebar. */
export function AppSettings() {
  const { t, locale, setLocale } = useI18n()
  const { settings, closeSettings, setSettingsTab } = useShell()
  const nav: { key: AppSettingsTab; label: string }[] = [{ key: 'general', label: t('settings.nav.general') }]

  return (
    <SettingsWindow title={t('settings.title')} open={settings.open} onClose={closeSettings} nav={nav} active={settings.tab} onNav={setSettingsTab}>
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
        </SettingsGroup>
      )}
    </SettingsWindow>
  )
}
