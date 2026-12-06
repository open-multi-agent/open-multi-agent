# Driver fixtures

| File | Source |
| --- | --- |
| `codex-app-server.jsonl` | Recorded from a real `codex app-server` run (Codex CLI 0.162.1, macOS, ChatGPT sign-in, effort `low`). The task: create `notes.md` with `apply_patch`, write `wc -l` into `count.txt` with a shell command, report the count. Only the server lines the driver reads are kept; the working directory is replaced with `/work`, and hook, MCP, account, and rate-limit notifications are removed. |
| `codex-signed-out.jsonl` | Recorded the same way with `CODEX_HOME` pointing at an empty folder, so Codex has no sign-in: it retries the rejected request nine times over about 30 seconds, then fails the turn. Request ids are redacted. |
| `claude-code-stream.jsonl` | **Not recorded.** Written from the documented `claude -p --output-format stream-json --verbose` message shapes (`system/init`, `assistant`, `user` tool results, `result`), covering a plan (`TodoWrite`), a new file (`Write`), a shell command (`Bash`), a failed tool call, and a question (`AskUserQuestion`). Replace it with a recording once Claude Code is signed in on a test machine: `npm run live:workline -w @open-multi-agent/projects -- --agent claude-code --record tests/fixtures/drivers/claude-code-stream.jsonl`. |
| `claude-code-signed-out.jsonl` | Recorded from a real signed-out `claude -p` run (Claude Code 2.1.287, macOS, 2026-12-06): the `system/init`, the synthetic assistant message carrying `error: "authentication_failed"`, and the failed `result`. The init line is cut to the fields the driver reads plus a few for context, its tool list is shortened, and the working directory is replaced with `/work`. |
| `codex-model-not-found.jsonl` | Recorded from a real `codex app-server` run (Codex CLI 0.162.1, macOS, ChatGPT sign-in, 2026-12-06) started with the model `no-such-model-oma-fixture`, which the account cannot use: the turn fails at once with `model_not_found`. Only the lines the driver reads and the model warning are kept, and the thread result is cut to its id and working directory. |
| `fake-codex.mjs`, `fake-claude.mjs` | Stand-ins that replay these files over stdio so the drivers' process handling can be tested without the real CLIs. |

Wording for failures that cannot be triggered on demand (rate limits, used-up quota, outages) is in `../failures/messages.json`, each case with its source.
