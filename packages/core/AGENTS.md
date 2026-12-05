# @open-multi-agent/core agent rules

Read with the root [AGENTS.md](../../AGENTS.md). Paths are relative to `packages/core/`.

## Adding an LLM adapter

Decide how the provider behaves under `egressPolicy` in `prepareProviderBaseURL`: an OpenAI-compatible provider needs an entry in `PROVIDER_DEFAULT_BASE_URLS` or an endpoint environment variable so its origin can be checked, and a provider whose SDK opens connections OMA cannot guard must be declared unsupported so it fails closed. `npm run test:repo-rules` then requires its rows in [docs/providers.md](../../docs/providers.md) and [docs/egress-policy.md](../../docs/egress-policy.md).

## Non-obvious invariants

Each spans several files and links to the `docs/` page that owns the contract.

- **Tool errors are values:** tool failures return `ToolResult` with `isError: true` and never throw through the runner. LLM API failures propagate. A failed task cascades to its dependents while independent tasks continue.
- **Built-in tools are default-deny:** a built-in is granted only through `AgentConfig.tools`, `toolPreset`, or `OrchestratorConfig.defaultToolPreset`. Registered custom tools are granted by registration but still honor `disallowedTools`. Ungranted calls return an error. See [tool configuration](../../docs/tool-configuration.md).
- **Per-call gates run below grants:** `onToolCall` runs after Zod validation and before execution; denial returns an error `ToolResult`, and a throwing or invalid gate fails closed. Ungranted tools never reach it. `AgentConfig.onToolCall` overrides the orchestrator default.
- **Delegation is orchestration-only and separately granted:** `delegate_to_agent` exists only in `runTeam()` and `runTasks()` workers and must be granted explicitly. Self-delegation, cycles, unknown targets, excess depth, and exhausted pool capacity are rejected; delegated usage counts against the parent budget.
- **Filesystem tools are sandboxed; `bash` is not:** filesystem built-ins resolve paths and symlinks within `AgentConfig.cwd` or `OrchestratorConfig.defaultCwd`, defaulting to `<cwd>/.agent-workspace`. `null` disables the sandbox. Shell execution has no filesystem boundary. See [sandbox and shell](../../docs/sandbox-and-shell.md).
- **Reasoning is dropped unless opted in:** provider reasoning blocks the target adapter cannot echo are discarded unless `preserveReasoningAsText` is set; inline `<thinking>` text is never rebuilt into a signed block. See [context management](../../docs/context-management.md).
- **Native tool calls win:** the local-model text extractor runs only when a server emits no native tool calls.
- **External backends replace the LLM runner:** process and ACP backends work in `cwd` themselves, so the runner tool loop, sandbox, and context strategy do not apply; queue, scheduler, memory, and budget still do. See [external agents](../../docs/external-agents.md).
- **Ownership is opt-in, and its writes fail closed:** without a `runStore` a checkpoint has no owner and two processes can both advance it. With one, a run holds a lease before dispatch, checkpoint writes fence on its token, and a worker that lost its lease never reports success. See [run store](../../docs/run-store.md).
- **Evaluation observes results:** online sampling, scoring, and persistence are best-effort and isolated from the business response; scorer failures become `scorer_error` and are excluded from aggregates. See [evaluation](../../docs/evaluation.md).
