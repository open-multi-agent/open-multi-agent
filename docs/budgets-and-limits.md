# Budgets and limits

An agent loop that is allowed to run forever eventually will. This page
collects every ceiling OMA enforces on its own execution: how many turns an
agent may take, how long a run and a single model call may take, when a
repeating agent is stopped, when a task stops to ask a person, and how token and
cost budgets are accounted and enforced. For each one it states the layer it
acts on, its default, and exactly what a caller observes when it trips. The
limits of experimental sessions are in [Sessions](sessions.md#budgets-and-limits).

Two properties hold across all of them and are easy to get wrong:

- **Budgets are checked at turn and task boundaries, not mid-call.** A run can
  overshoot its ceiling by up to one model turn. Treat a cost budget as a
  bound, never as a cent-exact stop.
- **Exhausting a budget does not throw.** The framework reports it as a
  `budget_exceeded` progress event plus result fields. The
  `TokenBudgetExceededError` and `CostBudgetExceededError` classes exist to
  carry the numbers and to classify the outcome, not as control flow you catch.

## Where each limit acts

| Layer | Limits that act here |
|---|---|
| One LLM call | `maxTokens`, `callTimeoutMs` |
| One agent turn | `maxTokenBudget` on the agent, `loopDetection` |
| One agent run | `maxTurns`, `timeoutMs`, `maxTokenBudget` on the agent |
| One task | Run-level token and cost accounting after each attempt, `suspendAfter()` |
| One orchestrator run | `maxTokenBudget`, `maxCostBudget`, `maxConcurrency`, `maxDelegationDepth` |
| One team's runs | `maxConcurrency` on `TeamConfig`, narrowing the orchestrator cap |

## Turn ceiling: `maxTurns`

`AgentConfig.maxTurns` bounds how many model turns one agent run may take.
`AgentRunner` defaults it to `10`
(`packages/core/src/agent/runner.ts`, `this.maxTurns = options.maxTurns ?? 10`).
The internal coordinator has its own default of `3`
(`packages/core/src/orchestrator/coordinator.ts`), overridable through
`CoordinatorConfig.maxTurns`.

When the ceiling is reached the loop simply stops before the next model call.
The result's `output` falls back to the most recent assistant text, and the run
is reported as **successful**: `success: true`, `status.code === 'ok'`, and no
flag distinguishes it from an agent that finished on its own. If you need to
know, compare `result.toolCalls` or the message count against what a completed
task should look like, or set a lower `maxTurns` deliberately and treat a
suspiciously long run as an alert.

`ContextStrategy` of type `sliding-window` also takes a field named `maxTurns`.
That one selects how much history to keep, not how long the agent may run. See
[context management](context-management.md).

## Output ceiling per response: `maxTokens`

`AgentConfig.maxTokens` caps the output tokens of one model response. When it is
unset the provider adapter's default applies: 4,096 for Anthropic and Gemini.
Thinking counts toward it on models that think.

When the last response of a run stops at this limit, the result carries
`truncated: true`:

- With some text, the run still succeeds. `output` holds the partial answer, so
  check the flag before treating it as finished.
- With no text, the run fails with `OutputTruncatedError`
  (`errorInfo.code: 'OUTPUT_TRUNCATED'`), which is retryable. With an
  `outputSchema`, the corrective retry runs first.

A tool call that the limit may have cut off is never run, because its input can
be partial and still parse. The model gets an error result asking it to send a
shorter call, and any complete calls before it run as usual. A response cut off
mid-run also calls `onWarning`, but only the last response sets the flag.

## Wall-clock ceilings: `timeoutMs` and `callTimeoutMs`

Neither has a default. Unset means the run is bounded only by whatever the
vendor SDK does on its own, which is inconsistent across providers and absent
for some.

`AgentConfig.timeoutMs` bounds the **whole agent run**. A fresh
`AbortSignal.timeout()` is minted per `run()` / `stream()` call and merged with
any caller `abortSignal`. On expiry the result is `success: false` with
`status.code === 'timeout'` and a `TimeoutError` whose message names the agent
and the configured value.

`AgentConfig.callTimeoutMs` bounds a **single `adapter.chat()` request**,
re-armed for every model call the runner makes, including the `summarize`
context strategy's own call. A fresh signal per call is what keeps it from
degrading into a second whole-run deadline. When the per-call deadline fires
and the caller's own signal did not, the provider's abort rejection is
translated into an `LLMCallTimeoutError` (`code: 'LLM_CALL_TIMEOUT'`, carrying
`timeoutMs` and `agent`). A caller abort is rethrown as-is rather than
mislabeled as a timeout.

The two compose with each other and with a caller `abortSignal`: whichever
fires first wins. Because the runner calls the model non-streaming, this is a
deadline over the entire response, so keep it generous for slow local models
and large reasoning outputs. Both fields also exist on `CoordinatorConfig`.

An `LLMCallTimeoutError` is classified **retryable**, so a task with
`maxRetries` will try again. A caller cancellation is not.

## Loop detection

`AgentConfig.loopDetection` is off unless configured. When set, the runner
tracks a sliding window of assistant turns and stops an agent that is repeating
itself before `maxTurns` would.

| Field | Default | Meaning |
|---|---|---|
| `maxRepetitions` | `3` | Consecutive identical turns that trigger detection |
| `loopDetectionWindow` | `4` | Recent turns tracked, clamped up to `maxRepetitions` |
| `onLoopDetected` | `'warn'` | `'warn'`, `'terminate'`, or a callback |

Two signatures are tracked independently: the tool signature (tool name plus
recursively key-sorted arguments, so `{b,a}` and `{a,b}` match) and the
whitespace-normalized text output. Either repeating `maxRepetitions` times
consecutively fires detection. Existing assistant turns in the conversation
handed to the runner are replayed into the detector first, so a loop that
started before this run is caught on the first repeat rather than after three
more.

Actions:

- `'terminate'` stops immediately, before any `tool_use` event for that turn,
  so no unpaired tool call is left in the conversation.
- `'warn'` (the default) injects a "you appear to be stuck" message once and
  gives the model another chance. A second detection terminates. Recovering
  resets the cycle, so a later loop gets a fresh warning.
- A callback receives `LoopDetectionInfo` and returns `'continue'`, `'inject'`,
  or `'terminate'`, sync or async.

Detection also calls `onWarning` with the diagnostic detail and emits a
`loop_detected` [stream event](streaming.md#the-streamevent-union). The result
carries `loopDetected: true`, but like `maxTurns` exhaustion it is **not** a
failure: `success` stays `true`. Check the flag if a truncated answer must not
be treated as a finished one.

## Stopping to ask a person: `suspendAfter()`

Loop detection needs an agent to repeat itself. An agent can also be stuck while
every call is different and none of them fails. `suspendAfter()` builds an
[`onToolCall`](hooks-and-callbacks.md#ontoolcall) gate that stops a task after a
fixed amount of work, so a person can decide whether it goes on. The rule is a
count and a clock. The model has no part in it.

```typescript
import { OpenMultiAgent, suspendAfter } from '@open-multi-agent/core'

const orchestrator = new OpenMultiAgent({
  onToolCall: suspendAfter({
    toolCalls: 40,
    elapsedMs: 5 * 60_000,
    gate: applicationToolPolicy, // optional: the gate you already have
  }),
})
```

Set `toolCalls`, `elapsedMs`, or both. The first call past a limit does not run.
The run ends with `status.code === 'suspended'` and that call in
`pendingApprovals`, and continues through the usual
[decide and restore](durable-approvals.md#suspend-decide-and-restore) steps:

- **Approve** to run that same call and let the agent continue.
- **Reject** with a [reason](durable-approvals.md#explain-a-rejection) to leave
  the call out. The model reads the reason and can skip the step or try another
  way.

Either decision starts the count and the clock again.

How the count works:

- **Per task, delegated work included.** Every call that reaches the gate from
  the task's agent, or from an agent it delegates to, counts, including one that
  `gate` denies. A [retry](task-scheduling.md#task-retry-boundaries) continues the
  count. Calls refused before the gate, such as an ungranted tool or invalid
  input, do not count.
- **The clock starts at the first counted call** and is read when a call
  arrives. It never interrupts a running tool or model call; `timeoutMs` and
  `callTimeoutMs` do that. The time a reviewer takes is not counted.
- **One question at a time.** When the model issues several calls in one turn,
  the first one past the limit waits. The others in that turn still run.
- **Every `restore()` starts at zero.** The gate keeps the count in memory for one
  execution of the task. After a crash, `restore()` replays completed calls
  without asking the gate, so a task that had made 39 of 40 calls gets 40 more.

Not every call can wait for a person. Past the limit, one that cannot is refused,
and the model is told to answer with what it has:

- **An agent reached through `delegate_to_agent`** gets no more calls. The next
  call of the task that delegated to it waits for a person. If that task makes no
  more calls, it finishes without asking.
- **A task without a checkpoint** gets no more calls until it ends.
- **An agent run outside a task**, such as `runAgent()`, gets no more calls until
  it ends. Each run has its own count. The judges and revisions of a task's
  `verify` are such runs, so they do not count toward the task.

Before you rely on it:

- `maxTurns` still ends an agent without asking anyone, and its default is `10`.
  Raise it on agents that should stop and ask first.
- To ask, the run needs a checkpoint and a
  [store that can decide atomically](durable-approvals.md#store-requirements).
  Any call can be the one that waits, so every tool's validated input has to be
  [plain JSON](durable-approvals.md#exact-content-binding).
- An agent with its own `onToolCall` does not use the orchestrator's gate, and
  each `suspendAfter()` gate keeps its own count. Agents that delegate to each
  other need to share one gate for the count to cover both.
- Pass your own gate as `gate` instead of calling the returned gate from it. If
  calls of one turn reach it at different times, it can ask about each of them.
- Without `gate`, every call within the limits is allowed.
  [`requireConsequentialConfirmation`](tool-configuration.md#opt-in-confirmation)
  takes that `allow` as the confirmation, so pass a `gate` that decides
  consequential calls.

The request's `reason` tells the reviewer how many calls and seconds the task
used. Pass `reason: ({ toolCalls, elapsedMs }) => string` to write your own. The
no-key [`suspend-after`](../packages/core/examples/patterns/suspend-after.ts)
example shows one approval and one rejection.

## Token and cost budgets

`maxTokenBudget` caps cumulative input plus output tokens. `maxCostBudget` caps
cumulative estimated cost in whatever unit `estimateCost` returns. Both are
declarable at more than one scope:

| Field | Scopes |
|---|---|
| `maxTokenBudget` | `AgentConfig`, `OrchestratorConfig`, `RunTasksOptions` / `RunTeamOptions` |
| `maxCostBudget` | `OrchestratorConfig`, `RunTasksOptions` / `RunTeamOptions` |
| `estimateCost` | `OrchestratorConfig` only |

**When two scopes both set a ceiling, the lower one wins.** A per-run or
per-agent value can narrow its parent but never widen it
(`resolveBudgetCeiling` in `packages/core/src/orchestrator/budget.ts`).

`maxCostBudget` without `estimateCost` throws rather than being silently
ignored, both from the `OpenMultiAgent` constructor and when a run option sets
it: `maxCostBudget requires estimateCost so cost caps cannot be silently
ignored.` `RunAgentOptions` carries no budget fields; use the orchestrator or
agent scope for a `runAgent()` call.

### What happens when a budget trips

Comparison is strictly greater than: crossing the ceiling trips, reaching it
exactly does not. On the first crossing in a run:

1. `onProgress` receives a `budget_exceeded` event whose `data` is the
   `TokenBudgetExceededError` or `CostBudgetExceededError`.
2. The affected result gets `budgetExceeded: true`, `success: false`, and
   `status.code === 'budget_exhausted'` with `errorInfo.kind === 'budget'`.
3. In a team or task run, dispatch stops and the remaining pending or blocked
   tasks are marked `skipped` after in-flight tasks settle. Coordinator
   synthesis is skipped entirely when the budget was already exhausted, so a
   run over budget returns raw task output rather than paying for one more
   call.

Nothing is thrown. Only a caller-supplied `estimateCost` that returns a
non-finite or negative number throws, and that surfaces as a failed task with a
`Cost estimator returned invalid cost` error.

For task retry, a budget outcome is **terminal**: `errorInfo.retryable` is
`false`, so `executeWithRetry` does not spend another attempt on it. See
[task retry boundaries](task-scheduling.md#task-retry-boundaries).

### Where accounting happens

- **`runAgent()`** resolves the agent and orchestrator token ceilings to the
  lower value and pushes it into the agent config, so the runner enforces it at
  each turn boundary. Cost is priced once from the finished result, with
  `phase: 'agent'`.
- **`runTeam()` / `runTasks()`** enforce the run ceiling at task boundaries:
  each attempt's usage is recorded after the task settles, so retry usage
  counts toward the budget. Worker agents do **not** inherit the run ceiling
  into their own config; an `AgentConfig.maxTokenBudget` on a worker bounds
  that one agent run, and the run ceiling bounds the whole DAG.
- **The `runTeam()` short circuit** resolves the selected agent's ceiling
  against the run ceiling exactly like `runAgent()` does.
- **The coordinator** checks the budget before decomposition output is priced
  and again before synthesis runs.
- **`restore()`** continues the count, so a run cannot spend its budget again
  after a crash or an approval. If the run is already over its budget, tasks
  that were running finish and the others are skipped. To continue such a run,
  restore it with a higher ceiling. Checkpoints from version 1.28.1 and earlier
  hold no count: `restore()` adds up the tokens of their completed tasks, and
  the cost starts at zero.

Reaching the ceiling mid-turn does not leave the conversation malformed. The
runner defers its break until the pending `tool_result` blocks are appended, so
no unmatched `tool_use` block can be replayed on a later restore.

## `estimateCost`

OMA ships no model price table on purpose: provider prices, cached-token rules,
regions, and contract rates vary, and a stale built-in table is worse than
none. You supply the pricing.

```typescript
import { OpenMultiAgent, type CostEstimateContext, type TokenUsage } from '@open-multi-agent/core'

const priceTable: Record<string, { input: number; cachedInput: number; output: number }> = {
  'claude-sonnet-4-6': {
    input: 3 / 1_000_000,
    cachedInput: 0.3 / 1_000_000,
    output: 15 / 1_000_000,
  },
}

const orchestrator = new OpenMultiAgent({
  maxCostBudget: 1,
  estimateCost: (usage: TokenUsage, context: CostEstimateContext): number => {
    const price = priceTable[context.model] ?? { input: 0, cachedInput: 0, output: 0 }
    const cached = usage.cache_read_input_tokens ?? 0
    return (usage.input_tokens - cached) * price.input
      + cached * price.cachedInput
      + usage.output_tokens * price.output
  },
})
```

The callback receives the usage of **one** LLM result, not a cumulative total,
and returns the amount to add to the run's estimate. Its `context` carries:

| Field | Notes |
|---|---|
| `agentName` | The agent whose usage is being priced |
| `model` | The effective model after defaults and model routing |
| `provider` | Present when known; a model-route fallback prices each attempt with the route that handled it |
| `phase` | `agent`, `routing`, `short-circuit`, `coordinator`, `worker`, `synthesis`, `consensus`, or `delegated` |
| `taskId` | Present when the usage came from a task |

`phase` and `provider` are what make a per-provider or per-stage price table
possible without threading your own state through the run.

### Prompt-cache hits

`TokenUsage.cache_read_input_tokens` is the part of `input_tokens` that the
provider read from its prompt cache. Agent and team results, stored run
summaries, and the `usage` given to `estimateCost` all have it, and each
model-call span carries it as `oma.usage.cache_read_input_tokens`.

- **It is absent when the provider did not report it.** `0` means the provider
  reported no hit. A total has the field when at least one of its calls did.
- **It is never more than `input_tokens`.** A larger count is dropped, because it
  cannot be part of the input and would make the cost above negative.
- **`input_tokens` is still the full count**, so token budgets do not change.
- **Sources:** Anthropic, Bedrock, Gemini, OpenAI, Azure OpenAI, Copilot, and
  OpenAI-compatible servers that send `prompt_tokens_details.cached_tokens`,
  `prompt_cache_hit_tokens`, or `cached_tokens`. External agents do not report
  it.
- **The AI SDK bridge reports hits only**, and only from providers built for AI
  SDK 6 or later. Those providers also return 0 when their API reported nothing,
  so a 0 is left out. Providers built for AI SDK 5 may count cached tokens
  outside the input, so their count is not used.
- **Cache writes are not reported separately.** They are part of `input_tokens`.
  Anthropic charges more for them than for other input, so the estimate above is
  slightly low for a request that writes to the cache.

## Concurrency ceiling: `maxConcurrency`

`OrchestratorConfig.maxConcurrency` (default `5`) bounds how many agent runs one
orchestrator run may have in flight. `TeamConfig.maxConcurrency` bounds the same
pool for one team's runs, and the two **intersect** — the smaller value wins:

```ts
const orchestrator = new OpenMultiAgent({ maxConcurrency: 5 })

// This team is capped at 2 no matter which orchestrator runs it.
const team = orchestrator.createTeam('rate-limited', {
  name: 'rate-limited',
  agents: [/* … */],
  maxConcurrency: 2,
})
```

A team can narrow the pool for its own runs but never widen it: a team asking
for `10` under an orchestrator set to `2` still runs 2 at a time. Use the team
cap when one workload has a constraint the rest of the application does not —
a self-hosted model that serves one request at a time, or a provider whose
rate limit applies to that team's key.

The cap should be an integer `>= 1`. Any other value — `0`, a fraction, or the
`NaN` that `Number(process.env.MAX_CONCURRENCY)` produces when the variable is
unset — is reported as an `INVALID_TEAM_MAX_CONCURRENCY` warning on
`onProgress`, and the orchestrator value applies instead. The value is checked
here rather than left to the pool's semaphore, which rejects only values below
`1` and would let `NaN` through to a pool that never grants a slot.

The cap applies to `runTeam()` and `runTasks()`, which execute one team through
a pool built for that run. `runAgent()` and consensus runs use no team pool.

Concurrency interacts with delegation: `delegate_to_agent` needs a free pool
slot, so a cap of `1` leaves no room for a delegated call and the delegation is
rejected rather than deadlocking. Size the cap to cover parallel tasks plus any
delegated runs they start.

## Delegation, consensus, and external backends

- **Delegation.** A delegated run's usage is added to the parent agent's total
  and re-checked against the agent budget on the same turn, so a sub-agent
  cannot spend outside the parent's ceiling. Depth is separately bounded by
  `maxDelegationDepth` (default `3`), and delegation is granted per agent like
  any other built-in tool. See
  [delegation](tool-configuration.md#delegation-with-delegate_to_agent).
- **Consensus.** Proposer, judge, and revision usage accumulate into the same
  run total and stop further judge calls once the cap is crossed. There is no
  separate consensus budget knob. See
  [consensus](consensus.md#budget-invariant).
- **External backends.** A process-backend agent reports `{0, 0}` tokens and is
  therefore not budget-gated in practice; an ACP agent is gated only when it
  emits `usage_update`, and its cumulative context figure is recorded as
  per-turn deltas. Size the budget on your LLM agents and bound external agents
  with their own flags. See
  [external agents](external-agents.md#acp-token-accounting-caveat).

Governed `runTeam()` calls interact with budgets in one more way: a `required`
run that exhausts its ceiling before its required execution facts are complete
reports `governanceConclusion: 'unsatisfied'` with `governanceReason: 'budget'`
rather than a clean success, and `preferredUnderBudget: 'degrade'` chooses the
Single topology whenever a ceiling applies. See
[budget ceilings and governed runs](providers.md#budget-ceilings-and-governed-runs).

## Setting these from the CLI

The `oma` CLI merges arbitrary JSON into `OrchestratorConfig` and passes
unrecognized agent fields straight through, so anything JSON-expressible can be
set without writing TypeScript:

- **Works:** `maxTokenBudget` in the orchestrator JSON; `maxConcurrency` in
  either the orchestrator JSON or the team JSON; `maxTurns`, `timeoutMs`,
  `callTimeoutMs`, `maxToolOutputChars`, and `loopDetection` with a string
  `onLoopDetected` on each agent in the team JSON.
- **Does not work:** `maxCostBudget`, because it requires `estimateCost`, and a
  function cannot appear in JSON. Configuring it from the CLI throws at
  orchestrator construction. Likewise a function-valued `onLoopDetected`.

See [CLI reference](cli.md#configuration-files).

## Limits at a glance

| Field | Layer | Default | On breach | Configured on |
|---|---|---|---|---|
| `maxTurns` | Agent run | `10` (coordinator `3`) | Loop stops; `success: true`, no flag | `AgentConfig`, `CoordinatorConfig` |
| `maxTokens` | One model response | Adapter default | `truncated: true`; `OutputTruncatedError` when no text came back | `AgentConfig`, `CoordinatorConfig` |
| `timeoutMs` | Agent run | none | `success: false`, `status.code: 'timeout'`, `TimeoutError` | `AgentConfig`, `CoordinatorConfig` |
| `callTimeoutMs` | One `adapter.chat()` call | none | `LLMCallTimeoutError`, retryable | `AgentConfig`, `CoordinatorConfig` |
| `loopDetection.maxRepetitions` | Agent turn | `3` | `loop_detected` event; warn once then terminate | `AgentConfig`, `CoordinatorConfig` |
| `loopDetection.loopDetectionWindow` | Agent turn | `4`, clamped up to `maxRepetitions` | Widens or narrows the detection window | `AgentConfig`, `CoordinatorConfig` |
| `loopDetection.onLoopDetected` | Agent turn | `'warn'` | Selects warn / terminate / callback | `AgentConfig`, `CoordinatorConfig` |
| `suspendAfter()` `toolCalls`, `elapsedMs` | One task | none | `status.code: 'suspended'`; the call waits for a decision, or is refused where it cannot | `onToolCall` on `OrchestratorConfig` or `AgentConfig` |
| `maxTokenBudget` | Agent run | none | `budgetExceeded: true`, `status.code: 'budget_exhausted'` | `AgentConfig` |
| `maxTokenBudget` | Orchestrator run | none | Same, plus remaining tasks `skipped` | `OrchestratorConfig`, `RunTasksOptions`, `RunTeamOptions` |
| `maxCostBudget` | Orchestrator run | none | Same as the token budget; requires `estimateCost` | `OrchestratorConfig`, `RunTasksOptions`, `RunTeamOptions` |
| `estimateCost` | Per LLM result | none | Invalid return throws; the task fails | `OrchestratorConfig` |
| `maxToolOutputChars` | One tool result | none | String result truncated head plus tail | `AgentConfig`; per-tool `maxOutputChars` wins |
| `maxConcurrency` | Orchestrator run | `5` | Additional tasks wait for a slot | `OrchestratorConfig` |
| `maxConcurrency` | One team's runs | orchestrator value | Same, at the lower of the two caps | `TeamConfig` |
| `maxDelegationDepth` | Delegation chain | `3` | The delegate call is rejected | `OrchestratorConfig` |
| `ToolExecutor` `maxConcurrency` | Parallel tool calls | `4` | Extra calls wait for a slot | `ToolExecutor` constructor only; not reachable from `AgentConfig` |

## Related pages

- [Streaming](streaming.md) for the `budget_exceeded` and `loop_detected` events.
- [Task scheduling](task-scheduling.md#interruption-budgets-and-checkpoints) for
  the drain-then-skip path and retry classification.
- [Consensus](consensus.md#budget-invariant) and
  [tool configuration](tool-configuration.md) for judge and delegation usage.
- [External agents](external-agents.md) for backend token accounting.
- [Durable approvals](durable-approvals.md) for deciding and resuming a task
  that `suspendAfter()` stopped.
- [Context management](context-management.md) for bounding input growth rather
  than run length.
- [Production checklist](production-checklist.md) for where these fit in a
  go-live review.
