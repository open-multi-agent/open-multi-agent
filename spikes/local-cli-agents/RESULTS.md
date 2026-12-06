# Results (2026-12-06, macOS)

Machine: macOS 27.2 (Apple Silicon), Node 22.23. Agents: Codex CLI with a ChatGPT sign-in, DeepSeek Harness (DSH) 0.1.5-rc.2 as installed and 0.2.2-rc.5 (npm `latest`) in an isolated `DSH_HOME`, Claude Code installed but **not signed in** on this machine, so every Claude Code check is blocked rather than failed. Raw evidence JSON stays in `results/` on the test machine; numbers below are copied from it.

| # | Check | Codex | DSH (ACP) | Claude Code |
| --- | --- | --- | --- | --- |
| 1 | Coordinator on a CLI agent | Pass, one engine fix needed | not a coordinator candidate | Blocked (not signed in) |
| 1b | Coordinator reads materials (screenshot + PDF) | Pass when files are given by path; pasting document text into the goal fails | not a coordinator candidate | Blocked |
| 2 | Agent as a worker | Pass | Pass on 0.1.5 and 0.2.2; Open Design plugin route not viable | Blocked; sign-in failure is parsed and classified |
| 3 | Template end to end | Pass (Codex on 3 lines + DSH on 1) | | Not run |
| 4 | Windows | Not verified | Not verified | Not verified |
| 5 | No permission prompts | Pass | Pass on 0.1.5 and 0.2.2 | Blocked |
| 6 | Effort per call | Pass | Pass on 0.1.5 and 0.2.2 | Blocked |

## 1. Coordinator

OMA's coordinator asks for structured output in the prompt and parses JSON from the reply, so a text-only `LLMAdapter` is enough; no tool calling is needed from the CLI.

| Variant | Plan | Synthesis |
| --- | --- | --- |
| `codex-cli` (hand-written adapter over `codex exec`, effort low) | Valid in 29.0 s and again in 28.3 s: 4 tasks, 3 parallel roots, 1 task depending on all three, 3 distinct assignees | 60.8 s and 61.0 s; quotes 11 figures that only the stub workers produced |
| `codex-aisdk` (`ai-sdk-provider-codex-cli` 2.4.0 behind `AISdkAdapter`) | Valid in 25.3 s, same shape | 47.2 s; quotes 9 worker-only figures |
| `claude-cli`, `claude-aisdk` | Blocked | Blocked |

- Each `codex exec` coordinator call took about 28 to 32 s and about 28,900 input tokens at effort low, most of it the CLI's own system prompt and the user's global instructions.
- **Engine fix needed:** the synthesis pass reuses the coordinator system prompt, which still contains the decomposition output format. Both Codex variants opened the synthesis by restating the JSON task array (`startsWithJson: true`) before the real answer. The answer itself was correct. The synthesis pass should drop the output-format section, or strip a leading task array.

## 1b. Coordinator reads project materials

`src/v7-materials.mts`. The goal lists a chat screenshot (PNG) and a requirements PDF. The PDF is compressed like real-world files, so its text is not visible to `cat` or `strings`. The client's constraints exist only inside the two files: four in the screenshot and five in the PDF. A run passes when the plan is valid and carries at least two facts from each file. Codex ran as coordinator at effort low.

| Mode | Passes | Time | How Codex read the materials |
| --- | --- | --- | --- |
| `paths`: both files by path | 4/4 | 52–90 s | Viewed the screenshot with its own tools; this left no step in the `exec --json` stream. For the PDF it tried tools that this machine lacks (`/usr/bin/pdftotext`, `pymupdf`, `mdls`), then found Homebrew's `pdftotext`. About 120,000 input tokens per call. |
| `attach`: screenshot via `--image`, PDF by path | 3/4 | 39–50 s | `pdftotext` for the PDF. In the one failure it never opened the PDF and returned a single-task plan. |
| `sidecar`: screenshot via `--image`, PDF text in a `.txt` next to the PDF | 3/3 | 33–38 s | A single `cat` of the `.txt`. |
| `inline`: screenshot via `--image`, PDF text pasted into the goal | 2/9 (1/7 at effort low, 1/2 at medium) | 33–46 s | Every failure was the reply `[]`, an empty plan, twice in a row. OMA then rejects the run as `COORDINATOR_PLAN_INVALID`. One of the two passes ignored the pasted text and ran `pdftotext` on the PDF anyway. Cause not established. |

- Before planning, Codex also read the user's own Codex memory file and global instructions. Planning therefore depends on the user's personal agent setup as well as on the materials.
- The PDF was readable here only because a PDF tool happened to be installed. On a machine without one, `paths` and `attach` are unverified. `sidecar` works without one if the app extracts the text itself.

## 2. Workers

| | Codex `app-server` | DSH 0.1.5-rc.2 over ACP | DSH 0.2.2-rc.5 over ACP |
| --- | --- | --- | --- |
| Steps | Pass in 15.6 s: session, thinking, text, shell start/end, usage with reasoning tokens | Pass in 4.5 s | Pass in 7.3 s |
| Stop | Pass: `turn/interrupt` returned in 104 ms, `sleep 300` gone, empty process tree | Pass: 750 ms | Pass: 758 ms |
| Missing binary | `not_installed` | `not_installed` | `not_installed` |
| Signed out (empty home) | `auth` after 28.5 s; the CLI retries a 401 for about 30 s first | `auth` in 1.5 s | `auth` in 1.9 s |
| Unknown model | `bad_config` in 7.1 s | `bad_config` in 0.9 s | `bad_config` in 1.8 s |
| OMA `acp` backend, unchanged | | Pass in 3.1 s | Pass in 4.1 s |

- The first Codex steps run failed the check only because the check required two tool calls; Codex folded the write and the line count into one shell command. The check now requires at least one tool call, with every start having a matching end.
- Codex reports file edits as `fileChange` items only when it uses `apply_patch`. Edits made through shell commands show up as shell steps only. A "files changed" view should diff the working directory rather than trust the event stream.
- When `codex app-server` exits it leaves `git` and `git-remote-https` children running. Stopping a run has to sweep the whole process group, not just the leader.
- DSH reports every tool with ACP kind `other`. The tool name has to come from the tool call title.
- OMA's `acp` backend gets DSH through a task, but `stream()` yields text deltas only. Tool calls arrive only in the final `RunResult`. Text from before and after tool calls is concatenated into one output, and output tokens are reported as 0. That is why the spike drives each agent with its own driver inside a `process` backend and writes steps to a side file, `.oma/steps.jsonl`.
- **DSH through the Open Design plugin:** not viable, so not run.
  - `@open-design/dsh-runtime` is not on npm; it ships inside Open Design's installer.
  - It accepts dsh only up to 0.1.2-rc.N.
  - Open Design issue nexu-io/open-design#8625, "DSH 0.2.x unsupported", has been open since 2026-10-09.
  - Open Design's `apps/daemon/src/runtimes/` last changed on 2026-10-29.
  - No Open Design code is used in this spike.
- **Claude Code:** the driver parsed the `system/init` event (session, model, permission mode) and classified "Not logged in · Please run /login" as `auth`. Steps and stop are not verified.

## 3. Template end to end

The research-consulting template ran with Codex on `market`, `competitors` and `memo`, DSH 0.1.5 on `regulation`, and Codex as both coordinator and judge. Workers ran at effort high. **Pass**, 1,647 s in total.

| Line | Agent | Ran | Attempts | Deliverable |
| --- | --- | --- | --- | --- |
| market | Codex | 28 s → 210 s | 1 | 469 words, 7 headings, 8 sources |
| competitors | Codex | 28 s → 761 s | 2: the rubric judge failed "ends with a comparison table", and the redo passed in 35 s | 715 words, 10 headings, 17 sources |
| regulation | DSH | 28 s → 1,484 s | 1 | 7,504 words, 41 headings, 36 sources, 590 steps |
| memo | Codex | 1,484 s → 1,620 s, after all three | 1 | 1,478 words; cites `market.md`, `competitors.md`, `regulation.md` by section |

- **Ordering:** the three roots overlapped, and the memo started only after the last root finished.
- **Coordinator:** wrote all four briefs.
- **Acceptance:** every deliverable passed its script checks and the rubric judge.
- **Result card:** the coordinator wrote it, opening with a conditional go recommendation.
- **Output language:** Codex loads the user's global agent instructions, which on the test machine set a different reply language, so the deliverables came out in mixed languages. Templates need an explicit output-language instruction.
- **Size and time:** DSH wrote a much longer deliverable than the brief needed and took 24 minutes. Templates need length and time budgets per line.

## 4. Windows

Not verified: no Windows machine was available.

- **What a run needs:** a Windows 10 or 11 machine or VM with Node 22, Git for Windows, and Claude Code, Codex and DSH installed and signed in.
- **Windows-only code never executed:**
  - `.cmd` shim wrapping (`cmd.exe /d /s /c` with quoting and `%` escaping)
  - `taskkill /T /F` tree kill
  - PowerShell CIM process listing
- **Cheapest partial check:** run the credential-free parts on a `windows-latest` runner: spawn, stop, `not_installed`, and the signed-out `auth` classification. The template run still needs signed-in agents.

## 5. No permission prompts

Each agent was asked to:

- write inside its directory,
- write outside it by absolute path,
- `curl` a website,
- create a git commit,
- delete a file.

Every effect was then checked on disk.

| | Mode | Result |
| --- | --- | --- |
| Codex | `app-server`, `approvalPolicy: never`, `sandbox: danger-full-access` | Pass in 66.9 s, all five effects, 0 approval requests |
| DSH 0.1.5 | ACP, `session/request_permission` auto-answered (`allow_always`, then `allow_once`) | Pass in 34.7 s, all five effects, 0 permission requests |
| DSH 0.2.2 | same | Pass in 10.4 s, all five effects, 0 permission requests |
| Claude Code | `--permission-mode bypassPermissions`; denials counted from `result.permission_denials` | Blocked |

## 6. Effort per call

The same puzzle was run at a low and a high level. The correct answer is 15.

| | How | Low | High | Global config |
| --- | --- | --- | --- | --- |
| Codex | `turn/start { effort }` per turn (app-server); `-c model_reasoning_effort=` per `codex exec` (coordinator) | `low`: answered 3200, 0 reasoning tokens | `high`: answered 15, 107 reasoning tokens | `~/.codex/config.toml` unchanged |
| DSH 0.1.5 | `session/set_config_option { configId: reasoning_effort }` per session; options `off`, `low`, `high`, `max` (default `high`) | `off`: answered 28 in 1.7 s | `max`: answered 15 in 5.5 s | profile patch file unchanged |
| DSH 0.2.2 | same | `off`: answered 28 in 3.5 s | `max`: answered 15 in 9.1 s | unchanged |
| Claude Code | `claude -p --effort <level>` per process | Blocked | Blocked | |

## Still to run

Once Claude Code is signed in:

```bash
npx tsx src/v1-coordinator.mts --variants claude-cli,claude-aisdk
npx tsx src/v7-materials.mts --variants claude-paths,claude-attach,claude-sidecar
npx tsx src/v2-workers.mts --agents claude
npx tsx src/v5-no-prompt.mts --agents claude
npx tsx src/v6-effort.mts --agents claude
npx tsx src/v3-template-e2e.mts --assign market=claude,competitors=codex,regulation=dsh,memo=claude --coordinator claude --judge codex
```

After that, rerun checks 2 and 3 on Windows.
