# Contributing to OMA Projects

OMA Projects lives in the `@open-multi-agent/projects` workspace. It is pre-release and private: nothing here is published to npm, and the release process in [`.github/RELEASING.md`](../../.github/RELEASING.md) does not touch it. The repository-wide guide, [`.github/CONTRIBUTING.md`](../../.github/CONTRIBUTING.md), still applies.

## What we accept

While OMA Projects is pre-release, its workbench code changes quickly. For pull requests here:

- Bug fixes are welcome. Include a test that fails on `main` and passes with your fix.
- Behavior changes, new features, and UI changes need an issue first. Wait for a maintainer to reply there before you write code, so your work does not collide with changes already under way.
- Project templates are welcome. [Project templates](#project-templates) explains the format.

## Run it

From the repository root, after `npm ci`:

```bash
npm run build -w @open-multi-agent/projects   # builds core, the service, and the web UI
npm run start -w @open-multi-agent/projects   # serves http://127.0.0.1:7420
npm run dev -w @open-multi-agent/projects     # same service, web UI from source through Vite
```

Projects go in `~/OMA Projects` by default. While developing, point the service at a scratch folder with `--dir` (or `OMA_PROJECTS_DIR`), for example `npm run dev -w @open-multi-agent/projects -- --dir /tmp/oma-projects`. `--port` (or `OMA_PROJECTS_PORT`) changes the port; `0` picks a free one. App settings live in a separate per-user folder (see [Agents](#agents)); `OMA_PROJECTS_CONFIG_DIR` moves it, for example to keep a development run from changing your real default agent.

## Checks

```bash
npm run lint -w @open-multi-agent/projects    # type-checks the service, tests, and web UI
npm run test -w @open-multi-agent/projects    # unit tests; temporary folders, no network
npm run smoke -w @open-multi-agent/projects   # after build: starts dist/cli.js and drives it over HTTP
```

CI runs the tests, the build, and the smoke test on Ubuntu, macOS, and Windows. `tests/dsh-live.test.ts` runs only where the [DSH runtime](#dsh-runtime) is installed, so CI skips it.

## Layout

```
src/                         local service (Node): HTTP API, project folders, CLI
src/agents/                  agent detection, login checks, connection tests, default agent
src/settings.ts              app settings file
src/coordinator/             the coordinator and reviewer on local CLI agents
src/drivers/                 workline drivers: run Claude Code and Codex headless, translate their output into events
src/dsh/                     the bundled DSH runtime: worklines as DSH sessions through its SDK, events, the plugin's control channel
src/runs/                    run management: queueing, working folders and worktrees, workline state, inbox, project memory
src/proc.ts, src/env.ts      starting and stopping agent processes (Windows `.cmd` shims, process trees); the environment they start with
src/failure.ts               why an agent failed: failure categories and the next step for each
src/templates/               project template format: loader, validation, plan, skill install
src/third_party/open-design/ code ported from Open Design, under Apache-2.0
dsh-runtime/                 the DSH version OMA Projects ships with, pinned; installed on its own (see "DSH runtime")
dsh-plugin/                  the DSH plugin every runtime mounts (see "DSH runtime")
templates/                   project templates that ship with OMA Projects
sample-template/             the smallest complete template, to copy when writing one
web/                         web UI (React, Tailwind CSS 4, Radix); Vite builds it into dist/web
web/src/app/                 app shell: router, sidebar, layouts, toasts, shared state
web/src/pages/<screen>/      one folder per screen, with a routes.ts
web/src/settings/            the app settings window
web/src/components/ui/       base components (button, dialog, select, ...)
web/src/i18n/                UI string tables: en.ts and zh-CN.ts
desktop/                     desktop app (Electron): its own package and lockfile, outside the npm workspaces
tests/                       unit tests
scripts/smoke.mjs            smoke test for the built service
scripts/live-workline.ts     live checks of the drivers against a signed-in agent (never in CI)
scripts/live-template.ts     runs a template end to end on signed-in agents, with acceptance (never in CI)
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
| `GET` | `/api/agents` | `AgentsOverview`: `{ agents, defaultAgent, preferredAgent, scannedAt }`. Detects on first call, then answers from the last scan |
| `POST` | `/api/agents/rescan` | Body `{}`. Detects every agent again and answers `AgentsOverview`; the UI calls it when the app returns to the foreground |
| `PUT` | `/api/agents/default` | Body `{ "agent": "claude" \| "codex" \| "dsh" \| null }`; `null` returns to automatic. Answers `AgentsOverview`, `400` for anything else |
| `POST` | `/api/agents/:id/test` | Body `{}`. Asks the agent to reply "ok" and answers `ConnectionTestResponse`: `{ result, agent }`. Takes up to 180 s; `404` for an unknown id |
| `GET` | `/api/events` | Server-sent events, one JSON `RunUpdate` per `data:` line: `workline`, `workline_event`, `run`, `activity`, `inbox_changed`, `notification`. See [Runs](#runs) |
| `GET` | `/api/inbox` | `InboxOverview`: `{ items, total, projects }` across every project, newest item first |
| `POST` | `/api/inbox/dismiss` | Body `{ id }`. Only a `deliverables_ready` item can be dismissed (`409` otherwise); answers `InboxOverview` |
| `GET` | `/api/projects/:id/run` | `ProjectRunView`: `{ projectId, started, paused, done, settings, worklines, counts, startedAt?, doneAt? }`, worklines in plan order |
| `POST` | `/api/projects/:id/run/start` | Body `{}`. Starts the plan, or adds worklines the plan gained since; answers `ProjectRunView`. `409` when the plan is empty or invalid, or a code project's folder is not a git repository |
| `POST` | `/api/projects/:id/run/pause`, `/run/resume` | Body `{}`. Pauses or continues the whole project; answers `ProjectRunView` |
| `GET`, `PATCH` | `/api/projects/:id/run/settings` | `RunSettings`: `{ maxParallel, workspace, materials, templateId? }`. `PATCH` takes any of these fields; the workspace cannot change once started |
| `GET` | `/api/projects/:id/activity?after=<seq>` | `{ entries }`: the coordinator conversation's event lines (`ActivityRecord`), after `seq` when given |
| `POST` | `/api/projects/:id/coordinator/restart` | Body `{}`. Stops the coordinator's calls in flight; worklines keep running. Answers `{ restarted: true }` |
| `GET` | `/api/projects/:id/worklines/:wid` | `WorklineDetail`: the workline view plus `brief` (the full text the coordinator wrote) and `attemptLog` |
| `GET` | `/api/projects/:id/worklines/:wid/events?attempt=<n>&after=<seq>` | `{ attempt, events }`: the driver's `WorklineEvent`s of one attempt, the latest by default |
| `POST` | `/api/projects/:id/worklines/:wid/interject` | Body `{ text }`. To the running agent, or to the next attempt (which a stopped, failed, or finished workline then starts) |
| `POST` | `/api/projects/:id/worklines/:wid/answer` | Body `{ questionId, answer, via?: "inbox" \| "board" }`; missing `via` defaults to `board`, and any other value gets `400`. `409` when the question was already answered |
| `POST` | `/api/projects/:id/worklines/:wid/stop`, `/rerun`, `/close` | Body `{}`. Each answers the `WorklineView` |
| `GET`, `POST` | `/api/projects/:id/memory` | `GET`: `{ index, entries }`. `POST` body `{ name?, text }` adds an entry and answers it with `201` |
| `DELETE` | `/api/projects/:id/memory/:name` | Removes one memory entry |

Errors are `{ "error": { "code", "message" } }`. Run routes answer `400` (`invalid_input`), `404` (`not_found`), or `409` (`conflict`: the action does not fit the workline's or project's state).

## Desktop app

`desktop/` packages the service and the web UI as a desktop app. It is a window onto the service and adds nothing between the two: the window loads the service's own origin, so the three local-safety properties above hold unchanged.

`desktop/` is a separate npm package with its own `package-lock.json`, and it is not one of the repository's workspaces. Electron and electron-builder are installed only when you work on the app and in the `Projects desktop` workflow; `npm ci` at the root, the CI workflow, and `npm run verify` never download them.

```bash
npm run build -w @open-multi-agent/projects   # at the repository root: the service the app runs
cd packages/projects/desktop
npm ci                                        # downloads Electron, so `npm start` can run it
npm start                                     # builds the main process and opens the app on this checkout's service
npm run pack:mac                              # stages the service and DSH and builds a dmg for this Mac in out/
```

To keep Electron's downloads off a full disk, set `ELECTRON_CACHE` and `ELECTRON_BUILDER_CACHE` to a folder on another volume first.

- **Service.** The app starts `dist/cli.js` from `Resources/service` with its own Electron binary running as Node (`ELECTRON_RUN_AS_NODE=1`) and an IPC channel, with `OMA_PROJECTS_RUNTIME=dsh` unless the environment sets another runtime, so worklines run on the [DSH runtime](#dsh-runtime) the app ships. Over that channel the service sends `{ type: "ready", url }` once it listens, or `{ type: "error", code, message }` if it cannot start; it stops on `{ type: "stop" }` and when the channel closes, so a crashed app never leaves it running. Both paths are the same stop as `SIGTERM`: `RunningServer.close()`, then exit. Anything the service must clean up on exit, such as the agent processes of running worklines, belongs on that path, and the app quitting reaches it. `ELECTRON_RUN_AS_NODE` stays set for the service's children, so a workline runner started with `process.execPath` runs as Node too; `cleanAgentEnv` removes it before any agent starts, so an agent can still run Electron apps.
- **Port.** The first launch asks for port `0`; later launches ask for the port the service had last time and fall back to `0` when it is taken. A stable port keeps the UI's local storage, which belongs to one origin, across launches.
- **Staging.** `npm run stage` copies the built service into `desktop/stage/service`: `dist/`, `templates/`, the Open Design `LICENSE` next to the ported code, and a `node_modules/` holding exactly the production dependencies, at the versions the root lockfile installed. Optional peer dependencies of core stay out, so in the app the coordinator's API fallback supports only providers that need no optional SDK. It also copies `dsh-plugin/`, and installs the DSH runtime from `dsh-runtime/`'s lockfile into `desktop/stage/dsh-<arch>/dsh-runtime` for each architecture in `OMA_STAGE_ARCHS` (comma-separated; this Mac's by default), without install scripts, then removes its source maps and type declarations, which are half of its files and which Node never loads; electron-builder adds the one for each build's architecture as `Resources/service/dsh-runtime` and fails a build whose architecture was not staged or whose runtime still has its type declarations. It then starts a copy of the staged service outside the checkout and loads its home page, so a missing dependency fails the build, and runs one scripted workline on the staged runtime for this Mac (`desktop/scripts/check-dsh.mjs`, no network or key). A new runtime dependency of the service needs no change here. The runtime adds about 550 MB and about 21,000 files to each app; electron-builder's signer opens every file in the app to find the ones to sign, so `electron-builder.config.mjs` loads graceful-fs, which queues opens past the open-file limit instead of failing with `EMFILE`.
- **First open.** The first time a copy of the app is opened, macOS checks every file in it against the code signature and scans it before any of the app's code runs, and the wait grows with the number of files. Ad hoc signed builds opened from an external disk on an M1 waited 16 s without the DSH runtime, 82 to 84 s with all of it, and 56 to 58 s with what staging keeps; every later open took under a second. A signed and notarized build was not measured. The app cannot shorten or explain this wait, since it is not running yet, so keep files that do nothing at run time out of the bundle. The wait comes before the service starts and is not part of DSH's start, which is described under [DSH runtime](#dsh-runtime).
- **The Intel build on Apple silicon.** An Apple silicon Mac runs the Intel build under Rosetta, which translates again the machine code V8 compiles while DSH loads. On an M1, DSH's handshake then takes 32 to 42 s against under 1 s in the arm64 app, and a slower Mac passes the 60 s limit, which fails the workline with an error that names Rosetta. An Intel Mac translates nothing; it was not measured. The workflow checks the Intel app on an Apple silicon runner, so it turns V8's compilers off for that run: `NODE_OPTIONS=--jitless ELECTRON_RUN_AS_NODE=1 arch -x86_64 "<x64 app>/Contents/MacOS/OMA Projects" scripts/check-dsh.mjs "<x64 app>/Contents/Resources/service"` loads the same runtime and native parts and runs the same workline, with a handshake of 4 to 6 s.
- **Electron version.** The Electron version is limited by DSH's native module, which loads only under the Electron versions it was built for: check which versions the bundled DSH supports before upgrading Electron, or before upgrading DSH. `desktop/package.json` pins Electron exactly, and `tests/desktop-electron.test.ts` fails when that version is not on its list for `DSH_VERSION`; where the runtime is installed, it also checks the list against the versions the native module names.
- **Window.** Context isolation and the renderer sandbox are on; the page gets no Node access. Links to other origins open in the default browser, and nothing else can be loaded in the window.
- **Data.** The service keeps its folders: projects in `~/OMA Projects`, settings in the folder described under [Agents](#agents). Electron's own data goes in a `Desktop` subfolder of that settings folder, and the service log in `~/Library/Logs/OMA Projects/service.log` on macOS.

### What the app gives the web UI

The UI must also work in a plain browser, so it treats both of these as optional:

- **Back in front.** Each time the app comes back to the foreground (macOS: the app becomes active; elsewhere: one of its windows gets focus), the window receives a DOM event, `window.addEventListener('oma:foreground', ...)`. Rescanning agents on it is the UI's job (`POST /api/agents/rescan`).
- **`window.omaDesktop`.** Present only in the app; the type is `OmaDesktopBridge` in `desktop/src/bridge.ts`.

| Method | Result |
|---|---|
| `getAppInfo()` | `{ version, platform, arch }` of the app |
| `getUpdate()` | The `UpdateCheck` from the check the app starts at launch, waiting for it if it is still running |
| `checkForUpdate()` | Checks again and returns the new `UpdateCheck` |

`UpdateCheck` is `{ status, currentVersion, latestVersion, releaseUrl, checkedAt, error? }`. `status` is `available` when GitHub has a newer published release tagged `projects-v<version>`, `up_to_date`, or `unknown` when the check failed, in which case the UI shows nothing. `releaseUrl` is always a `https://github.com/` release page; the UI can link to it, and the app opens it in the browser. The check never downloads anything, has a 10-second limit, and never delays or fails the launch.

Releases, signing, and the secrets they need are in [`desktop/RELEASING.md`](desktop/RELEASING.md).

## Agents

`src/agents/` finds the coding agents on this computer and says whether each can run a workline. The rest of the service never searches for executables itself.

| Agent | id | Override | Version | Login check | Sign in with |
|---|---|---|---|---|---|
| Claude Code | `claude` | `CLAUDE_BIN` | `claude --version` | `claude auth status` | `claude auth login` |
| Codex | `codex` | `CODEX_BIN` | `codex --version` | `codex login status` | `codex login` |
| DeepSeek Harness | `dsh` | `DSH_BIN` | `dsh --version` | none; the connection test finds out | `dsh web`, then add the key on its Models page |

The catalog is `src/agents/catalog.ts`; install pages are there too.

- **Finding executables.** The user never types a path. The search tries the override variable, then PATH, then the well-known toolchain folders (Homebrew, `~/.local/bin`, nvm, fnm, volta, mise, npm prefixes; on Windows `%APPDATA%\npm`, scoop, fnm). An app started from Finder or the Start menu gets a short PATH, so the toolchain folders matter. On Windows only PATHEXT extensions count, and `.cmd` shims start through `cmd.exe`.
- **Starting one.** Use `agentEnv(executable)` for the environment and `agentInvocation(executable, args)` for the command. `agentEnv` removes a host Claude Code session's variables when the service runs inside one (the user's own `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_OAUTH_TOKEN` and similar stay) and puts the executable's folder first on PATH, because an npm-installed CLI starts with `#!/usr/bin/env node` and `node` sits next to it.
- **Login.** An API key in the environment counts as signed in: `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` (or Bedrock or Vertex enabled) for Claude Code, `CODEX_API_KEY` or `OPENAI_API_KEY` for Codex, `DEEPSEEK_API_KEY` for DeepSeek Harness. Otherwise the login check decides. DeepSeek Harness has no login check and stays `unknown` until a connection test runs.
- **Connection test.** Sends "Reply with only: ok" from a temporary folder: `claude -p --output-format json`, `codex exec --json --sandbox read-only`, or one ACP session with `dsh --profile acp`. Permission requests are rejected. A passing result is kept until the executable, version, or login state changes; a failed one only until the next rescan, since the person may have signed in meanwhile. A passing test outranks a login check that says signed out, because `claude auth status` knows only Claude.ai credentials.
- **States.** `ready`, `not_installed`, `not_runnable`, `signed_out`, `connection_failed`. Each status has `next`: `install` with a URL, `sign_in` with a command, `test_connection`, `retry`, or `null`. The UI words these; the service sends no UI text. `detail` is redacted raw output for a details view.
- **Default agent.** The preferred agent while it is `ready`, else the first `ready` one in the order Claude Code, Codex, DeepSeek Harness, else `null`.
- **For other modules.** The service owns one `AgentRegistry` at `RunningServer.agents`. `agents.requireExecutable(id)` returns the executable or throws `AgentUnavailableError` with the status; `agents.resolve(id)` returns the status; `agents.defaultAgent()` returns the id. Types are exported from `src/index.ts`.

App settings are `settings.json` in `~/Library/Application Support/OMA Projects` on macOS, `%APPDATA%\OMA Projects` on Windows, and `$XDG_CONFIG_HOME/oma-projects` (default `~/.config/oma-projects`) elsewhere; `OMA_PROJECTS_CONFIG_DIR` overrides the folder. It holds `schemaVersion` and `defaultAgent`. Writers keep fields they do not know, so other settings can share the file.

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
- **Output schema.** `CliLLMAdapter` implements OMA's native structured output (`supportsNativeStructuredOutput`, see [structured output](../../docs/structured-output.md)): the schema of a call's `responseFormat` goes to Codex as `--output-schema <file>` (the answer stays the final agent message) and to Claude Code as `--json-schema` (the answer is the result's `structured_output`, or the result text when that is missing). The template briefs, the review, and the template recommendation send one, in the subset OpenAI's strict structured outputs accept (every property required, `additionalProperties: false`); the planner without a template runs OMA's coordinator with `outputSchemaMode: 'auto'`, so OMA sends its task-list schema and unwraps the `{ "value": [...] }` answer itself. Every reply is still parsed and checked as before. When the CLI rejects the schema itself, the call runs once more without it, later calls on that adapter send none, and `CliLLMAdapter.calls` marks the rejected call `outputSchema: "rejected"`; the adapter never throws `StructuredOutputRejectedError`, so OMA does not run the call a third time. `Coordinator.reply` has three answer shapes and asks in the prompt only; the API fallback declares no native support and gets no schema.
- **Effort.** Each call runs one level below the worklines on the CLI's own ladder (`coordinatorEffort`), set per call, never in the user's CLI configuration.
- **Restart.** The coordinator keeps no state between calls. `Coordinator.restart()` stops the calls in flight, which reject with `restarted`; worklines are separate processes and keep running.
- **Fallback.** With `{ "kind": "api", "provider", "model", "apiKeyEnv" }` as the `coordinator` settings, the coordinator uses OMA's built-in provider instead of a CLI. An API model cannot open local files.
- **Errors.** Every failure is a `CoordinatorError` with a `code`: `cli_not_installed`, `cli_signed_out`, `cli_rate_limited`, `cli_quota_exhausted`, `cli_upstream`, `cli_bad_config`, `cli_timeout`, `cli_failed`, `api_failed`, `cancelled`, `restarted`, `plan_empty`, `plan_invalid`, `reply_invalid`, `settings_invalid`. A failed CLI call also has `category`, the same failure category a workline `error` event carries (see "Failures" below); its code is `cli_` plus that category, or `cli_failed` for `unknown`. A `reply_invalid`, `plan_invalid`, or `plan_empty` error caused by the reply also has `reply`, the coordinator's whole reply, while `details` shows only its first 300 characters; for a reply that is not JSON, `details` also says where strict JSON parsing stopped.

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
| `error` | An error the agent reported, or a failure to start or run it. `retrying: true` means the agent is retrying on its own and the run keeps going; act on `retrying: false`, which `done` with `reason: 'failed'` follows. `category` and `next` say why and what to do (see "Failures" below); `code` is the agent's own error code, for diagnostics |
| `stalled` | No output (stdout or stderr) for `silentMs`, set by `stallAfterMs` (default 10 minutes; `0` turns it off). Sent once per silence; the run keeps going until someone stops it, and the next output sends `status: running`. A reconnect after a retrying error gets one extra window before silence counts, so an agent that never comes back still stalls |
| `done` | Always last: `ok`, `reason` (`completed`, `failed`, `stopped`), `output`, `error`, `durationMs`, `filesChanged`, `usage` |

Stopping sends the agent's own stop first, then stops its whole process tree: on POSIX, SIGTERM to the agent's process group, then SIGKILL after a grace period; on Windows, `taskkill /T /F`. `codex app-server` leaves `git` children running after it exits, so both drivers also clear what the agent left behind after a normal finish. Codex runs each shell command in a process group of its own, and on Windows a process whose parent has exited is no longer in its tree, so `src/proc.ts` notes every running agent's descendants shortly after it starts and every few seconds, and clears those too, checking creation times so a reused PID is never signalled.

`src/proc.ts` tracks every process `startProcess` starts. `stopAllProcesses()` stops them all with their grace period, and `installProcessCleanup()` kills whatever is left when the host process exits; `src/cli.ts` uses both, on `SIGINT`, `SIGTERM`, and `SIGHUP`. A host that embeds `startServer` does the same. The workline runner stops its agent if the process that started it disappears.

Every agent command, including the coordinator's and the agent checks', starts through `startProcess`, which resolves a bare command name through `PATH` and `PATHEXT` on Windows and runs `.cmd` and `.bat` shims (how npm installs CLIs there) through `cmd.exe` with each argument quoted so that spaces and `%VAR%` reach the agent unchanged (`commandInvocation`).

### Failures

`classifyFailure` in `src/failure.ts` turns what a failed agent left behind (spawn error, exit code, Codex `codexErrorInfo`, Claude Code's API error field and HTTP status, the error text) into a category with one fixed next step:

| `category` | Meaning | `next` |
|---|---|---|
| `signed_out` | Not signed in, or the sign-in or key was rejected or expired | `sign_in` |
| `rate_limited` | Too many requests, or the service is busy or overloaded | `auto_retry`: wait and retry without asking |
| `quota_exhausted` | The plan's usage limit, credits, or spend cap is used up | `switch_agent`: do not retry; run the workline on another agent, or wait for the reset. On the DSH runtime, `top_up`: add credit or change the key |
| `upstream` | Provider outage, server error, or network failure | `retry` |
| `not_installed` | The executable is missing or cannot start | `install` |
| `bad_config` | The agent rejected a setting, such as a model it does not have | `change_settings` |
| `unknown` | None of the above | `view_details` |

A DSH model-service error code (see [DSH runtime](#dsh-runtime)) decides before any text. Quota wording wins over a 429 status, because providers report an exhausted plan with the same status as a short-term rate limit. The UI text for each category and next step is under `failure.*` in `web/src/i18n/`. Add a case to `tests/fixtures/failures/messages.json`, with its source, whenever an agent's wording turns up that the classifier gets wrong.

To run a workline as a task in an OMA task graph, give the agent `backend: worklineBackend({ agent, cwd, eventsFile, inboxFile? })`, with absolute paths. It is an OMA `process` backend whose command is `src/drivers/runner.ts`: the task prompt arrives on stdin, every event is appended to `eventsFile` as JSON Lines (`readWorklineEvents` parses it), and the final answer becomes the task output; a failed or stopped run fails the task, and OMA skips its dependents. `interjectWorkline(inboxFile, text)` adds a message to the running task; a `user_message` event confirms delivery. The agent runs in the runner's process group, which OMA kills when it stops the run, so stopping the OMA run stops the agent and everything it started.

Unit tests replay recorded output through the translators and run the drivers against stand-ins in `tests/fixtures/drivers/`, started through a shell script on POSIX and a `.cmd` shim on Windows (CI runs them on `windows-latest`); their README says where each fixture comes from. `npm run live:workline -w @open-multi-agent/projects -- --agent codex` checks the drivers against the real agent and can record a new fixture with `--record`.

## DSH runtime

OMA Projects ships with DSH at one exact version and can run every workline on it instead of on the agents installed on the user's computer. `src/dsh/` drives it through DSH's SDK client (`@deepseek-ai/dsh-sdk-client`). The drivers above are unchanged and still run when the DSH runtime is off.

- **Turning it on.** `startServer({ runtime: 'dsh' })`, or `OMA_PROJECTS_RUNTIME=dsh` in the environment of the CLI or the desktop app. The run manager then starts every workline with `agent: 'dsh'` and `projectDir`, whatever the task's `assignee`.
- **The pinned version.** `dsh-runtime/package.json` pins `@deepseek-ai/dsh` and `@deepseek-ai/dsh-sdk-client` to `DSH_VERSION` in `src/dsh/runtime.ts`, without a range; `tests/dsh.test.ts` checks that the manifest, its lockfile, and the constant agree. The runtime is about 750 MB, so it is not a workspace and the root `npm ci` leaves it out: run `npm ci` in `packages/projects/dsh-runtime/`. When a project's first workline starts, `loadDshHarnessFactory` checks both installed versions and throws `DshRuntimeError` on a mismatch or a missing install. `OMA_DSH_RUNTIME_DIR` points at another install. The desktop app carries its own copy next to the service (see [Desktop app](#desktop-app)).
- **Process.** The SDK starts DSH as a child of the service with the service's own Node (`process.execPath`), so the user needs neither DSH nor Node. A project gets one runtime, keyed by its folder and shared by its worklines; each workline is a DSH session of its own in its working folder. A runtime counts as started once DSH answers the SDK handshake and the plugin answers a `ping` on its control channel; otherwise its worklines fail, with `not_installed` when the runtime folder has no DSH. The handshake has 60 s (`INITIALIZE_TIMEOUT_MS`) and takes under 1 s on an M1, 2 to 3 s on the first start after an install. A handshake that runs out of time fails with a message saying DSH was still loading, as opposed to a DSH that exited, and naming Rosetta when the Intel build runs on an Apple silicon Mac (see [Desktop app](#desktop-app)). A runtime with no worklines closes after 2 minutes, and every runtime closes with the service. DSH exits when its stdin closes, so it ends with the service even after `SIGKILL`; an `exit` handler also kills any runtime still running.
- **Home and credentials.** The runtime uses its own DSH home, `dsh/` next to the app settings file (`OMA_DSH_HOME` overrides), never the user's own. DSH reads the model key from `.credentials.yaml` in that home or from `DEEPSEEK_API_KEY` in the service's environment; OMA Projects never reads, logs, or stores it. `OMA_DSH_PROVIDER` and `OMA_DSH_MODEL` pick the provider and model for the whole runtime (by default DSH's own, `deepseek-official` and `deepseek-v4-flash`); a model per workline is not available through the SDK.
- **Permissions.** DSH runs with `DSH_PERMISSION_MODE=danger-full-access`: sandbox `danger-full-access` and approvals `never`, inherited by its subagents, the same full grant the other drivers give. Its environment is `cleanAgentEnv()` plus that variable, and `ELECTRON_RUN_AS_NODE` when the desktop app set it, without which the Electron binary would start as an app.
- **Profile patch.** Each runtime starts with a patch in `oma-projects/` under the DSH home (mode 600, deleted when the runtime closes; patches a killed service left behind are removed when the next runtime starts). It disables the rows in `DISABLED_ROWS` (`src/dsh/home.ts`): the plugin manager; the Codex, Claude Code, ACP, and SDK subagents; and scheduled tasks, which would wake a session after its workline ended. Worklines keep DSH's in-process subagents (`subagent`, `subagent_fork`). If a request in a workline's session tree still offers the model `plugin_manager`, a `schedule_*` tool, or another `subagent_*` tool, the workline fails and its sessions are ended.
- **The plugin.** `dsh-plugin/` is a DSH plugin package, `oma-projects-dsh-plugin`, that the patch mounts in every runtime with id `oma-projects`. It is plain ESM with no dependencies and reaches DSH only through the context DSH passes to `apply`, so it loads in whatever DSH the runtime folder holds. Each feature is a module that `index.js` applies with its own config section; today the only one is `control.js`. `dshPluginPath()` finds it next to the service's `dist/`.
- **Control channel.** The SDK's JSON-RPC server answers a fixed set of methods and plugins cannot add one, so `control.js` listens on its own Unix socket in the user's temp folder (a named pipe on Windows), reachable only from this computer, and answers only requests that carry the random token the patch gives each runtime. Requests are one JSON line each: `ping`; `activity`, the work DSH counts for a session (running turn, subagents, background jobs); and `end`, which archives a root session with `stopActivity` (ending its turn, subagents, and jobs and keeping anything from waking it) and stops each listed subagent session.
- **Stopping.** `stop()` ends the workline's sessions through the control channel, waits up to 15 s for the session to settle, and otherwise closes the runtime. A workline stopped before its runtime is ready ends at once and never reaches DSH. Other worklines in the runtime keep running. The stopped workline's last event is `done` with `reason: 'stopped'`.
- **Finishing.** A workline finishes when its session goes from `running` to `idle`, `session/wait` returns (DSH does once the whole subagent tree is quiet), and `activity` reports nothing for any session in the tree. A background job keeps the workline running: when the job ends, DSH wakes the model for a follow-up turn, and the next `idle` checks again. A job that never ends, such as a dev server, keeps the workline running until it is stopped, and the stall timer reports it after 10 minutes of silence. Every finish and failure then ends the sessions, so nothing the workline started keeps running. Its output is the last assistant text.
- **Questions.** `ask_user_question` becomes one `question` event per question, with id `<request>/<question>`. An interjection written by `answerText` answers its question, with the option whose label it matches or as free text; any other interjection answers every open question. Without open questions, an interjection is another prompt to the session.
- **Events.** `request/context` gives `session` (once); `assistant/message` gives `thinking`, `message`, and `usage` (input includes cache reads and writes, `cachedInputTokens` is the cache reads); `tool/call` and `tool/result` give `tool_start` and `tool_end`, plus `file_change` with `source: 'agent'` for `write`, `edit`, and `apply_patch`; `todo/write` gives `step`; `llm/retry` gives `error` with `retrying: true` and `status: connecting`; a `turn/end` with an error gives `error` with `retrying: false`. Subagent sessions' events are not forwarded, but they keep the stall timer from firing.
- **Failures.** DSH's model-service error code is the event's `code` and decides the category: `AUTH`, `MISSING_CREDENTIAL`, `INVALID_CREDENTIAL` are `signed_out`; `ACCOUNT_SIGN_IN_REQUIRED` and `ACCOUNT_TOKEN_INVALID` (a DeepSeek account sign-in) are also `signed_out`; `QUOTA` and `ACCOUNT_QUOTA` are `quota_exhausted` with `next: 'top_up'`, since there is no other agent to switch to; `RATE_LIMIT` is `rate_limited`; `SERVER`, `TRANSPORT`, `TIMEOUT`, `STREAM_CLOSED`, `EMPTY_RESPONSE` are `upstream`; `INVALID_REQUEST`, `UNKNOWN_MODEL`, `MODEL_UNSUPPORTED` are `bad_config`; other codes fall back to the message text. A runtime that cannot start or that dies fails its worklines.
- **Tests.** `tests/dsh.test.ts` runs the driver against a stand-in SDK client that mounts the real plugin on a stand-in plugin context. `tests/dsh-live.test.ts` runs the installed runtime with a scripted model route (`tests/fixtures/dsh/script-model.mjs`): no network and no key. It checks that stopping ends foreground, subagent, and background commands and that an idle runtime leaves no process behind.

## Runs

`src/runs/` runs a project's plan. The service owns one `RunManager` at `RunningServer.runs`; `runs.project(id)` returns a `ProjectRun` with every action the routes above call. Types are exported from `src/index.ts`.

- **Scheduling.** The plan is the OMA `PlanArtifact` in `plan.json`, checked with `planProblems` before it starts. A workline starts once every dependency is `completed` or `closed`, at most `maxParallel` at once (default 3, 1 to 16; raising it starts queued worklines at once). A workline coming back (continue, redo, resume) goes before one that has not started. The run manager schedules worklines itself instead of calling `runFromPlan`, because one workline has to stop, rerun, or wait for a person's answer while the others go on.
- **States.** `queued`, `running`, `reviewing`, `completed`, `needs_you`, `paused`, `stopped`, `closed`. `needs_you` carries `attention`: `question`; `error` with a `code` (the drivers' categories `signed_out`, `rate_limited`, `upstream`, `not_installed`, `bad_config`, `unknown`, plus `stalled`, `time_limit`, `agent_unavailable`, `agent_unsupported`, `workspace_failed`); `quota_exhausted` with the agent; or `review_failed` with the reviewer's feedback. State follows the driver's events only.
- **Agents.** A task's `assignee` (`claude`, `claude-code`, `codex`, `dsh`) picks the agent; anything else uses the default agent. The executable comes from `agents.requireExecutable`. An installed DSH has no workline driver and gives `agent_unsupported`. With `runtime: 'dsh'` every workline runs on the bundled DSH instead, whatever its assignee, and no executable is looked up (see [DSH runtime](#dsh-runtime)).
- **Working folders.** A project works in folders by default: each workline in `outputs/<id>/`. With `workspace: { kind: "git", repo }` each workline gets a git worktree at `.oma/worktrees/<id>/` on branch `oma/<first 8 characters of the project id>/<id>` (`..` and a trailing `.lock` in the id become `-` and `-lock`), started from the commit the repository was on when the run started, or from its dependency's branch when it has exactly one. When the workline completes, its changes (without installed skills) are committed to its branch. Only `git worktree` and commands inside the worktree run, so the person's branch, commit, and uncommitted changes stay as they were, and the person's other worktrees are never pruned. Materials are listed by path in the prompt and never copied.
- **Prompt.** The brief from `briefs/<id>.md` first, then `instructions.md`, where to work, the project memory, materials, what each dependency concluded (with its output folder and branch), and on a later attempt why it started again and the person's messages. Each attempt's prompt is kept in `.oma/runs/<id>/<n>.prompt.md`.
- **Templates.** With `templateId` set, each workline's skills are installed into its working folder before every attempt, and `limits.maxMinutes` stops the agent at the limit (`time_limit`; limits past about 24 days are not enforced). Installed skill and plugin folders are left out of "files changed" and of deliverables.
- **Questions.** A `question` event puts the workline in `needs_you` at once, while the agent may still run. It stays there until the person answers, however its session ended; nothing answers for the person and nothing times out. An answer goes to the running agent as an interjection, or into the next attempt's prompt. Either place in the UI may answer; the question then disappears from both, and a second answer gets `409`.
- **Failures.** The decision reads the `category` of the last `error` event with `retrying: false`, never message text: `rate_limited` retries on its own after 30 s, 2 min, and 5 min (`retryAt` shows when), then becomes `needs_you`; `quota_exhausted` never retries; the rest go to `needs_you` with the category as `code`, and an error without a known category is `unknown`. A driver `stalled` event (no output for a while) puts a running workline in `needs_you` with `stalled` while the agent keeps running; its next output returns it to `running`. A message to a failed, stopped, or finished workline starts its next attempt.
- **Review.** `StartServerOptions.review` takes a `ReviewHook`. A workline whose agent finished is `reviewing` while the hook runs; a fail redoes it once with the feedback, a second fail is `review_failed`. Without a hook, or when the hook returns `null`, the workline completes.
- **Pause and restart.** Pausing stops every running agent and keeps those worklines `paused`; continuing resumes them. A workline with an open question stays `needs_you` through the pause, and its answer continues it once the project runs again. A message sent while a workline is reviewed or committed starts another attempt instead of being dropped. When the service stops, running worklines are stopped and saved as `paused` with the project paused; after a crash they are read back the same way. Nothing starts again until the person continues the project.
- **On disk.** `.oma/run-settings.json`, `.oma/runs/state.json` (rewritten atomically), `.oma/runs/<id>/<n>.jsonl` (events of attempt `n`), `.oma/runs/<id>/output.md` (the latest final answer), and `.oma/activity.jsonl`.
- **Conversation and notifications.** The activity log has one line per event the coordinator conversation shows: `run_started`, `workline_done` (title and one sentence from the final answer), `workline_needs_you`, `answered`, `project_paused`, `project_resumed`, `project_done`, `coordinator_message`, `coordinator_restarted`. `ProjectRun.recordCoordinatorMessage(text)` adds a coordinator message. `notification` updates (`coordinator_message`, `workline_error`, `needs_you`) are what a desktop shell turns into system notifications.
- **Inbox.** Kinds: `question` (one item per question, with options), `plan_ready` (a plan not started yet), `error`, `quota_exhausted`, `review_failed`, `deliverables_ready` (until dismissed). `projects` gives each project's `waiting` count (the sidebar dot) and its counts per state.
- **Memory.** `memory/` holds one Markdown file per entry and `MEMORY.md`, an index rebuilt from the files whenever an entry changes and after every attempt, so files an agent adds show up. `ProjectMemory` implements OMA's `MemoryStore`.

## Web UI

Import web modules through the `@/` alias, which points at `web/src/`.

**Design rules** live at the top of `web/src/index.css`: six type sizes (11, 12, 13, 15, 17, 22 px; 13 is the base), greys plus ink, and colour only for state (amber `warn` waits on the user, emerald `brand` is done, red `destructive` failed). Shadows (`shadow-float`, `shadow-dialog`) are only for things that float: menus, popovers, dialogs, toasts. Use the theme tokens (`bg-sidebar`, `text-muted-foreground`, `text-subtle`, `bg-selected`, ...) rather than raw colours, so dark mode keeps working.

**Components.** Build from these before writing new ones:

| Import | What |
|---|---|
| `@/components/ui/button` | `Button` with variants `default`, `outline`, `ghost`, `secondary`, `destructive`, `link` and sizes `default`, `sm`, `xs`, `lg`, `icon` |
| `@/components/ui/dialog` | `Dialog`, `DialogContent`, `DialogTitle`, ... (Radix) |
| `@/components/ui/dropdown-menu` | `DropdownMenu`, `DropdownMenuContent`, `DropdownMenuItem`, ... (Radix) |
| `@/components/ui/select` | `Select`, `SelectTrigger`, `SelectContent`, `SelectItem` (Radix) |
| `@/components/ui/tooltip` | `Tooltip`, `TooltipTrigger`, `TooltipContent`; the provider is already mounted |
| `@/components/ui/input` | `Input` |
| `@/components/common` | `Logo`, `StatusIcon` (the four status visuals), `ProgressRing`, `FailedIcon` |
| `@/components/settings-window` | `SettingsWindow`, `SettingsGroup`, `SettingsRow`: the settings dialog layout |
| `@/app/toast` | `useToast()`: one-line receipts at the bottom of the window |
| `@/app/shell` | `useShell()`: the project list (`projects`, `refreshProjects`), the app settings window, and the sidebar's "New project" requests |
| `@/api/http` | `getJson`, `sendJson`, `ApiError` for calls to the service; put each area's calls in its own file under `web/src/api/` |
| `@/lib/utils` | `cn()` to merge class names |

**Screens.** Each screen lives in its own folder under `web/src/pages/` with a `routes.ts`:

```ts
import type { PageRoute } from '@/app/routes'
import { Templates } from './Templates'

export const routes: readonly PageRoute[] = [{ path: '/templates', component: Templates }]
```

The app finds every `pages/*/routes.ts` on its own, so adding a screen edits no shared file. Paths are [wouter](https://github.com/molefrog/wouter) patterns: read parameters with `useParams()` and move with `useLocation()` or `<Link>`. A screen sits beside the sidebar unless its route sets `layout: 'bare'`, which gives it the whole window. Two screens claiming the same path, even with different parameter names, is an error; a fixed path such as `/projects/new` wins over `/projects/:id`; an unknown path goes to `/`. A sidebar entry stays disabled until a screen claims its path.

## UI text

The UI is in Chinese and English. Every string it shows comes from the tables in `web/src/i18n/`; components look strings up with `t('key')` and never write text inline. Add each new key to `en.ts` and `zh-CN.ts` together: the compiler rejects a table that is missing a key, and `tests/i18n.test.ts` fails on text written inline in a component.

Both tables have one section per screen, in the same order. Name a key `<section>.<name>`, such as `home.composerPlaceholder` or `templates.useTemplate`, and add it only inside its screen's section, so work on different screens never edits the same lines. Words every screen shares go in the app shell section (`app.`, `language.`, `common.`, `nav.`, `status.`).

## Project templates

A template is a folder with a `template.yaml` that fixes a project's worklines, deliverables, and acceptance rules; loading one gives an OMA `PlanArtifact`. The format, where templates are found, and the loader API are in [Project templates](../../docs/project-templates.md). Start a new template by copying [`sample-template/`](sample-template/), and change the format and that page together.

`npm run live:template -w @open-multi-agent/projects -- --goal "..."` runs a template end to end on signed-in agents: the coordinator writes the briefs, OMA runs the plan with each workline on `worklineBackend`, and each workline is accepted as it finishes (the template's script checks, then its rubric through `Coordinator.review`) and redone once with the reasons if it fails. `--template` picks the template folder (default the bundled `templates/research-consulting/`), `--agent` the workline agent, `--coordinator` the coordinator and reviewer, and `--input id=value` the template inputs. It writes the project to a temporary folder and a record of timings and acceptance results to `.oma/live-template.json` there. A planning reply the coordinator could not use is saved whole as `.oma/plan-reply-<n>.txt` and listed under `planFailures` in the record, and planning is asked once more. It uses the agents' quota and is not part of `npm test`.

## Code from Open Design

[Open Design](https://github.com/nexu-io/open-design) is licensed under Apache-2.0, which allows its code in this MIT package on these conditions:

- Ported code lives only in `src/third_party/open-design/`.
- Each ported file keeps the upstream copyright and license header it had, and adds a header naming the upstream path and commit and stating that we changed it.
- Each ported file is listed in that folder's [README](src/third_party/open-design/README.md), which also has the exact header to use.
- The upstream `LICENSE` sits in that folder, and any distribution of OMA Projects ships it. The desktop app's staging step copies it next to the compiled ported code.

`desktop/` follows Open Design's desktop packaging in approach (the service started by the app's own binary as Node, ad hoc signing for unsigned builds, the entitlements, notarization through electron-builder) but contains no code copied from it. Code ported into `desktop/` later goes in `desktop/src/third_party/open-design/` under the same four rules, with its own `LICENSE` and README.

## License of contributions

OMA Projects is released under the [MIT License](LICENSE).

By contributing to the OMA Projects workbench code, meaning anything in this package outside project templates and outside `src/third_party/`, you agree that Shenzhen YuanASI Technology Co., Ltd., which maintains OMA, may in the future distribute the workbench, including your contribution, under license terms other than MIT. Versions already released under MIT stay available under MIT.

This does not cover project templates, wherever they live in this repository: contributions to a template stay under MIT only. A skill a template copies unchanged from elsewhere keeps its own license, with the license file in the skill's folder. Code under `src/third_party/` keeps its upstream license.
