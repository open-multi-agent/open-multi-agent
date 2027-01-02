/**
 * @fileoverview Does a list of steps with the task engine of this package.
 *
 * The engine sees to the order, tries a failed step again, hands results down, and
 * runs those who verify them. It gets its agents from a pool, and that pool is
 * ours, so each step is done here and not in the engine.
 *
 * The engine's own checkpoints stay off. How each step stands is stored here, in
 * our own words and before the engine hears of it, and it is all that a restart
 * begins with. So another engine can go on with the same list, and this is the only
 * file that knows which one it is.
 */

import { inspect } from 'node:util'
import { Agent } from '../agent/agent.js'
import { AgentPool } from '../agent/pool.js'
import type { RunOptions } from '../agent/runner.js'
import { StructuredOutputValidationError } from '../errors.js'
import { createRunIdentity } from '../observability/identity.js'
import { classifyRunFailure } from '../observability/status.js'
import { buildRevisePrompt, runConsensusCore } from '../orchestrator/consensus.js'
import { resolveRecoveryOptions } from '../orchestrator/recovery.js'
import { executeWithRetry } from '../orchestrator/retry.js'
import { ZERO_USAGE } from '../orchestrator/run-context.js'
import { Scheduler } from '../orchestrator/scheduler.js'
import { executeQueue } from '../orchestrator/task-execution.js'
import { TaskQueue } from '../task/queue.js'
import { Team } from '../team/team.js'
import { ToolExecutor } from '../tool/executor.js'
import { ToolRegistry } from '../tool/framework.js'
import type { AgentRunResult, LLMMessage, Task, TaskStatus } from '../types.js'
import { abortableDelay } from '../utils/abort.js'
import { RETRY_DELAYS_MS } from './retry.js'
import {
  MAX_TIMER_MS, afterAnswer, askAgent, resultOf, type AgentRun, type RunProgress, type StepHost,
} from './step-agent.js'
import {
  StepError,
  handedDown,
  isOpen,
  jsonCopy,
  prepareSteps,
  standsOf,
  type AnyTool,
  type RunStepsOptions,
  type RunTool,
  type StepAgent,
  type StepCall,
  type StepLimits,
  type StepModelCall,
  type StepState,
  type StepToolContext,
  type StepToolOutcome,
  type StepUsage,
  type StepWaits,
  type StepsResult,
  type StoredStep,
} from './steps.js'

/**
 * Do a list of steps, or go on with one. Returns when every step has ended, or
 * when the list has come to rest before that, and `save` is not called any more
 * then. Whatever goes wrong on the way is in the result.
 *
 * @throws StepListError when something is wrong with the list itself, before
 *   anything of it is stored or done.
 */
export async function runSteps(options: RunStepsOptions): Promise<StepsResult> {
  return new StepRun(options).toTheEnd()
}

/** What the models of these steps have been told so far, as far as it is needed to go on. */
export function conversationsIn(steps: readonly StoredStep[]): readonly (readonly LLMMessage[])[] {
  return steps.flatMap(({ progress }) => ((progress ?? []) as StepProgress)
    .flatMap((run) => run?.loop ? [run.loop.conversationMessages] : []))
}

/** One step from the moment its turn has come. */
interface Turn {
  readonly id: string
  readonly ids: AgentRun['ids']
  /** Aborted when it has to stop where it is. */
  readonly cut: AbortController
  /** It counts as one of those at work. */
  counted: boolean
  /** How many runs of an agent it has taken so far. */
  runs: number
  /** What it has under way, such as tool calls, each with the answers of people it waits for. */
  readonly calls: Set<ReadonlySet<unknown>>
}

/**
 * How far a step got. It takes one run of an agent, and more when others verify
 * what comes of it. Each run has its place: once it is done this has its answer,
 * and until then how far it got.
 */
export type StepProgress = readonly (StepAnswer | RunProgress | null)[]

/** What a run came to, and how, for when it is not accepted and has to be improved. */
interface StepAnswer extends Partial<RunProgress> {
  readonly output: string
  readonly structured?: unknown
}

/**
 * A progress without the conversations in it, one for each run. They only grow, as
 * a rule, so a store can keep them message by message, and need not write all of
 * them again for each new one. Messages are never changed in place.
 */
export function takeApart(progress: unknown): { readonly rest?: unknown; readonly talks: readonly (readonly LLMMessage[])[] } {
  if (progress === undefined) return { talks: [] }
  const runs = progress as StepProgress
  return {
    rest: runs.map((run) => {
      if (!run?.loop) return run
      const { loop: { conversationMessages: _talk, ...loop }, ...more } = run
      return { ...more, loop }
    }),
    talks: runs.map((run) => run?.loop?.conversationMessages ?? []),
  }
}

/** And the same progress again. */
export function putTogether(rest: unknown, talks: readonly (readonly LLMMessage[])[]): unknown {
  return (rest as StepProgress | undefined)?.map((run, i) =>
    run?.loop ? { ...run, loop: { ...run.loop, conversationMessages: talks[i] ?? [] } } : run)
}

class StepRun {
  readonly #options: RunStepsOptions
  readonly #limits: StepLimits
  readonly #agents: ReadonlyMap<string, StepAgent>
  readonly #list: readonly StoredStep[]
  /** The steps as they are stored. Empty until a new list is. */
  readonly #kept = new Map<string, StoredStep>()
  /** What was thrown when a step failed. Only the gist of it can be stored. */
  readonly #errors = new Map<string, StepError>()
  #tail: Promise<unknown> = Promise.resolve()

  readonly #turns = new Set<Turn>()
  readonly #places: Places
  /** Why the list ends before its time. */
  #why: Error | undefined
  /** Aborted then, and no step begins any more. */
  readonly #ending = new AbortController()
  /** Nothing can be stored. */
  #broken = false
  /** Nobody waits for it any more, and what its tools still report is not wanted. */
  #left = false
  #leave!: () => void
  /** Settles when those who were told to stop have had their time. */
  readonly #leaving = new Promise<void>((resolve) => { this.#leave = resolve })
  #timer: NodeJS.Timeout | undefined

  constructor(options: RunStepsOptions) {
    this.#options = options
    this.#limits = limitsOf(options.limits)
    this.#list = prepareSteps(options)
    this.#agents = new Map(options.agents.map((agent) => [agent.name, agent]))
    this.#places = new Places(this.#limits.atOnce)
    for (const step of options.stored ?? []) this.#kept.set(step.id, step)
  }

  async toTheEnd(): Promise<StepsResult> {
    const { abortSignal } = this.#options
    const stop = (): void => this.#end(asError(abortSignal!.reason), true)
    if (abortSignal?.aborted) stop()
    else abortSignal?.addEventListener('abort', stop, { once: true })
    // A tool may not listen. Then it goes on for as long as it likes, but without us.
    await Promise.race([this.#work(), this.#leaving])
    abortSignal?.removeEventListener('abort', stop)
    clearTimeout(this.#timer)
    this.#left = true
    await this.#tail
    const steps = this.#steps().map((step) => standsOf(step, this.#errors.get(step.id)))
    return {
      ok: steps.every(({ state }) => state === 'done'),
      steps,
      ...(this.#why && steps.some(isOpen) ? { error: this.#why } : {}),
    }
  }

  #steps(): readonly StoredStep[] {
    return this.#list.map((step) => this.#kept.get(step.id) ?? step)
  }

  // -------------------------------------------------------------------------
  // The list
  // -------------------------------------------------------------------------

  async #work(): Promise<void> {
    try {
      this.#options.recording?.planned(this.#list)
      if (!this.#why) await this.#begin()
      if (!this.#why) await this.#runEngine()
      const open = this.#steps().filter(isOpen).map(({ id }) => `"${id}"`)
      if (!this.#why && open.length > 0) throw new Error(`The list ended, and these steps had not: ${open.join(', ')}.`)
    } catch (error) {
      this.#end(asError(error), true)
    }
  }

  /** A new list is stored before anything is done. In one that goes on, this is where failed steps get another chance. */
  async #begin(): Promise<void> {
    if (this.#kept.size === 0) return this.#store(() => this.#list, true)
    if (!this.#options.again) return
    await this.#store(() => this.#steps()
      .filter(({ state }) => state === 'failed' || state === 'skipped')
      .map(({ output, structured, error, progress, ...step }) => ({ ...step, state: 'waiting' })))
  }

  /** End the list early. Those at work are told to stop, or else finish what they are doing. */
  #end(why: Error, cut: boolean): void {
    this.#why ??= why
    this.#ending.abort()
    for (const turn of this.#turns) {
      if (cut) turn.cut.abort(why)
      else this.#letGo(turn)
    }
    if (cut) this.#timer ??= setTimeout(this.#leave, this.#limits.stopWaitMs)
  }

  /** A person may take days. When nothing else keeps a step at work, a list that ends does not wait for them. */
  #letGo({ cut, calls }: Turn): void {
    if (this.#why && calls.size > 0 && [...calls].every((answers) => answers.size > 0)) cut.abort()
  }

  /**
   * Store what becomes of some steps, all in one write. `change` works it out from
   * what the last write left, and it counts once it is stored.
   */
  #store(change: () => readonly StoredStep[], flush = false, calls?: readonly StepCall[]): Promise<void> {
    const done = this.#tail.then(async () => {
      const steps = change()
      if (steps.length === 0) return
      if (this.#broken || this.#left) throw new Error('Nothing more is stored of this list.')
      try {
        await this.#options.save({ steps, flush, ...(calls ? { calls } : {}) })
      } catch (error) {
        this.#broken = true
        this.#end(asError(error), true)
        throw error
      }
      for (const step of steps) {
        const before = this.#kept.get(step.id)
        this.#kept.set(step.id, step)
        if (before?.state !== step.state) this.#tell(step)
      }
    })
    this.#tail = done.catch(() => {})
    return done
  }

  /** Whoever shows the list must not be able to stop it, at once or later. */
  #tell(step: StoredStep): void {
    this.#options.recording?.stepped(step)
    try {
      const told: unknown = this.#options.onStep?.(standsOf(step, this.#errors.get(step.id)))
      Promise.resolve(told).catch(() => {})
    } catch {
      // See above.
    }
  }

  // -------------------------------------------------------------------------
  // The engine
  // -------------------------------------------------------------------------

  async #runEngine(): Promise<void> {
    const agents = [...this.#agents.values()]
    const pool = new StepPool((id, prompt, ids) => this.#do(id, prompt, ids))
    const none = new ToolRegistry()
    for (const agent of agents) pool.add(new Agent({ ...agent, customTools: undefined }, none, new ToolExecutor(none)))
    const identity = createRunIdentity()
    // This goes past the engine's public methods, and whoever changes what it needs
    // ends up here. It works with the first six. The others only have to be there:
    // what it keeps for results, traces, budgets, checkpoints, and recovery, which
    // is all seen to by the list, or not used. They start out empty, and nobody
    // reads them.
    await executeQueue(queueOf(this.#steps()), {
      team: new Team({ name: 'steps', agents }),
      pool,
      scheduler: new Scheduler(),
      abortSignal: this.#ending.signal,
      identity,
      runId: identity.runId,
      config: {},
      recovery: resolveRecoveryOptions(undefined, undefined),
      recoveryPatchSignatures: new Set(),
      agentResults: new Map(),
      taskById: new Map(),
      taskLeafById: new Map(),
      taskSpans: new Map(),
      taskMetrics: new Map(),
      cumulativeUsage: ZERO_USAGE,
      cumulativeCost: 0,
      budgetExceededTriggered: false,
    })
  }

  // -------------------------------------------------------------------------
  // One step
  // -------------------------------------------------------------------------

  /** Its turn has come. Returns what the engine has to know, once the rest is stored. */
  async #do(id: string, prompt: string, ids: AgentRun['ids']): Promise<AgentRunResult> {
    await this.#places.take()
    const turn: Turn = { id, ids, cut: new AbortController(), counted: true, runs: 0, calls: new Set() }
    this.#turns.add(turn)
    try {
      const { retries } = this.#kept.get(id)!
      // It asks the signal before every attempt, the first one included.
      const result = await executeWithRetry(
        (attempt) => this.#attempt(turn, prompt, attempt > 1),
        // All it reads of a task.
        { maxRetries: retries, retryDelayMs: this.#limits.retryDelaysMs[0] ?? 0 } as Task,
        undefined,
        (ms, signal) => this.#pause(id, ms, signal),
        { abortSignal: this.#ending.signal },
      )
      return await this.#settle(id, result)
    } finally {
      this.#turns.delete(turn)
      this.#makeRoom(turn)
    }
  }

  /** Before it begins from the start once more. */
  async #pause(id: string, ms: number, signal?: AbortSignal): Promise<void> {
    this.#waits(id, Date.now() + ms)
    await abortableDelay(ms, signal)
    this.#waits(id)
  }

  async #attempt(turn: Turn, prompt: string, anew: boolean): Promise<AgentRunResult> {
    turn.runs = 0
    await this.#store(() => {
      const { progress, ...step } = this.#kept.get(turn.id)!
      // When it goes on from where it was, nothing has changed, and a question it had is still open.
      return (progress ? !anew : step.state === 'working') ? [] : [{ ...step, state: 'working' }]
    })
    const { assignee, verify } = this.#kept.get(turn.id)!
    const result = await this.#ask(turn, this.#agents.get(assignee)!, prompt, { doing: true })
    return result.success && verify ? this.#verify(turn, prompt, result) : result
  }

  /**
   * One run of an agent. One that was done before a restart is not made again, and
   * one that was cut off goes on from where it was. With `doing` it is the one who
   * does the step, and not one who verifies it. With `from` it gets the `prompt` in
   * the conversation that led to that answer.
   */
  async #ask(
    turn: Turn, agent: StepAgent, prompt: string, { doing = false, from }: { readonly doing?: boolean; readonly from?: RunProgress } = {},
  ): Promise<AgentRunResult> {
    const at = turn.runs++
    const { verify, progress } = this.#kept.get(turn.id)!
    const runs = (progress ?? []) as StepProgress
    const before = runs[at]
    if (before && 'output' in before) return resultOf({ success: true, output: before.output, structured: before.structured })
    if (!before && !from && doing) {
      const more = await this.#beforeStep(turn)
      if (this.#why) return resultOf()
      if (more) prompt = `${prompt}\n\n${more}`
    }
    const keep = (now: StepAnswer | RunProgress, flush = false, calls?: readonly StepCall[]): Promise<void> => this.#store(() => [{
      ...this.#now(turn),
      progress: Array.from({ length: Math.max(runs.length, at + 1) }, (_, i) => (i === at ? now : runs[i] ?? null)),
    }], flush, calls)
    const { reached, ...result } = await askAgent(
      { step: turn.id, agent, prompt, ids: turn.ids, keep, ...(before ? { progress: before } : from ? { progress: afterAnswer(from), say: prompt } : {}) },
      this.#host(turn),
    )
    // The engine would never have this done over, but another answer may well fit its schema.
    if (result.error instanceof StructuredOutputValidationError) return resultOf({ error: errorOf(turn.id, result) })
    if (!result.success) return result

    let answer: StepAnswer = { output: result.output }
    try {
      if (agent.outputSchema) answer = { ...answer, structured: jsonCopy(result.structured, 'Its structured result') }
    } catch (error) {
      return resultOf({ ...answer, error })
    }
    // With nobody to verify it, this is the end of the step, and that is stored next.
    if (verify) await keep({ ...(doing ? reached : {}), ...answer })
    return resultOf({ success: true, ...answer })
  }

  /** Let the others look at the result, and its agent improve it once if they do not accept it. */
  async #verify(turn: Turn, prompt: string, first: AgentRunResult): Promise<AgentRunResult> {
    const { id, assignee, verify } = this.#kept.get(turn.id)!
    const { by, quorum = Math.ceil(by.length / 2) } = verify!
    let result = first
    for (let improved = false; ; improved = true) {
      /** Somebody could not be asked, which is no verdict. */
      let trouble: AgentRunResult | undefined
      const { verdict, dissent } = await runConsensusCore({
        team: new Team({ name: 'steps', agents: [] }),
        prompt,
        initialAnswer: result.output,
        initialUsage: ZERO_USAGE,
        budgetBaseTokens: 0,
        // They answer with a verdict, whatever they answer with in steps of their own.
        judges: by.map((name) => ({ ...this.#agents.get(name)!, outputSchema: undefined })),
        mode: 'refute',
        quorum,
        maxRounds: 1,
        onDissent: 'reject',
        defaults: NO_DEFAULTS,
        shouldStop: () => this.#why !== undefined,
        pool: new VerifyPool(async (agent, question) => {
          const said = await this.#ask(turn, agent, question)
          if (!said.success) trouble ??= said
          return said
        }),
      })
      if (verdict === 'accepted') return result
      if (trouble) return trouble
      if (improved) {
        const why = `Step "${id}" failed, because its result was not accepted.\n${dissent.join('\n')}`
        return resultOf({ output: result.output, error: new StepError('STEP_REJECTED', id, why) })
      }
      // It knows what it did and found out. Only another program does not go on, and has to be told all of it once more.
      const [from] = this.#kept.get(id)!.progress as readonly [StepAnswer]
      const agent = this.#agents.get(assignee)!
      const better = from.loop
        ? await this.#ask(turn, agent, toImprove(dissent), { from: from as StepAnswer & RunProgress })
        : await this.#ask(turn, agent, buildRevisePrompt(prompt, result.output, dissent), { doing: true })
      if (!better.success) return better
      result = better
    }
  }

  /** Store how it ended, and what that means for the steps after it. */
  async #settle(id: string, result: AgentRunResult): Promise<AgentRunResult> {
    const { progress, ...step } = this.#kept.get(id)!
    if (result.success) {
      const { output, structured } = result
      const done: StoredStep = { ...step, state: 'done', output, ...(structured !== undefined ? { structured } : {}) }
      await this.#store(() => [done])
      return resultOf({ success: true, output: handedDown(done) })
    }
    // It may not be its fault, and then it is still to be done.
    if (this.#why) return resultOf()
    const error = errorOf(id, result)
    this.#errors.set(id, error)
    await this.#store(() => [
      { ...step, state: 'failed', ...(error.code === 'STEP_REJECTED' ? { output: result.output } : {}), error: storedError(error) },
      ...this.#after(id).filter(({ state }) => state === 'waiting').map((other): StoredStep => ({
        ...other,
        state: 'skipped',
        error: { code: 'STEP_SKIPPED', message: `Step "${other.id}" was not done, because step "${id}" failed.` },
      })),
    ])
    return resultOf({ output: error.message })
  }

  /** The steps that come after this one, directly or not. */
  #after(id: string): readonly StoredStep[] {
    const ids = new Set([id])
    for (let size = 0; size < ids.size;) {
      size = ids.size
      for (const step of this.#steps()) if (step.dependsOn?.some((other) => ids.has(other))) ids.add(step.id)
    }
    return this.#steps().filter((step) => step.id !== id && ids.has(step.id))
  }

  /** The step as it is now, for the next write. */
  #now({ id, cut, calls }: Turn): StoredStep {
    const step = this.#kept.get(id)!
    // What has ended stays so. And a question stays open when it is the list that ends.
    if (!isOpen(step) || cut.signal.aborted) return step
    return { ...step, state: [...calls].some((answers) => answers.size > 0) ? 'asking' : 'working' }
  }

  #stand(turn: Turn): Promise<void> {
    return this.#store(() => {
      const step = this.#now(turn)
      return step.state === this.#kept.get(turn.id)!.state ? [] : [step]
    })
  }

  // -------------------------------------------------------------------------
  // What a step does on its way
  // -------------------------------------------------------------------------

  #host(turn: Turn): StepHost {
    return {
      signal: turn.cut.signal,
      ending: this.#ending.signal,
      limits: this.#limits,
      recording: this.#options.recording,
      mayAsk: (call) => this.#mayAsk(turn, call),
      spent: (usage) => this.#spent(usage),
      waits: (at) => this.#waits(turn.id, at),
      cameOf: async (call) => this.#options.cameOf?.({ ...call, abortSignal: turn.cut.signal }),
      gateOf: (agent, callId) => {
        const { onToolCall } = this.#options
        return onToolCall && ((context) => onToolCall({ step: turn.id, agent, callId, abortSignal: turn.cut.signal }, context))
      },
      use: (agent, tool, input, context) => this.#use(turn, agent, tool, input, context),
    }
  }

  /** See {@link #tell}. */
  #waits(step: string, at?: number): void {
    try {
      if (!this.#left) this.#options.onWait?.(step, at)
    } catch {
      // It is only told.
    }
  }

  async #beforeStep(turn: Turn): Promise<string | undefined> {
    const { beforeStep } = this.#options
    if (!beforeStep) return undefined
    try {
      return await this.#during(turn, `The beginning of step "${turn.id}"`, turn.cut.signal, ({ waitFor }) =>
        beforeStep({ step: turn.id, abortSignal: turn.cut.signal, waitFor }))
    } catch (error) {
      // What ends the list ends this, too. Anything else would not be any better for another step.
      if (!this.#why) this.#end(asError(error), false)
      return undefined
    }
  }

  async #mayAsk(turn: Turn, call: StepModelCall): Promise<boolean> {
    if (!turn.counted) {
      // It made room for another step while it waited for a person, and that is over.
      await this.#places.take(true)
      turn.counted = true
    }
    if (this.#why) return false
    try {
      // Once the list has ended the answer is no, whoever is still thinking about it.
      await orAborted(Promise.resolve(this.#options.beforeModelCall?.(call)), this.#ending.signal)
    } catch (error) {
      this.#end(asError(error), false)
    }
    return this.#why === undefined
  }

  async #spent(usage: StepUsage): Promise<void> {
    if (this.#left) return
    try {
      await this.#options.onUsage?.(usage)
    } catch (error) {
      this.#end(asError(error), true)
      throw error
    }
  }

  #use(turn: Turn, agent: string, tool: AnyTool, input: unknown, context: StepToolContext): Promise<StepToolOutcome> {
    const { step, callId, abortSignal } = context
    return this.#during(turn, `This call of tool "${tool.name}"`, abortSignal, ({ waitFor, inTime, goOn }) => {
      const run: RunTool = (more, begin = (act) => act()) => inTime(async () => {
        await goOn()
        // Whoever is around it may have taken their time, and nothing begins once the list has been stopped.
        abortSignal?.throwIfAborted()
        return begin(() => tool.execute(input, { ...context, ...more }))
      })
      const { aroundTool } = this.#options
      return aroundTool ? aroundTool({ step, agent, callId, tool, input, context, waitFor }, run) : run()
    })
  }

  /** Something that a step has under way, and that may wait for people. */
  async #during<T>(
    turn: Turn, what: string, signal: AbortSignal | undefined,
    work: (during: StepWaits & {
      /** Once this is over, whatever is still going on around it comes too late. */
      inTime<S>(begin: () => Promise<S>): Promise<S>
      /** It goes on without the answers that are missing. */
      goOn(): Promise<void>
    }) => Promise<T>,
  ): Promise<T> {
    const answers = new Set<unknown>()
    let end = (): void => {}
    const over = unheard(new Promise<never>((_resolve, reject) => {
      end = () => reject(new Error(`${what} is over.`))
    }))
    const inTime = <S>(begin: () => Promise<S>): Promise<S> => (turn.calls.has(answers) ? unheard(begin()) : over)
    turn.calls.add(answers)
    try {
      return await work({
        inTime,
        waitFor: (answer) => {
          const asked = unheard(Promise.race([answer, over]))
          return inTime(() => this.#waitFor(turn, answers, asked, signal))
        },
        goOn: () => {
          answers.clear()
          return this.#stand(turn)
        },
      })
    } finally {
      turn.calls.delete(answers)
      end()
      // After the loop has taken the result, since an error is none to it once the step is cut off.
      setImmediate(() => this.#letGo(turn))
    }
  }

  async #waitFor<T>(turn: Turn, answers: Set<unknown>, answer: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    answers.add(answer)
    this.#makeRoom(turn)
    try {
      await this.#stand(turn)
      this.#letGo(turn)
      return await orAborted(answer, signal)
    } finally {
      answers.delete(answer)
      await this.#stand(turn)
    }
  }

  /** Another step may begin in its place. */
  #makeRoom(turn: Turn): void {
    if (!turn.counted) return
    turn.counted = false
    this.#places.leave()
  }
}

/** For the steps at work. One that has begun and comes back goes before those that have not. */
class Places {
  readonly #back: (() => void)[] = []
  readonly #new: (() => void)[] = []

  constructor(private free: number) {
    if (!(free >= 1)) throw new RangeError(`limits.atOnce has to be 1 or more, and not ${free}.`)
  }

  take(back = false): Promise<void> {
    if (this.free >= 1) {
      this.free--
      return Promise.resolve()
    }
    return new Promise((resolve) => { (back ? this.#back : this.#new).push(resolve) })
  }

  leave(): void {
    const next = this.#back.shift() ?? this.#new.shift()
    if (next) next()
    else this.free++
  }
}

function limitsOf(
  { atOnce = 5, idleTimeoutMs = 120_000, stopWaitMs = 5_000, retryDelaysMs = RETRY_DELAYS_MS }: Partial<StepLimits> = {},
): StepLimits {
  return { atOnce, idleTimeoutMs, stopWaitMs: Math.min(stopWaitMs, MAX_TIMER_MS), retryDelaysMs }
}

// ---------------------------------------------------------------------------
// In the engine's words
// ---------------------------------------------------------------------------

/** Where the engine hands a step to its agent. */
class StepPool extends AgentPool {
  constructor(private readonly work: (step: string, prompt: string, ids: AgentRun['ids']) => Promise<AgentRunResult>) {
    // Steps wait for their turn in `#do`, where one that waits for a person makes room.
    super(Infinity)
  }

  override run(
    _agent: string, prompt: string, { taskId, runId, executionId }: Partial<RunOptions> = {},
  ): Promise<AgentRunResult> {
    return this.work(taskId!, prompt, { runId, executionId })
  }
}

/** Where it hands a question to one of those who verify a result. */
class VerifyPool extends AgentPool {
  constructor(private readonly ask: (agent: StepAgent, prompt: string) => Promise<AgentRunResult>) {
    super(Infinity)
  }

  override runEphemeral({ config }: Agent, prompt: string): Promise<AgentRunResult> {
    return this.ask(config as StepAgent, prompt)
  }
}

/** What an agent is told when its result is not accepted. */
function toImprove(dissent: readonly string[]): string {
  return [
    '## Reviewer critiques to address',
    ...dissent.map((one) => `- ${one}`),
    '',
    'Revise your last answer to address every critique above. Respond with the improved answer only.',
  ].join('\n')
}

const NO_DEFAULTS: Parameters<typeof runConsensusCore>[0]['defaults'] = {
  defaultModel: undefined,
  defaultProvider: undefined,
  defaultBaseURL: undefined,
  defaultApiKey: undefined,
  egressPolicy: undefined,
  defaultCwd: undefined,
  defaultShellExecutor: undefined,
  onToolCall: undefined,
  maxConcurrency: 1,
}

const STATUS: Readonly<Record<StepState, TaskStatus>> = {
  waiting: 'pending',
  working: 'pending',
  asking: 'pending',
  done: 'completed',
  failed: 'failed',
  skipped: 'skipped',
}

/** What is to be done, as the engine keeps it. It works out by itself which steps have to wait for others. */
function queueOf(steps: readonly StoredStep[]): TaskQueue {
  const now = new Date().toISOString()
  return TaskQueue.fromSnapshot({
    version: 1,
    tasks: steps.map((step) => ({
      id: step.id,
      title: step.title,
      description: step.description,
      assignee: step.assignee,
      ...(step.dependsOn ? { dependsOn: step.dependsOn } : {}),
      status: STATUS[step.state],
      ...(step.state === 'done' ? { result: handedDown(step) } : {}),
      createdAt: now,
      updatedAt: now,
    })),
    pending: [], inProgress: [], completed: [], failed: [], blocked: [], skipped: [],
  }, { resetInProgress: true })
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(typeof error === 'string' ? error : inspect(error))
}

/** Why a step failed, in our words and with its name. */
function errorOf(id: string, { error, errorInfo, output }: AgentRunResult): StepError {
  if (error instanceof StepError) return error
  const cause = asError(error ?? (output || 'its agent did not say why.'))
  const { message = cause.message } = errorInfo ?? classifyRunFailure(cause).errorInfo
  return new StepError('STEP_FAILED', id, `Step "${id}" failed: ${message}`, { cause })
}

function storedError({ code, message, cause }: StepError): StoredStep['error'] {
  return { code, message, ...(cause !== undefined ? { cause: classifyRunFailure(cause).errorInfo } : {}) }
}

/** The same. Nobody has to listen to it, not even when it fails. */
function unheard<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {})
  return promise
}

/** The same, unless the signal comes first. */
async function orAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  let abort = (): void => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(asError(signal!.reason))
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
  try {
    const result = await Promise.race([work, aborted])
    signal?.throwIfAborted()
    return result
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}
