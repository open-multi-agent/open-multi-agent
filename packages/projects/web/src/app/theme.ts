/**
 * Follow the system light or dark appearance. `data-theme="light"` or
 * `"dark"` on <html> overrides it. Call once before the first render.
 */
export function followSystemTheme(): void {
  const root = document.documentElement
  const query = window.matchMedia('(prefers-color-scheme: dark)')
  const apply = () => {
    const forced = root.getAttribute('data-theme')
    root.classList.toggle('dark', forced === 'dark' || (forced !== 'light' && query.matches))
  }
  apply()
  query.addEventListener('change', apply)
  new MutationObserver(apply).observe(root, { attributes: true, attributeFilter: ['data-theme'] })
}
