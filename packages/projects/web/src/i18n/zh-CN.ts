import type { Messages } from './en'

// Simplified Chinese UI strings. The Messages type makes the compiler reject a
// missing or extra key, so this table always matches en.ts.
export const zhCN: Messages = {
  'app.name': 'OMA Projects',
  'language.name': '中文',
  'language.switch': '语言',
  'home.placeholder': '工作台正在搭建中。',
  'home.service': '本机服务',
  'home.serviceLoading': '正在检查…',
  'home.serviceConnected': '已连接',
  'home.serviceUnavailable': '连不上',
  'home.projectsFolder': '项目文件夹',
  'home.projectCount': '项目数',
}
