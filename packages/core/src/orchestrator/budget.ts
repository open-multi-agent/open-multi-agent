/**
 * @fileoverview Token/cost budget accounting and run-level metrics rollup.
 *
 * Owns cumulative usage/cost tracking, budget-cap enforcement (emitting
 * {@link TokenBudgetExceededError} / {@link CostBudgetExceededError}), the
 * `budget_exceeded` progress event, and the post-run {@link RunMetrics} rollup.
 */

import type {
  AgentConfig,
  CostEstimateContext,
  OrchestratorConfig,
  OrchestratorEvent,
  RunMetrics,
  TaskExecutionRecord,
  TokenUsage,
} from '../types.js'
import { CostBudgetExceededError, TokenBudgetExceededError } from '../errors.js'
import { classifyRunFailure } from '../observability/status.js'
import { addUsage } from '../utils/usage.js'
import { totalTokens, ZERO_USAGE, type RunContext } from './run-context.js'

export function computeRunMetrics(
  tasks?: readonly TaskExecutionRecord[],
): RunMetrics | undefined {
  if (!tasks || tasks.length === 0) return undefined

  let tokens: TokenUsage = ZERO_USAGE
  let totalRetries = 0
  let errorCount = 0
  let failureCount = 0
  let completedCount = 0
  let minTaskDurationMs: number | undefined
  let maxTaskDurationMs: number | undefined
  let totalDurationMs = 0

  for (const task of tasks) {
    if (task.status === 'failed') {
      failureCount++
    }
    if (task.status === 'failed' || task.status === 'skipped' || task.status === 'blocked') {
      errorCount++
    }
    if (task.status === 'completed') {
      completedCount++
    }

    const metrics = task.metrics
    if (metrics) {
      tokens = addUsage(tokens, metrics.tokenUsage)
      totalRetries += metrics.retries
    }

    if (task.status === 'completed' && metrics) {
      totalDurationMs += metrics.durationMs
      if (minTaskDurationMs === undefined || metrics.durationMs < minTaskDurationMs) {
        minTaskDurationMs = metrics.durationMs
      }
      if (maxTaskDurationMs === undefined || metrics.durationMs > maxTaskDurationMs) {
        maxTaskDurationMs = metrics.durationMs
      }
    }
  }

  return {
    totalTokens: tokens,
    totalRetries,
    errorCount,
    failureCount,
    completedCount,
    minTaskDurationMs,
    maxTaskDurationMs,
    avgTaskDurationMs: completedCount > 0 ? Math.round(totalDurationMs / completedCount) : undefined,
    totalDurationMs,
  }
}

/** Resolve nested ceilings without allowing a per-run/agent override to widen its parent. */
export function resolveBudgetCeiling(primary?: number, fallback?: number): number | undefined {
  if (primary === undefined) return fallback
  if (fallback === undefined) return primary
  return Math.min(primary, fallback)
}

export type BudgetExceededError = TokenBudgetExceededError | CostBudgetExceededError

export function buildCostEstimateContext(params: {
  readonly agentName: string
  readonly model: string
  readonly provider?: AgentConfig['provider']
  readonly phase: CostEstimateContext['phase']
  readonly taskId?: string
}): CostEstimateContext {
  return {
    agentName: params.agentName,
    model: params.model,
    phase: params.phase,
    ...(params.provider !== undefined ? { provider: params.provider } : {}),
    ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
  }
}

export function estimateIncrementalCost(
  usage: TokenUsage,
  context: CostEstimateContext,
  estimateCost: NonNullable<OrchestratorConfig['estimateCost']>,
): number {
  const cost = estimateCost(usage, context)
  if (!Number.isFinite(cost) || cost < 0) {
    throw new Error(
      `Cost estimator returned invalid cost for agent "${context.agentName}": ${String(cost)}`,
    )
  }
  return cost
}

export function applyBudgetAccounting(params: {
  readonly currentUsage: TokenUsage
  readonly currentCost: number
  readonly usage: TokenUsage
  readonly maxTokenBudget?: number
  readonly maxCostBudget?: number
  readonly estimateCost?: OrchestratorConfig['estimateCost']
  readonly costContext: CostEstimateContext
}): {
  readonly cumulativeUsage: TokenUsage
  readonly cumulativeCost: number
  readonly exceeded?: BudgetExceededError
} {
  const cumulativeUsage = addUsage(params.currentUsage, params.usage)
  const cumulativeCost = params.estimateCost
    ? params.currentCost + estimateIncrementalCost(params.usage, params.costContext, params.estimateCost)
    : params.currentCost

  const exceeded = findExceededBudget({ ...params, cumulativeUsage, cumulativeCost }, params.costContext.agentName)
  return { cumulativeUsage, cumulativeCost, ...(exceeded ? { exceeded } : {}) }
}

/** The budget that the totals are over, if any. */
export function findExceededBudget(
  totals: Pick<RunContext, 'cumulativeUsage' | 'cumulativeCost' | 'maxTokenBudget' | 'maxCostBudget' | 'estimateCost'>,
  agent: string,
): BudgetExceededError | undefined {
  const { cumulativeUsage, cumulativeCost, maxTokenBudget, maxCostBudget, estimateCost } = totals
  if (maxTokenBudget !== undefined && totalTokens(cumulativeUsage) > maxTokenBudget) {
    return new TokenBudgetExceededError(agent, totalTokens(cumulativeUsage), maxTokenBudget)
  }
  if (maxCostBudget !== undefined && estimateCost !== undefined && cumulativeCost > maxCostBudget) {
    return new CostBudgetExceededError(agent, cumulativeCost, maxCostBudget)
  }
  return undefined
}

export function emitBudgetExceeded(
  config: OrchestratorConfig,
  error: BudgetExceededError,
  agent: string,
  task?: string,
): void {
  config.onProgress?.({
    type: 'budget_exceeded',
    agent,
    ...(task !== undefined ? { task } : {}),
    data: error,
  } satisfies OrchestratorEvent)
}

export function recordRunUsage(
  ctx: RunContext,
  usage: TokenUsage,
  costContext: CostEstimateContext,
  agent: string = costContext.agentName,
  task?: string,
): BudgetExceededError | undefined {
  const accounting = applyBudgetAccounting({
    currentUsage: ctx.cumulativeUsage,
    currentCost: ctx.cumulativeCost,
    usage,
    maxTokenBudget: ctx.maxTokenBudget,
    maxCostBudget: ctx.maxCostBudget,
    estimateCost: ctx.estimateCost,
    costContext,
  })
  ctx.cumulativeUsage = accounting.cumulativeUsage
  ctx.cumulativeCost = accounting.cumulativeCost

  if (!ctx.budgetExceededTriggered && accounting.exceeded) {
    closeBudget(ctx, accounting.exceeded, agent, task)
    return accounting.exceeded
  }

  return undefined
}

/** Let no further task start, and report the run as out of budget. */
export function closeBudget(
  ctx: RunContext,
  exceeded: BudgetExceededError,
  agent: string,
  task?: string,
): void {
  ctx.budgetExceededTriggered = true
  ctx.budgetExceededReason = exceeded.message
  const classified = classifyRunFailure(exceeded)
  ctx.outcomeStatus = classified.status
  ctx.outcomeErrorInfo = classified.errorInfo
  emitBudgetExceeded(ctx.config, exceeded, agent, task)
}
