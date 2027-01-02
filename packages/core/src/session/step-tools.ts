/**
 * @fileoverview The tool calls in a list of steps. They keep the same rules as those
 * of the session: what must not be done twice is written down before it is done, and
 * what a person has to agree to is asked for. But here the step waits for the answer
 * where it is, because the steps after it need what comes of it.
 */

import { copyToolResultContent, modelOutputFromToolResult, summarizeToolResultContent } from '../tool/result.js'
import type { ToolCallContext, ToolCallDecision, ToolResult, ToolResultContent } from '../types.js'
import { canBeRepeated, mayHaveBegun, type Acts } from './acts.js'
import { excerpt, outcomeOfAsk, type AnyTool, type Asks, type HandedIn } from './asks.js'
import { asData } from './encoding.js'
import { asError } from './errors.js'
import { byDefault, type Toolbox } from './live-agent.js'
import { together, type Change, type Mirror } from './mirror.js'
import type { NewEntry, PendingStepCall, StepRecord, StoredAsk } from './store.js'
import type { RunTool, StepBeginning, StepCall, StepToolAsked, StepToolCall, StepToolGate, StepToolOutcome, StepWaits } from './steps.js'
import { TOLD, lostAfter, type About } from './tool-calls.js'
import type { Decision, ToolContext } from './types.js'

/** What is known of a call beyond what is stored. It is kept until its result is. */
interface Call {
  /** It is being made, and this settles when that is over, which a tool that does not listen can put off. */
  making?: Promise<unknown>
  /** What the program said when it did not just allow the call. */
  decided?: Exclude<Decision, { readonly action: 'allow' }>
  /** When the tool itself was called. */
  startedAt?: number
  /** It must not be made twice. Known when it begins. */
  once?: boolean
  /** The program that made it has died, and nobody can tell how far it got. */
  unsure?: boolean
  /** The ask that it was handed in as, see `PendingStepCall`. */
  askId?: string
  /** What the tool gave back. */
  result?: ToolResult<unknown>
  /** What it gave back instead, when that was an error and came after it had been told to stop. */
  cutOff?: ToolResult<unknown>
}

export interface StepToolsHost {
  /** The name of the session. */
  readonly session: string
  readonly acts: Pick<Acts, 'begin'>
  readonly asks: Pick<Asks, 'canAsk' | 'handIn'>
  /** Take back those of these asks that wait for a person. */
  withdrawn(ids: readonly string[], note: string): Change
  kept(): Mirror
  commit(build: (kept: Mirror) => Change | undefined, options?: { readonly flush?: boolean }): Promise<unknown>
  /** The tools of this agent, unless there is no such agent any more. */
  toolbox(agent: string): Toolbox | undefined
  /** The entry that the list was handed in with. */
  round(): number
  /** What a tool is told beyond that, such as how to say how far it is. */
  about(
    call: StepToolAsked & { readonly tool: string; readonly abortSignal: AbortSignal | undefined }, over: () => boolean,
  ): Omit<About, 'round' | 'callId'> & Partial<ToolContext>
}

/** Told to whoever begins with a step that an earlier try has done something for already. */
const BEFORE = 'This is not the first try. What follows was done in an earlier one and has not been undone, so take it into account, and do not do any of it again without a reason:'
const MOST_TOLD = 100

export class StepTools {
  readonly #calls = new Map<string, Call>()
  /** Those who wait until something happens to an ask. */
  readonly #watching = new Map<string, Set<() => void>>()

  constructor(private readonly host: StepToolsHost) {}

  /** These asks are new, or not what they were. */
  heard(asks: readonly StoredAsk[]): void {
    for (const { id } of asks) for (const go of this.#watching.get(id) ?? []) go()
  }

  // -------------------------------------------------------------------------
  // One call
  // -------------------------------------------------------------------------

  /**
   * What came of a call from before, if that is known by now: it was told to stop, or
   * somebody has settled its ask, or a program that has died since may have made it.
   * All of that is looked up before anybody looks at its tool, which may not be there
   * any more, or take another input.
   */
  async cameOf(call: StepCall & Pick<StepToolGate, 'abortSignal'>): Promise<StepCall['result']> {
    const { callId, abortSignal } = call
    const { given, askId } = this.#pending(callId) ?? {}
    if (given) return given
    const known = this.#calls.get(callId)
    // The store had failed for a while, and nobody waited for the tool any more. Whatever comes of it counts.
    await known?.making?.catch(() => {})
    let result = known?.startedAt !== undefined ? known.result : undefined
    if (!result) {
      // Whatever else was said of it has come to nothing.
      this.#calls.delete(callId)
      result = askId ? await this.#outcome(callId, askId) : await this.#findOut(call, abortSignal)
    }
    return result && { words: modelOutputFromToolResult(result), ok: result.isError !== true }
  }

  /** Ask the program about a call. What needs a person is let through here, and handed in right after. */
  async decide(call: StepToolGate, context: ToolCallContext): Promise<ToolCallDecision> {
    const { agent, callId } = call
    // It was handed in before, and waits for the answer.
    if (this.#pending(callId)?.askId) return { action: 'allow' }
    const toolbox = this.host.toolbox(agent)!
    const { onToolCall } = toolbox.newest()
    const decision = onToolCall
      ? await onToolCall({ ...context, session: this.host.session, ...(this.host.asks.canAsk ? { canSuspend: true } : {}) })
      : byDefault(toolbox.tool(context.toolName) ?? {})
    if (decision?.action !== 'deny' && decision?.action !== 'suspend') return decision
    this.#callOf(callId).decided = decision
    // The engine says what is wrong with a reason that is none.
    const fits = decision.reason === undefined || typeof decision.reason === 'string'
    return decision.action === 'suspend' && fits ? { action: 'allow' } : decision
  }

  /** Make a call, or have a person agree to it and wait for what comes of that. */
  async make(call: StepToolCall, run: RunTool): Promise<StepToolOutcome> {
    const known = this.#callOf(call.callId)
    const asked = await this.#handIn(call, known)
    return asked ? { settled: asked } : known.making = this.#make(call, known, run)
  }

  async #make(call: StepToolCall, known: Call, run: RunTool): Promise<ToolResult<unknown>> {
    const { step, callId, tool, context: { abortSignal } } = call
    const about = this.#about({ ...call, tool: tool.name }, known, abortSignal)
    const once = !canBeRepeated(tool)
    try {
      const result = await run({ ...about, step }, (act) => this.host.acts.begin(callId, { once, abortSignal }, () => {
        Object.assign(known, { once, startedAt: Date.now() })
        return act()
      }))
      if (result?.isError && abortSignal?.aborted) known.cutOff = sound(tool.name, result)
      else known.result = sound(tool.name, result)
      return result
    } catch (error) {
      // In the words of the engine, which gets it next.
      if (known.startedAt !== undefined) known.cutOff = { data: `Tool "${tool.name}" threw an error: ${asError(error).message}`, isError: true }
      throw error
    }
  }

  /** Hand in what somebody has to agree to, and wait for what comes of it. Nothing when nobody has to. */
  async #handIn(
    { step, agent, callId, tool, input, context: { abortSignal }, waitFor }: StepToolCall, known: Call,
  ): Promise<ToolResult<unknown> | undefined> {
    const { asks, commit, round } = this.host
    let id = this.#pending(callId)?.askId
    if (id === undefined) {
      const { decided } = known
      if (decided?.action !== 'suspend') return undefined
      let handed!: HandedIn
      await commit(() => {
        // Somebody has stopped the list, and by now this may be gone through again.
        abortSignal?.throwIfAborted()
        handed = asks.handIn({ id: callId, round: round(), step, agent, tool: tool as AnyTool, input }, decided)
        const { id: askId, ask } = handed
        if (askId === undefined) return undefined
        const { calls = [], ...record } = this.#recordOf(step)
        return {
          ...(ask ? { newAsks: [ask], entries: [{ kind: 'ask', step, detail: { askId } }] } : {}),
          steps: [{ ...record, did: true, calls: calls.map((call) => call.callId === callId ? { ...call, askId } : call) }],
          // It may have a mark from a program that has died, and somebody has found out that it was not done.
          over: [callId],
        }
      }, { flush: true })
      if (handed.id === undefined) return known.result = { data: handed.words, isError: true }
      id = handed.id
    }
    return this.#settled(callId, id, waitFor, abortSignal)
  }

  /**
   * What came of the ask that a call was handed in as. That can take days, and while a
   * person is waited for, another step takes the place of this one. Fails when the step
   * is told to stop, but the ask stays as it is.
   */
  async #settled(
    callId: string, id: string, waitFor: StepWaits['waitFor'], abortSignal: AbortSignal | undefined,
  ): Promise<ToolResult<unknown>> {
    for (;;) {
      const changed = this.#change(id)
      try {
        const result = await this.#outcome(callId, id)
        if (result) return result
        // What somebody has agreed to is being done, and that is no waiting for a person.
        if (this.host.kept().asks.get(id)?.state === 'doing') await orStopped(changed.happens, abortSignal)
        else await waitFor(changed.happens)
      } finally {
        changed.forget()
      }
    }
  }

  /** The same, unless it is still open. */
  async #outcome(callId: string, id: string): Promise<ToolResult<unknown> | undefined> {
    const known = this.#callOf(callId)
    known.askId = id
    const ask = (await this.host.kept().ask(id))!
    const outcome = outcomeOfAsk(ask)
    if (!outcome) return undefined
    const { ok, words, data } = outcome
    const told = id === callId ? words
      : besides(`The very same thing had been submitted already, as ask ${id}, and was not submitted again. This came of it:`, words)
    // Unless it was withdrawn before anybody had agreed, which leaves nothing to know about.
    known.once = ask.state !== 'cancelled' || ask.answers.some(({ kind }) => kind === 'approved')
    return known.result = asResult({ words: told, ok }, data)
  }

  #change(id: string): { readonly happens: Promise<void>; forget(): void } {
    const watching = this.#watching.get(id) ?? new Set()
    this.#watching.set(id, watching)
    let go!: () => void
    const happens = new Promise<void>((resolve) => { go = resolve })
    watching.add(go)
    return {
      happens,
      forget: () => {
        watching.delete(go)
        if (watching.size === 0) this.#watching.delete(id)
      },
    }
  }

  /**
   * What came of a call that a program which has died since may have made. Nothing
   * when it was not made, or can be made again.
   */
  async #findOut(
    call: StepToolAsked & { readonly tool: string; readonly input: unknown }, abortSignal: AbortSignal,
  ): Promise<ToolResult<unknown> | undefined> {
    const { agent, callId, tool, input } = call
    const mark = this.host.kept().acts.get(callId)
    if (mark === undefined || !mayHaveBegun(mark)) return undefined
    const known = this.#callOf(callId)
    const became = await this.host.toolbox(agent)?.becameOf(tool, input, this.#about(call, known, abortSignal), abortSignal)
    if (became === 'again') return undefined
    // One that was told to stop says nothing, and is asked again when the step goes on.
    if (became === undefined) abortSignal.throwIfAborted()
    Object.assign(known, { once: true, unsure: became === undefined })
    return known.result = became ?? { data: TOLD.unsure(tool), isError: true }
  }

  #about(call: StepToolAsked & { readonly tool: string }, known: Call, abortSignal: AbortSignal | undefined): About {
    const over = (): boolean => known.result !== undefined || known.cutOff !== undefined || abortSignal?.aborted === true
    return { ...this.host.about({ ...call, abortSignal }, over), round: this.host.round(), callId: call.callId }
  }

  #callOf(callId: string): Call {
    let call = this.#calls.get(callId)
    if (call === undefined) this.#calls.set(callId, call = {})
    return call
  }

  /** What is stored of a call that has no result. */
  #pending(callId: string): PendingStepCall | undefined {
    return this.host.kept().list?.steps.flatMap(({ calls = [] }) => calls).find((call) => call.callId === callId)
  }

  #recordOf(step: string): StepRecord {
    const { talks: _talks, ...record } = this.host.kept().list!.steps.find((one) => one.step.id === step)!
    return record
  }

  // -------------------------------------------------------------------------
  // What is stored of them
  // -------------------------------------------------------------------------

  /**
   * What a run of an agent means for the calls of its step: those that have a result
   * now go into the history, and the others are waited for.
   */
  store({ step: { id: step }, calls: before = [], ...record }: StepRecord, calls: readonly StepCall[]): {
    readonly calls: readonly PendingStepCall[]
    readonly did: boolean
    readonly entries: readonly NewEntry[]
    /** Asks that nobody waits for any more. */
    readonly left: readonly string[]
  } {
    const over = calls.filter(({ result }) => result !== undefined)
    const waited = over.filter(({ callId }) => before.some((call) => call.callId === callId))
    const entries = waited.filter(({ callId }) => !before.some((call) => call.callId === callId && call.given !== undefined))
      .map((call) => this.#entry(step, call, call.result!, {}))
    return {
      calls: [
        ...before.filter(({ callId }) => !over.some((call) => call.callId === callId)),
        ...calls.filter((call) => !call.result && !before.some(({ callId }) => callId === call.callId))
          .map(({ step: _step, result: _result, ...call }) => call),
      ],
      did: record.did === true || entries.some(({ detail }) => detail!['once'] === true),
      entries,
      left: over.map(({ callId }) => callId).filter((id) => this.host.kept().asks.has(id)),
    }
  }

  /** Forget what is known of calls beyond what is stored, now that these are over. */
  forget(calls: readonly StepCall[]): void {
    for (const { callId, result } of calls) if (result) this.#calls.delete(callId)
  }

  #entry(
    step: string, { callId, agent, tool, input }: Omit<StepCall, 'step' | 'result'>, { words, ok }: NonNullable<StepCall['result']>,
    { stopped = false }: { readonly stopped?: boolean },
  ): NewEntry {
    const { decided, unsure, askId, once, result } = this.#calls.get(callId) ?? {}
    const { data } = stopped ? {} : decided?.data !== undefined ? decided : result?.modelOutput === undefined ? {} : result
    return {
      kind: 'tool',
      step,
      words,
      ...asData(data),
      detail: {
        callId, agent, tool, input, ok,
        ...(stopped ? { stopped: true } : {}),
        ...(unsure && !stopped ? { unsure: true } : {}),
        ...(askId !== undefined && !stopped ? { askId } : {}),
        // For whoever begins from the start, and has to know of it.
        ...(once ? { once: true } : {}),
      },
    }
  }

  /** From here on these are not to be made again. What waits for a person or is being done because one agreed goes on. */
  stop(steps: readonly StepRecord[]): readonly StepRecord[] {
    return steps.flatMap(({ calls = [], ...record }) => {
      const open = calls.filter((call) => endsWithList(call) && !call.stopping)
      return open.length === 0 ? [] : { ...record, calls: calls.map((call) => open.includes(call) ? { ...call, stopping: true } : call) }
    })
  }

  /** The steps go, and this is the last chance to say what became of their calls. */
  giveUp(steps: readonly StepRecord[]): readonly NewEntry[] {
    const stopped = this.stop(steps)
    return this.settle(steps.map((one) => stopped.find(({ step }) => step.id === one.step.id) ?? one)).entries ?? []
  }

  /**
   * Calls that did not end the usual way, once their tools have come to rest: what
   * they are given when they are gone through again. Those that nobody has stopped
   * are made again then, unless that must not be, and the tool has said something.
   * With `before` it was another program that had them.
   */
  settle(steps: readonly StepRecord[], before = false): Change {
    return together(...steps.map(({ step, calls = [], ...record }): Change => {
      const entries: NewEntry[] = []
      const next = calls.map((call): PendingStepCall => {
        const given = call.given ? undefined : call.stopping ? this.#stopped(call, before) : this.#returned(call)
        if (!given) return call
        entries.push(this.#entry(step.id, call, given, { stopped: call.stopping }))
        return { ...call, given }
      })
      if (entries.length === 0) return {}
      return { entries, steps: [{ ...record, step, calls: next, ...(entries.some(({ detail }) => detail!['once']) ? { did: true } : {}) }] }
    }))
  }

  #stopped({ callId, agent, tool }: PendingStepCall, before: boolean): PendingStepCall['given'] {
    const { startedAt, cutOff, result } = this.#calls.get(callId) ?? {}
    const mark = this.host.kept().acts.get(callId)
    const left = mark !== undefined && mayHaveBegun(mark)
    if (startedAt === undefined && !left && !(before && this.#leavesNoMark(agent, tool))) return { words: TOLD.notBegun(tool), ok: false }
    if (left) this.#callOf(callId).once = true
    return { words: TOLD.stopped(tool, cutOff ?? result, startedAt === undefined), ok: false }
  }

  /** A tool that may be called twice, so nobody writes down that it is. Of one that is not there any more, nobody knows. */
  #leavesNoMark(agent: string, tool: string): boolean {
    const which = this.host.toolbox(agent)?.tool(tool)
    return which === undefined || canBeRepeated(which)
  }

  /** What a tool gave back that could not be stored in time, because nobody waited for it any more. */
  #returned({ callId, tool }: PendingStepCall): PendingStepCall['given'] {
    const { startedAt, once, result, cutOff } = this.#calls.get(callId) ?? {}
    if (startedAt === undefined) return undefined
    if (result) return { words: modelOutputFromToolResult(result), ok: result.isError !== true }
    return once && cutOff ? { words: TOLD.cutOff(tool, cutOff), ok: false } : undefined
  }

  // -------------------------------------------------------------------------
  // From the start
  // -------------------------------------------------------------------------

  /**
   * Before a step is begun from the start: settle what an earlier try has left behind,
   * and put together what it has done that is not to be done twice. Nothing when there
   * was none, or it did no such thing.
   */
  async before(beginning: StepBeginning): Promise<string | undefined> {
    const { step, abortSignal } = beginning
    const { kept, commit, withdrawn, round } = this.host
    const { calls = [], did } = this.#recordOf(step)
    if (calls.length === 0 && !did) return undefined

    await commit(() => {
      abortSignal.throwIfAborted()
      const waiting = [...kept().asks.values()].filter((ask) => ask.step === step && ask.round === round() && ask.state === 'waiting')
      return withdrawn(waiting.map(({ id }) => id), 'The step that asked for it begins from the start.')
    })
    for (const call of calls) await this.#leave(beginning, call)
    const told: string[] = []
    for await (const { id, step: of, kind, words, detail } of kept().back()) {
      if (id <= round() || told.length > MOST_TOLD) break
      if (of !== step || kind !== 'tool' || !detail!['once']) continue
      told.push(line(detail!['tool'] as string, detail!['input'], detail!['ok'] === true, words as ToolResultContent))
    }
    if (told.length === 0) return undefined
    const more = told.length > MOST_TOLD ? ['- And more before that, which is left out here.'] : []
    return [BEFORE, ...more, ...told.slice(0, MOST_TOLD).reverse()].join('\n')
  }

  /** A call that has no result, and will not be gone through again. Whatever is known of it goes into the history. */
  async #leave({ step, waitFor, abortSignal }: StepBeginning, call: PendingStepCall): Promise<void> {
    const { callId, agent, tool, given, askId } = call
    const entries: NewEntry[] = []
    if (!given) {
      const known = this.#callOf(callId)
      let result = askId ? await this.#settled(callId, askId, waitFor, abortSignal)
        : known.result ?? known.cutOff ?? await this.#findOut({ ...call, step }, abortSignal)
      if (result === undefined) {
        known.unsure = !this.host.kept().acts.has(callId) && this.#leavesNoMark(agent, tool)
        known.once = false
        result = { data: known.unsure ? TOLD.unsure(tool) : TOLD.left(tool), isError: true }
      }
      entries.push(this.#entry(step, call, { words: modelOutputFromToolResult(result), ok: result.isError !== true }, {}))
    }
    await this.host.commit(() => {
      // Whoever has stopped it says what became of its calls.
      abortSignal.throwIfAborted()
      const { calls = [], lost, ...record } = this.#recordOf(step)
      return { entries, steps: [{ ...record, did: true, calls: calls.filter((one) => one.callId !== callId), lost: lostAfter(lost, entries) }] }
    })
    this.#calls.delete(callId)
  }
}

/** It is being made, and not what somebody has to agree to. */
export function endsWithList({ given, askId }: PendingStepCall): boolean {
  return given === undefined && askId === undefined
}

function asResult({ words, ok }: NonNullable<StepCall['result']>, data?: unknown): ToolResult<unknown> {
  return { ...(typeof words === 'string' ? { data: words } : { data, modelOutput: words }), isError: !ok }
}

function line(tool: string, input: unknown, ok: boolean, words: ToolResultContent): string {
  const text = summarizeToolResultContent(words)
  const result = text.length <= 300 ? text : `${text.slice(0, 300).replace(/[\ud800-\udbff]$/, '')}…`
  return `- "${tool}" with ${excerpt(input)}. ${ok ? 'It was done' : 'It was not done, or not all of it'}, and this was the result: ${result.replaceAll('\n', '\n  ')}`
}

function besides(text: string, words: ToolResultContent): ToolResultContent {
  return typeof words === 'string' ? `${text}\n${words}` : [{ type: 'text', text }, ...words]
}

/** A tool can give back anything, and what makes no sense is its failure. The engine finds that out as well, but may not get to it. */
function sound(tool: string, result: ToolResult<unknown>): ToolResult<unknown> {
  try {
    const words = copyToolResultContent(modelOutputFromToolResult(result))
    if (result.isError && typeof words !== 'string') throw new TypeError('error modelOutput must be a string.')
    return result
  } catch (error) {
    return { data: `Invalid output for tool "${tool}": ${asError(error).message}`, isError: true }
  }
}

async function orStopped<T>(happens: Promise<T>, abortSignal: AbortSignal | undefined): Promise<T> {
  let stop = (): void => {}
  const stopped = new Promise<never>((_resolve, reject) => { stop = () => reject(asError(abortSignal!.reason)) })
  if (abortSignal?.aborted) stop()
  abortSignal?.addEventListener('abort', stop)
  try {
    return await Promise.race([happens, stopped])
  } finally {
    abortSignal?.removeEventListener('abort', stop)
  }
}
