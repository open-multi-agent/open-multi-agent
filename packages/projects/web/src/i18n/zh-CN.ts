import type { Messages } from './en'

// Simplified Chinese UI strings. The Messages type makes the compiler reject a
// missing or extra key, so this table always matches en.ts. Sections follow
// en.ts in the same order.
export const zhCN: Messages = {
  // ── App shell: window, sidebar, words shared by every screen (app., language., common., nav., status.) ──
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

  // ── P01 Onboarding (onboarding.) ──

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
  'settings.nav.general': '通用',
  'settings.language': '语言',
  'settings.languageDesc': '成品用你写目标时的语言。',
}
