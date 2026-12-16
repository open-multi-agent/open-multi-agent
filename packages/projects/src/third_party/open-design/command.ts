// Ported from nexu-io/open-design packages/platform/src/command.ts at de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf.
// Copyright 2026 Open Design contributors. Licensed under the Apache License, Version 2.0; see LICENSE in this folder.
// Modified by the OMA Projects authors: kept createCommandInvocation only, with an injectable platform for tests; an empty argument is quoted so it is not dropped; an argument with a line break or NUL is refused.
/**
 * @module command
 *
 * Cross-platform command-invocation construction. Turns a requested
 * `{ command, args, env }` into the concrete `{ command, args }` (plus the
 * Windows-only `windowsVerbatimArguments` flag) that `child_process.spawn` /
 * `execFile` must receive so `.bat` / `.cmd` shims launch correctly on every
 * platform.
 */

export type CommandInvocation = {
  args: string[]
  command: string
  // When true, callers must forward this to `child_process.spawn` /
  // `child_process.execFile` options. Required for Windows `.bat` / `.cmd`
  // shims so cmd.exe's `/s /c` quoting survives Node's default per-arg
  // CommandLineToArgvW escaping. See `createCommandInvocation`.
  windowsVerbatimArguments?: boolean
}

export type CommandInvocationRequest = {
  args?: readonly string[]
  command: string
  env?: NodeJS.ProcessEnv
  // OMA Projects: the platform to build for. Defaults to process.platform.
  platform?: NodeJS.Platform
}

// `cmd.exe /s /c "..."` runs percent-expansion on the inner line *regardless*
// of whether the `%name%` pair sits inside a `"..."` quoted segment, so a
// `.cmd` / `.bat` shim spawn with an attacker-influenced argv (e.g. a prompt
// passed as a positional argument) lets a stray `%DEEPSEEK_API_KEY%`
// substring substitute live env values into the line before the child sees
// it. Plain quote-doubling is not enough on its own.
//
// The fix is to break each potential `%var%` pair by toggling out of the
// outer quote with `"^%"`: cmd treats the `^` as the standard escape for the
// next char (here, `%`), making it literal and skipping percent-expansion;
// `CommandLineToArgvW` then concatenates the surrounding quote segments back
// into one literal arg with the `%` preserved. The two layers cancel, so the
// child receives the original arg byte-for-byte while cmd never has a chance
// to expand anything inside it.
//
// A line break has no such escape: cmd.exe ends the command at a CR or LF even
// inside `"..."`, so whatever follows would run as a command of its own. Such
// an argument, and one with a NUL, is refused rather than quoted.
export function quoteWindowsCommandArg(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw Object.assign(new Error('An argument for a Windows .cmd or .bat file cannot contain a line break or NUL character.'), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  // An empty argument (`--tools ''`) would vanish from the command line unquoted.
  if (value === '') return '""'
  if (!/[\s"&<>|^%]/.test(value)) return value
  const escaped = value.replace(/"/g, '""').replace(/%/g, '"^%"')
  return `"${escaped}"`
}

// Build the `cmd.exe /d /s /c "<line>"` invocation Node uses internally for
// `shell: true`. The outer `"..."` plus `windowsVerbatimArguments: true` is
// the only shape that survives both layers of quoting:
//
// 1. Node would otherwise escape each argv element with CommandLineToArgvW
//    rules (turning `"path with space"` into `\"path with space\"`), which
//    cmd.exe does not understand.
// 2. cmd.exe with `/s /c` strips exactly one leading and one trailing `"`
//    from the rest of the command line. The outer wrap absorbs that strip
//    so any inner per-arg quoting stays intact.
//
// Without this, paths containing spaces (`C:\Users\First Last\...\foo.cmd`)
// get split on the first space and cmd.exe reports "not recognized as an
// internal or external command".
function buildCmdShimInvocation(command: string, args: readonly string[], env: NodeJS.ProcessEnv): CommandInvocation {
  const inner = [command, ...args].map(quoteWindowsCommandArg).join(' ')
  return {
    args: ['/d', '/s', '/c', `"${inner}"`],
    command: env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe',
    windowsVerbatimArguments: true,
  }
}

/**
 * Resolve a command request into the concrete invocation to spawn. On Windows,
 * `.bat` / `.cmd` targets are rewrapped as a `cmd.exe /d /s /c "..."` shim with
 * `windowsVerbatimArguments` so quoting and percent-expansion behave safely;
 * every other case passes the command and args straight through.
 *
 * @param request - The command, optional args, env, and platform to base the invocation on.
 * @returns The `{ command, args }` (plus `windowsVerbatimArguments` when a shim is used) to spawn.
 * @throws An error with code `ERR_INVALID_ARG_VALUE` when a `.bat` / `.cmd` target or one of its args contains a CR, LF, or NUL.
 */
export function createCommandInvocation({
  args = [],
  command,
  env = process.env,
  platform = process.platform,
}: CommandInvocationRequest): CommandInvocation {
  if (platform === 'win32' && /\.(bat|cmd)$/i.test(command)) {
    return buildCmdShimInvocation(command, args, env)
  }
  return { args: [...args], command }
}
