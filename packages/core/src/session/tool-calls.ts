/**
 * @fileoverview The tool calls a session is waiting for: which is which, how far
 * each one got, and how it goes down in the history.
 */

import { randomUUID } from 'node:crypto'
import { ToolExecutor, type ToolExecutorExecutionOptions, type ToolExecutorOptions } from '../tool/executor.js'
import type { ToolRegistry } from '../tool/framework.js'
import { copyToolResultContent, modelOutputFromToolResult, toolResultText } from '../tool/result.js'
import type {
  PendingToolCallCheckpoint,
  ToolCallCommitCheckpoint,
  ToolCallContext,
  ToolCallDecision,
  ToolResult,
  ToolResultBlock,
  ToolResultContent,
  ToolUseBlock,
  ToolUseContext,
} from '../types.js'
import { mayHaveBegun, type Acts } from './acts.js'
import type { AnyTool, Asks, HandedIn } from './asks.js'
import { asData, copy } from './encoding.js'
import type { StartingCall } from './helper.js'
import type { Mirror } from './mirror.js'
import type { LoopState, NewAsk, NewEntry } from './store.js'
import type { Decision, PendingCall, Session, SessionEvent, SessionToolCall, ToolContext } from './types.js'

interface Call {
  readonly id: string
  readonly block: ToolUseBlock
  /** Handed to the executor in this run of the loop. */
  taken: boolean
  /**
   * When the tool itself was called, rather than a check before it. Nothing when
   * it was not, and `unknown` when that was up to a program that has died since.
   */
  startedAt: number | 'unknown' | undefined
  /** It must not be made twice. Known when it begins. */
  once?: boolean
  /** Settles when its tool has come back, or never began. */
  making?: Promise<unknown>
  /** The program that made it has died, and nobody can tell how far it got. */
  unsure?: boolean
  /** The input for a screen: a copy, because the tool gets the other one. */
  shown?: unknown
  /** What the program said when it did not just allow the call. */
  decided?: Exclude<Decision, { readonly action: 'allow' }>
  /** Somebody has to agree first. */
  handedIn?: HandedIn
  /** What the tool gave back. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result?: ToolResult<any>
  /**
   * What it gave back instead, when that was an error and came after it had been
   * told to stop. The runner does not take that for a result either.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cutOff?: ToolResult<any>
}

/** What a session tells a tool beyond what every tool is told. */
export type About = Pick<ToolContext, 'session' | 'step' | 'round' | 'callId' | 'progress' | 'start'>

/** What the calls of a session need from it. */
export interface ToolCallsHost {
  readonly acts: Pick<Acts, 'begin'>
  readonly asks: Pick<Asks, 'canAsk' | 'handIn'>
  mirror(): Pick<Mirror, 'acts' | 'loop'>
  about(): Pick<About, 'session' | 'round'>
  /** A tool has said how far it is. */
  reported(progress: Omit<SessionEvent & { type: 'progress' }, 'type'>): void
  /** How this call starts sessions. */
  start(call: StartingCall): Session['start']
}

/**
 * The calls of the model's last answer. They are kept by position, because the
 * ids the provider gives them may repeat.
 */
export class ToolCalls {
  #calls: readonly Call[] = []

  constructor(private readonly host: ToolCallsHost) {}

  /** The name of the session. */
  get session(): string {
    return this.host.about().session
  }

  /** Somebody can be asked to agree to a call. */
  get canAsk(): boolean {
    return this.host.asks.canAsk
  }

  /**
   * Get ready to make these calls, under the ids they were stored with or new
   * ones. Those that are known already keep what their tool gave back. What they
   * were given instead of that, such as a no, is worked out once more.
   */
  expect(pending: readonly PendingToolCallCheckpoint[], ids?: readonly string[]): readonly string[] {
    this.#calls = pending.map(({ call: block }, i): Call => {
      const id = ids?.[i]
      if (id === undefined) return { id: randomUUID(), block, taken: false, startedAt: undefined }
      const known = this.#calls.find((earlier) => earlier.id === id)
      const result = typeof known?.startedAt === 'number' ? known.result : undefined
      const settled = known && (result !== undefined || known.startedAt === undefined)
      return { id, block, taken: false, startedAt: settled ? known.startedAt : 'unknown', result }
    })
    return this.#calls.map(({ id }) => id)
  }

  /** Those of the loop that have no result, for a screen. */
  pending(loop: LoopState): readonly PendingCall[] {
    return this.#open(loop).map((call) =>
      ({ callId: call.id, tool: call.block.name, input: call.shown ??= copy(call.block.input, 'input') }))
  }

  /**
   * Settles once no tool is at a call any more that must not be made twice. It may be,
   * when it did not stop as it was told to, and that could not be stored.
   */
  async quiet(loop: LoopState): Promise<void> {
    await Promise.allSettled(this.#open(loop).map(({ once, making }) => once && making))
  }

  /**
   * Find out about calls that must not be made twice, and that a program which has
   * died since may have made. `ask` says what came of one, or that it is to be made
   * again, or nothing when that cannot be told.
   */
  async findOut(
    loop: LoopState, abortSignal: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ask: (tool: string, input: unknown, about: About) => Promise<ToolResult<any> | 'again' | undefined>,
  ): Promise<void> {
    await Promise.all(this.#open(loop).map(async (call) => {
      const mark = this.host.mirror().acts.get(call.id)
      if (call.startedAt !== 'unknown' || mark === undefined) return
      const found = mayHaveBegun(mark) ? await ask(call.block.name, copy(call.block.input, 'input'), this.#about(call)) : 'again'
      // Whoever goes on with it asks once more.
      if (abortSignal.aborted) return
      if (found === 'again') call.startedAt = undefined
      else if (found === undefined) call.unsure = true
      else {
        call.startedAt = Date.now()
        call.result = found
      }
    }))
  }

  /** The call behind this input, which is the very object the loop has stored, and what to tell its tool. */
  take(
    input: unknown, { toolCallId, abortSignal }: ToolUseContext,
  ): { readonly call: Call; readonly about: About } {
    const call = this.#calls.find(({ taken, block }) =>
      !taken && block.input === input && block.id === toolCallId)
    if (call === undefined) throw new Error('This tool call is not one the session is waiting for.')
    call.taken = true
    return { call, about: this.#about(call, abortSignal) }
  }

  /** Hand one in instead of making it. */
  handIn(call: Call, tool: AnyTool, input: unknown, decision: Decision & { action: 'suspend' }): void {
    const stored = this.host.mirror().loop?.pendingToolCalls
    const besides = this.#calls.flatMap(({ handedIn }, i) => stored?.[i]?.commit ? [] : handedIn?.ask ?? [])
    call.handedIn = this.host.asks.handIn({ id: call.id, round: this.host.about().round, tool, input }, decision, besides)
  }

  /** Make one, now that nothing speaks against it any more. */
  begin<T>({ callId, abortSignal }: ToolContext, once: boolean, act: () => Promise<T>): Promise<T> {
    const call = this.#calls.find(({ id }) => id === callId)
    return this.host.acts.begin(callId, { once, abortSignal }, () => {
      if (call) Object.assign(call, { once, startedAt: Date.now() })
      return act()
    })
  }

  /**
   * The result of a call that the loop did not take, because it was gone by then or
   * not there yet. What a tool says after it was told to stop is a result as well,
   * if the call must not be made twice.
   */
  returned(index: number): ToolCallCommitCheckpoint | undefined {
    const call = this.#calls[index]
    if (call === undefined) return undefined
    const { name } = call.block
    if (call.unsure) return commitOf(call, TOLD.unsure(name), true)
    if (typeof call.startedAt !== 'number') return undefined
    if (call.result) return commitOf(call, modelOutputFromToolResult(call.result), call.result.isError)
    if (!call.cutOff || !call.once) return undefined
    return commitOf(call, TOLD.cutOff(name, call.cutOff), true)
  }

  /** What is to be stored with the result of this call, when it has been handed in. */
  newAsk(index: number): NewAsk | undefined {
    return this.#calls[index]?.handedIn?.ask
  }

  /** The ask that this call was handed in as, whether it is a new one or one from before. */
  askId(index: number): string | undefined {
    return this.#calls[index]?.handedIn?.id
  }

  /** What goes in place of a result when somebody stopped the call. */
  stopped(index: number): ToolCallCommitCheckpoint {
    const call = this.#calls[index]!
    const { name } = call.block
    if (call.startedAt === undefined) return commitOf(call, TOLD.notBegun(name), true)
    return commitOf(call, TOLD.stopped(name, call.result ?? call.cutOff, call.startedAt === 'unknown'), true)
  }

  /** `turn`: of the answer that asked for these calls, see `Review`. */
  entry(
    index: number, { result }: ToolCallCommitCheckpoint,
    { turn, stopped = false }: { readonly turn: number | undefined; readonly stopped?: boolean },
  ): NewEntry {
    const { id, block, decided, handedIn, unsure, result: full } = this.#calls[index]!
    const { data } = stopped ? {} : decided ?? (full?.modelOutput === undefined ? {} : full)
    return {
      kind: 'tool',
      words: result.content,
      ...asData(data),
      detail: {
        callId: id,
        tool: block.name,
        input: block.input,
        ok: result.is_error !== true,
        ...(stopped ? { stopped: true } : {}),
        ...(unsure && !stopped ? { unsure: true } : {}),
        ...(handedIn?.id !== undefined && !stopped ? { askId: handedIn.id } : {}),
        turn,
      },
    }
  }

  /** Those of the loop that have no result. */
  #open({ pendingToolCalls = [], callIds = [] }: LoopState): readonly Call[] {
    return pendingToolCalls.flatMap(({ commit }, i) =>
      commit ? [] : this.#calls.find(({ id }) => id === callIds[i]) ?? [])
  }

  #about(call: Call, abortSignal?: AbortSignal): About {
    const progress = (text: string): void => {
      if (call.result !== undefined || call.cutOff !== undefined || abortSignal?.aborted) return
      this.host.reported({ callId: call.id, tool: call.block.name, text })
    }
    return { ...this.host.about(), callId: call.id, progress, start: this.host.start({ callId: call.id, abortSignal }) }
  }
}

/** What a model is told of a call that did not end the usual way. */
export const TOLD = {
  /** The program died while it was made, and nobody knows how far it got. */
  unsure: (tool: string): string =>
    `Tool "${tool}" was interrupted, because the program ended. Whether it had done all, part, or nothing of its work is not known, and it was not run again. Find out before you repeat it.`,
  /** It must not be made twice, and this is what the tool said when the session was closed. */
  cutOff: (tool: string, last: ToolResult<unknown>): string =>
    `Tool "${tool}" was told to stop before it was done. Part of its work may have been done. It ended with: ${textOf(last)}`,
  notBegun: (tool: string): string => `Tool "${tool}" was stopped by the user before it began. Nothing was done.`,
  left: (tool: string): string => `Tool "${tool}" was not run, because its step began again from the start. Nothing was done.`,
  /** `gone`: with the program that made it. */
  stopped: (tool: string, last: ToolResult<unknown> | undefined, gone: boolean): string => {
    const more = gone ? '' : last ? ` It ended with: ${textOf(last)}` : ' It did not stop when it was told to, so it may still be running.'
    return `Tool "${tool}" was stopped by the user before it was done. Part of its work may have been done.${more}`
  },
}

export function textOf(result: ToolResult<unknown>): string {
  return toolResultText(modelOutputFromToolResult(result))
}

/** What `LoopState.lost` is once these entries are stored. */
export function lostAfter(lost: readonly string[] = [], entries: readonly NewEntry[]): readonly string[] | undefined {
  const tools = (unsure: boolean): readonly string[] => entries.flatMap(({ kind, detail }) =>
    kind === 'tool' && Boolean(detail!['unsure']) === unsure ? detail!['tool'] as string : [])
  const back = tools(false)
  const next = [...lost.filter((name) => !back.includes(name)), ...new Set(tools(true))]
  return next.length > 0 ? next : undefined
}

/** What the model is given for a call that it was not to make any more. */
export function refused({ id, name }: ToolUseBlock): ToolResultBlock {
  return {
    type: 'tool_result',
    tool_use_id: id,
    content: `Tool "${name}" was not run, because no more tools were allowed in this round. Nothing was done.`,
    is_error: true,
  }
}

/** What came of a call, as the loop keeps it. */
export function commitOf(
  { block, startedAt }: Pick<Call, 'block'> & Partial<Pick<Call, 'startedAt'>>, content: ToolResultContent, isError = false,
): ToolCallCommitCheckpoint {
  return {
    result: {
      type: 'tool_result',
      tool_use_id: block.id,
      content: copyToolResultContent(content),
      is_error: isError,
    },
    record: {
      toolName: block.name,
      input: block.input,
      output: toolResultText(content),
      duration: typeof startedAt === 'number' ? Date.now() - startedAt : 0,
    },
  }
}

/** What the newest agent has to say about its tools. */
export interface ToolOwner {
  credentials(): Readonly<Record<string, string>> | undefined
  tool(name: string): AnyTool
  decide(call: SessionToolCall): Decision | Promise<Decision>
}

/** Runs the tools of a session: tells each which call it is, and remembers what came of it. */
export class SessionToolExecutor extends ToolExecutor {
  constructor(
    registry: ToolRegistry,
    options: ToolExecutorOptions,
    private readonly calls: ToolCalls,
    private readonly owner: ToolOwner,
  ) {
    super(registry, options)
  }

  override async execute(
    toolName: string,
    input: Record<string, unknown>,
    context: ToolUseContext,
    options?: ToolExecutorExecutionOptions,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<ToolResult<any>> {
    const { call, about } = this.calls.take(input, context)
    const making = this.#make(call, about, toolName, input, context, options)
    call.making = making
    return making
  }

  async #make(
    call: Call, about: About, toolName: string, input: Record<string, unknown>, context: ToolUseContext, options?: ToolExecutorExecutionOptions,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<ToolResult<any>> {
    const credentials = this.owner.credentials()
    const told: ToolContext = {
      ...context, ...about, ...(credentials !== undefined ? { credentials } : {}),
    }
    // A copy, because what the model said is not to change, whatever a tool does with it.
    const executed = await super.execute(toolName, copy(input, 'input'), told, {
      ...options, onToolCall: (asked) => this.#decide(call, asked),
    })
    const { handedIn } = call
    const result = handedIn ? { data: handedIn.words, isError: handedIn.id === undefined } : executed
    if (result.isError && context.abortSignal?.aborted) call.cutOff = result
    else call.result = result
    return result
  }

  /** The engine only takes yes or no, and a reason. What else there is to it stays with the call. */
  async #decide(call: Call, asked: ToolCallContext): Promise<ToolCallDecision> {
    const decision = await this.owner.decide({
      ...asked, session: this.calls.session, ...(this.calls.canAsk ? { canSuspend: true } : {}),
    })
    if (decision?.action === 'deny' || decision?.action === 'suspend') call.decided = decision
    // The engine says what is wrong with a reason that is none.
    if (decision?.action !== 'suspend' || (decision.reason !== undefined && typeof decision.reason !== 'string')) return decision
    this.calls.handIn(call, this.owner.tool(asked.toolName), asked.input, decision)
    return { action: 'deny' }
  }
}
