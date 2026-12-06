// Ported from nexu-io/open-design apps/daemon/src/runtimes/detection.ts at de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf.
// Copyright 2026 Open Design contributors. Licensed under the Apache License, Version 2.0; see LICENSE in this folder.
// Modified by the OMA Projects authors: kept classifyVersionProbeFailure and its patterns; the probe result is a plain object instead of an execFile error.

/** Why a file that was found could not be run: missing executable bit, or a launcher whose target is gone. */
export type NotInvocableCause = 'not-executable' | 'missing-target'

export type VersionProbeOutcome = { kind: 'not-invocable'; cause: NotInvocableCause } | { kind: 'spawned' }

/** What a finished or failed version probe left behind. */
export interface VersionProbeFailure {
  /** Spawn error code such as `ENOENT`, when the OS refused to start the file. */
  readonly spawnErrorCode?: string
  /** Exit status, when the process ran. */
  readonly exitCode?: number | null
  readonly stderr?: string
}

// cmd.exe's equivalent of POSIX 127 ("command not found").
const WINDOWS_COMMAND_NOT_FOUND_EXIT = 9009

// Evidence that the *launcher* never reached the program it stands for, as
// opposed to the program running and reporting its own failure.
//
// Exit status alone cannot make this call on Windows. A global npm wrapper is
// a `.CMD`, run through `cmd.exe /d /s /c`; when the package behind it has
// been uninstalled, cmd.exe starts, node starts, and only then does node fail
// to load the script the wrapper names: a plain exit 1 with MODULE_NOT_FOUND
// on stderr. So match the launcher's own vocabulary instead, and only that.
// A non-zero exit on its own stays a real answer from the right binary.
const LAUNCHER_TARGET_MISSING_PATTERNS = [
  /\bMODULE_NOT_FOUND\b/,
  /\bCannot find module\b/i,
  /is not recognized as (?:an internal or external command|the name of a cmdlet)/i,
  /\bCommandNotFoundException\b/,
  /The system cannot find the (?:path|file) specified/i,
]

function launcherTargetMissing(stderr: string | undefined): boolean {
  if (typeof stderr !== 'string' || stderr.length === 0) return false
  return LAUNCHER_TARGET_MISSING_PATTERNS.some((pattern) => pattern.test(stderr))
}

/**
 * Classify a failed `--version` probe:
 *
 *   - **Not invocable.** The OS rejected the spawn outright, or the wrapper
 *     script spawned but its underlying interpreter or target failed.
 *     Permission failures (EACCES / exit 126) are split from missing-target
 *     failures (ENOENT / ENOTDIR / exit 127 / cmd.exe's 9009, plus the
 *     launcher stderr Windows wrappers report instead).
 *
 *   - **Spawned but `--version` was unhappy.** The binary itself ran, so the
 *     CLI is invocable; we just cannot read a version string.
 */
export function classifyVersionProbeFailure(failure: VersionProbeFailure): VersionProbeOutcome {
  const code = failure.spawnErrorCode
  if (code === 'EACCES') return { kind: 'not-invocable', cause: 'not-executable' }
  if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'not-invocable', cause: 'missing-target' }
  const exit = failure.exitCode
  if (typeof exit === 'number') {
    if (exit === 126) return { kind: 'not-invocable', cause: 'not-executable' }
    // 127 is the POSIX shell's "command not found"; 9009 is cmd.exe's.
    if (exit === 127 || exit === WINDOWS_COMMAND_NOT_FOUND_EXIT) {
      return { kind: 'not-invocable', cause: 'missing-target' }
    }
    if (exit !== 0 && launcherTargetMissing(failure.stderr)) {
      return { kind: 'not-invocable', cause: 'missing-target' }
    }
  }
  return { kind: 'spawned' }
}
