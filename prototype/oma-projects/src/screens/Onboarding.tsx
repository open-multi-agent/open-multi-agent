import { DSH_NAMES } from '@/data'
import { COPY } from '@/copy'
import { useStore } from '@/store'
import { Button } from '@/components/ui/button'
import { Logo, Pin } from '@/components/common'
import { ModelDoneRow, ModelPicker } from '@/components/ModelPicker'

/**
 * P01 first run (12-10). The first release runs everything on the built-in DSH, so the
 * only thing to do is give it a model. No other agent is detected or shown; the
 * command-line agents from the earlier drafts come back after the first release.
 */
export function Onboarding() {
  const { s, set } = useStore()
  const showPicker = !s.model || s.modelEditing

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="thin-scroll flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-12">
        <div className="my-auto flex w-full max-w-[520px] flex-col items-center py-12">
          <Logo className="size-10" />
          <h1 className="mt-4 flex items-center gap-2 text-[22px] leading-7 font-semibold tracking-[-0.01em]">
            {COPY.onboardingTitle}
            <Pin id={10} />
          </h1>
          <p className="mt-2 flex items-center gap-1.5 text-center text-muted-foreground">
            {COPY.onboardingSub(DSH_NAMES[s.dshName].zh)}
            <Pin id={11} />
          </p>
          {s.baseLine === 'sub' && (
            <p className="mt-1 flex items-center gap-1.5 text-xs text-subtle">
              {COPY.builtOn}
              <Pin id={12} />
            </p>
          )}

          <div className="mt-8 w-full divide-y rounded-[10px] border bg-card">
            {showPicker ? (
              <ModelPicker onCancel={s.model ? () => set({ modelEditing: false }) : undefined} />
            ) : (
              <ModelDoneRow onChange={() => set({ modelEditing: true, modelStep: 'choose', keyError: false })} />
            )}
          </div>

          <p className="mt-8 flex items-center gap-1.5 text-xs text-muted-foreground">
            {COPY.permission}
            <Pin id={2} />
          </p>

          <Button size="lg" className="mt-6 min-w-[128px]" disabled={!s.model} onClick={() => set({ screen: 'home', modelEditing: false, modelStep: 'choose' })}>
            {COPY.onboardingCta}
          </Button>
        </div>
      </div>
      {/* Same height as the window's top strip, so the content stays centred. */}
      <div className="flex h-[52px] shrink-0 items-center justify-center gap-1.5 text-xs text-subtle">
        {s.baseLine === 'footer' && (
          <>
            {COPY.builtOn}
            <Pin id={12} />
          </>
        )}
      </div>
    </div>
  )
}
