import { Check, ChevronDown, FastForward, RotateCcw } from 'lucide-react'
import { DSH_NAMES, FINAL_PHASE, LINE_BY_ID, type DshName } from '@/data'
import { DECISIONS } from '@/copy'
import { allDone, asking, modelPreset, questionLine, useStore, type BaseLine, type ModelPreset, type RunsOnSlot, type State } from '@/store'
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

const STEPS = ['首次引导', '首页', '计划', '并行跑', '回答提问', '成品与整包导出']

function currentStep(s: State) {
  if (s.screen === 'onboarding') return 1
  if (!s.projectCreated) return 2
  if (s.phase === 0) return 3
  if (s.phase === 1) return 4
  if (s.phase === 2) return 5
  return 6
}

function hint(s: State) {
  if (s.modal === 'projectSettings')
    return s.projectSettingsTab === 'run' ? 'P07 项目设置：模型只在这里显示，点「去应用设置换」打开应用设置。' : 'P07 项目设置：左边四项可以切换。'
  if (s.modal === 'appSettings')
    return s.modelEditing
      ? '换模型：点「登录」几秒后当作登录成功；或点「填 key」，key 少于 20 个字符会报错。控制条「状态」可以切登录失败和超时。'
      : 'P08 应用设置：点「换模型」。控制条「状态」可以切登录中、登录失败、超时、填错 key，和这页的名字。'
  if (s.modal === 'export') return '整包导出：点「导出」。原型不会真的生成文件。'
  if (s.screen === 'onboarding') {
    if (s.modelStep === 'signingIn')
      return s.signInAuto ? '原型：几秒后当作在浏览器里登录成功。' : '登录中。点「取消」回到两种接法；控制条「状态」可以切到登录失败、超时或已有模型。'
    if (s.modelStep === 'signInFailed' || s.modelStep === 'signInNoResponse' || s.modelStep === 'signInExpired')
      return '登录没成功的样子。点「重新登录」再试（原型里会成功），或改用下面的「填 key」。'
    if (s.modelStep === 'key' || s.modelStep === 'checking')
      return s.keyError ? '填错 key 的样子。改一下 key（20 个字符以上）再点「验证并使用」。' : '填 key 后点「验证并使用」。原型里少于 20 个字符的 key 会报错。'
    if (!s.model) return '先接一个模型才能开始：点「登录」或「填 key」。控制条「状态」可以切登录失败、超时、填错 key，和称呼、底座那行的几种放法。'
    return '有模型了，点「开始使用」。'
  }
  if (s.screen === 'templates') return 'P06 模板：点一个模板看详情。'
  if (s.screen === 'template') return 'P06 模板详情：点「用这个模板」回首页并带上模板。'
  const q = questionLine(s)
  if (s.screen === 'home') {
    if (!s.projectCreated)
      return s.composerText ? '点「开始」。原型里写什么都会生成同一个示例项目。' : '还没有项目，输入框下面是收件箱的介绍图。点「调研咨询」填入示例目标，再点「开始」。'
    if (asking(s) && q) return `收件箱里「${LINE_BY_ID[q].name}」在问你：选中它，在右边直接答。`
    if (s.phase === 0) return '收件箱里有「计划等你点开始」：可以在右边直接开始，或打开计划。'
    if (!allDone(s)) return '工作线在后台跑，有事会出现在收件箱。点「在跑」里的项目回去看进度。'
    return s.seenDone ? '核心流程走完了。右上「页面」可以跳到其他页。' : '选中「成品齐了」，点「打开成品」。'
  }
  if (s.phase === 0) return '可以删一条，再点「开始 4 条工作线」。开始后主区会切到「工作线」。'
  if (s.phase === 1) return '三条在跑，第四条排队。点进行中的卡就地展开。几秒后有一条会停下来问你，也可以点「快进」，或回首页收件箱看看。'
  if (asking(s) && q) return `「${LINE_BY_ID[q].name}」在问你：在「等你处理」那列的卡片上点一个选项，或回首页收件箱答。`
  if (s.phase < FINAL_PHASE) return '工作线陆续完成。底部是协调者最新一句，「看完整对话」在右侧展开。'
  if (!s.exported) return '全部完成，主区切到了「成品」。点标签换一份看，或点「整包导出」。'
  return '核心流程走完了。右上「页面」可以跳到其他页。'
}

const MODEL_PRESETS: [ModelPreset, string][] = [
  ['none', '没有模型（不能开始）'],
  ['signingIn', '登录中'],
  ['signInFailed', '登录失败'],
  ['signInNoResponse', '登录失败 · 没收到结果'],
  ['signInExpired', '登录超时'],
  ['key', '填 key 中'],
  ['keyError', '填错 key'],
  ['account', '已有模型 · DeepSeek 账号'],
  ['apiKey', '已有模型 · API key'],
]
const BASE_LINES: [BaseLine, string][] = [
  ['footer', '页面底部（建议）'],
  ['sub', '副标题下面'],
  ['none', '不放'],
]
const RUNS_ON: [RunsOnSlot, string][] = [
  ['none', '去掉（建议）'],
  ['model', '换成模型名'],
]

/** Review states: model setup and naming on P01 and P08, and what replaces the agent names on the other pages. */
function StateMenu() {
  const { s, set } = useStore()
  const settings = s.modal === 'appSettings'
  const setup = settings || s.screen === 'onboarding'
  const item = (on: boolean, label: string, run: () => void, key: string) => (
    <DropdownMenuItem key={key} onSelect={run}>
      <span className="w-4">{on && <Check className="size-3.5" />}</span>
      {label}
    </DropdownMenuItem>
  )
  const presetOn = (p: ModelPreset) => {
    if (p === 'none') return !s.model && s.modelStep === 'choose'
    if (p === 'signingIn' || p === 'signInFailed' || p === 'signInNoResponse' || p === 'signInExpired') return s.modelStep === p
    if (p === 'key') return (s.modelStep === 'key' || s.modelStep === 'checking') && !s.keyError
    if (p === 'keyError') return s.modelStep === 'key' && s.keyError
    const editing = s.modelEditing || (!s.model && s.modelStep !== 'choose')
    return !editing && s.model?.via === (p === 'account' ? 'account' : 'key')
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="flex h-7 items-center gap-1 rounded-md bg-white/10 px-2 text-xs text-white hover:bg-white/20">
          状态 <ChevronDown className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-proto align="end" className="thin-scroll pointer-events-auto max-h-[calc(100vh-80px)] w-60 overflow-y-auto">
        {setup ? (
          <>
            <DropdownMenuLabel>模型</DropdownMenuLabel>
            {MODEL_PRESETS.filter(([p]) => !(settings && p === 'none')).map(([p, label]) =>
              item(presetOn(p), label, () => set(modelPreset(p, settings ? s.model : null)), p),
            )}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>待定 · 底座怎么称呼</DropdownMenuLabel>
            {(Object.keys(DSH_NAMES) as DshName[]).map((k) =>
              item(s.dshName === k, `${DSH_NAMES[k].label}${k === 'a' ? '（建议）' : ''}`, () => set({ dshName: k }), `name-${k}`),
            )}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>待定 · 「基于 DeepSeek Harness」</DropdownMenuLabel>
            {BASE_LINES.map(([k, label]) => item(s.baseLine === k, label, () => set({ baseLine: k }), `base-${k}`))}
            {settings && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>待定 · 这页叫什么</DropdownMenuLabel>
                {item(s.settingsName === 'model', '模型（建议）', () => set({ settingsName: 'model' }), 'page-model')}
                {item(s.settingsName === 'agent', 'Agent（PRD）', () => set({ settingsName: 'agent' }), 'page-agent')}
              </>
            )}
          </>
        ) : (
          <>
            <DropdownMenuLabel>待定 · 原来写 Agent 名的地方</DropdownMenuLabel>
            {RUNS_ON.map(([k, label]) => item(s.runsOn === k, label, () => set({ runsOn: k }), `slot-${k}`))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ProtoBar() {
  const { s, set, advance, goToStep, reset } = useStore()
  const cur = currentStep(s)
  const canFastForward = s.projectCreated && s.phase >= 1 && s.phase < FINAL_PHASE && !asking(s)

  const jump = (p: string) => {
    const close = { modal: null, openLine: null, chatOpen: false } as const
    if (p === 'P01') goToStep(1)
    if (p === 'P02f') goToStep(2)
    if (p === 'P02') {
      if (!s.projectCreated) goToStep(5)
      set({ ...close, screen: 'home' })
    }
    if (p === 'P03a') {
      if (!s.projectCreated) goToStep(3)
      else set({ ...close, screen: 'project', view: 'plan' })
    }
    if (p === 'P03b') {
      if (!s.projectCreated || s.phase < 1) goToStep(5)
      else set({ ...close, screen: 'project', view: allDone(s) ? 'lines' : null })
    }
    if (p === 'P04') {
      if (!s.projectCreated || s.phase < 1) goToStep(5)
      set({ ...close, screen: 'project', openLine: questionLine(s) ?? 'market' })
    }
    if (p === 'P05') goToStep(6)
    if (p === 'P06') set({ ...close, screen: 'templates' })
    if (p === 'P06d') set({ ...close, screen: 'template', templateView: 'research' })
    if (p === 'P07') {
      if (!s.projectCreated) goToStep(4)
      set({ screen: 'project', modal: 'projectSettings', projectSettingsTab: 'general' })
    }
    if (p === 'P08') set({ modal: 'appSettings', appSettingsTab: 'model' })
  }

  return (
    // data-proto: the bar stays clickable while a settings window is open (see Shell in Settings.tsx).
    <div data-proto className="pointer-events-auto flex h-[52px] shrink-0 items-center gap-3 bg-proto px-4 text-proto-foreground">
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
        {s.screen !== 'templates' && s.screen !== 'template' && <StateMenu />}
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
              ['P02f', '首页 · 还没有项目'],
              ['P02', '首页 · 收件箱'],
              ['P03a', '项目页 · 计划'],
              ['P03b', '项目页 · 工作线'],
              ['P04', '工作线详情'],
              ['P05', '项目页 · 成品'],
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
