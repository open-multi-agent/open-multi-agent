/**
 * @fileoverview A list of steps that somebody has written down: what it looks
 * like, what can be wrong with one, and how each step is kept.
 *
 * Experimental and internal, like everything in this directory. How the steps get
 * done is up to `step-engine.ts`, and what is stored can be read without knowing
 * it, all but {@link StoredStep.progress}.
 */

import { inspect } from 'node:util'
import type { ModelCallUsage } from '../agent/loop-hooks.js'
import { normalizeEgressPolicy } from '../llm/egress.js'
import { BUILT_IN_TOOLS } from '../tool/built-in/index.js'
import type {
  AgentConfig,
  StructuredTraceError,
  ToolCallContext,
  ToolCallDecision,
  ToolDefinition,
  ToolResult,
  ToolResultContent,
  ToolUseContext,
} from '../types.js'
import { decode, encode } from './encoding.js'
import { fromStored as storedCause } from './errors.js'
import type { Recording } from './recording.js'
import { REFUSED_AGENT_FIELDS, type Decision, type SessionAgent } from './types.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any, any>

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

/** One piece of work in a list. */
export interface Step {
  /** What it goes by, for good. Left out, it goes by its title, which then cannot change. */
  readonly id?: string
  readonly title: string
  /** What there is to do, in the words its agent gets. */
  readonly description: string
  /** The name of the agent that does it. */
  readonly assignee: string
  /** The ids of steps that have to be done before it. It is given their results. */
  readonly dependsOn?: readonly string[]
  /**
   * How often it is done over from the start when it fails, unless that can only
   * happen again, as with a wrong key. Without this, not at all. A model call that
   * fails is made again before that, see {@link StepLimits}.
   */
  readonly retries?: number
  /**
   * Others who look at the result. Until they accept it, the step is not done. When
   * they do not, its agent is told why, and improves the result once. Then they look
   * at that.
   */
  readonly verify?: {
    /** Names of agents. */
    readonly by: readonly string[]
    /** How many of them have to accept. Without this, half of them, rounded up. */
    readonly quorum?: number
  }
  /**
   * What the steps after it are given: the text of its answer, unless this says
   * `structured`. Then it is what the agent's `outputSchema` made of the answer.
   */
  readonly pass?: 'text' | 'structured'
}

/**
 * An agent as a step takes it. Unlike in a session, it can be another program.
 * Each step is a conversation of its own, and without `maxTurns` there is no limit
 * to how long it gets. Another program has `timeoutMs` for that, since nobody sees
 * whether it still does something.
 */
export type StepAgent = Omit<SessionAgent, 'onToolCall'> & Pick<AgentConfig, StepAgentField> & {
  readonly onToolCall?: (call: ToolCallContext) => Decision | Promise<Decision>
}

/** What a session refuses and a step can do with. */
type StepAgentField = 'backend' | 'timeoutMs'

/** Why each of the others is refused here, too. */
const REFUSED: Readonly<Record<Exclude<keyof typeof REFUSED_AGENT_FIELDS, StepAgentField>, string>> = {
  history: 'each step is a conversation of its own',
  beforeRun: 'a step can take more than one run, or only the rest of one',
  afterRun: 'a step can take more than one run, or only the rest of one',
  loopDetection: 'steps do not watch for loops yet',
  maxTokenBudget: 'the budget belongs to the list; count with onUsage and refuse in beforeModelCall',
}

export type StepState =
  /** Not begun. */
  | 'waiting'
  /** Begun and not done, also when the list has been stopped or the program died since. */
  | 'working'
  /** Begun, and it waits for a person, see {@link StepToolCall.waitFor}. */
  | 'asking'
  | 'done'
  | 'failed'
  /** Not begun, because a step it comes after failed. */
  | 'skipped'

/** How one step stands. */
export interface StepStands {
  readonly id: string
  readonly title: string
  readonly state: StepState
  /** The answer of its agent. A failed step has one when the others did not accept it. */
  readonly output?: string
  /** What the agent's `outputSchema` made of the answer, as plain JSON data. */
  readonly structured?: unknown
  /** Why it failed or was skipped. */
  readonly error?: StepError
  /**
   * When it is tried again, in milliseconds since the epoch: a model call that has failed
   * for a reason that may pass, or all of it from the start, see {@link Step.retries}.
   * Only while it waits for that.
   */
  readonly retryAt?: number
}

// ---------------------------------------------------------------------------
// What a step does on its way
// ---------------------------------------------------------------------------

/** What a tool is told. Both are the same again when the call is made again after a restart. */
export interface StepToolContext extends ToolUseContext {
  /** The id of the step. */
  readonly step: string
  /**
   * This one call, and no other. Unlike `toolCallId`, which comes from the
   * provider, it is never given twice. A step that begins from the start makes
   * new calls.
   */
  readonly callId: string
}

/** What a step waits for, other than a model or a tool. */
export interface StepWaits {
  /**
   * Wait for something that only a person can give. Meanwhile the step is
   * `asking`, whatever else goes on for it, and another one may begin in its place.
   * Fails when the list ends, and when what it is for is over without the answer.
   */
  waitFor<T>(answer: Promise<T>): Promise<T>
}

/** An agent is about to begin with a step, and knows nothing of what may have been done for it before. */
export interface StepBeginning extends StepWaits {
  readonly step: string
  /** Aborted when the step has to stop, and does not begin any more. */
  readonly abortSignal: AbortSignal
}

/** A call that a model wants, before anything is done about it. */
export interface StepToolAsked {
  readonly step: string
  /** Who wants it: the one who does the step, or one who verifies it. */
  readonly agent: string
  readonly callId: string
}

/** The same, for whoever decides about it. */
export interface StepToolGate extends StepToolAsked {
  /** Aborted when the step has to stop where it is, and nobody waits for the decision any more. */
  readonly abortSignal: AbortSignal
}

/** A tool that is about to begin. */
export interface StepToolCall extends StepToolAsked, StepWaits {
  readonly tool: AnyTool
  /** As the tool gets it. */
  readonly input: unknown
  readonly context: StepToolContext
}

/**
 * Runs a tool, and adds `more` to what it is told. Fails without beginning once the
 * list has been stopped, or the call is over. The step is at work again with this,
 * whatever it waited for. `begin` can have the last word: it is given what calls the
 * tool, and nothing comes between the two.
 */
export type RunTool = (
  more?: Readonly<Record<string, unknown>>,
  begin?: (act: () => Promise<ToolResult<unknown>>) => Promise<ToolResult<unknown>>,
) => Promise<ToolResult<unknown>>

/** What a tool call comes to. Anything that is `settled` is given to the model as it is. */
export type StepToolOutcome = ToolResult<unknown> | { readonly settled: ToolResult<unknown> }

/** A call that the last answer of a model wants, and what the model is given for it, once that is known. */
export interface StepCall extends StepToolAsked {
  readonly tool: string
  readonly input: unknown
  readonly result?: { readonly words: ToolResultContent; readonly ok: boolean }
}

/** A model call, or the start of another program, which asks its models as it likes. */
export interface StepModelCall {
  readonly step: string
  /** Who asks: the one who does the step, or one who verifies it. */
  readonly agent: string
  /**
   * The one it is set to, also before a summary that its `summaryModel` is going to
   * write. Absent for an agent that is another program and does not say.
   */
  readonly model?: string
}

/** What a {@link StepModelCall} cost. */
export interface StepUsage
  extends StepModelCall, Pick<ModelCallUsage, 'purpose' | 'usage' | 'estimated' | 'outcome'> {}

// ---------------------------------------------------------------------------
// How a step is kept
// ---------------------------------------------------------------------------

/** An error as plain data. */
export interface StoredStepError {
  readonly code: StepErrorCode
  readonly message: string
  readonly cause?: StructuredTraceError
}

/** All there is to know about a step: what it says, how it stands, and how far it got. Plain JSON data. */
export interface StoredStep extends Step {
  readonly id: string
  readonly state: StepState
  readonly output?: string
  readonly structured?: unknown
  readonly error?: StoredStepError
  /**
   * What it takes to go on in the middle of the step. Only the engine that wrote
   * it can read it. Without it, the step begins from the start.
   */
  readonly progress?: unknown
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type StepErrorCode =
  /** Its agent failed, see `cause`. */
  | 'STEP_FAILED'
  /** The agent's `maxTurns` was reached without an answer. */
  | 'STEP_MAX_TURNS'
  /** Those who were to verify it did not accept it. */
  | 'STEP_REJECTED'
  /** A step it comes after failed. */
  | 'STEP_SKIPPED'

export class StepError extends Error {
  constructor(
    readonly code: StepErrorCode, readonly step: string, message: string, options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'StepError'
  }
}

export type StepListErrorCode =
  /** It cannot be done as it is written. */
  | 'STEPS_INVALID'
  /** It is another list than the one that was stored. */
  | 'STEPS_CHANGED'
  /** Another list is being done, and there is one at a time. */
  | 'STEPS_UNDER_WAY'

/** Something is wrong with the list, and nothing has been stored or done. */
export class StepListError extends Error {
  /**
   * `problems` names the steps or agents it is about. How steps go together is
   * only looked at when each of them makes sense by itself.
   */
  constructor(readonly code: StepListErrorCode, readonly problems: readonly string[]) {
    super([WRONG[code], ...problems].join(problems.length > 1 ? '\n- ' : ' '))
    this.name = 'StepListError'
  }
}

const WRONG: Readonly<Record<StepListErrorCode, string>> = {
  STEPS_INVALID: 'This list of steps cannot be done.',
  STEPS_CHANGED: 'This is not the list of steps that was stored.',
  STEPS_UNDER_WAY: 'Another list of steps is being done.',
}

// ---------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------

/**
 * The steps to go on with: those that were stored, or else the ones given, which
 * have not begun then. When there are both they have to be the same steps, and
 * what was stored about them counts. Without `agents` nobody asks yet whether
 * everybody is there that the steps need.
 *
 * @throws StepListError
 */
export function prepareSteps({ steps, stored = [], agents, again = false }: {
  readonly steps?: readonly Step[]
  readonly stored?: readonly StoredStep[]
  readonly agents?: readonly StepAgent[]
  readonly again?: boolean
}): readonly StoredStep[] {
  refuse([...agentProblems(agents ?? []), ...(steps ?? []).flatMap(fieldProblems)])
  const given = steps?.map(asStored)
  const list = stored.length > 0 ? stored : given ?? []
  refuse([
    ...((given ?? list).length === 0 ? ['There are no steps.'] : []),
    ...listProblems(given ?? []),
    // The others do not need their agents any more.
    ...list.filter((step) => agents && (isOpen(step) || (again && step.state !== 'done')))
      .flatMap((step) => needProblems(step, agents!)),
  ])
  if (given && list === stored) checkSame(given, stored)
  return list
}

function refuse(problems: readonly string[]): void {
  if (problems.length > 0) throw new StepListError('STEPS_INVALID', [...new Set(problems)])
}

/** There is more to do for it. */
export function isOpen({ state }: { readonly state: StepState }): boolean {
  return state === 'waiting' || state === 'working' || state === 'asking'
}

/** Out of the caller's reach. */
function asStored({ id, title, description, assignee, dependsOn, retries, verify, pass }: Step): StoredStep {
  return {
    id: id ?? title,
    title,
    description,
    assignee,
    ...(dependsOn?.length ? { dependsOn: [...new Set(dependsOn)] } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(verify !== undefined ? { verify: {
      by: [...verify.by],
      ...(verify.quorum !== undefined ? { quorum: verify.quorum } : {}),
    } } : {}),
    ...(pass !== undefined ? { pass } : {}),
    state: 'waiting',
  }
}

const STEP_FIELDS: Readonly<Record<keyof Step, true>> = {
  id: true, title: true, description: true, assignee: true, dependsOn: true, retries: true, verify: true, pass: true,
}
const VERIFY_FIELDS: Readonly<Record<keyof NonNullable<Step['verify']>, true>> = { by: true, quorum: true }

/** What is wrong with a step whatever the others are. It may be anything, such as what a model has written. */
function fieldProblems(given: Step | null, index: number): string[] {
  const step: Partial<Step> = given ?? {}
  const { id, title, dependsOn = [], retries = 0, verify, pass = 'text' } = step
  const name = `Step ${shown(id || title || `no. ${index + 1}`)}`
  const problems: string[] = []
  const need = (what: string, value: unknown, fits: boolean): void => {
    if (!fits) problems.push(`${name} has to have ${what}, and not ${shown(value)}.`)
  }
  for (const field of ['id', 'title', 'description', 'assignee'] as const) {
    const value: unknown = step[field]
    if (field === 'id' && value === undefined) continue
    if (typeof value !== 'string' || value.trim() === '') problems.push(`${name} has no ${field}.`)
  }
  for (const field of [...unknownIn(step, STEP_FIELDS), ...unknownIn(verify, VERIFY_FIELDS).map((other) => `verify.${other}`)]) {
    problems.push(`${name} has ${quoted(field)}, which is nothing a step can have.`)
  }
  need('a list of ids in dependsOn', dependsOn, areNames(dependsOn))
  need('a whole number of retries, 0 or more', retries, Number.isSafeInteger(retries) && retries >= 0)
  need('"text" or "structured" in pass', pass, pass === 'text' || pass === 'structured')
  if (verify !== undefined) {
    const { by, quorum = 1 }: Partial<NonNullable<Step['verify']>> = verify ?? {}
    const voters = areNames(by) ? by.length : 0
    need('a list of agents in verify.by', by, voters > 0)
    if (voters > 0 && !(Number.isSafeInteger(quorum) && quorum >= 1 && quorum <= voters)) {
      problems.push(`${name} is verified by ${voters}, so its quorum cannot be ${shown(quorum)}.`)
    }
  }
  return problems
}

function unknownIn(given: object | undefined, known: object): string[] {
  return Object.entries(given ?? {})
    .filter(([field, value]) => value !== undefined && !Object.hasOwn(known, field))
    .map(([field]) => field)
}

function areNames(list: unknown): list is readonly string[] {
  return Array.isArray(list) && list.every((name) => typeof name === 'string')
}

/** What is wrong with how the steps go together. */
function listProblems(steps: readonly StoredStep[]): string[] {
  const ids = steps.map(({ id }) => id)
  const circle = circleIn(steps)
  return [
    ...repeated(ids).map((id) => `More than one step goes by ${quoted(id)}. Without an id, a step goes by its title.`),
    ...steps.flatMap(({ id, dependsOn = [] }) => dependsOn
      .filter((other) => !ids.includes(other))
      .map((other) => `Step ${quoted(id)} comes after ${quoted(other)}, but there is no such step.`)),
    ...(circle.length === 1 ? [`Step ${quoted(circle[0]!)} waits for itself.`] : []),
    ...(circle.length > 1 ? [`Steps ${listed(circle)} wait for each other, so none of them could begin.`] : []),
  ]
}

/** What a step needs from the agents and does not find. */
function needProblems({ id, assignee, verify, pass }: StoredStep, agents: readonly StepAgent[]): string[] {
  const find = (name: string): StepAgent | undefined => agents.find((agent) => agent.name === name)
  const agent = find(assignee)
  return [
    ...(agent ? [] : [`Step ${quoted(id)} is for agent ${quoted(assignee)}, but there is no such agent.`]),
    ...(verify?.by ?? []).filter((name) => !find(name))
      .map((name) => `Step ${quoted(id)} is verified by agent ${quoted(name)}, but there is no such agent.`),
    ...(pass === 'structured' && agent && !agent.outputSchema
      ? [`Step ${quoted(id)} passes on a structured result, but agent ${quoted(assignee)} has no outputSchema.`]
      : []),
  ]
}

/** What is wrong with these agents, whatever they are to do. */
export function agentProblems(agents: readonly StepAgent[]): string[] {
  return [
    ...repeated(agents.map(({ name }) => name)).map((name) => `More than one agent goes by ${quoted(name)}.`),
    ...(agents.some(({ name }) => !name) ? ['There is an agent without a name.'] : []),
    ...agents.flatMap((agent) => {
      const name = quoted(agent.name)
      const tools = [...BUILT_IN_TOOLS, ...agent.customTools ?? []].map((tool) => tool.name)
      return [
        ...Object.entries(REFUSED)
          .filter(([field]) => (agent as AgentConfig)[field as keyof AgentConfig] !== undefined)
          .map(([field, why]) => `Agent ${name} sets ${field}, but ${why}.`),
        ...(agent.timeoutMs !== undefined && agent.backend === undefined
          ? [`Agent ${name} sets timeoutMs, but a step may wait for a person; use callTimeoutMs for one model call.`]
          : []),
        ...(agent.model === undefined && agent.backend === undefined ? [`Agent ${name} has no model.`] : []),
        ...repeated(tools).map((tool) => `Agent ${name} has more than one tool called ${quoted(tool)}.`),
        ...egressProblems(agent),
      ]
    }),
  ]
}

function egressProblems({ name, egressPolicy }: StepAgent): string[] {
  try {
    normalizeEgressPolicy(egressPolicy)
    return []
  } catch (error) {
    return [`Agent ${quoted(name)} has an egressPolicy that cannot be used: ${(error as Error).message}`]
  }
}

/** Steps are told apart by their ids alone, and nobody guesses which one may have become which. */
function checkSame(given: readonly StoredStep[], stored: readonly StoredStep[]): void {
  const missing = stored.filter(({ id }) => !given.some((step) => step.id === id))
  const added = given.filter(({ id }) => !stored.some((step) => step.id === id))
  if (missing.length + added.length === 0) return
  throw new StepListError('STEPS_CHANGED', [
    ...(missing.length > 0 ? [`Stored, but not in this list: ${listed(missing.map(({ id }) => id))}.`] : []),
    ...(added.length > 0 ? [`In this list, but not stored: ${listed(added.map(({ id }) => id))}.`] : []),
    ...([...missing, ...added].some(({ id, title }) => id === title)
      ? ['A step without an id goes by its title, so with another title it is another step.']
      : []),
  ])
}

/** The steps that wait for each other, whoever else waits for them. */
function circleIn(steps: readonly StoredStep[]): string[] {
  for (let left = steps; ;) {
    const ids = new Set(left.map(({ id }) => id))
    const needed = new Set(left.flatMap(({ dependsOn = [] }) => dependsOn))
    const rest = left.filter(({ id, dependsOn = [] }) => needed.has(id) && dependsOn.some((other) => ids.has(other)))
    if (rest.length === left.length) return [...ids]
    left = rest
  }
}

function repeated(names: readonly string[]): string[] {
  return [...new Set(names.filter((name, i) => names.indexOf(name) !== i))]
}

function quoted(name: string): string {
  return JSON.stringify(name)
}

function listed(names: readonly string[]): string {
  return names.map(quoted).join(', ')
}

/** Whatever it is. */
function shown(value: unknown): string {
  return typeof value === 'string' ? quoted(value) : inspect(value, { breakLength: Infinity })
}

// ---------------------------------------------------------------------------
// From what is stored
// ---------------------------------------------------------------------------

/** What others have been given in place of what is stored. */
const copies = new WeakMap<object, unknown>()

/** A copy, and the same one each time: it can be big, and with each change of the list somebody is shown all of its steps. */
function copyOnce(stored: unknown): unknown {
  if (typeof stored !== 'object' || stored === null) return stored
  if (!copies.has(stored)) copies.set(stored, jsonCopy(stored, 'structured'))
  return copies.get(stored)
}

/** How a step stands, for whoever wants to know. `error` is the one that was thrown, if it still is at hand. */
export function standsOf(
  { id, title, state, output, structured, error }: StoredStep, thrown?: StepError,
): StepStands {
  return {
    id,
    title,
    state,
    ...(output !== undefined ? { output } : {}),
    ...(structured !== undefined ? { structured: copyOnce(structured) } : {}),
    ...(error !== undefined ? { error: thrown ?? fromStored(id, error) } : {}),
  }
}

/** What the steps after it are given. Without any text the engine would not even tell them that it is done. */
export function handedDown({ pass, output, structured }: StoredStep): string {
  return pass === 'structured' ? JSON.stringify(structured) : output || '(This task is done. There is no answer to it.)'
}

/** Exactly the same, or an error: what JSON would quietly change cannot be stored either. */
export function jsonCopy(value: unknown, what: string): unknown {
  return decode(encode(value, what))
}

function fromStored(step: string, { code, message, cause }: StoredStepError): StepError {
  return new StepError(code, step, message, cause && { cause: storedCause(cause) })
}

// ---------------------------------------------------------------------------
// Doing them
// ---------------------------------------------------------------------------

export interface StepsChange {
  /**
   * The steps that are new or changed, each of them whole. The first change of a
   * list has all of its steps, in the order they are to be kept in.
   */
  readonly steps: readonly StoredStep[]
  /** The calls that one run of an agent waits for, when it is that run that has got further. */
  readonly calls?: readonly StepCall[]
  /**
   * Return only when this, and everything before it, would survive a power cut.
   * Otherwise it is enough that it survives the death of the process.
   */
  readonly flush: boolean
}

/** How much goes on at once, and how long things may take. */
export interface StepLimits {
  /**
   * Steps that are at work at the same time. One that waits for a person does not
   * count, until it asks its model again.
   */
  readonly atOnce: number
  /** A model call fails after this long without a sign of life from the provider. */
  readonly idleTimeoutMs: number
  /** How long tools and other programs that were told to stop are waited for. */
  readonly stopWaitMs: number
  /**
   * Waits before a failed model call is made again, when what was wrong may pass,
   * such as a lost network or a provider that is overloaded. Their number is how
   * often. When the provider says how long to wait, it is that long instead. A step
   * that is done over waits up to the first of them, and up to twice as long each
   * further time.
   */
  readonly retryDelaysMs: readonly number[]
}

export interface RunStepsOptions {
  /** Left out, the list that was stored goes on. */
  readonly steps?: readonly Step[]
  readonly agents: readonly StepAgent[]
  /** What `save` has been given so far, in the order of the list. Nothing for a new one. */
  readonly stored?: readonly StoredStep[]
  /**
   * Begin again with the steps that failed, and with those that were skipped
   * because of them. Without this they stay as they are, which is what going on
   * after a crash is about.
   */
  readonly again?: boolean
  /**
   * Keeps what has changed, all of it or nothing. It is given one change at a
   * time, and only when there is one, so each is a step forward. When it fails the
   * list ends, as if it had been stopped.
   */
  readonly save: (change: StepsChange) => void | Promise<void>
  /** Stops the list. Model calls are cancelled at once, tools get a few seconds. */
  readonly abortSignal?: AbortSignal
  /**
   * Asked before every model call, summaries, verdicts, and repeated ones included,
   * and before each start of an agent that is another program. Only a call that the
   * provider has refused because of its response format is made once more without
   * asking. When this throws, that call is not made, and no other is allowed from
   * then on. The list ends with this error once the answers and tools under way are
   * done. It does not wait for a person, if that is what {@link StepToolCall.waitFor}
   * is used for.
   */
  readonly beforeModelCall?: (call: StepModelCall) => void | Promise<void>
  /**
   * Told what each model call cost, also when it failed or was cancelled, and
   * waited for. When it throws, the list ends with this error.
   */
  readonly onUsage?: (usage: StepUsage) => void | Promise<void>
  /**
   * Called each time an agent begins with a step and knows nothing of the time before.
   * That is not so when it goes on from where it was, or improves its result, unless
   * it is another program. What this returns is put after what there is to do, in the
   * first message, which is never shortened.
   */
  readonly beforeStep?: (beginning: StepBeginning) => Promise<string | undefined>
  /**
   * Asked about each call that has no result, when an agent goes on from where it was
   * and before anything else is done about the call. Whatever this returns is what
   * came of it, even when the tool is not there any more.
   */
  readonly cameOf?: (call: StepCall & Pick<StepToolGate, 'abortSignal'>) => Promise<StepCall['result']>
  /** Asked before each tool call in place of the `onToolCall` of the agent, and bound by the same rules. */
  readonly onToolCall?: (call: StepToolGate, context: ToolCallContext) => ToolCallDecision | Promise<ToolCallDecision>
  /**
   * Called in place of every tool, at the last moment: its input has been checked
   * and `onToolCall` has allowed it. `run` is the tool itself. Agents that are other
   * programs use their own tools, which do not come through here.
   */
  readonly aroundTool?: (call: StepToolCall, run: RunTool) => Promise<StepToolOutcome>
  /** Told whenever a step has come to another state and that is stored. An error it throws is ignored. */
  readonly onStep?: (step: StepStands) => void
  /** Told when a step waits before it asks its model again or begins from the start once more, until `at`, and with nothing when that is over. */
  readonly onWait?: (step: string, at?: number) => void
  readonly limits?: Partial<StepLimits>
  /** Keeps what the models of these steps are told, and how the steps go on. */
  readonly recording?: Recording
}

export interface StepsResult {
  /** Every step is done. */
  readonly ok: boolean
  /** As they were last stored, in the order of the list. */
  readonly steps: readonly StepStands[]
  /**
   * Why the list ended while there was more to do: it was stopped, could not be
   * stored, or could ask no more. It can go on from `stored`. Absent when it went
   * as far as the steps themselves let it.
   */
  readonly error?: Error
}
