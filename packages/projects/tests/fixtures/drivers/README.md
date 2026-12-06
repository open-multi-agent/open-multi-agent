# Driver fixtures

| File | Source |
| --- | --- |
| `codex-app-server.jsonl` | Recorded from a real `codex app-server` run (Codex CLI 0.162.1, macOS, ChatGPT sign-in, effort `low`). The task: create `notes.md` with `apply_patch`, write `wc -l` into `count.txt` with a shell command, report the count. Only the server lines the driver reads are kept; the working directory is replaced with `/work`, and hook, MCP, account, and rate-limit notifications are removed. |
| `codex-signed-out.jsonl` | Recorded the same way with `CODEX_HOME` pointing at an empty folder, so Codex has no sign-in: it retries the rejected request nine times over about 30 seconds, then fails the turn. Request ids are redacted. |
| `claude-code-stream.jsonl` | **Not recorded.** Written from the documented `claude -p --output-format stream-json --verbose` message shapes (`system/init`, `assistant`, `user` tool results, `result`), covering a plan (`TodoWrite`), a new file (`Write`), a shell command (`Bash`), a failed tool call, and a question (`AskUserQuestion`). Replace it with a recording once Claude Code is signed in on a test machine: `npm run live:workline -w @open-multi-agent/projects -- --agent claude-code --record tests/fixtures/drivers/claude-code-stream.jsonl`. |
| `claude-code-signed-out.jsonl` | **Not recorded here.** The `system/init` line and the `Not logged in · Please run /login` result as a signed-out `claude -p` reported them in an earlier check; field values other than the message are illustrative. |
| `fake-codex.mjs`, `fake-claude.mjs` | Stand-ins that replay these files over stdio so the drivers' process handling can be tested without the real CLIs. |
