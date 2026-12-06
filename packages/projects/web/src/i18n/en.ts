// English UI strings. Every string the UI shows lives in this table and in
// zh-CN.ts; components look strings up by key and never write them inline.
// Placeholders in braces, such as {count}, are filled by translate().
//
// The table is split into one section per screen, in the same order in both
// files. A key starts with its section's prefix (`home.`, `project.`, ...), and
// a screen adds its keys only inside its own section, so work on different
// screens never edits the same lines.
export const en = {
  // ── App shell: window, sidebar, words shared by every screen (app., language., common., nav., status.) ──
  'app.name': 'OMA Projects',
  'language.name': 'English',
  'common.close': 'Close',
  'nav.newProject': 'New project',
  'nav.inbox': 'Inbox',
  'nav.search': 'Search',
  'nav.templates': 'Templates',
  'nav.projects': 'Projects',
  'nav.noProjects': 'No projects yet',
  'nav.settings': 'Settings',
  'status.waiting': 'Waiting on you',
  'status.running': 'In progress',
  'status.done': 'Done',
  'status.failed': 'Failed',

  // ── P01 Onboarding (onboarding.) ──

  // ── P02 Home and inbox (home.) ──
  'home.placeholder': 'The workbench is under construction.',
  'home.service': 'Local service',
  'home.serviceLoading': 'Checking…',
  'home.serviceConnected': 'Connected',
  'home.serviceUnavailable': 'Not reachable',
  'home.projectsFolder': 'Projects folder',
  'home.projectCount': 'Projects',

  // ── P03 Project: plan, worklines, conversation (project.) ──

  // ── P04 Workline detail (line.) ──

  // ── P05 Deliverables and export (deliverables.) ──

  // ── P06 Templates (templates.) ──

  // ── P07 Project settings (projectSettings.) ──

  // ── P08 App settings (settings.) ──
  'settings.title': 'Settings',
  'settings.nav.general': 'General',
  'settings.language': 'Language',
  'settings.languageDesc': "Deliverables follow the goal's language.",
} as const satisfies Record<string, string>

export type MessageKey = keyof typeof en
export type Messages = Record<MessageKey, string>
