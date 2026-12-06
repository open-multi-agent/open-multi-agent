// Shared interface copy, in one place so the English table can follow it later.
// Sample data lives in data.ts.

const permission = '工作线会自动读写文件、联网、运行命令和 git push，不逐条问你。'

export const COPY = {
  /** The permission-cost sentence (PRD 3.4). Same words on onboarding and on the home composer. */
  permission,
  onboardingTitle: '连接本机 Agent',
  onboardingSub: 'OMA Projects 用你电脑上已登录的命令行 Agent 干活。',
  onboardingCta: '开始使用',
  homeTitle: '你想做什么？',
  homePlaceholder: '比如：调研宠物鲜食订阅市场，判断该不该进，交一份报告和 10 页幻灯片',
  homeCta: '开始',
  startLines: (n: number) => `开始 ${n} 条工作线`,
  exportAll: '整包导出',
}

export interface Decision {
  id: number
  page: string
  title: string
  chose: string
  why: string
  alt: string
}

// Review markers (prototype only, off by default). Each is pinned where it applies.
// Jack settled all nine on 2026-12-06 and the PRD was updated to match.
export const DECISIONS: Decision[] = [
  {
    id: 1,
    page: 'P01',
    title: '首次引导：一家一行',
    chose: '三家 Agent 排成一个列表，每家一行只写「可用」或「未登录 · 去登录」。有一家可用就能点「开始使用」，不等全部检测完。路径、版本、连接测试挪到应用设置。',
    why: '第一次打开时用户只关心能不能开始；只给缺的那家下一步，可用的不打扰。',
    alt: '每家一张卡片列出四项检查（上一版）：像体检报告，两家可用也像没配好。',
  },
  {
    id: 2,
    page: 'P01 / P02',
    title: '权限代价那句',
    chose: '两处同一句：「工作线会自动读写文件、联网、运行命令和 git push，不逐条问你。」引导页放在「开始使用」正上方，首页放在输入框正下方。纯文字，不加图标、底框和「为什么」。',
    why: 'PRD 3.4 要求两处都写；同一句话两处一致，用户只需要读懂一次。worktree 等实现细节不进这句。',
    alt: '首页用更短的半句，或加「为什么」展开（上一版）：多一个入口，展开内容是内部决定。',
  },
  {
    id: 3,
    page: 'P02',
    title: '首页只留输入框',
    chose: '标题、输入框、权限句、一排模板芯片，到此为止。删掉「最近项目」（侧栏已有）、副标题和模板大卡片；「最近用过」的资料收进「+」菜单。点模板芯片会在输入框里放模板标记并填一句示例目标。',
    why: '首页只做一件事：开一个新项目。侧栏已经列了项目，模板库有完整卡片。',
    alt: '首页保留模板卡片和最近项目（上一版）：和侧栏、模板库重复。',
  },
  {
    id: 4,
    page: 'P03 / P04',
    title: '提问只在对话里答',
    chose: '没回答的提问卡停在对话输入框正上方，不会被新消息挤走。右栏那条线只写「等你回答 · 去回答」，工作线详情也只给「去回答」。答完卡片消失，对话里留一行「你回答了：…」。',
    why: 'Jack 定了一屏不出现重复功能；上一版同一个问题同屏出现 2 到 3 张能答的卡，还有 toast。',
    alt: '三处都能答（上一版）：同屏重复，用户不确定在哪答才算数。',
  },
  {
    id: 5,
    page: 'P03',
    title: '右栏标签跟着阶段切',
    chose: '开跑前右栏停在「成品」，列出会交的 5 项；开跑后切到「工作线」；全部完成再切回「成品」。用户手动点过标签就不再自动切。',
    why: '开跑前工作线是空的，「会交什么」才是用户点开始前想确认的；做完时成品是主角。',
    alt: '一直停在「工作线」（上一版）：开跑前是空状态，做完还要自己去找成品。',
  },
  {
    id: 6,
    page: 'P03',
    title: '中栏只放事件',
    chose: '点「开始」后建议卡收成一行「已开始 4 条工作线」；每条线做完只追加一行结论；实时进度只在右栏。协调者消息不再挂「跑在 Claude Code」，Agent 名只在建议卡和右栏出现。',
    why: '上一版中栏和右栏各列一遍四条线的状态，一屏里 Agent 名出现 11 次。',
    alt: '中栏保留每条线的结果大卡片（上一版）：和右栏、成品清单三处重复。',
  },
  {
    id: 7,
    page: 'P04',
    title: '工作线说明默认折叠',
    chose: '工作线详情顶部的「协调者的说明」默认显示两行，点「展开」看全文。',
    why: '打开详情多半是看进度；说明能看到，但不占半屏。',
    alt: '默认展开全文（上一版）：长说明把步骤挤到首屏以外。',
  },
  {
    id: 8,
    page: 'P05',
    title: '成品清单是主角',
    chose: '成品标签顶部一句状态和唯一的主按钮「整包导出」；活动汇总压成一行灰字；点清单里任何一项直接全宽预览。整包导出直接弹存储面板，没交齐时写明哪项不含。',
    why: '整包导出和验收结果是我们和 Claude Projects 的不同；导出前的确认弹窗和 4 格统计都是多余的一步。',
    alt: '上一版：4 格统计、460 宽的窄预览、导出前先过一个列清单的确认弹窗。',
  },
  {
    id: 9,
    page: 'P06',
    title: '模板标题用中文',
    chose: '模板库和详情的标题用中文分类名（调研咨询）；模板自己的英文说明照 12-06 的决定保留，放在详情标题下一行。',
    why: '中文界面里英文大标题很突兀；模板说明仍然只写一份英文。',
    alt: '标题也用英文名 Market entry research（上一版）。',
  },
]
