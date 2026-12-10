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
  // ---- P01 first run: give the built-in harness a model (12-10, first release on DSH only). ----
  onboardingTitle: '接一个模型就能开始',
  /** `name` is the harness name under review; empty (the proposal) names nothing and talks about the model. */
  onboardingSub: (name: string) =>
    name ? `项目由${spaced(name)}来跑，它随 OMA Projects 一起装好了。` : 'OMA Projects 用它拆目标、跑工作线、验收成品，之后可以在设置里换。',
  onboardingCta: '开始使用',
  /** Built-on line (positioning one-pager, 12-10). Where it sits on onboarding is under review. */
  builtOn: '基于 DeepSeek Harness',
  accountLabel: 'DeepSeek 账号',
  accountDesc: '在浏览器里登录，用量从账号余额里扣',
  accountCta: '登录',
  keyLabel: 'API key',
  keyDesc: 'DeepSeek、OpenAI、Gemini、Kimi 等，或兼容 OpenAI 接口的服务',
  keyCta: '填 key',
  // Account sign-in, following DSH's own sign-in states (dsh-v0.2.3-alpha.4).
  signingIn: '等你在浏览器里登录…',
  signInCopyLink: '复制登录链接',
  signInCopied: '已复制登录链接，粘贴到浏览器里打开就能继续',
  signInFailed: '登录没有完成，请重试。',
  signInNoResponse: '没有收到登录结果，可能是网络问题，检查网络后重试。',
  signInExpired: '登录已超时，请重新登录。',
  signInRetry: '重新登录',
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
  // ---- P08 app settings: the model page. ----
  settingsNav: (name: 'model' | 'agent') => (name === 'agent' ? 'Agent' : '模型'),
  settingsModel: '模型',
  settingsChangeModel: '换模型',
  builtOnVersion: (v: string) => `基于 DeepSeek Harness ${v}`,
  // ---- P07 project settings: model and parallel limit. ----
  projectRunNav: '模型与并行上限',
  projectModelDesc: '所有项目共用，协调者和工作线都用它',
  projectModelChange: '去应用设置换',
  projectParallelDesc: '越多越快，也越耗模型用量',
  homeTitle: '你想做什么？',
  homePlaceholder: '比如：调研宠物鲜食订阅市场，判断该不该进，交一份报告和 10 页幻灯片',
  homeCompactPlaceholder: '你想做什么？开一个新项目',
  homeCta: '开始',
  /** The inbox introduction: the home page's empty state, the only onboarding picture (PRD P02). */
  introLabel: '收件箱',
  introTitle: '派完活就能走开，有事会叫你',
  introRows: ['目标拆成几条线，在你电脑上同时跑', '要你拿主意时，这里会亮，也发系统通知', '成品验收过了，在这里交给你'],
  inboxWaiting: '等你处理',
  inboxRunning: '在跑',
  inboxEmpty: '没有等你处理的事',
  viewAuto: '跟着进度自动切',
  startLines: (n: number) => `开始 ${n} 条工作线`,
  exportAll: '整包导出',
}

/**
 * English copy for the strings above that changed with the switch to DSH (12-10).
 * The prototype renders Chinese; this table is what the real app's English locale starts from.
 */
export const COPY_EN = {
  permission: 'Work lines read and write files, go online, run commands, and git push on their own, without asking each time.',
  onboardingTitle: 'Add a model to get started',
  onboardingSub: (name: string) =>
    name ? `Projects run on ${name}, which comes installed with OMA Projects.` : 'OMA Projects uses it to plan, run the work lines, and check the results. You can change it later in Settings.',
  onboardingCta: 'Get started',
  builtOn: 'Built on DeepSeek Harness',
  accountLabel: 'DeepSeek account',
  accountDesc: 'Sign in in your browser; usage comes out of your account balance',
  accountCta: 'Sign in',
  keyLabel: 'API key',
  keyDesc: 'DeepSeek, OpenAI, Gemini, Kimi, and more, or any OpenAI-compatible service',
  keyCta: 'Add key',
  signingIn: 'Finish signing in in your browser…',
  signInCopyLink: 'Copy sign-in link',
  signInCopied: 'Sign-in link copied. Open it in your browser to continue.',
  signInFailed: "Sign-in didn't finish. Try again.",
  signInNoResponse: 'No sign-in result came back. Check your network and try again.',
  signInExpired: 'Sign-in timed out. Sign in again.',
  signInRetry: 'Sign in again',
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
  settingsNav: (name: 'model' | 'agent') => (name === 'agent' ? 'Agent' : 'Model'),
  settingsModel: 'Model',
  settingsChangeModel: 'Change model',
  builtOnVersion: (v: string) => `Built on DeepSeek Harness ${v}`,
  projectRunNav: 'Model and parallel limit',
  projectModelDesc: 'Shared by all projects; the coordinator and work lines use it',
  projectModelChange: 'Change in Settings',
  projectParallelDesc: 'More is faster and uses more of your model quota',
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
// Jack settled 1 to 9 on 2026-12-06 and the PRD was updated to match. 10 to 17
// come from the 12-10 decision to ship the first release on DSH only and are still open.
export const DECISIONS: Decision[] = [
  {
    id: 1,
    page: 'P01',
    title: '首次引导：一家一行',
    chose: '（12-10 起由第 10 条取代：首发只用内置的一家，开始的条件改成接一个模型。）三家 Agent 排成一个列表，每家一行只写「可用」或「未登录 · 去登录」。有一家可用就能点「开始使用」，不等全部检测完。路径、版本、连接测试挪到应用设置。',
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
    chose: '标题「接一个模型就能开始」，下面一组两行：DeepSeek 账号（登录）在前，API key（填 key）在后；再下面是权限那句和「开始使用」。有模型才能点「开始使用」。不检测、不展示任何其他 Agent。',
    why: '首发只用 DSH，用户唯一要做的是给它一个模型。去掉命令行 Agent 那组后，这页只剩一个决定，一眼看完。',
    alt: '账号登录做成大按钮、key 收成一行小字链接：账号路径更显眼，但不用 DeepSeek 的人第一眼像是被要求注册 DeepSeek。',
    pending: true,
  },
  {
    id: 11,
    page: '全局',
    title: '底座在界面上怎么称呼',
    chose: '不点名，只说「模型」。引导页副标题写「OMA Projects 用它拆目标、跑工作线、验收成品，之后可以在设置里换。」，应用设置那页叫「模型」，底座只在「基于 DeepSeek Harness」那一行出现。控制条「状态」可以切到「DSH」「内置 DSH」看效果。',
    why: '「内置」是相对本机命令行 Agent 说的，只剩一家就没有对照了；用户能选的只有模型。要直呼它的地方只剩引导页副标题和应用设置那一行，两处都可以改说「模型」。',
    alt: '叫「DSH」或「内置 DSH」：第一屏多一个用户不认识的缩写，要读到页面最底下那行才知道是什么。',
    pending: true,
  },
  {
    id: 12,
    page: 'P01 / P08',
    title: '「基于 DeepSeek Harness」放不放、放哪',
    chose: '引导页放在最底下一行小字，和窗口顶部留白对称；应用设置模型页放在那一组下面，带版本号。',
    why: '交代底座出处，又不和标题、按钮抢注意力。称呼不点名的话，这是界面上唯一提到底座的地方。',
    alt: '放在副标题下面：第一屏多一行要读的字；不放：对外定位要求写「基于 DeepSeek Harness」，界面上就没有出处了。',
    pending: true,
  },
  {
    id: 13,
    page: 'P01 / P08',
    title: '填 key 的表单和报错',
    chose: '点「填 key」在原地展开：提供方、API key、模型；选「其他（兼容 OpenAI 接口）」时多一项地址。提供方先列 DeepSeek，再列几家常用的。点「验证并使用」先发一次请求，通过才算有模型；没通过在 key 下面写一句原因。',
    why: 'DSH 存 key 时只看有没有填，不看对不对，错 key 要到第一个项目跑起来才报错，所以在这里验一次。DSH 能接四十来家提供方，下拉里只列常用的，其余走最后一项。',
    alt: '不验证直接用：表单少一步，但错 key 要到第一个项目里才出错。下拉里列全四十来家：常用的反而难找。',
    pending: true,
  },
  {
    id: 14,
    page: 'P08',
    title: '应用设置：页名和内容',
    chose: '左边一项叫「模型」，页里只有一行：当前模型和接法，右边「换模型」，点了在原地展开和引导页一样的两种接法；下面一行小字写底座版本。没有命令行 Agent 那组、「重新检测」和「默认 Agent」。控制条「状态」可以把页名切成「Agent」。',
    why: '只剩一家，没有要检测、要选的东西。用户来这页只为看和换模型，页名就叫它要找的东西。',
    alt: '照 PRD 叫「Agent」：点进去只有模型，名不副实。首发后命令行 Agent 回来时，再改回「Agent」并加一组。',
    pending: true,
  },
  {
    id: 15,
    page: 'P07',
    title: '项目设置：模型与并行上限',
    chose: '左边一项照 PRD 的建议叫「模型与并行上限」。里面两行：「模型」只显示当前模型，右边「去应用设置换」，点了打开应用设置的模型页；「同时运行」照旧加减。',
    why: '模型是整个应用共用的一个设置，在项目里改，用户会以为只改了这个项目；但打开项目设置的人想知道这个项目用什么跑，所以显示出来，再给一个去处。',
    alt: '每个项目单独选模型：多一个概念，等有人要再加。不放模型这一行：页名里的「模型」就落空了。页名仍叫「运行」：和其他三项一样短，但看不出里面有模型。',
    pending: true,
  },
  {
    id: 16,
    page: 'P02 / P03 / P04 / P05',
    title: '原来写 Agent 名的地方',
    chose: '直接去掉，不换成别的：计划卡片上选哪家 Agent 的下拉、看板卡片和工作线详情里的 Agent 名、首页输入框旁的协调者选择、收件箱里的 Agent 名、成品旁「出自」下面的 Agent 名。「可以换 Agent」这类提示语一起改掉。控制条「状态」可以切到「换成模型名」看效果。',
    why: '每条线都用同一个模型，每张卡上重复同一个名字不给信息。去掉后卡片只剩名字、理由和交付，这些页的其他版式不动。',
    alt: '换成模型名：四张卡写同一个 deepseek-v4-pro，看着像每条线可以选不同的模型，其实不能。',
    pending: true,
  },
  {
    id: 17,
    page: 'P01 / P08',
    title: '账号登录失败和超时',
    chose: '都在「DeepSeek 账号」那一行就地显示，右边按钮换成「重新登录」。没收到结果写「没有收到登录结果，可能是网络问题，检查网络后重试。」；其他失败写「登录没有完成，请重试。」；10 分钟没登完写「登录已超时，请重新登录。」。等待时给「复制登录链接」和「取消」。',
    why: '状态和文案的分法照 DSH 自己的账号登录：只有没收到响应才提网络，其他失败一律请重试；10 分钟是 DSH 的默认超时。就地显示、不另开弹窗，下面的「填 key」一直在，登不上可以直接换。',
    alt: '照 DSH 桌面版另弹一个登录对话框：多一层，而引导页本身就是在做这件事。',
    pending: true,
  },
]
