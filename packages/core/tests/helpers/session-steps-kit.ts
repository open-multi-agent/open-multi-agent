/**
 * What the tests of step lists share with the child process they start, which is
 * why nothing here may import Vitest: telling which step a request is about, and a
 * place to keep a list in.
 */

import { decode, encode } from '../../src/session/encoding.js'
import type { RunProgress } from '../../src/session/step-agent.js'
import type { StepProgress } from '../../src/session/step-engine.js'
import type { Step, StepStands, StepToolContext, StepsChange, StoredStep } from '../../src/session/steps.js'
import type { ToolContext } from '../../src/session/types.js'
import { resultsIn, type WireMessage } from './session-kit.js'

/** A step for agent `p`. */
export const step = (title: string, more: Partial<Step> = {}): Step =>
  ({ title, description: `do ${title}`, assignee: 'p', ...more })

/** What a tool is told in a list. */
export const contextOf = (context: ToolContext): StepToolContext => context as unknown as StepToolContext

/** What a request is about, read from the words in it as a model would. */
export interface About {
  /** The title of the step. */
  readonly step: string
  /** What its agent was given to begin with. */
  readonly prompt: string
  /** And what others said of its answer, when they did not accept it. */
  readonly critiques: string
  /** Tools it has used since. */
  readonly used: number
  /** How often it has been asked since. */
  readonly turns: number
  /** Asked to verify the answer of another agent, or to improve its own. */
  readonly role: 'doing' | 'verifying' | 'improving'
}

export function about(messages: readonly WireMessage[]): About {
  const said = messages.map(({ content }) => content.map(({ text }) => text ?? '').join(''))
  const [prompt = ''] = said
  const again = said.reduce((last, text, i) => text.includes('## Reviewer critiques to address') ? i : last, -1)
  const since = messages.slice(again + 1)
  return {
    step: /^# Task: (.*)$/m.exec(prompt)?.[1] ?? '',
    prompt,
    critiques: said[again] ?? '',
    used: resultsIn(since),
    turns: since.filter(({ role }) => role === 'assistant').length,
    role: prompt.includes('## Your verdict') ? 'verifying' : again >= 0 ? 'improving' : 'doing',
  }
}

/** Keeps a list as a store would: as text, and only what text can hold exactly. Every change has to be one. */
export class Shelf {
  readonly #steps = new Map<string, string>()
  /** Every change in turn, as `A waiting, B waiting !` with a mark for those that had to be flushed. */
  readonly changes: string[] = []

  constructor(steps: readonly StoredStep[] = []) {
    for (const step of steps) this.#steps.set(step.id, encode(step, 'step'))
  }

  readonly save = ({ steps, flush }: StepsChange): void => {
    const texts = steps.map((step) => [step.id, encode(step, 'step')] as const)
    if (texts.every(([id, text]) => this.#steps.get(id) === text)) throw new Error(`This changes nothing: ${stands(steps)}`)
    for (const [id, text] of texts) this.#steps.set(id, text)
    this.changes.push(`${stands(steps)}${flush ? ' !' : ''}`)
  }

  /** What a program that starts now would find. */
  get stored(): StoredStep[] {
    return [...this.#steps.values()].map((text) => decode<StoredStep>(text))
  }

  /** And what it would find if it did not know the engine that wrote it. */
  get bare(): StoredStep[] {
    return this.stored.map(({ progress: _, ...step }) => step)
  }

  of(id: string): StoredStep | undefined {
    return this.stored.find((step) => step.id === id)
  }
}

/** `A done, B waiting` */
export function stands(steps: readonly Pick<StepStands, 'id' | 'state'>[]): string {
  return steps.map(({ id, state }) => `${id} ${state}`).join(', ')
}

/** What was stored of a step that is under way: how many of its runs are done, and how far the next one got. */
export function progressOf({ progress = [] }: Pick<StoredStep, 'progress'>): { done: number; run?: RunProgress } {
  const runs = progress as StepProgress
  const done = runs.filter((run) => run !== null && 'output' in run).length
  const last = runs.at(-1)
  return { done, ...(last && !('output' in last) ? { run: last } : {}) }
}

/** Our ids of the calls a step was waiting for, by whether their result had been stored. */
export function callsIn(step: Pick<StoredStep, 'progress'>): { finished: string[]; open: string[] } {
  const { loop, callIds = [] } = progressOf(step).run ?? {}
  const has = (i: number): boolean => loop!.pendingToolCalls![i]!.commit !== undefined
  return { finished: callIds.filter((_, i) => has(i)), open: callIds.filter((_, i) => !has(i)) }
}

// ---------------------------------------------------------------------------
// A list for programs that get killed
// ---------------------------------------------------------------------------

/** Two strands that meet at the end. In one of them a step waits for a person. */
export const LIST: readonly Step[] = [
  step('a'),
  step('b'),
  step('c', { assignee: 'q', dependsOn: ['a', 'b'] }),
  step('ask'),
  step('told', { dependsOn: ['ask'] }),
  step('end', { assignee: 'q', dependsOn: ['c', 'told'] }),
]

/** What was stored, out of a file that has one change per line. A last line without an end was never written. */
export function listIn(text: string): StoredStep[] {
  const steps = new Map<string, StoredStep>()
  for (const line of text.split('\n').slice(0, -1)) {
    for (const stored of JSON.parse(line) as StoredStep[]) steps.set(stored.id, stored)
  }
  return [...steps.values()]
}
