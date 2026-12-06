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
  // Workline failures, one per failure category (src/failure.ts), and stalls.
  'failure.signed_out': '{agent} is not signed in. Sign in, then run this workline again.',
  'failure.rate_limited': '{agent} is busy or rate limited. Retrying automatically in a moment.',
  'failure.quota_exhausted': '{agent} has used up its plan or credits, so retrying will not help. Run this workline on another agent, or wait for the limit to reset.',
  'failure.upstream': 'The model service behind {agent} had an outage or a network error. Try again later.',
  'failure.not_installed': '{agent} is not installed or cannot start. Install it, then check again.',
  'failure.bad_config': '{agent} does not accept the selected model or setting. Pick another one, then run again.',
  'failure.unknown': '{agent} stopped with an error. Open the details to see what it reported.',
  'failure.next.sign_in': 'Sign in',
  'failure.next.auto_retry': 'Retrying…',
  'failure.next.switch_agent': 'Switch agent',
  'failure.next.retry': 'Try again',
  'failure.next.install': 'Install',
  'failure.next.change_settings': 'Change settings',
  'failure.next.view_details': 'View details',
  'workline.stalled': 'No output from {agent} for {minutes} min. It may be stuck.',
} as const satisfies Record<string, string>

export type MessageKey = keyof typeof en
export type Messages = Record<MessageKey, string>
