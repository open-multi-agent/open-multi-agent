// English UI strings. Every string the UI shows lives in this table and in
// zh-CN.ts; components look strings up by key and never write them inline.
// Placeholders in braces, such as {count}, are filled by translate().
export const en = {
  'app.name': 'OMA Projects',
  'language.name': 'English',
  'language.switch': 'Language',
  'home.placeholder': 'The workbench is under construction.',
  'home.service': 'Local service',
  'home.serviceLoading': 'Checking…',
  'home.serviceConnected': 'Connected',
  'home.serviceUnavailable': 'Not reachable',
  'home.projectsFolder': 'Projects folder',
  'home.projectCount': 'Projects',
} as const satisfies Record<string, string>

export type MessageKey = keyof typeof en
export type Messages = Record<MessageKey, string>
