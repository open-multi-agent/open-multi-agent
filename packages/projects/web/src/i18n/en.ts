// English UI strings. Every string the UI shows lives in this table and in
// zh-CN.ts; components look strings up by key and never write them inline.
// Placeholders in braces, such as {count}, are filled by translate().
//
// The table is split into one section per screen, in the same order in both
// files. A key starts with its section's prefix (`home.`, `project.`, ...), and
// a screen adds its keys only inside its own section, so work on different
// screens never edits the same lines.
export const en = {
  // ── App shell: window, sidebar, words shared by every screen (app., language., common., nav., status., agent.) ──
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
  'common.permissionCost': 'Worklines read and write files, go online, run commands, and git push on their own, without asking you each time.',
  'agent.checking': 'Checking',
  'agent.ready': 'Ready',
  'agent.signedOut': 'Not signed in',
  'agent.notInstalled': 'Not installed',
  'agent.notRunnable': 'Cannot run',
  'agent.connectionFailed': 'Connection failed',
  'agent.unverified': 'Not verified',
  'agent.checkFailed': 'Check failed',
  'agent.test': 'Test connection',
  'agent.testing': 'Testing',
  'agent.testPassed': 'replied in {ms} ms',
  'agent.testFailed': 'last test failed',
  'agent.experimental': 'Experimental',
  'agent.recheck': 'Check again',
  'agent.signIn': 'Sign in',
  'agent.signInFor': 'Sign in to {name}',
  'agent.signInHint': 'Run this command in a terminal to sign in. The app checks again when you come back.',
  'agent.signInHintDsh': 'Run this command in a terminal and add your DeepSeek API key on its Models page. The app checks again when you come back.',
  'agent.copy': 'Copy',
  'agent.copied': 'Copied',
  'agent.install': 'Install',
  'agent.installFor': 'Install {name}',
  'agent.none': 'None',
  'agent.pick': 'Choose an agent, now {name}',

  // ── P01 Onboarding (onboarding.) ──
  'onboarding.title': 'Connect your agents',
  'onboarding.subtitle': 'OMA Projects works through the command-line agents signed in on your computer.',
  'onboarding.start': 'Get started',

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
  'settings.nav.agents': 'Agents',
  'settings.nav.general': 'General',
  'settings.agentsTitle': 'Agents on this computer',
  'settings.defaultAgent': 'Default agent',
  'settings.language': 'Language',
  'settings.languageDesc': "Deliverables follow the goal's language.",
  'settings.update': 'Updates',
  'settings.updateVersion': 'Version {version}',
  'settings.updateChecking': 'Checking…',
  'settings.updateLatest': '{version}, up to date',
  'settings.updateAvailable': '{latest} is out; you have {version}',
  'settings.updateFailed': '{version}; could not check for updates',
  'settings.updateCheck': 'Check for updates',
  'settings.updateDownload': 'Download',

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
