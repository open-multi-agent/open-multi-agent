import { resolve } from 'path'
import type { ToolResult, ToolUseContext } from '../../types.js'
import { Semaphore } from '../../utils/semaphore.js'

/** One queue per path that a file tool is using right now. */
const queues = new Map<string, Semaphore>()

/**
 * Wrap a file tool's `execute` so that calls naming the same path run one at a
 * time, in the order they were made. Calls on other paths are not held up.
 *
 * The runner starts every tool call of a model turn at once, and agents of a
 * team share the process. Without the queue, two edits of one file both start
 * from the original text, so the later write drops the earlier edit while both
 * report success, and a read can see the file emptied by a write in progress.
 *
 * The queue is keyed on the path as given, not on its symlink-resolved form:
 * resolving is asynchronous, and calls would overtake each other while doing
 * it. Two names for one file, such as a symlink and its target, therefore do
 * not wait for each other.
 */
export function inPathOrder<TInput extends { path: string }>(
  execute: (input: TInput, context: ToolUseContext) => Promise<ToolResult>,
): (input: TInput, context: ToolUseContext) => Promise<ToolResult> {
  return async (input, context) => {
    const key = resolve(input.path)
    let queue = queues.get(key)
    if (queue === undefined) {
      queue = new Semaphore(1)
      queues.set(key, queue)
    }
    try {
      return await queue.run(() => execute(input, context))
    } finally {
      if (queue.active === 0) queues.delete(key)
    }
  }
}
