import { Check, LoaderCircle } from 'lucide-react'
import { PROVIDER_BY_ID, PROVIDERS, type ProviderId } from '@/data'
import { COPY } from '@/copy'
import { useStore, type KeyDraft } from '@/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Pin } from '@/components/common'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/** The current model as one line: how it is connected, then the model. */
export function ModelSummary({ className }: { className?: string }) {
  const { s } = useStore()
  const m = s.model
  if (!m) return null
  const who = m.via === 'account' ? COPY.haveAccount(m.who) : COPY.haveKey(PROVIDER_BY_ID[m.provider].name, m.who)
  return (
    <div className={cn('min-w-0', className)}>
      <div className="truncate">{who}</div>
      <div className="mt-0.5 truncate text-xs text-muted-foreground">{COPY.modelLine(m.model)}</div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid grid-cols-[72px_1fr] items-center gap-3">
      <span className="text-[13px] text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}

/**
 * Connect a model: a DeepSeek account first, then an API key for any provider DSH can route to.
 * Rows sit inside the caller's bordered group. Used on onboarding (P01) and in app settings (P08).
 */
export function ModelPicker({ onCancel }: { onCancel?: () => void }) {
  const { s, set, toast } = useStore()
  const step = s.modelStep
  const d = s.keyDraft
  const provider = PROVIDER_BY_ID[d.provider]
  const draft = (patch: Partial<KeyDraft>) => set({ keyDraft: { ...d, ...patch }, keyError: false })
  const busy = step === 'signingIn' || step === 'checking'
  const canSubmit = d.key.trim() !== '' && d.model.trim() !== '' && (!provider.needsUrl || d.url.trim() !== '')
  // How the last browser sign-in ended without a model; the key row below stays usable.
  const ended = step === 'signInFailed' ? COPY.signInFailed : step === 'signInNoResponse' ? COPY.signInNoResponse : step === 'signInExpired' ? COPY.signInExpired : null
  const signIn = () => set({ modelStep: 'signingIn', signInAuto: true, keyError: false })

  return (
    <>
      <div className="flex min-h-[52px] items-center gap-3 px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="font-medium">{COPY.accountLabel}</div>
          {step === 'signingIn' ? (
            <div className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-muted-foreground">
              <LoaderCircle className="size-3 shrink-0 animate-spin" />
              {COPY.signingIn}
            </div>
          ) : ended ? (
            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-destructive">
              {ended}
              <Pin id={17} />
            </div>
          ) : (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">{COPY.accountDesc}</div>
          )}
        </div>
        {step === 'signingIn' ? (
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="ghost" size="xs" onClick={() => toast({ text: COPY.signInCopied })}>
              {COPY.signInCopyLink}
            </Button>
            <Button variant="outline" size="xs" onClick={() => set({ modelStep: 'choose', signInAuto: false })}>
              {COPY.cancel}
            </Button>
          </div>
        ) : (
          <Button variant="outline" size="sm" disabled={busy} onClick={signIn}>
            {ended ? COPY.signInRetry : COPY.accountCta}
          </Button>
        )}
      </div>

      <div className={cn('px-4 py-2.5', step === 'signingIn' && 'opacity-50')}>
        <div className="flex min-h-8 items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 font-medium">
              {COPY.keyLabel}
              {(step === 'key' || step === 'checking') && <Pin id={13} />}
            </div>
            <div className="mt-0.5 truncate text-xs text-muted-foreground">{COPY.keyDesc}</div>
          </div>
          {step !== 'key' && step !== 'checking' && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => set({ modelStep: 'key' })}>
              {COPY.keyCta}
            </Button>
          )}
        </div>

        {(step === 'key' || step === 'checking') && (
          <form
            className="mt-3 flex flex-col gap-2.5 pb-1"
            onSubmit={(e) => {
              e.preventDefault()
              if (canSubmit) set({ modelStep: 'checking', keyError: false })
            }}
          >
            <Field label={COPY.fieldProvider}>
              <Select
                value={d.provider}
                onValueChange={(v) => {
                  const p = PROVIDER_BY_ID[v as ProviderId]
                  draft({ provider: p.id, model: p.models[0] ?? '', url: '' })
                }}
              >
                <SelectTrigger size="sm" aria-label={COPY.fieldProvider} className="h-8 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROVIDERS.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {provider.needsUrl && (
              <Field label={COPY.fieldUrl}>
                <Input value={d.url} onChange={(e) => draft({ url: e.target.value })} placeholder={COPY.urlPlaceholder} className="font-mono" />
              </Field>
            )}
            <Field label={COPY.fieldKey}>
              <Input
                value={d.key}
                onChange={(e) => draft({ key: e.target.value })}
                placeholder={COPY.keyPlaceholder}
                aria-invalid={s.keyError || undefined}
                className={cn('font-mono', s.keyError && 'border-destructive')}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            {s.keyError && <p className="ml-[84px] text-xs leading-5 text-destructive">{COPY.keyError}</p>}
            <Field label={COPY.fieldModel}>
              {provider.models.length ? (
                <Select value={d.model} onValueChange={(v) => draft({ model: v })}>
                  <SelectTrigger size="sm" aria-label={COPY.fieldModel} className="h-8 w-full font-mono">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {provider.models.map((m) => (
                      <SelectItem key={m} value={m} className="font-mono">
                        {m}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input value={d.model} onChange={(e) => draft({ model: e.target.value })} placeholder={COPY.modelPlaceholder} className="font-mono" />
              )}
            </Field>
            <div className="mt-1 flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={step === 'checking'}
                onClick={() => set({ modelStep: 'choose', keyError: false })}
              >
                {COPY.cancel}
              </Button>
              <Button type="submit" variant="outline" size="sm" disabled={!canSubmit || step === 'checking'}>
                {step === 'checking' ? (
                  <>
                    <LoaderCircle className="animate-spin" />
                    {COPY.keyChecking}
                  </>
                ) : (
                  COPY.keySubmit
                )}
              </Button>
            </div>
          </form>
        )}
      </div>

      {onCancel && step === 'choose' && (
        <div className="flex h-10 items-center justify-end px-4">
          <Button variant="ghost" size="xs" className="-mr-2 text-muted-foreground" onClick={onCancel}>
            {COPY.cancel}
          </Button>
        </div>
      )}
    </>
  )
}

/** The current model as a row with a check, for the onboarding page once a model is connected. */
export function ModelDoneRow({ onChange }: { onChange: () => void }) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-2.5">
      <Check className="size-4 shrink-0 text-brand" />
      <ModelSummary className="flex-1" />
      <Button variant="ghost" size="sm" className="-mr-2 shrink-0 text-muted-foreground" onClick={onChange}>
        {COPY.changeModel}
      </Button>
    </div>
  )
}
