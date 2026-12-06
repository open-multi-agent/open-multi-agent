# Contributing to OMA Projects

OMA Projects lives in the `@open-multi-agent/projects` workspace. It is pre-release and private: nothing here is published to npm, and the release process in [`.github/RELEASING.md`](../../.github/RELEASING.md) does not touch it. The repository-wide guide, [`.github/CONTRIBUTING.md`](../../.github/CONTRIBUTING.md), still applies.

## Run it

From the repository root, after `npm ci`:

```bash
npm run build -w @open-multi-agent/projects   # builds core, the service, and the web UI
npm run start -w @open-multi-agent/projects   # serves http://127.0.0.1:7420
npm run dev -w @open-multi-agent/projects     # same service, web UI from source through Vite
```

Projects go in `~/OMA Projects` by default. While developing, point the service at a scratch folder with `--dir` (or `OMA_PROJECTS_DIR`), for example `npm run dev -w @open-multi-agent/projects -- --dir /tmp/oma-projects`. `--port` (or `OMA_PROJECTS_PORT`) changes the port; `0` picks a free one.

## Checks

```bash
npm run lint -w @open-multi-agent/projects    # type-checks the service, tests, and web UI
npm run test -w @open-multi-agent/projects    # unit tests; temporary folders, no network
npm run smoke -w @open-multi-agent/projects   # after build: starts dist/cli.js and drives it over HTTP
```

CI runs the tests, the build, and the smoke test on Ubuntu, macOS, and Windows.

## Layout

```
src/                         local service (Node): HTTP API, project folders, CLI
src/coordinator/             the coordinator and reviewer on local CLI agents
src/drivers/                 workline drivers: run Claude Code and Codex headless, translate their output into events
src/proc.ts, src/env.ts      starting and stopping agent processes; the environment they start with
src/templates/               project template format: loader, validation, plan, skill install
src/third_party/open-design/ code ported from Open Design, under Apache-2.0
templates/                   project templates that ship with OMA Projects
sample-template/             the smallest complete template, to copy when writing one
web/                         web UI (React); Vite builds it into dist/web
web/src/i18n/                UI string tables: en.ts and zh-CN.ts
tests/                       unit tests
scripts/smoke.mjs            smoke test for the built service
scripts/live-workline.ts     live checks of the drivers against a signed-in agent (never in CI)
```

## Service and UI

The service is one Node process. It owns projects, and later agents and runs, and serves both the JSON API under `/api/` and the web UI, so the two always share one origin. The UI is a web page that reaches the machine only through that API. A desktop shell opens a window onto the service and adds nothing between them.

The service runs agents that act on this computer, so it is reachable only from this computer. Keep these properties for every new route:

- It listens on `127.0.0.1` (or `::1`) and refuses any other address.
- It answers only requests whose `Host` is the loopback address and port, which stops DNS rebinding.
- A non-GET API request that carries an `Origin` must come from the service's own origin, and a body must be `application/json`, so another website open in the same browser cannot write through the API.

| Method | Path | Result |
|---|---|---|
| `GET` | `/api/health` | `{ "ok": true }` |
| `GET` | `/api/projects` | `{ root, projects, unreadable }`, newest project first; `unreadable` names folders whose `project.json` cannot be read |
| `POST` | `/api/projects` | Creates a project from `{ name, goal?, instructions? }` and answers `201` with the project as read back from disk |
| `GET` | `/api/projects/:id` | One project as read back from disk, or `404` |

Errors are `{ "error": { "code", "message" } }`.

## Project folders

One project is one folder the user can see and back up:

| Path | Holds |
|---|---|
| `project.json` | `schemaVersion`, `id`, `name`, `goal`, `createdAt`, `updatedAt` |
| `plan.json` | The workline plan, an OMA [`PlanArtifact`](../../docs/plan-replay.md); `tasks` is empty until a plan exists |
| `instructions.md` | Project instructions |
| `briefs/<workline id>.md` | The full brief the coordinator wrote for each workline, exactly as the workline agent receives it; the workline page shows it at the top |
| `memory/MEMORY.md` | Index of the project memory |
| `outputs/<workline id>/` | What each workline produces |
| `.oma/` | Run records, checkpoints, and logs |

The folder is named after the project. Characters Windows forbids become `-`, leading dots and trailing dots or spaces are dropped, the name is cut at 80 characters, and a name already taken (compared the way the file system compares) gets ` 2`, ` 3`, and so on. `project.json` is written last, so a folder that has one is complete. Raise `schemaVersion` when a change would break a reader of the old format.

## Coordinator

The coordinator plans worklines, answers the person, writes the final summary, and reviews deliverables. It runs on a CLI agent the user is already signed in to, so it needs no model API key: `CliLLMAdapter` in `src/coordinator/` drives `codex exec` or `claude -p` as a text-only OMA `LLMAdapter`. It never goes into core, which must install without optional integrations.

- **Materials by path.** Project files are listed by path and the CLI opens them with its own read-only tools (Codex's read-only sandbox; Claude Code's `Read`, `Glob`, and `Grep` with `--add-dir`). Never paste file content into a coordinator prompt.
- **Effort.** Each call runs one level below the worklines on the CLI's own ladder (`coordinatorEffort`), set per call, never in the user's CLI configuration.
- **Restart.** The coordinator keeps no state between calls. `Coordinator.restart()` stops the calls in flight, which reject with `restarted`; worklines are separate processes and keep running.
- **Fallback.** With `{ "kind": "api", "provider", "model", "apiKeyEnv" }` as the `coordinator` settings, the coordinator uses OMA's built-in provider instead of a CLI. An API model cannot open local files.
- **Errors.** Every failure is a `CoordinatorError` with a `code`: `cli_not_installed`, `cli_signed_out`, `cli_timeout`, `cli_upstream`, `cli_failed`, `api_failed`, `cancelled`, `restarted`, `plan_empty`, `plan_invalid`, `reply_invalid`, `settings_invalid`.

`npx tsx scripts/live-coordinator.ts --agent codex` (or `--agent claude`) checks every coordinator call against the real CLI in a temporary folder. It is not part of `npm test`.

## Workline drivers

A workline is one session of a coding agent already installed on the user's computer. `startWorkline` in `src/drivers/` starts it in the agent's headless mode with the user's own sign-in, and with every permission granted up front so the run never stops to ask:

| Agent | Started as | Effort per run | Interjection | Stop |
|---|---|---|---|---|
| `codex` | `codex app-server` (JSON-RPC over stdio): `thread/start` with `approvalPolicy: never` and `sandbox: danger-full-access`, then `turn/start` | `effort` on `turn/start` | `turn/steer` | `turn/interrupt`, then the process group |
| `claude-code` | `claude -p --input-format stream-json --output-format stream-json --verbose --permission-mode bypassPermissions --no-session-persistence` | `--effort` | another user message on stdin | the process group |

The caller passes the executable (`executable`), or the command name is looked up on `PATH`. Agents start from `cleanAgentEnv()`: when the service itself runs inside a Claude Code session, that session's variables, such as `CLAUDE_CODE_SIMPLE`, would make a child `claude` ignore the user's sign-in, so they are removed. Sign-in settings such as `CLAUDE_CODE_USE_BEDROCK`, and anything passed in `env`, are kept.

Every driver emits the same `WorklineEvent`s (`src/drivers/events.ts`), numbered with `seq` and stamped with `at`. This is the contract with run management and the UI, so change it only by adding:

| Event | Meaning |
|---|---|
| `status` | `connecting` when the process starts and again while the agent retries its connection (a signed-out Codex retries for about 30 s before failing; a network drop mid-run does the same); `running` once the agent's output arrives, and again when it resumes |
| `session` | The agent's session or thread id and its model |
| `step` | The agent's plan changed; `title` is the step in progress. Sent only when the agent keeps a plan (Claude Code's todo list; Codex's plan updates). Otherwise the latest `tool_start` is the current step |
| `thinking` | The model is reasoning, with a summary when the agent gives one |
| `tool_start`, `tool_end` | A tool call, with `kind` (`shell`, `edit`, `read`, `search`, `web`, `mcp`, `other`) and a short `title`. A run that ends mid-call gets a `tool_end` with `ok: false` for each open call |
| `file_change` | `source: 'agent'` from the agent's edit events, which miss edits made through shell commands. `source: 'workspace'` from comparing the working directory before and after the run: the complete list, also in `done.filesChanged` |
| `question` | The agent asked the user something. The run does not wait; answer with an interjection |
| `message` | A complete message from the agent |
| `user_message` | An interjection reached the agent |
| `usage` | Running token totals, plus cost when the agent reports it |
| `error` | An error the agent reported; `retrying: true` means it keeps going |
| `done` | Always last: `ok`, `reason` (`completed`, `failed`, `stopped`), `output`, `error`, `durationMs`, `filesChanged`, `usage` |

Stopping sends the agent's own stop first, then signals the agent's process group: `codex app-server` leaves `git` children running after it exits, so both drivers also clear the group after a normal finish.

To run a workline as a task in an OMA task graph, give the agent `backend: worklineBackend({ agent, cwd, eventsFile, inboxFile? })`, with absolute paths. It is an OMA `process` backend whose command is `src/drivers/runner.ts`: the task prompt arrives on stdin, every event is appended to `eventsFile` as JSON Lines (`readWorklineEvents` parses it), and the final answer becomes the task output; a failed or stopped run fails the task, and OMA skips its dependents. `interjectWorkline(inboxFile, text)` adds a message to the running task; a `user_message` event confirms delivery. The agent runs in the runner's process group, which OMA kills when it stops the run, so stopping the OMA run stops the agent and everything it started.

Unit tests replay recorded output through the translators and run the drivers against stand-ins in `tests/fixtures/drivers/` (POSIX only); their README says where each fixture comes from. `npm run live:workline -w @open-multi-agent/projects -- --agent codex` checks the drivers against the real agent and can record a new fixture with `--record`.

## UI text

The UI is in Chinese and English. Every string it shows comes from the tables in `web/src/i18n/`; components look strings up with `t('key')` and never write text inline. Add each new key to `en.ts` and `zh-CN.ts` together: the compiler rejects a table that is missing a key, and `tests/i18n.test.ts` fails on text written inline in a component.

## Project templates

A template is a folder with a `template.yaml` that fixes a project's worklines, deliverables, and acceptance rules; loading one gives an OMA `PlanArtifact`. The format, where templates are found, and the loader API are in [Project templates](../../docs/project-templates.md). Start a new template by copying [`sample-template/`](sample-template/), and change the format and that page together.

## Code from Open Design

[Open Design](https://github.com/nexu-io/open-design) is licensed under Apache-2.0, which allows its code in this MIT package on these conditions:

- Ported code lives only in `src/third_party/open-design/`.
- Each ported file keeps the upstream copyright and license header it had, and adds a header naming the upstream path and commit and stating that we changed it.
- Each ported file is listed in that folder's [README](src/third_party/open-design/README.md), which also has the exact header to use.
- The upstream `LICENSE` sits in that folder, and any distribution of OMA Projects ships it.

## License of contributions

OMA Projects is released under the [MIT License](LICENSE).

By contributing to the OMA Projects workbench code, meaning anything in this package outside project templates and outside `src/third_party/`, you agree that Shenzhen YuanASI Technology Co., Ltd., which maintains OMA, may in the future distribute the workbench, including your contribution, under license terms other than MIT. Versions already released under MIT stay available under MIT.

This does not cover project templates, wherever they live in this repository: contributions to a template stay under MIT only. Code under `src/third_party/` keeps its upstream license.
