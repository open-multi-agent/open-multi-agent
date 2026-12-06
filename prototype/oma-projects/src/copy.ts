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
  homeCompactPlaceholder: '你想做什么？开一个新项目',
  homeCta: '开始',
  /** The inbox introduction: the home page's empty state, the only onboarding picture (PRD P02). */
  introLabel: '收件箱',
  introTitle: '派完活就能走开，有事会叫你',
  introRows: ['目标拆成几条线，你电脑上的 Agent 同时做', '要你拿主意时，这里会亮，也发系统通知', '成品验收过了，在这里交给你'],
  inboxWaiting: '等你处理',
  inboxRunning: '在跑',
  inboxEmpty: '没有等你处理的事',
  viewAuto: '跟着进度自动切',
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
// Jack settled all of them on 2026-12-06 and the PRD was updated to match.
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
    title: '首页是收件箱',
    chose: '有项目时，输入框收窄放在顶上，下面是所有项目里等你处理的事和在跑的项目，选中一条在右边直接处理。没有项目时，输入框下面是一张收件箱介绍图，这是唯一的新用户引导，有了第一个项目就换成真的收件箱。',
    why: '派完活可以走开，有事回来在一处处理完；Jack 认为这是和 Claude Projects 不一样的地方。介绍图是空状态，不是弹窗，不用「知道了」。',
    alt: '首页只留输入框（上一版）：版式和 Claude 一样常规；或者在各处加一次性提示气泡：提示是在给没设计清楚的界面打补丁。',
  },
  {
    id: 4,
    page: 'P02 / P03',
    title: '提问在收件箱和看板上答',
    chose: '首页收件箱选中这条，右边给选项；项目页看板「等你处理」那列的卡片上也给选项。两处不在同一屏，答了一处另一处就消失。完整对话里只留一行「你回答了：…」。',
    why: '一屏不出现重复的功能；提问出现在用户正在看的地方。',
    alt: '只在项目对话里答（上一版）：对话收到底部后，那张卡没有地方放。',
  },
  {
    id: 5,
    page: 'P03',
    title: '主区跟着阶段切',
    chose: '项目页没有右栏。开跑前主区是「计划」；点开始切到「工作线」；全部完成切到「成品」。顶部三个按钮随时手动切，手动点过就不再自动切，「跟着进度自动切」那行字也随之去掉。',
    why: '每个阶段用户要看的东西不一样，给它整个主区；原来右栏的「跟着阶段切」是同一条规则。',
    alt: '三栏：中间对话、右栏标签自动切（上一版）：开跑前右栏是空的，成品挤在 360 宽里。',
  },
  {
    id: 6,
    page: 'P03',
    title: '对话收成底部一条',
    chose: '底部只放协调者最新一句和输入框；「看完整对话」在右侧展开全文，全文只放事件：开了几条、谁做完了、你回答了什么、最后的汇总。',
    why: '实时进度在看板上，成品在成品视图里，对话不用再占中栏。',
    alt: '对话占中栏（上一版）：主区一大半给了一条事件流。',
  },
  {
    id: 7,
    page: 'P04',
    title: '卡片就地展开，详情在右侧',
    chose: '点进行中的卡就地展开：最近几步、插话、停止，同一时间只展开一张。「看完整记录和派给它的说明」在右侧打开详情，详情顶部的说明默认两行。打开详情时卡片收起。',
    why: '多数时候只想瞄一眼在干什么；要看全文再打开详情。一屏只有一个插话框。',
    alt: '每次都打开右栏的详情（上一版）：看一眼也要换一个面板。',
  },
  {
    id: 8,
    page: 'P05',
    title: '成品视图',
    chose: '顶部一句状态和唯一的主按钮「整包导出」；下面每样成品一个标签，点了直接在主区预览，旁边一栏写验收结果和出自哪条线。整包导出直接弹存储面板，没交齐时写明哪项不含。',
    why: '整包导出和验收结果是我们和 Claude Projects 的不同；成品本身就是主区，不用另开全宽预览。',
    alt: '右栏清单加全宽预览（上一版）：多一层跳转。',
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
