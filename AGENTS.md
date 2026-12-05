# AGENTS.md

Working agreement for AI agents in this repository. Behavior and contracts live in [`docs/`](docs/README.md), indexed by the question each page answers. Rules a machine can check live in [`scripts/repo-rules.test.mjs`](scripts/repo-rules.test.mjs), CI, and the compiler instead of here.

## Before you finish

Run `npm run verify`. It picks lint, tests, build, and scaffold checks from the files you changed; `--dry-run` prints the plan. Unit tests mock every provider and need no network or API keys. `npm run test:e2e` needs real keys: run it only when a change needs real-provider proof and credentials are safely available, and never print them. Report each command and its outcome, and name anything you skipped with the reason.

## Judgment the checks cannot make

- Add or update tests for behavior changes, asserting the property (value, error type, side effect) rather than only that a call returns.
- When public behavior changes, update the `docs/` page that owns it in the same change; run `ls docs/` before deciding a topic is undocumented. A package README is a landing page: at most a short paragraph and a link, and `README_zh.md` changes with `README.md`.
- Core must install and run without optional integrations. OpenTelemetry belongs in `@open-multi-agent/otel`.
- Telemetry is not execution state: losing or deleting traces never rolls back a run or deletes checkpoints, and export failures never fail an agent, task, or run. Redaction is best-effort, so never deliberately log or persist secrets.
- Edit sources, never generated `dist/`. There is no formatter; match nearby style.
- Releases span three packages with independent versions and template pins. Follow [`.github/RELEASING.md`](.github/RELEASING.md); never infer the process.
- In a managed worktree, never change `.git` ownership or permissions, and run `npm ci` there instead of linking another checkout's `node_modules`.
