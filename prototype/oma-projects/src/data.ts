// Sample data for the prototype. Everything here is fake: brands, numbers, file
// contents. The example project uses the "调研咨询" (research) template.

export type AgentId = 'claude' | 'codex' | 'dsh'

export interface AgentInfo {
  id: AgentId
  name: string
  version: string
  dot: string
  /** Where the command was found. The built-in agent ships inside the app and has none. */
  path: string
}

/**
 * Claude Code and Codex are optional CLI agents found on the user's machine.
 * DSH ships inside the app (a pinned version), runs the coordinator, and is
 * always available once it has a model. Its display name is still under review
 * (see DSH_NAMES); the store keeps AGENTS.dsh.name in step with the chosen option.
 */
export const AGENTS: Record<AgentId, AgentInfo> = {
  claude: { id: 'claude', name: 'Claude Code', version: 'v2.4.0', dot: 'bg-stone-500', path: '~/.local/bin/claude' },
  codex: { id: 'codex', name: 'Codex', version: 'v0.98.1', dot: 'bg-sky-500', path: '/opt/homebrew/bin/codex' },
  dsh: { id: 'dsh', name: '内置 DSH', version: '0.2.3-alpha.4', dot: 'bg-indigo-500', path: '' },
}
/** Default-agent order (PRD 3.1): the first available one is the default. The built-in one is last and always available. */
export const AGENT_ORDER: AgentId[] = ['claude', 'codex', 'dsh']
/** The CLI agents the app looks for on the user's machine. */
export type CliAgentId = 'claude' | 'codex'
export const CLI_AGENTS: CliAgentId[] = ['claude', 'codex']
/** What a scan found for one CLI agent (PRD 3.1). */
export type CliState = 'ok' | 'signedOut' | 'missing'

/** Names for the built-in agent, still under review. 'a' is the proposal. */
export type DshName = 'a' | 'b' | 'c'
export const DSH_NAMES: Record<DshName, { zh: string; en: string }> = {
  a: { zh: '内置 DSH', en: 'Built-in DSH' },
  b: { zh: 'DSH（内置）', en: 'DSH (built-in)' },
  c: { zh: '内置 Agent', en: 'Built-in agent' },
}

// ---------- Models for the built-in agent (P01, P08) ----------
// DSH takes a model in two ways: sign in with a DeepSeek account in the browser,
// or an API key for any provider it can route to. Model names are sample data.

/** The signed-in DeepSeek account, masked the way the platform masks it. */
export const DEEPSEEK_ACCOUNT = { masked: '138****6021', models: ['deepseek-v4-pro', 'deepseek-flash'] }

export type ProviderId = 'deepseek' | 'openai' | 'anthropic' | 'openrouter' | 'custom'
export interface Provider {
  id: ProviderId
  name: string
  /** Model choices; empty means the user types the model name. */
  models: string[]
  /** A self-hosted or gateway service: the user also gives its address. */
  needsUrl?: boolean
}
export const PROVIDERS: Provider[] = [
  { id: 'deepseek', name: 'DeepSeek', models: ['deepseek-v4-pro', 'deepseek-flash'] },
  { id: 'openai', name: 'OpenAI', models: ['gpt-5.5', 'gpt-5.5-mini'] },
  { id: 'anthropic', name: 'Anthropic', models: ['claude-sonnet-4-6', 'claude-haiku-4-5'] },
  { id: 'openrouter', name: 'OpenRouter', models: ['deepseek/deepseek-v4-pro', 'openai/gpt-5.5'] },
  { id: 'custom', name: '其他（兼容 OpenAI 接口）', models: [], needsUrl: true },
]
export const PROVIDER_BY_ID = Object.fromEntries(PROVIDERS.map((p) => [p.id, p])) as Record<ProviderId, Provider>

/** The model the built-in agent uses. */
export interface ModelSetting {
  via: 'account' | 'key'
  provider: ProviderId
  model: string
  /** Account sign-in: the masked account. API key: the last four characters. */
  who: string
}

// ---------- Templates (P06). Template descriptions are written in English (Jack, 12-06). ----------

export type TemplateId = 'software' | 'marketing' | 'research' | 'finance'

export interface TemplateLine {
  name: string
  deps: number[]
  agent: string
}
export interface Template {
  id: TemplateId
  category: string
  name: string
  description: string
  agentNeed: string
  inputs: string[]
  lines: TemplateLine[]
  deliverables: { title: string; file: string; format: string; from: number; required: boolean }[]
  acceptance: { line: string; rule: string; kind: '脚本检查' | '评审清单' | '人工看' }[]
  skills: string[]
}

export const TEMPLATES: Template[] = [
  {
    id: 'research',
    category: '调研咨询',
    name: 'Market entry research',
    description:
      'Size the market, profile competitors and distill customer interviews in parallel, then write a decision-ready report and a 10-slide deck.',
    agentNeed: '任意一家，不要求能写代码',
    inputs: ['要调研的市场或问题', '报告给谁看、要回答什么决定', '手上已有的资料：访谈纪要、竞品名单（可选）'],
    lines: [
      { name: '市场规模与趋势', deps: [], agent: '任意' },
      { name: '竞品逐家画像', deps: [], agent: '任意' },
      { name: '访谈纪要提炼', deps: [], agent: '任意' },
      { name: '报告与汇报幻灯片', deps: [1, 2, 3], agent: '任意' },
    ],
    deliverables: [
      { title: '调研报告', file: 'report.md', format: 'Markdown', from: 4, required: true },
      { title: '汇报幻灯片', file: 'slides.pdf', format: '幻灯片', from: 4, required: true },
      { title: '竞品对比表', file: 'competitors.xlsx', format: '表格', from: 2, required: true },
      { title: '市场规模测算', file: 'market-size.md', format: 'Markdown', from: 1, required: true },
      { title: '访谈要点', file: 'interviews.md', format: 'Markdown', from: 3, required: false },
    ],
    acceptance: [
      { line: '市场规模与趋势', rule: '每个数字都有出处，口径写明', kind: '评审清单' },
      { line: '竞品逐家画像', rule: '对比表每家每列都填了，没有空格', kind: '脚本检查' },
      { line: '访谈纪要提炼', rule: '每条结论能对回某一份纪要', kind: '评审清单' },
      { line: '报告与汇报幻灯片', rule: '先结论后依据；幻灯片 8 到 12 页；报告和幻灯片数字一致', kind: '评审清单' },
      { line: '整个项目', rule: '交付物清单齐全', kind: '脚本检查' },
    ],
    skills: ['market-sizing', 'competitor-profile', 'interview-synthesis', 'slide-deck'],
  },
  {
    id: 'software',
    category: '软件研发',
    name: 'Feature delivery',
    description:
      'Turn an issue into a reviewed change: plan it, build backend and frontend in parallel, test, and update the docs. Each workline works in its own git worktree.',
    agentNeed: '要能写代码的 Agent',
    inputs: ['本机代码仓库', '要做的需求或 issue 链接', '验收方式：要跑哪些测试'],
    lines: [
      { name: '读代码，写方案', deps: [], agent: '能写代码' },
      { name: '后端实现', deps: [1], agent: '能写代码' },
      { name: '前端实现', deps: [1], agent: '能写代码' },
      { name: '测试与修复', deps: [2, 3], agent: '能写代码' },
      { name: '更新文档', deps: [2, 3], agent: '任意' },
    ],
    deliverables: [
      { title: '方案', file: 'design.md', format: 'Markdown', from: 1, required: true },
      { title: '代码改动', file: '3 个分支的 diff', format: '代码改动', from: 2, required: true },
      { title: '测试报告', file: 'test-report.md', format: 'Markdown', from: 4, required: true },
      { title: '文档改动', file: 'docs diff', format: '代码改动', from: 5, required: false },
    ],
    acceptance: [
      { line: '测试与修复', rule: '项目自带的测试全部通过', kind: '脚本检查' },
      { line: '整个项目', rule: '改动只在任务需要的文件里', kind: '评审清单' },
    ],
    skills: ['code-review', 'test-runner'],
  },
  {
    id: 'marketing',
    category: '营销内容',
    name: 'Launch content kit',
    description:
      'One product brief in; a long-form article, ten social posts, landing-page copy and image prompts out, all in one voice.',
    agentNeed: '任意一家，不要求能写代码',
    inputs: ['产品简介或发布说明', '目标人群和渠道', '品牌语气参考（可选）'],
    lines: [
      { name: '卖点与语气提炼', deps: [], agent: '任意' },
      { name: '长文', deps: [1], agent: '任意' },
      { name: '社媒短帖 ×10', deps: [1], agent: '任意' },
      { name: '落地页文案', deps: [1], agent: '任意' },
      { name: '配图提示词', deps: [2, 3], agent: '任意' },
    ],
    deliverables: [
      { title: '长文', file: 'article.md', format: 'Markdown', from: 2, required: true },
      { title: '社媒短帖', file: 'posts.csv', format: '表格', from: 3, required: true },
      { title: '落地页文案', file: 'landing.html', format: '网页', from: 4, required: true },
      { title: '配图提示词', file: 'image-prompts.md', format: 'Markdown', from: 5, required: false },
    ],
    acceptance: [{ line: '整个项目', rule: '各渠道的说法和卖点一致', kind: '评审清单' }],
    skills: ['brand-voice', 'social-post'],
  },
  {
    id: 'finance',
    category: '金融投研',
    name: 'Company deep-dive',
    description:
      'Break down filings, compare peers, build a valuation model and a risk list, then write a research note whose numbers reconcile with the model.',
    agentNeed: '任意一家；常用数据源要你自己的账号',
    inputs: ['公司名或代码', '要回答的投资问题', '财报和研报文件（可选）'],
    lines: [
      { name: '财报拆解', deps: [], agent: '任意' },
      { name: '同行对比', deps: [], agent: '任意' },
      { name: '估值模型', deps: [1, 2], agent: '任意' },
      { name: '风险清单', deps: [1], agent: '任意' },
      { name: '研报', deps: [3, 4], agent: '任意' },
    ],
    deliverables: [
      { title: '研报', file: 'note.md', format: 'Markdown', from: 5, required: true },
      { title: '估值表', file: 'valuation.xlsx', format: '表格', from: 3, required: true },
      { title: '汇报 PDF', file: 'brief.pdf', format: 'PDF', from: 5, required: false },
    ],
    acceptance: [{ line: '研报', rule: '研报里的数字和估值表逐个核对一致', kind: '脚本检查' }],
    skills: ['filing-reader', 'dcf-model'],
  },
]

// ---------- The example project (P03-P05) ----------

export const EXAMPLE_GOAL =
  '调研国内宠物鲜食订阅市场，判断我们该不该进、怎么进。给老板看，交一份报告和 10 页以内的汇报幻灯片。'

/** The example goal a template drops into the home composer (home chips and "用这个模板"). */
export const TEMPLATE_GOALS: Record<TemplateId, string> = {
  research: EXAMPLE_GOAL,
  software: '给 pay-service 加上部分退款：先出方案再改代码，跑通现有测试，附一份测试报告。',
  marketing: '为下个月上市的冻干猫粮写一套发布内容：一篇长文、10 条社媒短帖和落地页文案。',
  finance: '深度研究一家半导体设备公司，判断现在的估值贵不贵，交一份研报和估值表。',
}

export const PROJECT = {
  name: '宠物鲜食订阅调研',
  folder: '~/OMA Projects/宠物鲜食订阅调研/',
  instructions: '报告写给不熟悉这个行业的老板看：先结论后依据，数字都写出处，金额统一用亿元。',
}

export const RECENT_SOURCES = [
  { id: 'interviews', label: '宠物鲜食访谈', path: '~/Documents/宠物鲜食访谈/', kind: 'folder' as const, detail: '12 个文件' },
  { id: 'brands', label: '品牌名单.xlsx', path: '~/Desktop/品牌名单.xlsx', kind: 'file' as const, detail: '18 KB' },
  { id: 'repo', label: 'pay-service', path: '~/code/pay-service', kind: 'repo' as const, detail: 'git 仓库' },
]

export type LineId = 'market' | 'competitors' | 'interviews' | 'report'
export type StepKind = 'read' | 'search' | 'write' | 'run' | 'think'

export interface Line {
  id: LineId
  no: number
  name: string
  reason: string
  agent: AgentId
  deps: LineId[]
  brief: string
  steps: { kind: StepKind; text: string }[]
  outputs: DeliverableId[]
  acceptance: string
  conclusion: string
}

export const LINES: Line[] = [
  {
    id: 'market',
    no: 1,
    name: '市场规模与趋势',
    reason: '先算清市场多大、涨多快',
    agent: 'claude',
    deps: [],
    brief:
      '测算国内宠物鲜食的市场规模和近三年增速，单独算出订阅制的占比。只用公开来源：行业报告、上市公司财报、电商平台公开数据。每个数字写出处和口径（零售额还是出厂额、含不含冻干）。口径对不上的，列出来说明取了哪个、为什么。产出写进 outputs/market/market-size.md，金额统一用亿元。',
    steps: [
      { kind: 'read', text: '读项目指令和资料清单' },
      { kind: 'search', text: '搜索公开的行业报告 ×5' },
      { kind: 'read', text: '读两家上市公司年报的宠物食品分部' },
      { kind: 'think', text: '对齐口径：零售额、含冻干' },
      { kind: 'think', text: '核对 3 个口径不一致的数字' },
      { kind: 'run', text: '运行增速测算脚本' },
      { kind: 'write', text: '写入 market-size.md' },
      { kind: 'think', text: '自查每个数字都有出处' },
    ],
    outputs: ['market'],
    acceptance: '每个数字都有出处，口径写明',
    conclusion: '鲜食在宠物主粮里占比还小，但三年翻了一倍多；订阅制约占鲜食的三成。',
  },
  {
    id: 'competitors',
    no: 2,
    name: '竞品逐家画像',
    reason: '名单 6 家，逐家看定价、渠道、复购',
    agent: 'codex',
    deps: [],
    brief:
      '按「品牌名单.xlsx」逐家整理：定位、主打产品、订阅价格（按 10 公斤犬每月折算）、主要渠道、复购信号（评论里的「回购」「续订」等）。只用公开信息，不登录任何账号。结果写成 outputs/competitors/competitors.xlsx，一家一行；每家再写一页 profile/<品牌>.md。名单之外发现了明显的头部玩家，先问再加。',
    steps: [
      { kind: 'read', text: '读品牌名单.xlsx' },
      { kind: 'search', text: '搜索 6 家的官网和电商店铺' },
      { kind: 'think', text: '发现：谷谷宠粮主打干粮，鲜食是副线' },
      { kind: 'write', text: '整理鲜粮记 的定价和渠道' },
      { kind: 'write', text: '整理毛球食堂、小爪厨房' },
      { kind: 'write', text: '整理拾味宠食、喵汪鲜' },
      { kind: 'run', text: '折算每月订阅价（10 公斤犬）' },
      { kind: 'write', text: '写入 competitors.xlsx' },
      { kind: 'run', text: '运行空格检查脚本' },
    ],
    outputs: ['competitors'],
    acceptance: '对比表没有空格',
    conclusion: '5 家里 3 家把订阅价压在每月 600 元上下，拉开差距的是配送范围和试吃转化。',
  },
  {
    id: 'interviews',
    no: 3,
    name: '访谈纪要提炼',
    reason: '从 12 份访谈里找出用户在乎什么',
    agent: 'dsh',
    deps: [],
    brief:
      '读「宠物鲜食访谈」文件夹里的 12 份纪要，提炼养宠人选鲜食、续订和退订的原因。每条结论标出来自哪几份纪要，引用原话不超过一句。按「选的时候 / 用了以后 / 退订时」三段写进 outputs/interviews/interviews.md。纪要里出现的人名一律换成「受访者 A、B…」。',
    steps: [
      { kind: 'read', text: '读访谈 01–06.md' },
      { kind: 'read', text: '读访谈 07–12.md' },
      { kind: 'think', text: '归类选择、续订、退订的原因' },
      { kind: 'think', text: '合并重复的说法' },
      { kind: 'write', text: '写入 interviews.md' },
      { kind: 'write', text: '补 2 条结论的纪要出处' },
      { kind: 'think', text: '自查人名都已替换' },
    ],
    outputs: ['interviews'],
    acceptance: '第一次没过（2 条结论缺纪要出处），带着原因重做一次后通过',
    conclusion: '决定续订的不是价格，是「狗吃得下、便便正常」；退订多因为冷链到货晚。',
  },
  {
    id: 'report',
    no: 4,
    name: '报告与汇报幻灯片',
    reason: '汇总成报告和 10 页幻灯片',
    agent: 'claude',
    deps: ['market', 'competitors', 'interviews'],
    brief:
      '读前三条工作线的成品，写一份给老板看的调研报告（report.md）和一份不超过 10 页的汇报幻灯片（slides.pdf）。先给结论：进不进、怎么进、要多少钱试；再给依据。报告和幻灯片里的数字要一致，都能对回前三条的成品。',
    steps: [
      { kind: 'read', text: '读前三条工作线的成品' },
      { kind: 'think', text: '定结论和三条依据' },
      { kind: 'write', text: '写第 1–2 章 市场和竞争格局' },
      { kind: 'write', text: '写第 3–4 章 用户和建议' },
      { kind: 'run', text: '生成 slides.pdf（10 页）' },
      { kind: 'run', text: '核对报告和幻灯片的数字' },
    ],
    outputs: ['report', 'slides'],
    acceptance: '先结论后依据，幻灯片 10 页，数字一致',
    conclusion: '建议进，先在两个城市做小范围订阅试点，主打试吃转化和到货时效。',
  },
]

export const LINE_BY_ID = Object.fromEntries(LINES.map((l) => [l.id, l])) as Record<LineId, Line>

// The questions an agent can ask (PRD 3.4: "等你处理" now holds agent questions, not permission prompts).
export const QUESTIONS: Record<'competitors' | 'interviews', { text: string; why: string; options: string[] }> = {
  competitors: {
    text: '名单里的「谷谷宠粮」主打干粮，鲜食只是副线，月销不到其他几家的十分之一。要把它算进竞品对比吗？',
    why: '名单是你给的，删哪家要你定。它整理到第三家时发现这家和其他几家不是一类，算进去会拉低平均订阅价。',
    options: ['不算，只比另外 5 家', '算进去，单独标注'],
  },
  interviews: {
    text: '有 2 份纪要是录音转写，没写受访者养的是猫还是狗。要用这 2 份吗？',
    why: '派给它的说明要求每条结论能对回纪要；这 2 份缺宠物种类，用了会影响按猫狗分开的结论。',
    options: ['用，标注「宠物不明」', '不用这 2 份'],
  },
}

// ---------- Simulation schedule ----------
// Phase 0: suggestion card shown. 1: started. 2: one line waits on you. 3: answered.
// 4..7: lines finish one by one; 7: all done.

export type LineStatus = 'proposed' | 'queued' | 'running' | 'checking' | 'waiting' | 'done' | 'stopped' | 'closed' | 'paused'

export interface Snapshot {
  status: LineStatus
  step: number
  elapsed: string
  doing?: string
  retry?: boolean
}

export const SCHEDULE: Record<LineId, Snapshot[]> = {
  market: [
    { status: 'proposed', step: 0, elapsed: '' },
    { status: 'running', step: 2, elapsed: '1 分钟' },
    { status: 'running', step: 5, elapsed: '5 分钟' },
    { status: 'checking', step: 8, elapsed: '9 分钟', doing: '验收中' },
    { status: 'done', step: 8, elapsed: '12 分钟' },
    { status: 'done', step: 8, elapsed: '12 分钟' },
    { status: 'done', step: 8, elapsed: '12 分钟' },
    { status: 'done', step: 8, elapsed: '12 分钟' },
  ],
  competitors: [
    { status: 'proposed', step: 0, elapsed: '' },
    { status: 'running', step: 1, elapsed: '1 分钟' },
    { status: 'waiting', step: 3, elapsed: '5 分钟' },
    { status: 'running', step: 4, elapsed: '9 分钟' },
    { status: 'running', step: 6, elapsed: '13 分钟' },
    { status: 'running', step: 8, elapsed: '17 分钟' },
    { status: 'done', step: 9, elapsed: '21 分钟' },
    { status: 'done', step: 9, elapsed: '21 分钟' },
  ],
  interviews: [
    { status: 'proposed', step: 0, elapsed: '' },
    { status: 'running', step: 1, elapsed: '1 分钟' },
    { status: 'running', step: 3, elapsed: '5 分钟' },
    { status: 'checking', step: 5, elapsed: '9 分钟', doing: '验收中' },
    { status: 'running', step: 6, elapsed: '13 分钟', doing: '验收没过，重做：补 2 条结论的纪要出处', retry: true },
    { status: 'done', step: 7, elapsed: '17 分钟' },
    { status: 'done', step: 7, elapsed: '17 分钟' },
    { status: 'done', step: 7, elapsed: '17 分钟' },
  ],
  report: [
    { status: 'proposed', step: 0, elapsed: '' },
    { status: 'queued', step: 0, elapsed: '' },
    { status: 'queued', step: 0, elapsed: '' },
    { status: 'queued', step: 0, elapsed: '' },
    { status: 'queued', step: 0, elapsed: '' },
    { status: 'queued', step: 0, elapsed: '' },
    { status: 'running', step: 3, elapsed: '4 分钟' },
    { status: 'done', step: 6, elapsed: '14 分钟' },
  ],
}

export const FINAL_PHASE = 7

// ---------- Deliverables (P05) ----------

export type DeliverableId = 'report' | 'slides' | 'competitors' | 'market' | 'interviews'
export type DeliverableKind = 'md' | 'slides' | 'table'

export interface Deliverable {
  id: DeliverableId
  title: string
  file: string
  format: string
  kind: DeliverableKind
  from: LineId
  required: boolean
  size: string
}

export const DELIVERABLES: Deliverable[] = [
  { id: 'report', title: '调研报告', file: 'report.md', format: 'Markdown', kind: 'md', from: 'report', required: true, size: '24 KB' },
  { id: 'slides', title: '汇报幻灯片', file: 'slides.pdf', format: '幻灯片', kind: 'slides', from: 'report', required: true, size: '1.8 MB' },
  { id: 'competitors', title: '竞品对比表', file: 'competitors.xlsx', format: '表格', kind: 'table', from: 'competitors', required: true, size: '36 KB' },
  { id: 'market', title: '市场规模测算', file: 'market-size.md', format: 'Markdown', kind: 'md', from: 'market', required: true, size: '9 KB' },
  { id: 'interviews', title: '访谈要点', file: 'interviews.md', format: 'Markdown', kind: 'md', from: 'interviews', required: false, size: '14 KB' },
]

export const COMPETITOR_ROWS = [
  ['鲜粮记', '高端鲜食', '668', '自建小程序 + 天猫', '强', '4.5'],
  ['毛球食堂', '性价比鲜食', '459', '抖音 + 社群团购', '中', '3.8'],
  ['小爪厨房', '处方与体重管理', '729', '宠物医院', '强', '4.2'],
  ['拾味宠食', '冻干 + 鲜食组合', '598', '京东 + 线下门店', '中', '3.6'],
  ['喵汪鲜', '猫用鲜食', '512', '小红书种草 + 小程序', '弱', '3.1'],
]
export const COMPETITOR_HEAD = ['品牌', '定位', '月订阅价（元，10 公斤犬）', '主要渠道', '复购信号', '综合评分']

// Markdown-ish content, rendered by a tiny renderer (headings, bullets, quotes, paragraphs).
export const DOCS: Record<'report' | 'market' | 'interviews', string> = {
  report: `# 宠物鲜食订阅市场进入调研
## 结论
- 建议进入，但先做小范围试点：两个城市、三个月、只做犬用。
- 市场还小但涨得快，鲜食三年翻了一倍多，订阅制约占三成。
- 拉开差距的不是价格，是试吃转化和冷链到货时效。
## 1 市场规模
国内宠物鲜食零售额约 42 亿元（2026 年，示例），近三年年均增长约 30%。订阅制约占鲜食的三成，集中在一二线城市。
## 2 竞争格局
5 家主要品牌里，3 家把月订阅价压在 600 元上下。鲜粮记和小爪厨房复购最强，前者靠自建小程序，后者靠宠物医院渠道。
## 3 用户在乎什么
> 「换了三家，最后留下的是狗吃得完、便便正常的那家。」（受访者 D）
- 选的时候看成分表和试吃装。
- 续订看狗的状态，价格排第三。
- 退订最多的原因是冷链到货晚、化冻。
## 4 建议
- 试点城市选冷链覆盖好的两个城市，首月做 7 天试吃装。
- 定价对标 600 元档，不打价格战。
- 三个月后看两个数：试吃转订阅的比例、第二个月续订率。`,
  market: `# 市场规模测算
## 结果
| 指标 | 2024 | 2025 | 2026 |
|---|---|---|---|
| 鲜食零售额（亿元） | 19 | 31 | 42 |
| 其中订阅制（亿元） | 5 | 9 | 13 |
## 口径
- 零售额，含冻干鲜食，不含罐头。
- 3 个来源的数字对不上：取了两家上市公司财报交叉后的中间值，原因写在附录。
## 出处
- 行业报告 ×3、上市公司年报 ×2、电商平台公开数据 ×1（示例，均为虚构）。`,
  interviews: `# 访谈要点
## 选的时候
- 先看成分表，再要试吃装（受访者 A、C、F、H）。
> 「试吃装吃完了才敢下单。」（受访者 C）
## 用了以后
- 决定续订的是狗的状态，价格排第三（受访者 B、D、E、G、K）。
## 退订时
- 冷链到货晚、化冻是第一原因（受访者 A、E、J）。
- 2 份录音转写没写宠物种类，已标「宠物不明」。`,
}

export const SLIDES = [
  { title: '宠物鲜食订阅：进不进、怎么进', sub: '汇报 · 2026 年 12 月' },
  { title: '结论：进，先做两城试点', sub: '三个月，只做犬用' },
  { title: '市场：三年翻一倍多', sub: '鲜食零售额 19 → 31 → 42 亿元', bars: [19, 31, 42] },
  { title: '订阅制约占三成', sub: '集中在一二线城市', bars: [5, 9, 13] },
  { title: '5 家主要品牌', sub: '3 家月订阅价在 600 元上下' },
  { title: '拉开差距的两件事', sub: '试吃转化、到货时效' },
  { title: '用户怎么选', sub: '成分表 → 试吃装 → 下单' },
  { title: '为什么退订', sub: '冷链到货晚是第一原因' },
  { title: '试点方案', sub: '两城、三个月、7 天试吃装' },
  { title: '三个月后看两个数', sub: '试吃转订阅比例、第二个月续订率' },
]

export const MEMORY_FILES = [
  { name: 'MEMORY.md', note: '金额统一用亿元；报告先结论', date: '12月6日' },
  { name: 'boss-preferences.md', note: '', date: '12月6日' },
  { name: 'source-rules.md', note: '', date: '12月6日' },
  { name: 'brand-list-notes.md', note: '', date: '12月6日' },
]

export const OTHER_PROJECTS = [
  { name: 'Q1 内容日历', template: '营销内容', waiting: 0, state: '已完成' },
  { name: '支付模块重构', template: '软件研发', waiting: 1, state: '进行中' },
  { name: '半导体设备公司研报', template: '金融投研', waiting: 0, state: '已暂停' },
]

/** A question from another project, so the inbox shows that it gathers every project's questions. */
export const OTHER_QUESTION = {
  project: '支付模块重构',
  line: '改退款接口',
  agent: 'codex' as AgentId,
  step: '第 4/7 步',
  text: '旧的退款接口还有 3 个调用方。要保留兼容字段吗？',
  why: '派给它的说明写着「不改对外接口」，但部分退款要改返回结构，两条要求冲突。',
  recent: ['读 refund_controller.go 和 3 个调用方', '写部分退款的方案', '改 refund_service.go'],
  options: ['保留，标成弃用', '不保留，一起改调用方'],
  counts: { done: 2, running: 1, queued: 1 },
  elapsed: '已跑 26 分钟',
}
