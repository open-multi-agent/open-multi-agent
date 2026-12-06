import { createPortal } from 'react-dom'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'

export interface ToastInput {
  readonly text: string
  readonly action?: { readonly label: string; readonly run: () => void }
}

interface Toast extends ToastInput {
  readonly id: number
}

const TOAST_MS = 6000
const MAX_TOASTS = 3

const ToastContext = createContext<((toast: ToastInput) => void) | null>(null)

/**
 * Toasts are receipts for something the user did (exported, rerun finished):
 * ink, one line, no colour. At most three show; each leaves after six seconds.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const [toasts, setToasts] = useState<Toast[]>([])
  const nextId = useRef(1)
  const timers = useRef(new Set<number>())

  useEffect(() => {
    const pending = timers.current
    return () => pending.forEach((timer) => window.clearTimeout(timer))
  }, [])

  const dismiss = useCallback((id: number) => setToasts((cur) => cur.filter((x) => x.id !== id)), [])
  const toast = useCallback(
    (input: ToastInput) => {
      const id = nextId.current++
      setToasts((cur) => [...cur.slice(-(MAX_TOASTS - 1)), { ...input, id }])
      const timer = window.setTimeout(() => {
        timers.current.delete(timer)
        dismiss(id)
      }, TOAST_MS)
      timers.current.add(timer)
    },
    [dismiss],
  )

  // On <body> and above dialogs (z-50), so a receipt stays visible while a dialog
  // is open. The live region is always present, so screen readers announce what
  // is added to it.
  const viewport = (
    <div role="status" aria-live="polite" className="pointer-events-none fixed bottom-5 left-1/2 z-[60] flex -translate-x-1/2 flex-col items-center gap-2">
      {toasts.map((item) => (
        <div
          key={item.id}
          className="fade-up pointer-events-auto flex h-9 items-center gap-3 rounded-lg bg-primary pr-2 pl-3.5 text-[13px] text-primary-foreground shadow-float"
        >
          <span className="whitespace-nowrap">{item.text}</span>
          {item.action && (
            <button
              type="button"
              className="whitespace-nowrap font-medium underline underline-offset-2"
              onClick={() => {
                item.action?.run()
                dismiss(item.id)
              }}
            >
              {item.action.label}
            </button>
          )}
          <button type="button" aria-label={t('common.close')} onClick={() => dismiss(item.id)} className="opacity-60 hover:opacity-100">
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  )

  return (
    <ToastContext.Provider value={toast}>
      {children}
      {createPortal(viewport, document.body)}
    </ToastContext.Provider>
  )
}

/** Show a one-line receipt at the bottom of the window. */
export function useToast(): (toast: ToastInput) => void {
  const toast = useContext(ToastContext)
  if (toast === null) throw new Error('useToast() must be called inside <ToastProvider>.')
  return toast
}
