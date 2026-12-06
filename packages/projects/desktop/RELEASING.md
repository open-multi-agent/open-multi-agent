# Releasing the OMA Projects desktop app

The npm release process in [`.github/RELEASING.md`](../../../.github/RELEASING.md) does not cover the desktop app. This file does. The app has its own version and its own tags, `projects-v<version>`, which the npm release bot and the release smoke test ignore.

A release is always a person's decision: CI builds and drafts, and a maintainer publishes.

## What CI does

The [`Projects desktop`](../../../.github/workflows/projects-desktop.yml) workflow runs on every pull request and push to `main` that touches the workbench, and on `projects-v*` tags.

| Trigger | Version | Signing | Output |
|---|---|---|---|
| Pull request, push to `main`, manual run on a branch | `0.0.0-dev.<run number>` | Ad hoc, never notarized; no secrets reach the job | dmg files for arm64 and x64 as a workflow artifact, kept 14 days |
| `projects-v*` tag, or a manual run on such a tag | From the tag | Developer ID and notarization when the secrets below exist; otherwise ad hoc with a warning | The same artifact, plus a **draft** GitHub release with both dmg files |

A rerun on the same tag replaces the files of a release that is still a draft and refuses to touch one that is already published.

## Secrets

Set these as Actions secrets on the repository. Until they exist, release builds still succeed, unsigned.

| Secret | What it is |
|---|---|
| `APPLE_SIGNING_CERTIFICATE_BASE64` | The "Developer ID Application" certificate with its private key, exported from Keychain Access as a `.p12`, then `base64 -i cert.p12 \| pbcopy` |
| `APPLE_SIGNING_CERTIFICATE_PASSWORD` | The password chosen when exporting the `.p12` |
| `APPLE_ID` | The Apple Account email of a member of the developer team |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password for that account, from account.apple.com, Sign-In and Security |
| `APPLE_TEAM_ID` | The 10-character Team ID from the Membership page of the developer account |

Signing needs both certificate secrets; with only one of them the build stays ad hoc and warns. It is worth putting all five in a GitHub environment that only `projects-v*` tags can use and naming that environment in the workflow, since anyone who can push a branch here can otherwise change a workflow to read repository secrets.

The certificate needs a paid Apple Developer Program membership; only the Account Holder can create a Developer ID certificate. The certificate signs; the other three notarize. With the certificate alone the build is signed but not notarized, which still makes macOS warn.

`src/signing.ts` makes the decision from the environment and prints it in the build log as `signing: ...` lines.

## Cut a release

1. Pick the version. Start at `0.1.0`; while the app is pre-release, bump the minor version for new features and the patch version for fixes.
2. Tag the commit on `main` that should ship, and push only that tag:

   ```bash
   git tag projects-v0.1.0 <commit>
   git push origin refs/tags/projects-v0.1.0
   ```

3. Wait for `Projects desktop` on the tag to finish. Check the log: the `signing:` lines say signed and notarized, and `Check the apps` ran `stapler validate` and `spctl --assess`.
4. Download both dmg files from the draft release and check them on a Mac that has never run a development build: double-click opens the app without an "unidentified developer" or "damaged" warning, and the app creates a project. With the dmg mounted (as `/Volumes/OMA Projects <version>-<arch>`), `xcrun stapler validate` and `spctl --assess --type execute --verbose=2` both pass on the `OMA Projects.app` inside it. The dmg itself is not signed; the app inside it is signed, notarized, and stapled.
5. Write the release notes on the draft, then publish it with `gh release edit projects-v0.1.0 --draft=false --latest=false`, or on the web page with "Set as the latest release" unticked: the Latest badge belongs to the npm packages' release. The app's update check then tells people on older versions.

A broken release is never edited in place: delete the draft, or publish a new version.

## Build one locally

`npm run pack:mac` in this folder builds a dmg for the current Mac in `out/`, after `npm run build -w @open-multi-agent/projects` at the repository root. Without the variables above it is signed ad hoc, which runs on the Mac that built it; another Mac shows a warning until the app is opened once from the context menu. Set `OMA_DESKTOP_UNSIGNED=1` to stay ad hoc even when signing variables are set in your shell.
