import type { Messages } from './en'

// Simplified Chinese UI strings. The Messages type makes the compiler reject a
// missing or extra key, so this table always matches en.ts. Sections follow
// en.ts in the same order.
export const zhCN: Messages = {
  // ── App shell: window, sidebar, words shared by every screen (app., language., common., nav., status., agent.) ──
  'app.name': 'OMA Projects',
  'language.name': '简体中文',
  'common.close': '关闭',
  'nav.newProject': '新建项目',
  'nav.inbox': '收件箱',
  'nav.search': '搜索',
  'nav.templates': '模板',
  'nav.projects': '项目',
  'nav.noProjects': '还没有项目',
  'nav.settings': '设置',
  'status.waiting': '等你处理',
  'status.running': '进行中',
  'status.done': '完成',
  'status.failed': '失败',
  'common.permissionCost': '工作线会自动读写文件、联网、运行命令和 git push，不逐条问你。',
  'agent.checking': '检测中',
  'agent.ready': '可用',
  'agent.signedOut': '未登录',
  'agent.notInstalled': '未安装',
  'agent.notRunnable': '无法运行',
  'agent.connectionFailed': '连接失败',
  'agent.unverified': '未验证',
  'agent.checkFailed': '检测失败',
  'agent.test': '测试连接',
  'agent.testing': '测试中',
  'agent.testPassed': '{ms} 毫秒回复',
  'agent.testFailed': '上次测试未通过',
  'agent.experimental': '实验',
  'agent.recheck': '重新检测',
  'agent.signIn': '去登录',
  'agent.signInFor': '登录 {name}',
  'agent.signInHint': '在终端里运行这条命令登录，回到这里会自动重新检测。',
  'agent.signInHintDsh': '在终端里运行这条命令，在打开页面的 Models 页填上 DeepSeek API key，回到这里会自动重新检测。',
  'agent.copy': '复制',
  'agent.copied': '已复制',
  'agent.install': '去安装',
  'agent.installFor': '安装 {name}',
  'agent.none': '无',
  'agent.pick': '选择 Agent，当前 {name}',

  // ── P01 Onboarding (onboarding.) ──
  'onboarding.title': '连接本机 Agent',
  'onboarding.subtitle': 'OMA Projects 用你电脑上已登录的命令行 Agent 干活。',
  'onboarding.start': '开始使用',

  // ── P02 Home and inbox (home.) ──
  'home.placeholder': '工作台正在搭建中。',
  'home.service': '本机服务',
  'home.serviceLoading': '正在检查…',
  'home.serviceConnected': '已连接',
  'home.serviceUnavailable': '连不上',
  'home.projectsFolder': '项目文件夹',
  'home.projectCount': '项目数',

  // ── P03 Project: plan, worklines, conversation (project.) ──

  // ── P04 Workline detail (line.) ──

  // ── P05 Deliverables and export (deliverables.) ──

  // ── P06 Templates (templates.) ──

  // ── P07 Project settings (projectSettings.) ──

  // ── P08 App settings (settings.) ──
  'settings.title': '设置',
  'settings.nav.agents': 'Agent',
  'settings.nav.general': '通用',
  'settings.agentsTitle': '本机 Agent',
  'settings.defaultAgent': '默认 Agent',
  'settings.language': '语言',
  'settings.languageDesc': '成品用你写目标时的语言。',
  'settings.update': '更新',
  'settings.updateVersion': '版本 {version}',
  'settings.updateChecking': '正在检查…',
  'settings.updateLatest': '{version}，已是最新',
  'settings.updateAvailable': '有新版 {latest}，当前 {version}',
  'settings.updateFailed': '{version}，暂时查不到新版',
  'settings.updateCheck': '检查更新',
  'settings.updateDownload': '去下载',

  // 工作线报错（每个报错类别一条，见 src/failure.ts）和卡住。
  'failure.signed_out': '{agent} 未登录。登录后重新运行这条工作线。',
  'failure.rate_limited': '{agent} 当前繁忙或被限流，稍后自动重试。',
  'failure.quota_exhausted': '{agent} 的套餐额度或余额已用完，重试无效。可换一个 Agent 运行这条工作线，或等额度恢复。',
  'failure.upstream': '{agent} 背后的模型服务出现故障或网络错误，请稍后重试。',
  'failure.not_installed': '{agent} 未安装或无法启动。安装后重新检测。',
  'failure.bad_config': '{agent} 不接受所选的模型或设置。更换后重新运行。',
  'failure.unknown': '{agent} 出错停止。查看详情了解它报告的内容。',
  'failure.next.sign_in': '登录',
  'failure.next.auto_retry': '正在重试…',
  'failure.next.switch_agent': '换一个 Agent',
  'failure.next.retry': '重试',
  'failure.next.install': '安装',
  'failure.next.change_settings': '修改设置',
  'failure.next.view_details': '查看详情',
  'workline.stalled': '{agent} 已 {minutes} 分钟没有输出，可能卡住了。',
}
