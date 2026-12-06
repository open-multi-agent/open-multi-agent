/**
 * The project coordinator: plans worklines, answers the person, writes the
 * final summary, reviews deliverables, names projects, and recommends
 * templates. It runs on any `LLMAdapter`, normally a local CLI agent through
 * `CliLLMAdapter`, and keeps no state between calls, so restarting it only
 * stops the calls in flight and never touches running worklines.
 */
import { dirname } from 'node:path'
import {
  extractJSON,
  OpenMultiAgent,
  type AgentConfig,
  type LLMAdapter,
  type LLMChatOptions,
  type LLMMessage,
  type LLMResponse,
  type LLMResponseFormat,
  type LLMStreamOptions,
  type PlanArtifact,
  type StreamEvent,
} from '@open-multi-agent/core'
import { MAX_NAME_LENGTH } from '../projects.js'
import { CoordinatorError, isCoordinatorError } from './errors.js'
import { templateToPlan } from '../templates/plan.js'
import { TemplatePlanError, type TemplateSpec } from '../templates/types.js'
import { assertRunnablePlan, type WorklineAgent } from './plan.js'

/** The model name coordinator calls carry; the adapter decides the real model. */
const COORDINATOR_MODEL = 'coordinator'

/** A JSON Schema object, as the coordinator hands it to the CLI. */
export type JsonSchema = Readonly<Record<string, unknown>>

/** Gives the adapter for one call; `readDirs` are the folders that call may read. */
export type CoordinatorAdapterFactory = (access: { readonly readDirs: readonly string[] }) => LLMAdapter

export interface CoordinatorOptions {
  readonly adapter: CoordinatorAdapterFactory
}

export type WorklineStatus = 'queued' | 'running' | 'done' | 'failed' | 'blocked' | 'stopped'

/** What the coordinator needs to know about a workline. */
export interface WorklineSnapshot {
  readonly id: string
  readonly title: string
  readonly status: WorklineStatus
  readonly agent?: string
  /** Absolute paths of the workline's deliverables. */
  readonly deliverables?: readonly string[]
}

export interface PlanProjectInput {
  readonly goal: string
  /** Agents worklines can run on; every plan task is assigned to one of them. */
  readonly agents: readonly WorklineAgent[]
  /** With a template the structure is fixed and the coordinator writes the briefs; without one it splits the goal. */
  readonly template?: TemplateSpec
  /** Agent per workline id chosen by the person; overrides the coordinator's choice. Template plans only. */
  readonly assignees?: Readonly<Record<string, string>>
  /** Values for the template's inputs, as `templateToPlan` takes them. Template plans only. */
  readonly inputs?: Readonly<Record<string, string | readonly string[]>>
  /** Overrides the template's output language. Template plans only. */
  readonly language?: string
  /** Absolute project folder, so output paths in the briefs are absolute. Template plans only. */
  readonly projectDir?: string
  /** Absolute paths of project materials. The coordinator opens them itself and never gets their content pasted in. */
  readonly materials?: readonly string[]
  /** The project's instructions. */
  readonly instructions?: string
  readonly signal?: AbortSignal
}

export type CoordinatorReply =
  | { readonly action: 'answer'; readonly message: string }
  | {
      readonly action: 'new_workline'
      readonly message: string
      readonly workline: { readonly title: string; readonly brief: string; readonly agent: string }
    }
  | {
      readonly action: 'assign'
      readonly message: string
      readonly worklineId: string
      readonly instruction: string
    }

export interface ReplyInput {
  readonly message: string
  readonly goal: string
  readonly worklines: readonly WorklineSnapshot[]
  readonly agents: readonly WorklineAgent[]
  /** Earlier turns, oldest first. */
  readonly history?: readonly { readonly role: 'user' | 'coordinator'; readonly text: string }[]
  readonly materials?: readonly string[]
  readonly signal?: AbortSignal
}

export interface ReviewInput {
  /** Absolute path of the deliverable; the reviewer opens it itself. */
  readonly deliverable: string
  readonly checklist: readonly string[]
  /** What the deliverable was meant to do, for example the workline brief. */
  readonly brief?: string
  readonly signal?: AbortSignal
}

export interface ReviewVerdict {
  /** True only when every checklist item passes. */
  readonly pass: boolean
  readonly results: readonly { readonly criterion: string; readonly pass: boolean; readonly why: string }[]
}

export interface TemplateChoice {
  readonly id: string
  readonly name: string
  readonly description: string
}

export interface TemplateRecommendation {
  /** `null` when no template fits and the coordinator should split the goal itself. */
  readonly templateId: string | null
  readonly reason: string
}

/** A change the coordinator may report to the person. */
export type ProjectEvent =
  | { readonly type: 'workline_started' | 'workline_progress' | 'workline_done'; readonly worklineId: string }
  | { readonly type: 'workline_failed' | 'workline_blocked'; readonly worklineId: string; readonly reason?: string }
  | { readonly type: 'project_done' }

/**
 * The coordinator speaks up only when the project is done or a workline is
 * stuck. Progress, starts, and single finished lines show in the workline
 * list and are not reported.
 */
export function shouldReport(event: ProjectEvent): boolean {
  return event.type === 'project_done' || event.type === 'workline_failed' || event.type === 'workline_blocked'
}

const MATERIALS_RULE = 'Open these files yourself with your read-only tools when they matter. Never modify, move, or delete them.'

function materialsSection(materials: readonly string[] | undefined): string[] {
  if (!materials || materials.length === 0) return []
  return ['', '## Project materials', MATERIALS_RULE, ...materials.map((m) => `- ${m}`)]
}

function readDirsFor(paths: readonly string[] | undefined): string[] {
  return [...new Set((paths ?? []).map((p) => dirname(p)))]
}

function rosterLines(agents: readonly WorklineAgent[]): string[] {
  return agents.map((a) => `- ${a.name}: ${a.description}`)
}

function textOf(response: LLMResponse): string {
  return response.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim()
}

/** How much of a reply an error's `details` shows; the whole reply stays on `CoordinatorError.reply`. */
const REPLY_PREVIEW = 300

function replyPreview(text: string): string {
  return text.slice(0, REPLY_PREVIEW)
}

/** A `reply_invalid` error that keeps the coordinator's whole reply for diagnosis. */
function unusable(message: string, text: string, details: readonly string[] = [replyPreview(text)]): CoordinatorError {
  return new CoordinatorError('reply_invalid', message, details, { reply: text })
}

/** Where strict JSON parsing of the reply stops, e.g. `Expected ',' or '}' after property value in JSON at position 1234`. */
function jsonParseError(text: string): string | undefined {
  try {
    JSON.parse(text.trim())
    return undefined
  } catch (error) {
    return `JSON.parse: ${(error as Error).message}`
  }
}

function parseObject(text: string, what: string): Record<string, unknown> {
  let value: unknown
  try {
    value = extractJSON(text)
  } catch {
    const where = jsonParseError(text)
    throw unusable(`The coordinator's ${what} was not JSON.`, text, [replyPreview(text), ...(where ? [where] : [])])
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw unusable(`The coordinator's ${what} was not a JSON object.`, text)
  }
  return value as Record<string, unknown>
}

/**
 * True for the empty plan `[]`, also in the `{ "value": [] }` form OMA's
 * response format asks for when the reply's root is an array.
 */
function isEmptyArray(text: string): boolean {
  try {
    const value = extractJSON(text) as unknown
    const plan = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && 'value' in value
      ? (value as { value: unknown }).value
      : value
    return Array.isArray(plan) && plan.length === 0
  } catch {
    return false
  }
}

/**
 * An object schema in the subset OpenAI's strict structured outputs accept:
 * every property required and no other properties allowed, at every level.
 */
function strictObject(properties: Record<string, JsonSchema>): JsonSchema {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

/** The briefs reply for a template: one entry per workline id, each with a brief and one of the agents. */
function briefsSchema(worklineIds: readonly string[], agentNames: readonly string[]): JsonSchema {
  const line = strictObject({ brief: { type: 'string' }, agent: { type: 'string', enum: [...agentNames] } })
  return strictObject({ worklines: strictObject(Object.fromEntries(worklineIds.map((id) => [id, line]))) })
}

/** The review reply: one verdict per checklist item. */
const REVIEW_SCHEMA: JsonSchema = strictObject({
  results: {
    type: 'array',
    items: strictObject({ item: { type: 'integer' }, pass: { type: 'boolean' }, why: { type: 'string' } }),
  },
})

/** The template recommendation: one of the listed ids, or null. */
function recommendationSchema(templateIds: readonly string[]): JsonSchema {
  return strictObject({
    templateId: { anyOf: [{ type: 'string', enum: [...templateIds] }, { type: 'null' }] },
    reason: { type: 'string' },
  })
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Remembers the last reply and error of the wrapped adapter, since OMA turns them into a failed run result. */
class RecordingAdapter implements LLMAdapter {
  readonly name: string
  lastError: unknown
  lastText = ''
  constructor(private readonly inner: LLMAdapter) {
    this.name = inner.name
  }
  supportsNativeStructuredOutput(model: string): boolean {
    return this.inner.supportsNativeStructuredOutput?.(model) === true
  }
  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    try {
      const response = await this.inner.chat(messages, options)
      this.lastText = textOf(response)
      return response
    } catch (error) {
      this.lastError = error
      throw error
    }
  }
  async *stream(messages: LLMMessage[], options: LLMStreamOptions): AsyncIterable<StreamEvent> {
    try {
      yield { type: 'done', data: await this.chat(messages, options) }
    } catch (error) {
      yield { type: 'error', data: error instanceof Error ? error : new Error(String(error)) }
    }
  }
}

export class Coordinator {
  private readonly adapterFor: CoordinatorAdapterFactory
  private generation = new AbortController()
  private running = 0

  constructor(options: CoordinatorOptions) {
    this.adapterFor = options.adapter
  }

  /** Coordinator calls in flight. */
  get inFlight(): number {
    return this.running
  }

  /**
   * Stop every coordinator call in flight; each rejects with `restarted`.
   * Calls made afterwards run normally. Worklines are separate processes the
   * coordinator does not own, so they keep running untouched.
   */
  restart(): void {
    const previous = this.generation
    this.generation = new AbortController()
    previous.abort(new CoordinatorError('restarted', 'The coordinator was restarted.'))
  }

  /** Run `fn` with a signal that fires on restart or on the caller's own signal. */
  private async guarded<T>(callerSignal: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const generation = this.generation.signal
    const signal = callerSignal ? AbortSignal.any([generation, callerSignal]) : generation
    this.running++
    // Settle on restart even if the adapter ignores its abort signal.
    const restarted = new Promise<never>((_, reject) => {
      if (generation.aborted) reject(generation.reason)
      else generation.addEventListener('abort', () => reject(generation.reason), { once: true })
    })
    restarted.catch(() => {})
    try {
      const result = await Promise.race([fn(signal), restarted])
      if (generation.aborted) throw generation.reason
      if (callerSignal?.aborted) throw new CoordinatorError('cancelled', 'The coordinator call was cancelled.')
      return result
    } catch (error) {
      if (generation.aborted) throw generation.reason
      if (callerSignal?.aborted && !isCoordinatorError(error, 'restarted')) {
        throw new CoordinatorError('cancelled', 'The coordinator call was cancelled.', [], { cause: error })
      }
      throw error
    } finally {
      this.running--
    }
  }

  private ask(input: {
    readonly system: string
    readonly prompt: string
    readonly readDirs?: readonly string[]
    readonly outputSchema?: JsonSchema
    readonly signal?: AbortSignal
  }): Promise<string> {
    return this.guarded(input.signal, async (signal) => {
      const adapter = this.adapterFor({ readDirs: input.readDirs ?? [] })
      // The schema goes to the adapter only when it declares it can enforce one, as OMA's own runner does.
      const responseFormat: LLMResponseFormat | undefined = input.outputSchema && adapter.supportsNativeStructuredOutput?.(COORDINATOR_MODEL) === true
        ? { type: 'json_schema', name: 'response', schema: { ...input.outputSchema }, strict: true }
        : undefined
      const response = await adapter.chat(
        [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
        { model: COORDINATOR_MODEL, systemPrompt: input.system, abortSignal: signal, ...(responseFormat ? { responseFormat } : {}) },
      )
      return textOf(response)
    })
  }

  /**
   * Plan the project's worklines. With a template the structure is the
   * template's and the coordinator writes each line's brief and, unless the
   * person chose, its agent. Without one the coordinator splits the goal
   * through OMA's planner. Each task `description` is the complete brief the
   * workline agent receives. Throws `CoordinatorError` `plan_empty` or
   * `plan_invalid` for a plan that cannot run.
   */
  async planProject(input: PlanProjectInput): Promise<PlanArtifact> {
    if (input.agents.length === 0) throw new CoordinatorError('plan_invalid', 'No agent is available to run worklines.')
    return input.template ? this.planFromTemplate(input, input.template) : this.decompose(input)
  }

  private async planFromTemplate(input: PlanProjectInput, template: TemplateSpec): Promise<PlanArtifact> {
    const names = input.agents.map((a) => a.name)
    const toPlan = (briefs?: Record<string, string>, assignees?: Record<string, string>): PlanArtifact => {
      try {
        return templateToPlan(template, {
          goal: input.goal,
          ...(briefs ? { briefs } : {}),
          ...(assignees ? { assignees } : {}),
          ...(input.inputs ? { inputs: input.inputs } : {}),
          ...(input.language ? { language: input.language } : {}),
          ...(input.projectDir ? { projectDir: input.projectDir } : {}),
        })
      } catch (error) {
        if (error instanceof TemplatePlanError) {
          throw new CoordinatorError('plan_invalid', `The template cannot be planned: ${error.message}.`, [error.message], { cause: error })
        }
        throw error
      }
    }
    // Missing required inputs and unknown ids fail here, before a slow coordinator call.
    toPlan()
    const system = [
      'You are the coordinator of a project. You plan and brief worklines; you never do their work yourself.',
      'Reply with one JSON object only, no prose and no code fence.',
      ...(template.coordinator.notes ? ['', template.coordinator.notes] : []),
    ].join('\n')
    const prompt = [
      `## Goal`,
      input.goal,
      ...(input.instructions?.trim() ? ['', '## Project instructions', input.instructions.trim()] : []),
      ...materialsSection(input.materials),
      '',
      `## Worklines fixed by the "${template.name}" template`,
      ...template.worklines.map((w) => [
        `- ${w.id} (${w.name}): ${w.brief}`,
        w.dependsOn.length > 0 ? ` Builds on: ${w.dependsOn.join(', ')}.` : '',
        w.outputs.length > 0 ? ` Writes: ${w.outputs.join(', ')}.` : '',
        w.agent === 'code' ? ' Needs an agent that can change a code repository.' : '',
      ].join('')),
      '',
      '## Agents',
      ...rosterLines(input.agents),
      '',
      'For every workline write a brief for this goal: what to find out or make, what to cover, what to leave out, and how long the deliverable should be. Write 3 to 8 sentences, in the language of the goal, for an agent that knows nothing but the brief. Pick the agent that suits the workline best.',
      'Reply as {"worklines": {"<workline id>": {"brief": "<brief>", "agent": "<agent name>"}}} with every workline id.',
    ].join('\n')
    const text = await this.ask({
      system,
      prompt,
      readDirs: readDirsFor(input.materials),
      outputSchema: briefsSchema(template.worklines.map((w) => w.id), names),
      ...(input.signal ? { signal: input.signal } : {}),
    })
    const reply = parseObject(text, 'workline briefs')
    const lines = reply.worklines
    if (typeof lines !== 'object' || lines === null || Array.isArray(lines)) {
      throw unusable('The coordinator\'s workline briefs had no "worklines" object.', text)
    }
    const briefs: Record<string, string> = {}
    const assignees: Record<string, string> = {}
    const missing: string[] = []
    for (const workline of template.worklines) {
      const entry = (lines as Record<string, unknown>)[workline.id] as Record<string, unknown> | undefined
      if (!entry || !nonEmptyString(entry.brief)) {
        missing.push(`no brief for workline "${workline.id}"`)
        continue
      }
      briefs[workline.id] = entry.brief
      const chosen = input.assignees?.[workline.id] ?? (typeof entry.agent === 'string' ? entry.agent : undefined)
      assignees[workline.id] = chosen !== undefined && names.includes(chosen) ? chosen : names[0]!
    }
    if (missing.length > 0) {
      throw unusable(`The coordinator left out a brief: ${missing[0]}.`, text, missing)
    }
    return assertRunnablePlan(toPlan(briefs, assignees), names)
  }

  private decompose(input: PlanProjectInput): Promise<PlanArtifact> {
    return this.guarded(input.signal, async (signal) => {
      const adapter = new RecordingAdapter(this.adapterFor({ readDirs: readDirsFor(input.materials) }))
      const roster: AgentConfig[] = input.agents.map((a) => ({ name: a.name, description: a.description, model: a.name }))
      const oma = new OpenMultiAgent({ defaultModel: COORDINATOR_MODEL })
      const team = oma.createTeam('project', { name: 'project', agents: roster })
      const instructions = [
        'Each task is one workline run by a coding agent on this computer. Write each task description as the complete brief that agent receives: what to find out or make, what to cover, what to leave out, the deliverable and its length. The agent knows nothing but the description. Write titles and descriptions in the language of the goal.',
        ...(input.instructions?.trim() ? ['', '## Project instructions', input.instructions.trim()] : []),
        ...materialsSection(input.materials),
      ].join('\n')
      const preview = await oma.runTeam(team, input.goal, {
        planOnly: true,
        abortSignal: signal,
        // 'auto' lets OMA hand its task-list schema to an adapter that can enforce it.
        coordinator: { adapter, instructions, outputSchemaMode: 'auto' },
      })
      if (!preview.success) {
        if (isCoordinatorError(adapter.lastError)) throw adapter.lastError
        if (isEmptyArray(adapter.lastText)) {
          throw new CoordinatorError('plan_empty', 'The coordinator returned a plan with no worklines.', [], { reply: adapter.lastText })
        }
        const detail = preview.errorInfo?.message ?? preview.errorInfo?.code ?? 'planning failed'
        throw new CoordinatorError('plan_invalid', `The coordinator returned a plan that cannot run: ${detail}`, [detail, replyPreview(adapter.lastText)].filter(Boolean), { reply: adapter.lastText })
      }
      let plan: PlanArtifact
      try {
        plan = oma.createPlanArtifact(preview)
      } catch (error) {
        throw new CoordinatorError('plan_invalid', `The coordinator returned a plan that cannot run: ${(error as Error).message}`, [], { cause: error })
      }
      return assertRunnablePlan(plan, input.agents.map((a) => a.name))
    })
  }

  /**
   * Answer the person. A quick question gets an answer; new work becomes a new
   * workline or goes to an existing one, and the message says which. The
   * coordinator never does the work itself.
   */
  async reply(input: ReplyInput): Promise<CoordinatorReply> {
    const names = input.agents.map((a) => a.name)
    const ids = input.worklines.map((w) => w.id)
    const system = [
      'You are the coordinator of a project. You talk with the person who owns it and route work; you never do the work yourself.',
      'Answer a quick question directly. When the person asks for new work, open a new workline, or hand it to an existing workline when one already covers it. In your message say which workline and which agent you handed it to.',
      'Reply in the language of the person. Reply with one JSON object only, no prose and no code fence:',
      '{"action":"answer","message":string}',
      '{"action":"new_workline","message":string,"workline":{"title":string,"brief":string,"agent":string}}',
      '{"action":"assign","message":string,"worklineId":string,"instruction":string}',
    ].join('\n')
    const prompt = [
      '## Project goal',
      input.goal,
      '',
      '## Worklines',
      ...(input.worklines.length > 0
        ? input.worklines.map((w) => `- ${w.id}: ${w.title} [${w.status}${w.agent ? `, ${w.agent}` : ''}]`)
        : ['(none yet)']),
      '',
      '## Agents for new worklines',
      ...rosterLines(input.agents),
      ...materialsSection(input.materials),
      ...(input.history && input.history.length > 0
        ? ['', '## Conversation so far', ...input.history.map((t) => `${t.role === 'user' ? 'Person' : 'Coordinator'}: ${t.text}`)]
        : []),
      '',
      '## The person says',
      input.message,
    ].join('\n')
    const text = await this.ask({ system, prompt, readDirs: readDirsFor(input.materials), ...(input.signal ? { signal: input.signal } : {}) })
    const reply = parseObject(text, 'reply')
    if (!nonEmptyString(reply.message)) throw unusable('The coordinator\'s reply had no message.', text)
    const message = reply.message.trim()
    if (reply.action === 'answer') return { action: 'answer', message }
    if (reply.action === 'new_workline') {
      const w = reply.workline as Record<string, unknown> | undefined
      if (!w || !nonEmptyString(w.title) || !nonEmptyString(w.brief) || typeof w.agent !== 'string' || !names.includes(w.agent)) {
        throw unusable('The coordinator opened a workline without a title, a brief, or a known agent.', text)
      }
      return { action: 'new_workline', message, workline: { title: w.title.trim(), brief: w.brief.trim(), agent: w.agent } }
    }
    if (reply.action === 'assign') {
      if (typeof reply.worklineId !== 'string' || !ids.includes(reply.worklineId) || !nonEmptyString(reply.instruction)) {
        throw unusable('The coordinator handed work to an unknown workline or gave no instruction.', text)
      }
      return { action: 'assign', message, worklineId: reply.worklineId, instruction: reply.instruction.trim() }
    }
    throw unusable(`The coordinator's reply had an unknown action.`, text)
  }

  /** The result card once the worklines are finished: Markdown, opening with the answer to the goal. */
  async summarize(input: { readonly goal: string; readonly worklines: readonly WorklineSnapshot[]; readonly signal?: AbortSignal }): Promise<string> {
    const deliverables = input.worklines.flatMap((w) => w.deliverables ?? [])
    const system = [
      'You are the coordinator of a project, reporting the result to the person who owns it.',
      'Write Markdown in the language of the goal. Open with the answer to the goal in one or two sentences, then the key evidence, then gaps, then the list of deliverables.',
      'Open the deliverables yourself with your read-only tools. Never modify them.',
    ].join('\n')
    const prompt = [
      '## Goal',
      input.goal,
      '',
      '## Worklines',
      ...input.worklines.map((w) => [
        `- ${w.title} (${w.id}): ${w.status}${w.agent ? ` on ${w.agent}` : ''}`,
        ...(w.deliverables ?? []).map((d) => `  - ${d}`),
      ].join('\n')),
    ].join('\n')
    const text = await this.ask({ system, prompt, readDirs: readDirsFor(deliverables), ...(input.signal ? { signal: input.signal } : {}) })
    if (text === '') throw new CoordinatorError('reply_invalid', 'The coordinator wrote an empty summary.')
    return text
  }

  /** Judge one deliverable against a checklist, with a reason per item. */
  async review(input: ReviewInput): Promise<ReviewVerdict> {
    if (input.checklist.length === 0) return { pass: true, results: [] }
    const system = [
      'You are a strict reviewer. A checklist item passes only if the deliverable clearly meets it.',
      'Open the deliverable yourself with your read-only tools. Never modify it.',
      'Reply with one JSON object only, no prose and no code fence: {"results":[{"item":number,"pass":boolean,"why":string}]} with one entry per checklist item.',
    ].join('\n')
    const prompt = [
      '## Deliverable',
      input.deliverable,
      ...(input.brief?.trim() ? ['', '## What it was meant to do', input.brief.trim()] : []),
      '',
      '## Checklist',
      ...input.checklist.map((item, i) => `${i + 1}. ${item}`),
    ].join('\n')
    const text = await this.ask({ system, prompt, readDirs: [dirname(input.deliverable)], outputSchema: REVIEW_SCHEMA, ...(input.signal ? { signal: input.signal } : {}) })
    const reply = parseObject(text, 'review')
    const raw = Array.isArray(reply.results) ? (reply.results as Record<string, unknown>[]) : undefined
    if (!raw) throw unusable('The review had no "results" list.', text)
    const results = input.checklist.map((criterion, i) => {
      // Match by item number; fall back to position only for an entry that carries no number.
      const entry = raw.find((r) => r?.item === i + 1) ?? (raw[i] !== undefined && raw[i]?.item === undefined ? raw[i] : undefined)
      if (!entry || typeof entry.pass !== 'boolean') {
        throw unusable(`The review left out checklist item ${i + 1}.`, text)
      }
      return { criterion, pass: entry.pass, why: typeof entry.why === 'string' ? entry.why.trim() : '' }
    })
    return { pass: results.every((r) => r.pass), results }
  }

  /** A short project name for the goal, in the goal's language. */
  async suggestProjectName(goal: string, signal?: AbortSignal): Promise<string> {
    const text = await this.ask({
      system: 'You name projects. Reply with the name only: at most 40 characters, in the language of the goal, no quotes, no punctuation at the end.',
      prompt: `## Goal\n${goal}`,
      ...(signal ? { signal } : {}),
    })
    const name = (text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '')
      .replace(/^[#*\s>-]+/, '')
      .replace(/^["'“”「『]+|["'“”」』]+$/g, '')
      .trim()
      .slice(0, Math.min(80, MAX_NAME_LENGTH))
      .trim()
    if (name === '') throw new CoordinatorError('reply_invalid', 'The coordinator suggested an empty name.')
    return name
  }

  /** The template that fits the goal best, or `null` when none fits. */
  async recommendTemplate(goal: string, templates: readonly TemplateChoice[], signal?: AbortSignal): Promise<TemplateRecommendation> {
    if (templates.length === 0) return { templateId: null, reason: '' }
    const text = await this.ask({
      system: [
        'You pick the project template that fits a goal, or none when no template fits well.',
        'Reply with one JSON object only, no prose and no code fence: {"templateId": string | null, "reason": string}. Write the reason in one sentence, in the language of the goal.',
      ].join('\n'),
      prompt: ['## Goal', goal, '', '## Templates', ...templates.map((t) => `- ${t.id} (${t.name}): ${t.description}`)].join('\n'),
      outputSchema: recommendationSchema(templates.map((t) => t.id)),
      ...(signal ? { signal } : {}),
    })
    const reply = parseObject(text, 'template recommendation')
    const id = reply.templateId
    if (id !== null && (typeof id !== 'string' || !templates.some((t) => t.id === id))) {
      throw unusable('The coordinator recommended a template that does not exist.', text)
    }
    return { templateId: id, reason: typeof reply.reason === 'string' ? reply.reason.trim() : '' }
  }
}
