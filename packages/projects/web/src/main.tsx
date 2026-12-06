import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { followSystemTheme } from './app/theme'
import { I18nProvider } from './i18n/I18nProvider'
import './index.css'

const container = document.getElementById('root')
if (container === null) throw new Error('index.html is missing <div id="root">.')

followSystemTheme()
createRoot(container).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
)
