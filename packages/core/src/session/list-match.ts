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
const AS_IT_WAS = 'To go on with the stored one, hand it in as it was.'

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
  // The lead has seen to one that has ended, and goOn() is not for that.
  const goOn = state === 'ended' ? AS_IT_WAS : GO_ON
  if (key !== undefined && !sameKey) {
    if (state !== 'working') return { as: 'new' }
    throw new StepListError('STEPS_UNDER_WAY', [`There is one at a time in a session. Stop that one first, or wait until it is done.`])
  }

  const missing = kept.steps.filter(({ step }) => !given.some(({ id }) => id === step.id)).map(({ step }) => step)
  const added = given.filter(({ id }) => !kept.steps.some(({ step }) => step.id === id))
  if (missing.length + added.length > 0) {
    if (state === 'done' || (state === 'ended' && !sameKey)) return { as: 'new' }
    throw new StepListError('STEPS_CHANGED', [
      ...(missing.length > 0 ? [`Stored, but not in this list: ${listed(missing)}.`] : []),
      ...(added.length > 0 ? [`In this list, but not stored: ${listed(added)}.`] : []),
      ...([...missing, ...added].some(({ id, title }) => id === title)
        ? ['A step without an id goes by its title, so with another title it is another step.']
        : []),
      `${goOn} ${ANEW}`,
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
        `These have been begun already, and say something else now: ${listed(late.map(({ step }) => step))}.`, `${goOn} ${ANEW}`,
      ])
    }
  }
  if (state === 'working' || state === 'done') return { as: 'same' }
  return held ? { as: 'held', steps: edited(kept.steps, given) } : { as: 'again', steps: goingOn(kept.steps, given) }
}

/** What the lead is told when it starts steps while others are under way. `hears`: it is woken when those are over. */
export function underWay(hears: boolean): StepListError {
  return new StepListError('STEPS_UNDER_WAY', [`There is one at a time. ${hears ? 'A new message tells you when that one is over, and you can start other steps then. So say that this has to wait, and end your turn.'
    : 'You are not told when that one is over, so say that this has to wait.'}`])
}

/** What the lead of a team hands in, which cannot call goOn() and knows no ids of lists. */
export interface LeadMatch {
  /** `before`: nothing is left to do of it. */
  readonly as: 'new' | 'again' | 'before'
  readonly steps: readonly StepRecord[]
  /** Those that had been done before, and are not done again. */
  readonly kept: readonly string[]
  /** And those of them that say something else now. */
  readonly changed: readonly string[]
}

/**
 * The same for the lead. When the list has come to rest and has the same steps, it
 * goes on with what they say now, apart from those that are done. Otherwise it is
 * another list. But a step that was done is not done again there either as long as
 * it says the same, and so does all that it comes after: a model hands in the same
 * thing twice more easily than a person, and some things must not be done twice.
 * Not for while one is under way.
 */
export function matchForLead(stored: StoredSession['list'], given: readonly StoredStep[]): LeadMatch {
  const before = stored?.steps ?? []
  const nowOf = (id: string): StoredStep | undefined => given.find((step) => step.id === id)
  const isDone = ({ step }: StepRecord): boolean => step.state === 'done'
  if (stored && stored.state !== 'done' && before.length === given.length && before.every(({ step }) => nowOf(step.id))) {
    const done = before.filter(isDone).map(({ step }) => step)
    return {
      as: 'again',
      kept: done.map(({ id }) => id),
      changed: done.filter((step) => !sameWork(step, nowOf(step.id)!)).map(({ id }) => id),
      steps: before.map(({ talks: _talks, crashes: _crashes, lost: _lost, ...record }) => {
        const { step, calls, did } = record
        const now = nowOf(step.id)!
        if (isDone(record) || (!isAhead(step) && sameWork(step, now))) return { ...record, step: { ...step, title: now.title } }
        return { ...(calls ? { calls } : {}), ...(did ? { did } : {}), step: { ...saidBy(now), state: 'waiting' } }
      }),
    }
  }
  const keeps = new Map<string, boolean>()
  const isKept = (step: StoredStep): boolean => {
    const known = keeps.get(step.id)
    if (known !== undefined) return known
    const old = before.find((one) => one.step.id === step.id)
    const kept = old !== undefined && isDone(old) && sameWork(old.step, step) && (step.dependsOn ?? []).every((id) => isKept(nowOf(id)!))
    keeps.set(step.id, kept)
    return kept
  }
  const kept = given.filter(isKept).map(({ id }) => id)
  return {
    as: kept.length === given.length ? 'before' : 'new',
    kept,
    changed: [],
    steps: given.map((step) => kept.includes(step.id) ? { step: { ...before.find((one) => one.step.id === step.id)!.step, title: step.title } } : { step }),
  }
}

/**
 * The steps to go on with: those that failed, and those that were skipped because of
 * them, are to be done from the start. `given`, if there is any, is what they say
 * now, as far as they have not begun. A title is only for people, so they all get the
 * newest one. That is so for a list that had come to rest. One that is under way or
 * done stays as it is, whatever it is handed in with.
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
export function sameWork(one: StoredStep, other: StoredStep): boolean {
  const work = ({ description, assignee, dependsOn = [], verify, pass = 'text' }: StoredStep): string => JSON.stringify([
    description, assignee, [...dependsOn].sort(), verify && [[...verify.by].sort(), verify.quorum ?? Math.ceil(verify.by.length / 2)], pass,
  ])
  return work(one) === work(other)
}

function listed(steps: readonly StoredStep[]): string {
  return steps.map(({ id }) => JSON.stringify(id)).join(', ')
}
