# create-oma-app agent rules

Read with the root [AGENTS.md](../../AGENTS.md). `template/` (shared base) and `templates/{id}` (overlays) are copied verbatim into every user's new project, so write them as end-user code and docs; `npm run test:repo-rules` checks their mechanical constraints (dotfiles, `files`, placeholders, pins, template lists).

- During a release window the template pin of `@open-multi-agent/core` may name a version that is not published yet. That is expected; do not "fix" it. Local checks never install the pin, so a green run does not validate the pinned version: `.github/workflows/release-smoke.yml` does, after publish.
