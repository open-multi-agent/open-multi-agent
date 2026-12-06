/**
 * A project template is a replayable project plan: a fixed graph of worklines
 * with their deliverables and acceptance rules. The coordinator only writes
 * each workline's goal-specific brief. One template is one folder:
 *
 *   <template id>/
 *     template.yaml   metadata, inputs, worklines, deliverables, acceptance
 *     README.md       what the template is for, for people
 *     skills/         skills (SKILL.md) and Claude-format plugins it ships
 *     checks/         acceptance scripts
 *     examples/       sample deliverables
 *
 * The format is documented in docs/project-templates.md.
 */

export const TEMPLATE_FILE = 'template.yaml'
export const TEMPLATE_README_FILE = 'README.md'
export const TEMPLATE_SKILLS_DIR = 'skills'
export const TEMPLATE_CHECKS_DIR = 'checks'
export const TEMPLATE_EXAMPLES_DIR = 'examples'

/** Raise when a change would break a reader of the old format. */
export const TEMPLATE_FORMAT_VERSION = 1

/** Categories the template library groups by; each has a UI name. */
export const TEMPLATE_CATEGORIES = [
  'software-development',
  'marketing-content',
  'research-consulting',
  'financial-research',
] as const
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number]

/** `any` runs on any signed-in agent; `code` needs one that can change a code repository. */
export const WORKLINE_AGENT_KINDS = ['any', 'code'] as const
export type WorklineAgentKind = (typeof WORKLINE_AGENT_KINDS)[number]

export const TEMPLATE_INPUT_KINDS = ['text', 'files'] as const
export type TemplateInputKind = (typeof TEMPLATE_INPUT_KINDS)[number]

/** Deliverable formats, and the file extensions that imply each when `format` is left out. */
export const DELIVERABLE_FORMATS = {
  markdown: ['.md', '.markdown'],
  html: ['.html', '.htm'],
  text: ['.txt'],
  json: ['.json'],
  csv: ['.csv'],
  xlsx: ['.xlsx'],
  docx: ['.docx'],
  pptx: ['.pptx'],
  pdf: ['.pdf'],
  image: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'],
  diff: ['.diff', '.patch'],
} as const satisfies Record<string, readonly string[]>
export type DeliverableFormat = keyof typeof DELIVERABLE_FORMATS

/** `auto` writes deliverables in the language the user wrote the goal in. */
export const AUTO_LANGUAGE = 'auto'

export interface TemplateInput {
  readonly id: string
  readonly label: string
  readonly kind: TemplateInputKind
  readonly required: boolean
  readonly example?: string
}

/** Caps a workline is told about; the run manager enforces `maxMinutes`. */
export interface WorklineLimits {
  readonly maxWords?: number
  readonly maxMinutes?: number
}

export interface TemplateWorkline {
  readonly id: string
  readonly name: string
  /** Task text for the agent; may reference `{{goal}}` and `{{inputs.<id>}}`. */
  readonly brief: string
  readonly dependsOn: readonly string[]
  readonly agent: WorklineAgentKind
  /** Names of folders under `skills/`, each a skill or a Claude-format plugin. */
  readonly skills: readonly string[]
  /** Files the workline writes, relative to its own output folder. */
  readonly outputs: readonly string[]
  /** Template-wide `limits` with this workline's own values on top. */
  readonly limits: WorklineLimits
}

export interface TemplateDeliverable {
  readonly workline: string
  /** One of the workline's `outputs`. */
  readonly path: string
  readonly title: string
  readonly format: DeliverableFormat
  readonly required: boolean
}

/** One scripted acceptance check. A check with `run` runs a script; the others inspect one output file. */
export interface ScriptCheck {
  /** Script under `checks/`, relative to the template folder. */
  readonly run?: string
  /** Output file the rules below apply to; defaults to the workline's first output. */
  readonly file?: string
  readonly minWords?: number
  readonly maxWords?: number
  readonly minHeadings?: number
  readonly minLinks?: number
  readonly requireTable?: boolean
  readonly mustMention?: readonly string[]
}

export interface AcceptanceRules {
  readonly script: readonly ScriptCheck[]
  /** Statements a reviewer agent judges the output against. */
  readonly rubric: readonly string[]
  /** Things a person has to check; the run waits for them. */
  readonly manual: readonly string[]
}

export interface ProjectAcceptance extends AcceptanceRules {
  /** Every deliverable marked `required` must exist. Default true. */
  readonly requireAllDeliverables: boolean
}

export interface TemplateAcceptance {
  /** Rules per workline id; a workline without an entry has empty rules. */
  readonly worklines: Readonly<Record<string, AcceptanceRules>>
  readonly project: ProjectAcceptance
}

/** A validated `template.yaml` with every default filled in. */
export interface TemplateSpec {
  readonly formatVersion: typeof TEMPLATE_FORMAT_VERSION
  readonly id: string
  readonly name: string
  readonly description: string
  readonly version: string
  readonly author?: string
  readonly license?: string
  readonly category: TemplateCategory
  /** `auto` or a BCP 47 tag such as `en` or `zh-CN`. */
  readonly language: string
  /** A goal the user can start from when they pick this template. */
  readonly goalExample?: string
  readonly inputs: readonly TemplateInput[]
  readonly worklines: readonly TemplateWorkline[]
  readonly deliverables: readonly TemplateDeliverable[]
  readonly acceptance: TemplateAcceptance
  readonly coordinator: { readonly notes?: string }
}

/** A template loaded from its folder. */
export interface ProjectTemplate extends TemplateSpec {
  /** Absolute path of the template folder. */
  readonly dir: string
}

/** One problem found while loading a template. */
export interface TemplateIssue {
  /** File the problem is in, relative to the template folder. */
  readonly file: string
  /** Field path such as `worklines[2].dependsOn[0]`; empty for the whole file. */
  readonly field: string
  /** 1-based line and column in `file`, when the problem has a place in it. */
  readonly line?: number
  readonly column?: number
  readonly message: string
}

function describeIssue(issue: TemplateIssue): string {
  const place = issue.line === undefined ? issue.file : `${issue.file}:${issue.line}:${issue.column ?? 1}`
  return issue.field ? `${place} ${issue.field}: ${issue.message}` : `${place}: ${issue.message}`
}

/** A template folder cannot be loaded. `issues` lists every problem found, in file order. */
export class TemplateError extends Error {
  override readonly name = 'TemplateError'
  constructor(
    readonly dir: string,
    readonly issues: readonly TemplateIssue[],
  ) {
    super(`Invalid project template at ${dir}:\n${issues.map((issue) => `  ${describeIssue(issue)}`).join('\n')}`)
  }
}

/** The caller asked for a plan the template cannot produce, such as a missing required input. */
export class TemplatePlanError extends Error {
  override readonly name = 'TemplatePlanError'
}
