import { join, posix } from 'node:path'
import type { PlanArtifact, PlanTaskArtifact } from '@open-multi-agent/core'
import { OUTPUTS_DIR } from '../projects.js'
import { AUTO_LANGUAGE, TemplatePlanError, type TemplateSpec, type TemplateWorkline } from './types.js'

export interface TemplatePlanOptions {
  /** The project goal, in the user's words. */
  readonly goal: string
  /** Values for the template's inputs, by input id; a `files` input takes a list of paths. */
  readonly inputs?: Readonly<Record<string, string | readonly string[]>>
  /** Goal-specific briefs the coordinator wrote, by workline id; they replace the template's brief. */
  readonly briefs?: Readonly<Record<string, string>>
  /** Agent that runs each workline, by workline id; becomes the task's `assignee`. */
  readonly assignees?: Readonly<Record<string, string>>
  /** Overrides the template's `language`: `auto` or a language tag such as `en`. */
  readonly language?: string
  /**
   * Absolute path of the project folder. Output paths in the task text are then
   * absolute; without it they are relative to the project folder.
   */
  readonly projectDir?: string
}

/** Where a workline writes: `outputs/<workline id>/`, under the project folder when one is given. */
export function worklineOutputDir(worklineId: string, projectDir?: string): string {
  return projectDir === undefined ? posix.join(OUTPUTS_DIR, worklineId) : join(projectDir, OUTPUTS_DIR, worklineId)
}

function outputPath(worklineId: string, file: string, projectDir?: string): string {
  return projectDir === undefined ? posix.join(OUTPUTS_DIR, worklineId, file) : join(projectDir, OUTPUTS_DIR, worklineId, ...file.split('/'))
}

/** Own keys only, so an id such as `constructor` never reads from `Object.prototype`. */
function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined
}

const formatValue = (value: string | readonly string[]): string => (typeof value === 'string' ? value : value.join(', '))

function fillBrief(brief: string, goal: string, inputs: Readonly<Record<string, string | readonly string[]>>): string {
  return brief.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (whole, name: string) => {
    if (name === 'goal') return goal
    const value = name.startsWith('inputs.') ? own(inputs, name.slice('inputs.'.length)) : undefined
    return value === undefined ? 'not specified' : formatValue(value)
  })
}

function languageLine(language: string): string {
  return language === AUTO_LANGUAGE
    ? 'Write every output in the language the project goal is written in, whatever language your other instructions use.'
    : `Write every output in this language: ${language}.`
}

function describeTask(spec: TemplateSpec, workline: TemplateWorkline, options: TemplatePlanOptions, inputs: Readonly<Record<string, string | readonly string[]>>): string {
  const { goal, projectDir } = options
  const byId = new Map(spec.worklines.map((other) => [other.id, other]))
  const brief = own(options.briefs, workline.id) ?? fillBrief(workline.brief, goal, inputs)
  const provided = spec.inputs.filter((input) => own(inputs, input.id) !== undefined)
  const upstream = workline.dependsOn.flatMap((id) => byId.get(id)!.outputs.map((file) => `- ${outputPath(id, file, projectDir)}`))
  const where = projectDir === undefined ? ' (paths are relative to the project folder)' : ''
  const { maxWords, maxMinutes } = workline.limits

  return [
    `Project goal: ${goal}`,
    '',
    `Your workline: ${workline.name}.`,
    brief,
    ...(provided.length > 0 ? ['', 'Project inputs:', ...provided.map((input) => `- ${input.label}: ${formatValue(inputs[input.id]!)}`)] : []),
    ...(upstream.length > 0 ? ['', `Read these upstream outputs first and refer to them by file name${where}:`, ...upstream] : []),
    '',
    `Write these files in ${worklineOutputDir(workline.id, projectDir)}${where}:`,
    ...workline.outputs.map((file) => `- ${file}`),
    '',
    languageLine(options.language ?? spec.language),
    ...(maxWords !== undefined ? [`Keep each file under ${maxWords} words.`] : []),
    ...(maxMinutes !== undefined ? [`Finish within ${maxMinutes} minutes.`] : []),
    ...(workline.skills.length > 0 ? [`Skills for this workline are installed in your working directory: ${workline.skills.join(', ')}. Use them.`] : []),
    'When done, reply with two sentences summarising what you wrote.',
  ].join('\n')
}

function checkKeys(label: string, given: Readonly<Record<string, unknown>> | undefined, known: ReadonlySet<string>): void {
  const unknown = Object.keys(given ?? {}).filter((key) => !known.has(key))
  if (unknown.length > 0) throw new TemplatePlanError(`${label} names unknown id${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}; known: ${[...known].join(', ') || 'none'}`)
}

/**
 * Turn a template into a workline plan: one task per workline, with the task id
 * equal to the workline id and `dependsOn` copied from the template. The plan is
 * an OMA `PlanArtifact`, so it can be stored in `plan.json` and replayed.
 */
export function templateToPlan(spec: TemplateSpec, options: TemplatePlanOptions): PlanArtifact {
  const goal = options.goal.trim()
  if (goal === '') throw new TemplatePlanError('goal must not be empty')
  const worklineIds = new Set(spec.worklines.map((workline) => workline.id))
  checkKeys('briefs', options.briefs, worklineIds)
  checkKeys('assignees', options.assignees, worklineIds)
  checkKeys('inputs', options.inputs, new Set(spec.inputs.map((input) => input.id)))

  const inputs: Record<string, string | readonly string[]> = {}
  for (const input of spec.inputs) {
    const value = own(options.inputs, input.id)
    const empty = value === undefined || (typeof value === 'string' ? value.trim() === '' : value.length === 0)
    if (empty) {
      if (input.required) throw new TemplatePlanError(`input "${input.id}" (${input.label}) is required`)
      continue
    }
    if (input.kind === 'files' && typeof value === 'string') throw new TemplatePlanError(`input "${input.id}" takes a list of file paths`)
    if (input.kind === 'text' && typeof value !== 'string') throw new TemplatePlanError(`input "${input.id}" takes text, not a list`)
    inputs[input.id] = typeof value === 'string' ? value.trim() : value!
  }

  const tasks: PlanTaskArtifact[] = spec.worklines.map((workline) => {
    const assignee = own(options.assignees, workline.id)
    return {
      id: workline.id,
      title: workline.name,
      description: describeTask(spec, workline, { ...options, goal }, inputs),
      ...(assignee !== undefined && { assignee }),
      ...(workline.dependsOn.length > 0 && { dependsOn: [...workline.dependsOn] }),
    }
  })
  return { version: 1, goal, tasks }
}
