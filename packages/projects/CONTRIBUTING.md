# Contributing to OMA Projects

OMA Projects lives in the `@open-multi-agent/projects` workspace. It is pre-release and private: nothing here is published to npm, and the release process in [`.github/RELEASING.md`](../../.github/RELEASING.md) does not touch it. The repository-wide guide, [`.github/CONTRIBUTING.md`](../../.github/CONTRIBUTING.md), still applies.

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

CI runs the tests, the build, and the smoke test on Ubuntu, macOS, and Windows.

## Layout

```
src/                         local service (Node): HTTP API, project folders, CLI
src/agents/                  agent detection, login checks, connection tests, default agent
src/settings.ts              app settings file
src/coordinator/             the coordinator and reviewer on local CLI agents
src/drivers/                 workline drivers: run Claude Code and Codex headless, translate their output into events
src/proc.ts, src/env.ts      starting and stopping agent processes; the environment they start with
src/templates/               project template format: loader, validation, plan, skill install
src/third_party/open-design/ code ported from Open Design, under Apache-2.0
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

Errors are `{ "error": { "code", "message" } }`.

## Desktop app

`desktop/` packages the service and the web UI as a desktop app. It is a window onto the service and adds nothing between the two: the window loads the service's own origin, so the three local-safety properties above hold unchanged.

`desktop/` is a separate npm package with its own `package-lock.json`, and it is not one of the repository's workspaces. Electron and electron-builder are installed only when you work on the app and in the `Projects desktop` workflow; `npm ci` at the root, the CI workflow, and `npm run verify` never download them.

```bash
npm run build -w @open-multi-agent/projects   # at the repository root: the service the app runs
cd packages/projects/desktop
npm ci                                        # downloads Electron, so `npm start` can run it
npm start                                     # builds the main process and opens the app on this checkout's service
npm run pack:mac                              # stages the service and builds a dmg for this Mac in out/
```

To keep Electron's downloads off a full disk, set `ELECTRON_CACHE` and `ELECTRON_BUILDER_CACHE` to a folder on another volume first.

- **Service.** The app starts `dist/cli.js` from `Resources/service` with its own Electron binary running as Node (`ELECTRON_RUN_AS_NODE=1`) and an IPC channel. Over that channel the service sends `{ type: "ready", url }` once it listens, or `{ type: "error", code, message }` if it cannot start; it stops on `{ type: "stop" }` and when the channel closes, so a crashed app never leaves it running. Both paths are the same stop as `SIGTERM`: `RunningServer.close()`, then exit. Anything the service must clean up on exit, such as the agent processes of running worklines, belongs on that path, and the app quitting reaches it. `ELECTRON_RUN_AS_NODE` stays set for the service's children, so a workline runner started with `process.execPath` runs as Node too; `cleanAgentEnv` removes it before any agent starts, so an agent can still run Electron apps.
- **Port.** The first launch asks for port `0`; later launches ask for the port the service had last time and fall back to `0` when it is taken. A stable port keeps the UI's local storage, which belongs to one origin, across launches.
- **Staging.** `npm run stage` copies the built service into `desktop/stage/service`: `dist/`, `templates/`, the Open Design `LICENSE` next to the ported code, and a `node_modules/` holding exactly the production dependencies, at the versions the root lockfile installed. Optional peer dependencies of core stay out, so in the app the coordinator's API fallback supports only providers that need no optional SDK. It then starts a copy of the staged service outside the checkout and loads its home page, so a missing dependency fails the build. A new runtime dependency of the service needs no change here.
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

This does not cover project templates, wherever they live in this repository: contributions to a template stay under MIT only. Code under `src/third_party/` keeps its upstream license.
