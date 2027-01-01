/**
 * @fileoverview Framework-specific error classes.
 */

import { describeOutputLimit } from './agent/output-truncation.js'
import type { ContentBlock, SemanticRoutingAssessment, TaskRequirementIssue } from './types.js'

/**
 * Raised before task execution when a task has no eligible agent or its
 * explicit assignee does not satisfy the task's hard requirements.
 */
export class InvalidTaskRequirementsError extends Error {
  readonly code = 'INVALID_TASK_REQUIREMENTS'

  constructor(readonly issues: readonly TaskRequirementIssue[]) {
    super(
      `Task requirements are unsatisfied: ${issues
        .map((issue) => `${issue.code} for "${issue.taskTitle}"`)
        .join(', ')}.`,
    )
    this.name = 'InvalidTaskRequirementsError'
  }
}

/**
 * Returned as a value when an agent or orchestrator run exceeds its configured
 * token budget. The framework never throws it: a run constructs one and
 * surfaces it through `classifyRunFailure` as a run `status` plus `errorInfo`,
 * or as the payload of a `budget_exceeded` stream event.
 */
export class TokenBudgetExceededError extends Error {
  readonly code = 'TOKEN_BUDGET_EXCEEDED'

  constructor(
    readonly agent: string,
    readonly tokensUsed: number,
    readonly budget: number,
  ) {
    super(`Agent "${agent}" exceeded token budget: ${tokensUsed} tokens used (budget: ${budget})`)
    this.name = 'TokenBudgetExceededError'
  }
}

/**
 * Returned as a value when an orchestrator run exceeds its configured estimated
 * cost budget. Surfaced the same way as {@link TokenBudgetExceededError} and
 * likewise never thrown by the framework.
 */
export class CostBudgetExceededError extends Error {
  readonly code = 'COST_BUDGET_EXCEEDED'

  constructor(
    readonly agent: string,
    readonly costUsed: number,
    readonly budget: number,
  ) {
    super(`Agent "${agent}" exceeded cost budget: ${costUsed} estimated cost used (budget: ${budget})`)
    this.name = 'CostBudgetExceededError'
  }
}

/**
 * Raised when a single LLM call (one `adapter.chat()` request) exceeds the
 * per-call deadline configured via {@link AgentConfig.callTimeoutMs}.
 *
 * Distinct from a whole-run timeout ({@link AgentConfig.timeoutMs}) and from a
 * caller-supplied `abortSignal` cancellation: the runner only raises this when
 * its own per-call deadline fired and the caller's signal did not, so a stalled
 * provider is observable and tellable apart from a deliberate abort.
 */
export class LLMCallTimeoutError extends Error {
  readonly code = 'LLM_CALL_TIMEOUT'

  constructor(
    /** The per-call deadline, in milliseconds, that was exceeded. */
    readonly timeoutMs: number,
    /** Name of the agent whose call timed out, when known. */
    readonly agent?: string,
  ) {
    super(
      agent !== undefined
        ? `Agent "${agent}" LLM call exceeded per-call timeout of ${timeoutMs}ms`
        : `LLM call exceeded per-call timeout of ${timeoutMs}ms`,
    )
    this.name = 'LLMCallTimeoutError'
  }
}

/**
 * Raised when one model call went silent for longer than its idle limit. What
 * counts as a sign of life is network data where OMA can see it, and stream
 * events for any other adapter.
 *
 * Distinct from {@link LLMCallTimeoutError}, which bounds the whole call however
 * lively it is. Internal: only a caller that sets an idle limit can meet it.
 */
export class LLMIdleTimeoutError extends Error {
  readonly code = 'LLM_IDLE_TIMEOUT'

  constructor(
    /** The idle limit, in milliseconds, that passed without a sign of life. */
    readonly idleMs: number,
    /** Name of the agent whose call went silent, when known. */
    readonly agent?: string,
  ) {
    super(
      `${agent !== undefined ? `Agent "${agent}" LLM call` : 'LLM call'} received nothing `
      + `from the provider for ${idleMs}ms`,
    )
    this.name = 'LLMIdleTimeoutError'
  }
}

/**
 * Returned as a value when an agent's final response stopped at its output
 * token limit before it held any text, for example because the model spent the
 * whole limit on thinking. The framework never throws it. A final response
 * that was cut off after some text is not a failure: the result carries
 * `truncated: true` instead.
 */
export class OutputTruncatedError extends Error {
  readonly code = 'OUTPUT_TRUNCATED'

  constructor(
    /** Name of the agent whose response was cut off. */
    readonly agent: string,
    /** The configured `maxTokens`, or `undefined` when the provider default applied. */
    readonly maxTokens?: number,
  ) {
    super(
      `Agent "${agent}" reached ${describeOutputLimit(maxTokens)} before its final response `
      + 'held any text. Raise maxTokens, or lower the thinking effort.',
    )
    this.name = 'OutputTruncatedError'
  }
}

/** Raised when routing infrastructure exceeds its configured deadline. */
export class RoutingTimeoutError extends Error {
  readonly code = 'ROUTING_TIMEOUT'

  constructor(
    readonly timeoutMs: number,
    readonly stage: 'router' | 'profiler',
  ) {
    super(`Execution routing ${stage} exceeded its timeout of ${timeoutMs}ms`)
    this.name = 'RoutingTimeoutError'
  }
}

/** Raised when the semantic profiler cannot produce a valid task profile. */
export class RoutingProfilerFailedError extends Error {
  readonly code = 'ROUTING_PROFILER_FAILED'

  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'RoutingProfilerFailedError'
  }
}

/**
 * Raised before execution when inferred high-risk semantics need an explicit
 * governance topology rather than an automatic model-selected route.
 */
export class RoutingDeclarationRequiredError extends Error {
  readonly code = 'ROUTING_DECLARATION_REQUIRED'

  constructor(
    readonly reasons: readonly string[],
    readonly assessment?: SemanticRoutingAssessment,
  ) {
    super(
      'Hybrid execution routing requires an explicit governance declaration: '
      + reasons.join('; '),
    )
    this.name = 'RoutingDeclarationRequiredError'
  }
}

/**
 * Raised when structured input passed to a public Agent API or adapter violates
 * the {@link LLMMessage}[] contract (e.g. a `content` that isn't a
 * `ContentBlock[]`), cannot be copied safely, or crosses a text-only backend
 * boundary. Surfaced before provider-specific conversion or external execution.
 */
export class InvalidMessageError extends Error {
  readonly code = 'INVALID_MESSAGE'

  constructor(message: string) {
    super(message)
    this.name = 'InvalidMessageError'
  }
}

/**
 * Raised when an agent cannot satisfy its configured structured-output schema
 * after the built-in corrective retry. Re-running the whole task with the same
 * prompt is not a transport recovery strategy, so this failure is terminal for
 * orchestrator-level retries.
 */
export class StructuredOutputValidationError extends Error {
  readonly code = 'STRUCTURED_OUTPUT_VALIDATION_FAILED'

  constructor(readonly cause?: unknown) {
    super(
      'Structured output validation failed after retry.',
      cause !== undefined ? { cause } : undefined,
    )
    this.name = 'StructuredOutputValidationError'
  }
}

/**
 * Thrown by an adapter when the provider refuses a request that carried
 * {@link LLMChatOptions.responseFormat}. The agent runner catches it, stops
 * sending a response format for the rest of that runner's life, and sends the
 * same call once more without it, so the call proceeds exactly as an
 * `outputSchemaMode: 'prompt'` call would. `cause` is the provider error.
 */
export class StructuredOutputRejectedError extends Error {
  readonly code = 'STRUCTURED_OUTPUT_REJECTED'

  constructor(
    readonly provider: string,
    readonly model: string,
    readonly cause?: unknown,
  ) {
    const detail = cause instanceof Error ? `: ${cause.message}` : ''
    super(
      `${provider} rejected the response format for model "${model}"${detail}`,
      cause !== undefined ? { cause } : undefined,
    )
    this.name = 'StructuredOutputRejectedError'
  }
}

/**
 * Raised when a provider returns a tool-call type that OMA cannot execute.
 *
 * OMA exposes JSON-schema function tools. Failing loudly keeps an upstream
 * custom-tool response from being mistaken for a successful empty turn.
 */
export class UnsupportedToolCallError extends Error {
  readonly code = 'UNSUPPORTED_TOOL_CALL'

  constructor(
    readonly provider: string,
    readonly toolType: string,
  ) {
    super(`${provider} returned unsupported tool-call type "${toolType}"`)
    this.name = 'UnsupportedToolCallError'
  }
}

export type EgressPolicyErrorReason =
  | 'invalid-policy'
  | 'denied'
  | 'unsupported'
  | 'unresolved-target'

/**
 * Raised before a framework-owned LLM transport opens a disallowed or
 * unenforceable network request.
 */
export class EgressPolicyError extends Error {
  readonly code: string

  constructor(
    readonly reason: EgressPolicyErrorReason,
    message: string,
    readonly provider?: string,
    readonly origin?: string,
  ) {
    super(message)
    this.name = 'EgressPolicyError'
    this.code = reason === 'invalid-policy'
      ? 'INVALID_EGRESS_POLICY'
      : reason === 'denied'
        ? 'EGRESS_POLICY_DENIED'
        : reason === 'unresolved-target'
          ? 'EGRESS_POLICY_TARGET_UNRESOLVED'
          : 'EGRESS_POLICY_UNSUPPORTED'
  }
}

/**
 * Raised before an SDK request when a built-in adapter cannot faithfully map a
 * model-visible tool-result part. This is terminal: retrying the same adapter
 * and content cannot add a missing wire-format capability.
 */
export class UnsupportedToolResultContentError extends Error {
  readonly code = 'UNSUPPORTED_TOOL_RESULT_CONTENT'

  constructor(
    readonly provider: string,
    readonly contentType: string,
    detail?: string,
  ) {
    super(
      `${provider} cannot represent tool-result content type "${contentType}"` +
        (detail ? `: ${detail}` : ''),
    )
    this.name = 'UnsupportedToolResultContentError'
  }
}

/**
 * Raised before an SDK request when a built-in adapter has no wire mapping for
 * a whole model-visible content block.
 *
 * Terminal for the same reason {@link UnsupportedToolResultContentError} is:
 * the block and the adapter are both fixed for the attempt, so a retry re-runs
 * the identical conversion and fails identically. A bare `Error` here would
 * instead fall through {@link isRetryableError}'s conservative default and
 * spend the whole backoff ladder — plus a checkpoint rewrite per attempt — on
 * a capability gap that cannot resolve itself.
 */
export class UnsupportedContentBlockError extends Error {
  readonly code = 'UNSUPPORTED_CONTENT_BLOCK'

  constructor(
    readonly provider: string,
    readonly blockType: ContentBlock['type'],
    detail?: string,
  ) {
    super(
      `${provider} cannot represent the "${blockType}" content block` +
        (detail ? `: ${detail}` : ''),
    )
    this.name = 'UnsupportedContentBlockError'
  }
}

/**
 * Normalized failure classes for an image model call. Adapters map provider
 * responses onto these so the retry and fallback loop in `runImage` never has
 * to parse provider-specific payloads.
 */
export type ImageModelErrorType =
  | 'timeout'
  | 'rate_limit'
  | 'content_policy'
  | 'invalid_request'
  | 'api_error'
  | 'network'
  | 'invalid_output'

/**
 * Raised by an image model adapter for one failed call. `retryable` decides
 * whether `runImage` tries the same model again or moves to the next one.
 */
export class ImageModelError extends Error {
  readonly code = 'IMAGE_MODEL_ERROR'
  /** Provider name reported by the adapter that raised the error. */
  readonly provider?: string
  /** HTTP status of the failed response, when there was one. */
  readonly status?: number
  /** Delay the provider asked for through Retry-After, in milliseconds. */
  readonly retryAfterMs?: number
  /** Provider error code from the response body, when present. */
  readonly providerCode?: string
  /**
   * Parameters and usage of work the provider already accepted before the
   * failure, such as a task ID or a reported cost. `runImage` copies them into
   * the failed attempt record. Must not contain image bytes or credentials.
   */
  readonly params?: Readonly<Record<string, unknown>>

  constructor(
    readonly type: ImageModelErrorType,
    message: string,
    readonly retryable: boolean,
    options: {
      readonly provider?: string
      readonly status?: number
      readonly retryAfterMs?: number
      readonly providerCode?: string
      readonly params?: Readonly<Record<string, unknown>>
    } = {},
  ) {
    super(message)
    this.name = 'ImageModelError'
    this.provider = options.provider
    this.status = options.status
    this.retryAfterMs = options.retryAfterMs
    this.providerCode = options.providerCode
    this.params = options.params
  }
}

/**
 * Raised before an adapter call when `enforceLineage` is on and a model-visible
 * block cannot name the journal event it came from.
 *
 * Failing here rather than at verification time turns "the model saw something
 * the journal cannot explain" into a run-time error at the exact request that
 * would have hidden it. Enforcement is off by default; see
 * `docs/run-journal.md` for which configurations currently satisfy it.
 */
export class JournalLineageError extends Error {
  // Deliberately reuses the `VerifyRunFailureCode` of the same name rather
  // than minting a code that matches the class: enforcement at request time
  // and `verifyRun` after the fact report the identical hole, so consumers
  // that already branch on the verification code need no second branch.
  readonly code = 'MISSING_CONTEXT_REPLACE'

  constructor(
    readonly messageIndex: number,
    readonly blockIndex: number,
    readonly blockType: ContentBlock['type'],
  ) {
    super(
      `Journal lineage is missing for the ${blockType} block at message ` +
        `${messageIndex}, block ${blockIndex}: it is model-visible but names no ` +
        'journal event that reproduces it.',
    )
    this.name = 'JournalLineageError'
  }
}

/**
 * Read an HTTP-style status code off an unknown error, if present. Provider
 * SDK errors (`Anthropic.APIError`, `OpenAI.APIError`) expose it as `.status`;
 * some libraries use `.statusCode`. Returns `undefined` for network/unknown
 * errors that carry no numeric status.
 */
function extractStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as { status?: unknown; statusCode?: unknown }
  const status = record.status ?? record.statusCode
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined
}

/**
 * Detect caller-driven cancellation errors without importing a provider SDK.
 *
 * Standard aborts use `.name === 'AbortError'`. OpenAI SDK's
 * `APIUserAbortError` inherits the default `.name === 'Error'`, so its public
 * constructor name is the stable discriminator available at this boundary.
 */
export function isCancellationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError'
    || error.constructor.name === 'APIUserAbortError'
}

/**
 * The error for a provider stream that ended before its terminal signal.
 *
 * Provider SDKs end an aborted stream quietly, the same way a dropped
 * connection ends, so neither may be reported as a completed response. An
 * aborted call surfaces the caller's own abort reason (so a timeout stays a
 * `TimeoutError`); anything else is a truncated response described by
 * `message`.
 */
export function incompleteStreamError(message: string, signal: AbortSignal | undefined): Error {
  if (!signal?.aborted) return new Error(message)
  if (signal.reason instanceof Error) return signal.reason
  const error = new Error('The stream was aborted before the response completed.')
  error.name = 'AbortError'
  return error
}

/**
 * Classify an error as retryable (transient — another attempt might succeed)
 * or terminal (a retry cannot help).
 *
 * Conservative by design: returns `true` (retryable) unless the error is
 * *provably* terminal, so turning retry on never silently stops retrying an
 * error class that was retried before — it only skips attempts that are
 * pointless. Terminal cases are exhausted budgets, malformed input, an
 * unsatisfiable structured-output schema, a blocked egress origin, a
 * capability gap that every attempt would re-hit identically (unsupported
 * tool call, tool-result content, or content block), a journal lineage gap, a
 * failed profiler or a route that requires an explicit governance
 * declaration, an aborted call (including OpenAI SDK's `APIUserAbortError`),
 * and 4xx client errors other than 408/409/429. Everything else — network
 * blips (no status), request timeouts (408), conflicts (409), rate limits
 * (429), and all 5xx server errors — is retryable.
 */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof InvalidTaskRequirementsError) return false
  if (error instanceof TokenBudgetExceededError) return false
  if (error instanceof CostBudgetExceededError) return false
  if (error instanceof InvalidMessageError) return false
  if (error instanceof StructuredOutputValidationError) return false
  if (error instanceof UnsupportedToolCallError) return false
  if (error instanceof EgressPolicyError) return false
  if (error instanceof UnsupportedToolResultContentError) return false
  if (error instanceof UnsupportedContentBlockError) return false
  if (error instanceof ImageModelError) return error.retryable
  // A lineage gap is a property of the conversation, not of the transport:
  // the same request would fail the same way on every attempt.
  if (error instanceof JournalLineageError) return false
  if (error instanceof LLMCallTimeoutError) return true
  if (error instanceof LLMIdleTimeoutError) return true
  if (error instanceof RoutingTimeoutError) return true
  if (error instanceof RoutingProfilerFailedError) return false
  if (error instanceof RoutingDeclarationRequiredError) return false
  if (isCancellationError(error)) return false
  const status = extractStatus(error)
  if (status === undefined) return true
  if (status === 408 || status === 409 || status === 429) return true
  if (status >= 400 && status < 500) return false
  return true
}
