import type { ToolUseContext } from '../types.js'
import type { TraceRuntime, TraceSpan } from './runtime.js'

// A custom tool may resolve a different installed copy of core than its
// orchestrator. Share the v2 context key across those module instances.
const TOOL_TRACE = Symbol.for('@open-multi-agent/core/tool-trace/v2')

type ContextWithTrace = ToolUseContext & {
  readonly [TOOL_TRACE]?: { readonly runtime: TraceRuntime; readonly parent: TraceSpan }
}

/** Internal context propagation. The symbol also survives an object spread. */
export function withToolTrace(context: ToolUseContext, runtime: TraceRuntime, parent: TraceSpan): ToolUseContext {
  return { ...context, [TOOL_TRACE]: { runtime, parent } } as ContextWithTrace
}

export function toolTraceFrom(context: ToolUseContext): ContextWithTrace[typeof TOOL_TRACE] {
  return (context as ContextWithTrace)[TOOL_TRACE]
}
