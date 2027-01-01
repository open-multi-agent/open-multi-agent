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
  ToolResult,
  ToolResultContent,
  ToolUseBlock,
  ToolUseContext,
} from '../types.js'
import type { NewEntry } from './store.js'
import type { ToolContext } from './types.js'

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
type About = Pick<ToolContext, 'session' | 'round' | 'callId'>

/**
 * The calls of the model's last answer. They are kept by position, because the
 * ids the provider gives them may repeat.
 */
export class ToolCalls {
  #calls: readonly Call[] = []

  constructor(private readonly about: () => Omit<About, 'callId'>) {}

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

  /** The call behind this input, which is the very object the loop has stored, and what to tell its tool. */
  take(input: unknown, toolCallId: string | undefined): { readonly call: Call; readonly about: About } {
    const call = this.#calls.find(({ taken, block }) =>
      !taken && block.input === input && block.id === toolCallId)
    if (call === undefined) throw new Error('This tool call is not one the session is waiting for.')
    call.taken = true
    return { call, about: { ...this.about(), callId: call.id } }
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

  entry(index: number, { result }: ToolCallCommitCheckpoint, stopped = false): NewEntry {
    const { id, block, result: full } = this.#calls[index]!
    return {
      kind: 'tool',
      words: result.content,
      ...(stopped || full === undefined ? {} : forTheScreen(full)),
      detail: {
        callId: id,
        tool: block.name,
        input: block.input,
        ok: result.is_error !== true,
        ...(stopped ? { stopped: true } : {}),
      },
    }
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
 * The part of a result that was not for the model, as far as JSON can hold it: a
 * tool may return anything, and a date in it is no reason to stop the session.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function forTheScreen({ data, modelOutput }: ToolResult<any>): { readonly data?: unknown } {
  if (modelOutput === undefined) return {}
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
    const { call, about } = this.calls.take(input, context.toolCallId)
    const credentials = this.credentials()
    const told: ToolContext = {
      ...context, ...about, ...(credentials !== undefined ? { credentials } : {}),
    }
    const result = await super.execute(toolName, input, told, options)
    if (result.isError && context.abortSignal?.aborted) call.cutOff = result
    else call.result = result
    return result
  }
}
