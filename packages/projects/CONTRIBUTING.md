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
src/third_party/open-design/ code ported from Open Design, under Apache-2.0
web/                         web UI (React, Tailwind CSS 4, Radix); Vite builds it into dist/web
web/src/app/                 app shell: router, sidebar, layouts, toasts, shared state
web/src/pages/<screen>/      one folder per screen, with a routes.ts
web/src/settings/            the app settings window
web/src/components/ui/       base components (button, dialog, select, ...)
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
| `memory/MEMORY.md` | Index of the project memory |
| `outputs/<workline id>/` | What each workline produces |
| `.oma/` | Run records, checkpoints, and logs |

The folder is named after the project. Characters Windows forbids become `-`, leading dots and trailing dots or spaces are dropped, the name is cut at 80 characters, and a name already taken (compared the way the file system compares) gets ` 2`, ` 3`, and so on. `project.json` is written last, so a folder that has one is complete. Raise `schemaVersion` when a change would break a reader of the old format.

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
