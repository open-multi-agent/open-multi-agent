# Spike: local CLI agents as OMA coordinator and workers

Scripts that check, before any UI is written, whether OMA can drive the coding agents people already have installed (Claude Code, Codex, DeepSeek Harness) both as the coordinator that plans and summarizes and as the workers that do the tasks. Nothing here is a package or a public API. The code is throwaway; the findings in [RESULTS.md](RESULTS.md) are the deliverable.

## What each script checks

| Script | Question | Pass means |
| --- | --- | --- |
| `src/v1-coordinator.mts` | Can a CLI agent be the OMA coordinator? | `runTeam({ planOnly })` returns a plan, `createPlanArtifact` turns it into a valid `PlanArtifact` (assignees in the roster, dependencies resolve, no cycle, at least two tasks), and after a full `runTeam` with stub workers the coordinator's synthesis quotes figures that only the workers produced. Four variants: a hand-written `LLMAdapter` over `claude -p` / `codex exec`, and the community `ai-sdk-provider-claude-code` / `ai-sdk-provider-codex-cli` behind OMA's `AISdkAdapter`. |
| `src/v7-materials.mts` | Can the coordinator plan from materials it has to open? | The goal names a chat screenshot and a compressed PDF from `fixtures/materials/`; the client's constraints exist only inside them. A valid plan must carry at least two facts from each file. Modes: `paths` (the CLI opens both files with its own read-only tools), `attach` (screenshot attached natively, PDF by path), `inline` (screenshot attached, PDF text pasted into the goal) and `sidecar` (screenshot attached, PDF text written to a `.txt` next to the PDF). A variant listed several times reports a pass rate. |
| `src/v2-workers.mts` | Can each agent run as a worker? | **steps**: a run that writes a file and runs a shell command emits structured steps (session, text, tool start/end, usage) while it runs. **stop**: a run stuck in `sleep 300` is stopped on request and no process of its tree survives. **errors**: a missing binary, a signed-out home and an unknown model each fail fast and land in the right failure category. **omaacp** (DSH only): OMA's existing `acp` backend, unchanged, completes a task against `dsh --profile acp`. |
| `src/v3-template-e2e.mts` | Does one template run end to end? | The research-consulting template (`templates/research-consulting/`) becomes a `PlanArtifact` (coordinator writes the per-line briefs), OMA `runFromPlan` runs three worklines in parallel and the memo after all three, every deliverable passes script checks plus a reviewer agent's rubric (one redo allowed), and the coordinator writes the result card. |
| `src/v5-no-prompt.mts` | Do runs finish with every permission auto-approved? | Each agent writes inside and outside its directory, runs shell, reaches the network, commits to git and deletes a file; every side effect is verified on disk and no permission prompt or denial is recorded. |
| `src/v6-effort.mts` | Can reasoning effort be set per call? | The same puzzle at a low and a high level: the CLI reports back the level that was asked for, reasoning tokens move where the CLI reports them, and the global config files are untouched. |
| `src/classify.test.mts` | Failure classification | Messages captured from real runs (and the documented wording of failures that cannot be triggered on demand) map to the categories the workbench would show. |

Supporting code: `src/drivers/` has one structured-step driver per agent (`claude -p --output-format stream-json`, `codex app-server` JSON-RPC, ACP for DSH); `src/proc.mts` spawns and stops process trees (POSIX process groups, `cmd.exe` shim wrapping and `taskkill /T` on Windows); `src/env.mts` strips a host agent session's variables before spawning; `src/workline-run.mts` is the `process` backend command one workline runs (agent run, acceptance, one redo); `src/cli-llm-adapter.mts` is the coordinator adapter.

## Run

Requires Node 22, the repository's root `npm ci` (the scripts import `packages/core/src` directly), and the agents installed and signed in.

```bash
cd spikes/local-cli-agents
npm install
npm run typecheck
npm test
npx tsx src/v1-coordinator.mts --variants codex-cli,codex-aisdk
npx tsx src/v7-materials.mts --variants codex-paths,codex-attach,codex-sidecar
npx tsx src/v2-workers.mts --agents codex,dsh
npx tsx src/v3-template-e2e.mts --assign market=codex,competitors=codex,regulation=dsh,memo=codex --coordinator codex --judge codex
npx tsx src/v5-no-prompt.mts --agents codex,dsh
npx tsx src/v6-effort.mts --agents codex,dsh
```

`DSH_BIN=/path/to/dsh DSH_HOME=/isolated/home` points the DSH checks at another install without touching `~/.dsh`. Runs write evidence JSON to `results/` (gitignored, may contain local paths) and work directories under the system temp directory (`OMA_SPIKE_WORKDIR` overrides it). The agents run with every permission auto-approved and full disk access: run them on a machine you are willing to let them write to.
