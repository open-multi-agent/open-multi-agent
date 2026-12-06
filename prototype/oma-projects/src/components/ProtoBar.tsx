import { ChevronDown, FastForward, RotateCcw } from 'lucide-react'
import { FINAL_PHASE, LINE_BY_ID } from '@/data'
import { DECISIONS } from '@/copy'
import { questionLine, useStore, type State } from '@/store'
import { cn } from '@/lib/utils'
import { Switch } from '@/components/ui/switch'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const STEPS = ['首次引导', '输入目标', '建议工作线', '并行跑、排队', '回答提问', '成品与整包导出']

function currentStep(s: State) {
  if (s.screen === 'onboarding') return 1
  if (s.screen !== 'project') return 2
  if (s.phase === 0) return 3
  if (s.phase === 1) return 4
  if (s.phase === 2) return 5
  return 6
}

function hint(s: State) {
  if (s.modal === 'projectSettings') return 'P07 项目设置：左边四项可以切换。'
  if (s.modal === 'appSettings') return 'P08 应用设置：Agent 和通用。'
  if (s.modal === 'export') return '整包导出：点「导出」。原型不会真的生成文件。'
  if (s.openDeliverable) return 'P05 成品预览：点「返回」回到项目。'
  if (s.screen === 'onboarding')
    return s.dshLoggedIn ? '点「开始使用」。' : '有一家可用就能开始。DeepSeek Harness 可以点「去登录」再「重新检测」。'
  if (s.screen === 'templates') return 'P06 模板：点一个模板看详情。'
  if (s.screen === 'template') return 'P06 模板详情：点「用这个模板」回首页并带上模板。'
  if (s.screen === 'home')
    return s.composerText ? '点「开始」。原型里写什么都会生成同一个示例项目。' : '点「调研咨询」填入示例目标，再点「开始」。'
  if (s.phase === 0) return '可以换 Agent、删一行，再点「开始 4 条工作线」。右栏列的是会交的成品。'
  if (s.phase === 1) return '三条在跑，第四条排队。几秒后有一条会停下来问你，也可以点「快进」。'
  if (s.phase === 2 && questionLine(s) && !s.answer) return `「${LINE_BY_ID[questionLine(s)!].name}」在问你：提问卡停在输入框上方，点一个选项。`
  if (s.phase < FINAL_PHASE) return '工作线陆续完成，中栏每条追加一行结论。'
  if (!s.exported) return '全部完成，右栏切到了「成品」。点一项看全宽预览，或点「整包导出」。'
  return '核心流程走完了。右上「页面」可以跳到其他页。'
}

export function ProtoBar() {
  const { s, set, advance, goToStep, reset } = useStore()
  const cur = currentStep(s)
  const canFastForward =
    s.screen === 'project' && s.phase >= 1 && s.phase < FINAL_PHASE && !(s.phase === 2 && questionLine(s) && !s.answer)

  const jump = (p: string) => {
    if (p === 'P01') goToStep(1)
    if (p === 'P02') set({ screen: 'home', modal: null, openDeliverable: null })
    if (p === 'P03') goToStep(s.projectCreated ? Math.max(3, Math.min(cur, 6)) : 3)
    if (p === 'P04') {
      if (!s.projectCreated || s.phase < 1) goToStep(5)
      set({ screen: 'project', openLine: questionLine(s) ?? 'market', rightTab: 'lines', modal: null, openDeliverable: null })
    }
    if (p === 'P05') goToStep(6)
    if (p === 'P05p') {
      goToStep(6)
      set({ openDeliverable: 'report' })
    }
    if (p === 'P06') set({ screen: 'templates', modal: null, openDeliverable: null })
    if (p === 'P06d') set({ screen: 'template', templateView: 'research', modal: null, openDeliverable: null })
    if (p === 'P07') {
      if (!s.projectCreated) goToStep(4)
      set({ screen: 'project', modal: 'projectSettings', projectSettingsTab: 'general', openDeliverable: null })
    }
    if (p === 'P08') set({ modal: 'appSettings', appSettingsTab: 'agents', openDeliverable: null })
  }

  return (
    <div className="flex h-[52px] shrink-0 items-center gap-3 bg-proto px-4 text-proto-foreground">
      <div className="flex shrink-0 flex-col leading-tight">
        <span className="text-[13px] font-semibold text-white">OMA Projects · 可点原型</span>
        <span className="text-[11px] text-proto-foreground/60">示例数据，品牌和数字都是虚构的</span>
      </div>

      <ol className="ml-3 flex min-w-0 items-center gap-1">
        {STEPS.map((label, i) => {
          const n = i + 1
          return (
            <li key={label} className="flex items-center">
              <button
                type="button"
                onClick={() => goToStep(n)}
                className={cn(
                  'flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs whitespace-nowrap transition-colors',
                  n === cur ? 'bg-white text-black' : n < cur ? 'text-white/80 hover:bg-white/10' : 'text-white/45 hover:bg-white/10',
                )}
                title={`跳到第 ${n} 步`}
              >
                <span
                  className={cn(
                    'inline-flex size-4 items-center justify-center rounded-full text-[10px] font-bold',
                    n === cur ? 'bg-black text-white' : n < cur ? 'bg-brand text-white' : 'bg-white/15',
                  )}
                >
                  {n}
                </span>
                {label}
              </button>
              {n < STEPS.length && <span className="mx-0.5 text-white/25">›</span>}
            </li>
          )
        })}
      </ol>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        {canFastForward && (
          <button type="button" onClick={advance} className="flex h-7 items-center gap-1 rounded-md bg-white/10 px-2 text-xs text-white hover:bg-white/20">
            <FastForward className="size-3.5" /> 快进
          </button>
        )}
        <label className="flex h-7 items-center gap-2 rounded-md px-2 text-xs text-white/85">
          <Switch checked={s.pins} onCheckedChange={(v) => set({ pins: v })} className="data-[state=checked]:bg-pin data-[state=unchecked]:bg-white/25" />
          评审标记 {DECISIONS.length} 处
        </label>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="flex h-7 items-center gap-1 rounded-md bg-white/10 px-2 text-xs text-white hover:bg-white/20">
              页面 <ChevronDown className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel>跳到页面</DropdownMenuLabel>
            {[
              ['P01', '首次引导'],
              ['P02', '首页'],
              ['P03', '项目页（三栏）'],
              ['P04', '工作线详情'],
              ['P05', '成品清单'],
              ['P05p', '成品预览'],
              ['P06', '模板库'],
              ['P06d', '模板详情'],
              ['P07', '项目设置'],
              ['P08', '应用设置'],
            ].map(([id, label]) => (
              <DropdownMenuItem key={id} onSelect={() => jump(id)}>
                <span className="w-9 text-xs text-muted-foreground">{id.slice(0, 3)}</span>
                {label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={reset}>
              <RotateCcw /> 从头再来
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="sr-only" aria-live="polite">
        {hint(s)}
      </div>
    </div>
  )
}

export function HintBar() {
  const { s } = useStore()
  return (
    <div className="flex h-7 shrink-0 items-center gap-2 border-t border-white/10 bg-proto px-4 text-xs text-proto-foreground/80">
      <span className="text-proto-foreground/50">下一步</span>
      <span className="truncate">{hint(s)}</span>
    </div>
  )
}
