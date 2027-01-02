/**
 * @fileoverview Whether a list of steps that somebody hands in is the one the
 * session has already, and how that goes on with what they have changed in it.
 */

import { KEEPS_CRASHING, MAX_CRASHES } from './errors.js'
import type { StepRecord, StoredSession, StoredStepRecord } from './store.js'
import { StepListError, type Step, type StoredStep } from './steps.js'

export type Match =
  /** The session has nothing like it, or nothing that anybody would go on with. */
  | { readonly as: 'new' }
  /** It is being done, or has been. */
  | { readonly as: 'same' }
  /** It had come to rest before it was done, and goes on with these. */
  | { readonly as: 'again'; readonly steps: readonly StepRecord[] }
  /**
   * It has taken the program down too often, and only goes on when somebody says so.
   * Handing it in may be what every program does that is started again. Until then
   * these are kept, with what somebody may have changed to mend it.
   */
  | { readonly as: 'held'; readonly steps: readonly StepRecord[] }

const ANEW = 'To have all of it done from the start, hand it in with an id that no other list had.'
const GO_ON = 'To go on with the stored one, call goOn().'

/**
 * `given` is checked already, and every step has its id. With a `key` it is the
 * same list whenever that is the same, and what is different in it only counts for
 * steps that are still to be begun. Without one the lists are compared, and nobody
 * guesses: a step that was done must not pass for one that says something else now.
 * What came of a list that is done is found by its key before anybody asks here.
 *
 * @throws StepListError
 */
export function matchList(kept: StoredSession['list'], given: readonly StoredStep[], key: string | undefined): Match {
  if (kept === undefined) return { as: 'new' }
  const { state } = kept
  const held = kept.error?.code === KEEPS_CRASHING
  const sameKey = key !== undefined && kept.named === true && kept.id === key
  if (key !== undefined && !sameKey) {
    if (state !== 'working') return { as: 'new' }
    throw new StepListError('STEPS_UNDER_WAY', [`There is one at a time in a session. Stop that one first, or wait until it is done.`])
  }

  const missing = kept.steps.filter(({ step }) => !given.some(({ id }) => id === step.id)).map(({ step }) => step)
  const added = given.filter(({ id }) => !kept.steps.some(({ step }) => step.id === id))
  if (missing.length + added.length > 0) {
    if (state === 'done') return { as: 'new' }
    throw new StepListError('STEPS_CHANGED', [
      ...(missing.length > 0 ? [`Stored, but not in this list: ${listed(missing)}.`] : []),
      ...(added.length > 0 ? [`In this list, but not stored: ${listed(added)}.`] : []),
      ...([...missing, ...added].some(({ id, title }) => id === title)
        ? ['A step without an id goes by its title, so with another title it is another step.']
        : []),
      `${GO_ON} ${ANEW}`,
    ])
  }

  const changed = kept.steps.filter(({ step }) => !sameWork(step, given.find(({ id }) => id === step.id)!))
  if (!sameKey && changed.length > 0) {
    if (state === 'done') {
      throw new StepListError('STEPS_CHANGED', [`All of them are done, and these say something else now: ${listed(changed.map(({ step }) => step))}.`, ANEW])
    }
    const late = state === 'working' ? changed : changed.filter((one) => !isAhead(one.step) && !(held && isDeadly(one)))
    if (late.length > 0) {
      throw new StepListError('STEPS_CHANGED', [
        `These have been begun already, and say something else now: ${listed(late.map(({ step }) => step))}.`, `${GO_ON} ${ANEW}`,
      ])
    }
  }
  if (state === 'working' || state === 'done') return { as: 'same' }
  return held ? { as: 'held', steps: edited(kept.steps, given) } : { as: 'again', steps: goingOn(kept.steps, given) }
}

/**
 * The steps to go on with: those that failed, and those that were skipped because of
 * them, are to be done from the start. `given`, if there is any, is what they say
 * now, as far as they have not begun. A title is only for people, and always the
 * newest one.
 */
export function goingOn(steps: readonly StepRecord[], given: readonly StoredStep[] = []): readonly StepRecord[] {
  return steps.map(({ step, calls, did }) => {
    const now = given.find(({ id }) => id === step.id)
    // What took the program down may have been mended, so that is not counted on.
    const record = { ...(calls ? { calls } : {}), ...(did ? { did } : {}) }
    if (!isAhead(step)) return { ...record, step: { ...step, title: now?.title ?? step.title } }
    return { ...record, step: { ...saidBy(now ?? step), state: 'waiting' } }
  })
}

/**
 * The steps where they are, with what those say now that can still be changed. One
 * that took the program down is among these, and begins from the start then.
 */
function edited(steps: readonly StoredStepRecord[], given: readonly StoredStep[]): readonly StepRecord[] {
  return steps.map(({ talks: _talks, ...record }) => {
    const { step, calls, did } = record
    const now = given.find(({ id }) => id === step.id)!
    if (isDeadly(record) && !sameWork(step, now)) {
      return { ...(calls ? { calls } : {}), ...(did ? { did } : {}), step: { ...saidBy(now), state: 'waiting' } }
    }
    const { state, output, structured, error, progress } = step
    const stands = {
      state, ...(output !== undefined ? { output } : {}), ...(structured !== undefined ? { structured } : {}),
      ...(error ? { error } : {}), ...(progress !== undefined ? { progress } : {}),
    }
    return { ...record, step: { ...(isAhead(step) ? saidBy(now) : { ...saidBy(step), title: now.title }), ...stands } }
  })
}

/** What somebody wrote, and nothing of what became of it. */
export function saidBy({ id, title, description, assignee, dependsOn, retries, verify, pass }: StoredStep): Step & { readonly id: string } {
  return {
    id, title, description, assignee,
    ...(dependsOn ? { dependsOn } : {}), ...(retries !== undefined ? { retries } : {}), ...(verify ? { verify } : {}), ...(pass ? { pass } : {}),
  }
}

/** The tool that took the program down too often while it was at work for this step. The model would only want it again. */
export function deadlyTool({ lost = [] }: StepRecord): string | undefined {
  return lost.find((name) => lost.filter((other) => other === name).length >= MAX_CRASHES)
}

function isDeadly(record: StepRecord): boolean {
  return (record.crashes ?? 0) >= MAX_CRASHES || deadlyTool(record) !== undefined
}

/** Not begun yet, or to be done from the start. */
function isAhead({ state }: StoredStep): boolean {
  return state === 'waiting' || state === 'failed' || state === 'skipped'
}

/** They ask for the same, whatever they are called and however often they may be tried. */
function sameWork(one: StoredStep, other: StoredStep): boolean {
  const work = ({ description, assignee, dependsOn = [], verify, pass = 'text' }: StoredStep): string => JSON.stringify([
    description, assignee, [...dependsOn].sort(), verify && [[...verify.by].sort(), verify.quorum ?? Math.ceil(verify.by.length / 2)], pass,
  ])
  return work(one) === work(other)
}

function listed(steps: readonly StoredStep[]): string {
  return steps.map(({ id }) => JSON.stringify(id)).join(', ')
}
