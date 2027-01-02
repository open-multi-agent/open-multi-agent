/**
 * @fileoverview The one who listens in the session of a team. It answers by itself,
 * or writes down steps for the others, and it has two tools of its own for that.
 * The steps go on beside it, so it can be talked to in the meantime.
 */

import { z } from 'zod'
import { resolveGrantedToolDefinitions } from '../tool/grants.js'
import { ToolRegistry } from '../tool/framework.js'
import { BUILT_IN_TOOLS } from '../tool/built-in/index.js'
import type { ToolResult } from '../types.js'
import type { ListRecord } from './store.js'
import { StepListError, type Step, type StepStands } from './steps.js'
import { SessionError, type SessionAgent, type Team, type TeamAgent, type Tool } from './types.js'

/** What the tools of the lead need from the session. */
export interface StepsOfSession {
  /**
   * Store a list and begin with it, or take up the one at hand if it has the same
   * steps. Called again with the same `callId`, it only says once more what it did.
   *
   * @throws StepListError when something is wrong with the list, or another one is under way.
   */
  begin(callId: string, steps: readonly Step[], abortSignal?: AbortSignal): Promise<Begun>
  /** The newest list. */
  list(): Listed | undefined
}

export interface Listed {
  readonly state: ListRecord['state']
  readonly steps: readonly StepStands[]
  /** When it is done. */
  readonly doneAt?: number
}

export interface Begun {
  /** Those that had been done before, and are not done again. */
  readonly kept: readonly string[]
  /** And those of them that say something else now. */
  readonly changed: readonly string[]
  /** These are all there are, so nothing has begun, and this is what had come of them. */
  readonly before?: Listed
}

/** To see a plan before anything is done, suspend this one in the lead's `onToolCall`. */
export const START_STEPS = 'start_steps'
export const CHECK_STEPS = 'check_steps'

const MAX_STEPS = 200
/** Of what the lead is told of a list, in characters. */
const MAX_REPORT = 100_000
const MAX_ABOUT = 140

// ---------------------------------------------------------------------------
// Who it is
// ---------------------------------------------------------------------------

/** What a made lead takes from an agent: all of how its model is asked, and nothing of who it is or may do. */
const TAKEN = {
  model: true, provider: true, adapter: true, apiKey: true, baseURL: true, region: true, fetch: true,
  egressPolicy: true, extraBody: true, thinking: true, maxTokens: true, callTimeoutMs: true, contextStrategy: true,
  preserveReasoningAsText: true, compressReasoningText: true, parallelToolCalls: true,
  name: false, description: false, capabilities: false, costTier: false, latencyClass: false, permissionBoundary: false,
  systemPrompt: false, customTools: false, tools: false, disallowedTools: false, toolPreset: false, onToolCall: false,
  credentials: false, shellExecutor: false, cwd: false, maxTurns: false, maxToolOutputChars: false,
  compressToolResults: false, temperature: false, topP: false, topK: false, minP: false,
  frequencyPenalty: false, presencePenalty: false, outputSchema: false, outputSchemaMode: false,
} as const satisfies Record<keyof SessionAgent, boolean>

const PROMPT = `You lead a team. Somebody talks to you, and only to you.

Answer by yourself whatever you can answer well. When the work is better divided among the others, use the tool ${START_STEPS}: it names them and says what each can do. They do not see this conversation, so each description has to say all that is needed.

The steps are done while you go on. Say in a few words that they have begun, and end your turn. Do not wait for them, and do not guess what will come of them. A new message tells you when all of them are done. Then answer from their results, and say so when something is missing or has failed. If more is needed, start more steps.

When you are asked how far it is, use ${CHECK_STEPS}.`

export interface Lead {
  /** The agent that listens, with its tools. */
  readonly agent: SessionAgent
  /** What it starts has no team, so this is what such a session is like when nobody says. */
  readonly alone: SessionAgent
}

/** Who leads the team. Nobody when all in it are external agents, and then it can only do lists of steps. */
export function leadOf({ agents, lead }: Team, steps: StepsOfSession): Lead | undefined {
  const alone = lead ?? madeFrom(agents)
  if (!alone) return undefined
  if ((alone as TeamAgent).backend) throw unfit(`"${alone.name}" cannot lead, because an external agent takes one text at a time, not a conversation.`)
  const own = alone.customTools ?? []
  const taken = own.find(({ name }) => name === START_STEPS || name === CHECK_STEPS)
  if (taken) throw unfit(`"${alone.name}" has a tool "${taken.name}", and a lead is given one of that name.`)
  return {
    alone,
    agent: { ...alone, ...(lead ? {} : { systemPrompt: PROMPT }), customTools: [...own, startSteps(agents, steps), checkSteps(steps)] },
  }
}

function madeFrom(agents: readonly TeamAgent[]): SessionAgent | undefined {
  const like = agents.find(({ backend }) => !backend)
  if (!like) return undefined
  return { ...Object.fromEntries(Object.entries(like).filter(([field]) => (TAKEN as Record<string, boolean>)[field])), name: 'lead' }
}

function unfit(message: string): SessionError {
  return new SessionError('SESSION_AGENT_UNSUPPORTED', message)
}

/** One line for each, as the model is to know them. */
function about({ name, description, systemPrompt, capabilities = [], ...agent }: TeamAgent): string {
  const registry = new ToolRegistry()
  for (const tool of BUILT_IN_TOOLS) registry.register(tool)
  for (const tool of agent.customTools ?? []) registry.register(tool as never, { runtimeAdded: true })
  const tools = resolveGrantedToolDefinitions(registry, {
    toolPreset: agent.toolPreset, allowedTools: agent.tools, disallowedTools: agent.disallowedTools,
  }, { warnOnConflict: false }).map((tool) => tool.name)
  const what = (description ?? systemPrompt?.split(/\r?\n/, 1)[0] ?? '').trim()
  return [
    `- ${JSON.stringify(name)}`,
    what && `: ${what.length > MAX_ABOUT ? `${what.slice(0, MAX_ABOUT)}…` : what}`,
    capabilities.length > 0 && ` Good at: ${capabilities.join(', ')}.`,
    tools.length > 0 && ` Tools: ${tools.join(', ')}.`,
  ].filter(Boolean).join('')
}

// ---------------------------------------------------------------------------
// What it can do
// ---------------------------------------------------------------------------

function startSteps(agents: readonly TeamAgent[], steps: StepsOfSession): Tool<{ steps: Step[] }> {
  const names = agents.map(({ name }) => name) as [string, ...string[]]
  return {
    name: START_STEPS,
    description: [
      'Have others do some steps. It returns when they have begun. A new message tells you when all of them are done, once you have ended your turn. '
      + 'So do not wait for them or check again and again: say that they have begun, and end your turn. '
      + 'Steps that do not wait for each other are done at the same time. Use as few as the work needs. '
      + 'If steps failed or were stopped, pass all steps of that list once more, with the same ids, to go on with it: those that are done are kept.',
      'They can be done by:',
      ...agents.map(about),
    ].join('\n'),
    consequential: false,
    inputSchema: z.object({
      steps: z.array(z.object({
        id: z.string().optional().describe('What the step goes by. Without it, its title.'),
        title: z.string(),
        description: z.string().describe('All there is to know for whoever does it, and what is to come of it.'),
        assignee: z.enum(names),
        dependsOn: z.array(z.string()).optional().describe('Ids of the steps whose results it needs.'),
      }).strict()).min(1).max(MAX_STEPS),
    }).strict(),
    async execute({ steps: list }, { callId, abortSignal }) {
      let begun: Begun
      try {
        begun = await steps.begin(callId, list, abortSignal)
      } catch (error) {
        // For the model to put right. Anything else is not its fault.
        if (!(error instanceof StepListError)) throw error
        return { data: error.message, isError: true }
      }
      const { before, kept } = begun
      if (before) return { data: [`Nothing was done now, because all of this had been done before${before.doneAt ? `, at ${new Date(before.doneAt).toISOString()}` : ''}. ${ANEW}`, ...came(before.steps)].join('\n\n') }
      const some = list.length - kept.length
      return { data: `${some === 1 ? 'One step has' : `${some} steps have`} begun. ${BEGUN}${keptAs(begun)}` }
    },
  }
}

const BEGUN = 'A new message will tell you when all is done, once you have ended your turn. Waiting, sleeping, or checking does not bring it any sooner. '
  + 'So do what does not depend on them, then say that they have begun and end your turn.'

const ANEW = 'To have a step done once more, start it with another id.'

function keptAs({ kept, changed }: Begun): string {
  if (kept.length === 0) return ''
  const named = (ids: readonly string[]): string => ids.map((id) => JSON.stringify(id)).join(', ')
  return [
    ` These had been done before, and are not done again: ${named(kept)}.`,
    ...(changed.length > 0 ? [`What you have changed in ${named(changed)} makes no difference.`] : []), ANEW,
  ].join(' ')
}

function checkSteps(steps: StepsOfSession): Tool<{ step?: string }> {
  return {
    name: CHECK_STEPS,
    description: 'See how far the steps are, or, with the id of a step, all that came of it. For when somebody asks, and not to wait for them: a new message tells you when all of them are done.',
    consequential: false,
    inputSchema: z.object({ step: z.string().optional() }).strict(),
    async execute({ step }): Promise<ToolResult<string>> {
      const list = steps.list()
      if (!list) return { data: 'No steps have been started.' }
      if (step === undefined) return { data: standingOf(list) }
      const found = list.steps.find(({ id }) => id === step)
      return found ? { data: cameOf(found) }
        : { data: `There is no step ${JSON.stringify(step)}. There are: ${list.steps.map(({ id }) => JSON.stringify(id)).join(', ')}.`, isError: true }
    },
  }
}

// ---------------------------------------------------------------------------
// What it is told
// ---------------------------------------------------------------------------

const STATE: Readonly<Record<StepStands['state'], string>> = {
  waiting: 'not begun',
  working: 'working',
  asking: 'waits for a person to agree to something',
  done: 'done',
  failed: 'failed',
  skipped: 'not done, because a step it needs failed',
}

/** What came of a list that is over, for the lead to answer from. */
export function reportOf(steps: readonly StepStands[], limit = MAX_REPORT): string {
  const ok = steps.every(({ state }) => state === 'done')
  return [ok ? 'All steps are done.' : 'The steps have ended, and not all of them are done.', ...came(steps, limit)].join('\n\n')
}

/** What came of each, cut to what all of them may take together. */
function came(steps: readonly StepStands[], limit = MAX_REPORT): readonly string[] {
  const parts = steps.map(cameOf)
  const most = share(parts.map(({ length }) => length), limit)
  return parts.map((part, i) => part.length <= most ? part
    : `${part.slice(0, most).replace(/[\ud800-\udbff]$/, '')}…\n(${part.length - most} more characters. Use ${CHECK_STEPS} with the id ${JSON.stringify(steps[i]!.id)} for all of it.)`)
}

/** Where a list is that is not over. */
export function standingOf({ state, steps }: Listed): string {
  const still = state === 'stopped' || state === 'failed'
  const lines = steps.map((one) => `- ${titled(one)}: ${still && (one.state === 'working' || one.state === 'asking') ? 'begun, and not done' : STATE[one.state]}`)
  return [...(still ? [STILL[state]] : []), ...lines].join('\n')
}

const GOES_ON = `They only go on when a person says so, or when you start them once more with the same ids.`
const STILL = {
  stopped: `A person has stopped the steps, and they stand still. ${GOES_ON}`,
  failed: `The steps could not go on, and they stand still. ${GOES_ON}`,
} as const

function cameOf(step: StepStands): string {
  const { state, output, error } = step
  return [`## ${titled(step)}: ${STATE[state]}`, error?.message, output].filter(Boolean).join('\n')
}

function titled({ id, title }: StepStands): string {
  return id === title ? title : `${title} (${id})`
}

/** The length to cut to so that all fit together, and short ones are left whole. */
function share(lengths: readonly number[], limit: number): number {
  let [left, count] = [limit, lengths.length]
  for (const length of [...lengths].sort((a, b) => a - b)) {
    if (length * count > left) return Math.floor(left / count)
    left -= length
    count--
  }
  return Infinity
}
