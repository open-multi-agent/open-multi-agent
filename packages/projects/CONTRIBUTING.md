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
src/templates/               project template format: loader, validation, plan, skill install
src/third_party/open-design/ code ported from Open Design, under Apache-2.0
templates/                   project templates that ship with OMA Projects
sample-template/             the smallest complete template, to copy when writing one
web/                         web UI (React); Vite builds it into dist/web
web/src/i18n/                UI string tables: en.ts and zh-CN.ts
tests/                       unit tests
scripts/smoke.mjs            smoke test for the built service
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
