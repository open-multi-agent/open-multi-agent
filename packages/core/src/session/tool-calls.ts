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
  ToolCallDecision,
  ToolResult,
  ToolResultBlock,
  ToolResultContent,
  ToolUseBlock,
  ToolUseContext,
} from '../types.js'
import { copy } from './encoding.js'
import type { LoopState, NewEntry } from './store.js'
import type { Decision, PendingCall, SessionEvent, ToolContext } from './types.js'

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
  /** The input for a screen: a copy, because the tool gets the other one. */
  shown?: unknown
  /** How the program denied it. */
  denied?: Extract<Decision, { readonly action: 'deny' }>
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
type About = Pick<ToolContext, 'session' | 'round' | 'callId' | 'progress'>

/** What the calls of a session need from it. */
export interface ToolCallsHost {
  about(): Pick<About, 'session' | 'round'>
  /** A tool has said how far it is. */
  reported(progress: Omit<SessionEvent & { type: 'progress' }, 'type'>): void
}

/**
 * The calls of the model's last answer. They are kept by position, because the
 * ids the provider gives them may repeat.
 */
export class ToolCalls {
  #calls: readonly Call[] = []

  constructor(private readonly host: ToolCallsHost) {}

  /**
   * Get ready to make these calls, under the ids they were stored with or new
   * ones. Calls that are known already keep their result, if they got that far.
   */
  expect(pending: readonly PendingToolCallCheckpoint[], ids?: readonly string[]): readonly string[] {
    this.#calls = pending.map(({ call: block }, i): Call => {
      const id = ids?.[i]
      if (id === undefined) return { id: randomUUID(), block, taken: false, startedAt: undefined }
      const known = this.#calls.find((earlier) => earlier.id === id)
      const settled = known && (known.result !== undefined || known.startedAt === undefined)
      return { id, block, taken: false, startedAt: settled ? known.startedAt : 'unknown', result: known?.result }
    })
    return this.#calls.map(({ id }) => id)
  }

  /** Those of the loop that have no result, for a screen. */
  pending({ pendingToolCalls = [], callIds = [] }: LoopState): readonly PendingCall[] {
    return pendingToolCalls.flatMap(({ commit }, i) => {
      const call = commit ? undefined : this.#calls.find(({ id }) => id === callIds[i])
      if (call === undefined) return []
      return { callId: call.id, tool: call.block.name, input: call.shown ??= copy(call.block.input, 'input') }
    })
  }

  /** The call behind this input, which is the very object the loop has stored, and what to tell its tool. */
  take(
    input: unknown, { toolCallId, abortSignal }: ToolUseContext,
  ): { readonly call: Call; readonly about: About } {
    const call = this.#calls.find(({ taken, block }) =>
      !taken && block.input === input && block.id === toolCallId)
    if (call === undefined) throw new Error('This tool call is not one the session is waiting for.')
    call.taken = true
    const progress = (text: string): void => {
      if (call.result !== undefined || call.cutOff !== undefined || abortSignal?.aborted) return
      this.host.reported({ callId: call.id, tool: call.block.name, text })
    }
    return { call, about: { ...this.host.about(), callId: call.id, progress } }
  }

  started(id: string): void {
    const call = this.#calls.find((candidate) => candidate.id === id)
    if (call) call.startedAt = Date.now()
  }

  /** The result of a tool that the loop did not take, because it was gone by then. */
  returned(index: number): ToolCallCommitCheckpoint | undefined {
    const call = this.#calls[index]
    if (typeof call?.startedAt !== 'number' || call.result === undefined) return undefined
    return commitOf(call, modelOutputFromToolResult(call.result), call.result.isError)
  }

  /** What goes in place of a result when somebody stopped the call. */
  stopped(index: number): ToolCallCommitCheckpoint {
    const call = this.#calls[index]!
    const { name } = call.block
    if (call.startedAt === undefined) {
      return commitOf(call, `Tool "${name}" was stopped by the user before it began. Nothing was done.`, true)
    }
    const last = call.result ?? call.cutOff
    const more = call.startedAt === 'unknown' ? ''
      : last ? ` It ended with: ${toolResultText(modelOutputFromToolResult(last))}`
        : ' It did not stop when it was told to, so it may still be running.'
    return commitOf(call, `Tool "${name}" was stopped by the user before it was done. Part of its work may have been done.${more}`, true)
  }

  /** `turn`: of the answer that asked for these calls, see `Review`. */
  entry(
    index: number, { result }: ToolCallCommitCheckpoint,
    { turn, stopped = false }: { readonly turn: number | undefined; readonly stopped?: boolean },
  ): NewEntry {
    const { id, block, denied, result: full } = this.#calls[index]!
    const { data } = stopped ? {} : denied ?? (full?.modelOutput === undefined ? {} : full)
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
        turn,
      },
    }
  }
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

function commitOf(
  { block, startedAt }: Call, content: ToolResultContent, isError = false,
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

/**
 * What is for a screen, as far as JSON can hold it: a tool may return anything,
 * and a date in it is no reason to stop the session.
 */
function asData(data: unknown): { readonly data?: unknown } {
  try {
    const text = JSON.stringify(data) as string | undefined
    return text === undefined ? {} : { data: JSON.parse(text) as unknown }
  } catch {
    return {}
  }
}

/** Runs the tools of a session: tells each which call it is, and remembers what came of it. */
export class SessionToolExecutor extends ToolExecutor {
  constructor(
    registry: ToolRegistry,
    options: ToolExecutorOptions,
    private readonly calls: ToolCalls,
    private readonly credentials: () => Readonly<Record<string, string>> | undefined,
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
    const credentials = this.credentials()
    const told: ToolContext = {
      ...context, ...about, ...(credentials !== undefined ? { credentials } : {}),
    }
    const gate = options?.onToolCall
    // A copy, because what the model said is not to change, whatever a tool does with it.
    const result = await super.execute(toolName, copy(input, 'input'), told, gate === undefined ? options : {
      ...options,
      onToolCall: async (asked) => {
        const decision: Decision | ToolCallDecision = await gate(asked)
        // The executor passes the reason on, and has no use for anything else.
        if (decision?.action === 'deny') call.denied = decision
        return decision
      },
    })
    if (result.isError && context.abortSignal?.aborted) call.cutOff = result
    else call.result = result
    return result
  }
}
