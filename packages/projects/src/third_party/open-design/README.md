# Code ported from Open Design

Upstream: [nexu-io/open-design](https://github.com/nexu-io/open-design), Apache License 2.0, "Copyright 2026 Open Design contributors". [`LICENSE`](LICENSE) is the upstream license file, copied unchanged from commit `de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf`. Upstream had no `NOTICE` file at that commit; if a later commit we port from has one, copy it here unchanged.

Every file in this folder follows these rules (Apache-2.0 section 4):

1. It starts with this header, above any copyright or license header the upstream file already had, which stays as it was:

   ```ts
   // Ported from nexu-io/open-design <upstream path> at <full commit sha>.
   // Copyright 2026 Open Design contributors. Licensed under the Apache License, Version 2.0; see LICENSE in this folder.
   // Modified by the OMA Projects authors: <what changed, in one line>.
   ```

2. It has a row in the table below.
3. Code outside this folder may import it, but ported code is not copied anywhere else.

Anything that distributes OMA Projects (an installer, an archive) ships this folder's `LICENSE` alongside the ported code.

| File | Upstream path | Upstream commit | What changed |
|---|---|---|---|
| `toolchain.ts` | `packages/platform/src/toolchain.ts` | `de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf` | Platform and file system are injectable, so Windows paths are tested on any OS |
| `command.ts` | `packages/platform/src/command.ts` | `de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf` | Kept `createCommandInvocation` and its quoting only; injectable platform; empty arguments quoted; arguments with a line break or NUL refused |
| `detection.ts` | `apps/daemon/src/runtimes/detection.ts` | `de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf` | Kept `classifyVersionProbeFailure` and its launcher patterns; takes a plain probe result |
| `auth.ts` | `apps/daemon/src/runtimes/auth.ts` | `de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf` | Kept the API-key check and the Claude Code status parser; added DeepSeek Harness's key |
| `connection-test.ts` | `apps/daemon/src/connectionTest.ts` | `de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf` | Kept the smoke prompt, reply check, sample truncation, secret redaction, and Claude result parsing |
