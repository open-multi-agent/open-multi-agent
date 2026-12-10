// Shared interface copy, in one place so the English table can follow it later.
// Sample data lives in data.ts.

const permission = '工作线会自动读写文件、联网、运行命令和 git push，不逐条问你。'

/** Put a space between a name and the Chinese around it when the name starts or ends with Latin text. */
export function spaced(name: string) {
  const head = /^[A-Za-z0-9]/.test(name) ? ' ' : ''
  const tail = /[A-Za-z0-9]$/.test(name) ? ' ' : ''
  return `${head}${name}${tail}`
}

export const COPY = {
  /** The permission-cost sentence (PRD 3.4). Same words on onboarding and on the home composer. */
  permission,
  // ---- P01 first run: give the built-in agent a model (12-10). ----
  onboardingTitle: '接一个模型就能开始',
  onboardingSub: (agent: string) => `项目由${spaced(agent)}来跑，它随 OMA Projects 一起装好了。`,
  onboardingCta: '开始使用',
  /** Built-on line (positioning one-pager, 12-10). Where it sits on onboarding is under review. */
  builtOn: '基于 DeepSeek Harness',
  accountLabel: 'DeepSeek 账号',
  accountDesc: '在浏览器里登录 DeepSeek 开放平台',
  accountCta: '登录',
  keyLabel: 'API key',
  keyDesc: 'DeepSeek、OpenAI、Anthropic，或兼容 OpenAI 接口的服务',
  keyCta: '填 key',
  signingIn: '等你在浏览器里登录…',
  signingInReopen: '重新打开浏览器',
  cancel: '取消',
  fieldProvider: '提供方',
  fieldKey: 'API key',
  fieldModel: '模型',
  fieldUrl: '地址',
  keyPlaceholder: '粘贴 API key',
  modelPlaceholder: '模型名',
  urlPlaceholder: 'https://example.com/v1',
  keySubmit: '验证并使用',
  keyChecking: '验证中',
  keyError: '这个 key 没通过：对方返回 401（未授权），检查是否复制完整。',
  haveAccount: (who: string) => `DeepSeek 账号 · ${who}`,
  haveKey: (provider: string, who: string) => `${provider} · API key 尾号 ${who}`,
  modelLine: (model: string) => `模型 ${model}`,
  changeModel: '换一个',
  cliHeading: '本机的命令行 Agent',
  cliNote: '可选，没有也能开始',
  cliOk: '可用',
  cliSignedOut: '未登录',
  cliMissing: '未安装',
  cliChecking: '检测中',
  cliSignIn: '去登录',
  cliInstall: '去安装',
  recheck: '重新检测',
  // ---- P08 app settings: Agent page. ----
  settingsBuiltIn: '内置',
  settingsCli: '本机命令行 Agent',
  settingsChangeModel: '换模型',
  settingsDefault: '默认 Agent',
  settingsNotFound: (cmd: string) => `没找到 ${cmd} 命令`,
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

/**
 * English copy for the strings above that changed with the built-in agent (12-10).
 * The prototype renders Chinese; this table is what the real app's English locale starts from.
 */
export const COPY_EN = {
  permission: 'Work lines read and write files, go online, run commands, and git push on their own, without asking each time.',
  onboardingTitle: 'Add a model to get started',
  onboardingSub: (agent: string) => `Projects run on ${agent}, which comes installed with OMA Projects.`,
  onboardingCta: 'Get started',
  builtOn: 'Built on DeepSeek Harness',
  accountLabel: 'DeepSeek account',
  accountDesc: 'Sign in to the DeepSeek Platform in your browser',
  accountCta: 'Sign in',
  keyLabel: 'API key',
  keyDesc: 'DeepSeek, OpenAI, Anthropic, or any OpenAI-compatible service',
  keyCta: 'Add key',
  signingIn: 'Finish signing in in your browser…',
  signingInReopen: 'Open browser again',
  cancel: 'Cancel',
  fieldProvider: 'Provider',
  fieldKey: 'API key',
  fieldModel: 'Model',
  fieldUrl: 'Base URL',
  keyPlaceholder: 'Paste your API key',
  modelPlaceholder: 'Model name',
  urlPlaceholder: 'https://example.com/v1',
  keySubmit: 'Check and use',
  keyChecking: 'Checking',
  keyError: "This key didn't work: the provider returned 401 (unauthorized). Check that you copied all of it.",
  haveAccount: (who: string) => `DeepSeek account · ${who}`,
  haveKey: (provider: string, who: string) => `${provider} · API key ending ${who}`,
  modelLine: (model: string) => `Model ${model}`,
  changeModel: 'Change',
  cliHeading: 'Command-line agents on this computer',
  cliNote: 'Optional',
  cliOk: 'Ready',
  cliSignedOut: 'Not signed in',
  cliMissing: 'Not installed',
  cliChecking: 'Checking',
  cliSignIn: 'Sign in',
  cliInstall: 'Install',
  recheck: 'Check again',
  settingsBuiltIn: 'Built in',
  settingsCli: 'Command-line agents',
  settingsChangeModel: 'Change model',
  settingsDefault: 'Default agent',
  settingsNotFound: (cmd: string) => `No ${cmd} command found`,
}

export interface Decision {
  id: number
  page: string
  title: string
  chose: string
  why: string
  alt: string
  /** Still open: shown as 待定 instead of 已定. */
  pending?: boolean
}

// Review markers (prototype only, off by default). Each is pinned where it applies.
// Jack settled 1 to 9 on 2026-12-06 and the PRD was updated to match. 10 to 14
// come from the 12-10 switch to the built-in agent and are still open.
export const DECISIONS: Decision[] = [
  {
    id: 1,
    page: 'P01',
    title: '首次引导：一家一行',
    chose: '（12-10 起由第 10 条取代：开始的条件改成给内置 Agent 一个模型。）三家 Agent 排成一个列表，每家一行只写「可用」或「未登录 · 去登录」。有一家可用就能点「开始使用」，不等全部检测完。路径、版本、连接测试挪到应用设置。',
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
  {
    id: 10,
    page: 'P01',
    title: '首次引导只做一件事：接一个模型',
    chose: '标题「接一个模型就能开始」。下面一组两行：DeepSeek 账号（登录）在前，API key（填 key）在后。再下面是本机的 Claude Code、Codex，每家一行写检测结果，标「可选，没有也能开始」。有模型才能点「开始使用」。',
    why: '内置 Agent 随安装包带，用户唯一要做的是给它一个模型；命令行 Agent 只是多一个选择，不该挡在开始前面。两种接法用和原来检测列表一样的「一行一项」，版式不跳。',
    alt: '账号登录做成大按钮、key 收成一行小字链接：账号路径更显眼，但不用 DeepSeek 的人第一眼像是被要求注册 DeepSeek。',
    pending: true,
  },
  {
    id: 11,
    page: '全局',
    title: '内置 Agent 怎么称呼',
    chose: '「内置 DSH」（英文 Built-in DSH）。原型控制条「状态」里可以切到另外两种看效果。',
    why: 'DSH 是 DeepSeek Harness 品牌规范推荐的简称；「内置」说明不用装。',
    alt: '「DSH（内置）」：名字在前，「内置」像备注；「内置 Agent」：不带品牌，但和「基于 DeepSeek Harness」那行对不上，用户不知道它是什么。',
    pending: true,
  },
  {
    id: 12,
    page: 'P01',
    title: '「基于 DeepSeek Harness」放不放、放哪',
    chose: '放在引导页最底下一行小字，和窗口顶部留白对称。',
    why: '解释「内置 DSH」是什么，又不和标题、按钮抢注意力。',
    alt: '放在副标题下面：第一屏多一行要读的字；不放：引导页上的「DSH」没有出处。',
    pending: true,
  },
  {
    id: 13,
    page: 'P01 / P08',
    title: '填 key 的表单',
    chose: '点「填 key」在原地展开：提供方、API key、模型；选「其他（兼容 OpenAI 接口）」时多一项地址。点「验证并使用」先发一次请求，通过才算有模型；没通过在 key 下面写一句原因。',
    why: 'DSH 自己只检查 key 有没有填，不检查对不对；填错要到第一个项目跑起来才报错，所以在这里验一次。',
    alt: '不验证直接用：表单少一步，但错 key 会在第一个项目里才出错。',
    pending: true,
  },
  {
    id: 14,
    page: 'P08',
    title: '应用设置的 Agent 页',
    chose: '分两组：「内置」一行（版本、模型、接法，右边「换模型」）；「本机命令行 Agent」两行，照旧显示版本、路径和检测结果。没有「测试连接」和「未验证」。',
    why: '内置的总是可用，要管的只有模型；命令行 Agent 是检测出来的，和内置的放一组会让人以为它也可能「未安装」。',
    alt: '三家放一组（上一版）：内置的那行会多出一个不该出现的状态位。',
    pending: true,
  },
]
