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
