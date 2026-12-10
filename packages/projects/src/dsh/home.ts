/**
 * What OMA Projects puts in its DSH home: one profile patch per runtime. The
 * patch mounts the OMA Projects plugin (`dsh-plugin/` in this package, loaded
 * by path) with the runtime's control endpoint, and turns off what the first
 * release must not use.
 *
 * The SDK protocol can start and prompt sessions but cannot stop one, and
 * plugins cannot add methods to it (see `dsh-plugin/control.js`). The
 * plugin's control channel does that instead: a local socket (a named pipe
 * on Windows) that only this service knows, with a token drawn fresh for
 * each runtime.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'

/** Folder inside the DSH home for OMA's files. */
export const OMA_HOME_DIR = 'oma-projects'
/** The plugin's row id in the profile, and its `name` export. */
export const OMA_PLUGIN_ID = 'oma-projects'

/**
 * Profile rows the patch disables.
 *
 * - `tool-plugin-manager`: the `plugin_manager` tool, with which the model
 *   could install plugins on its own, including DSH's official Codex and
 *   Claude Code subagent bundles. Under the full-access permission preset it
 *   would need no approval, so it is the one way an external agent could be
 *   added at run time. The SDK profile mounts no external-agent subagent
 *   itself.
 * - The external-agent subagents and their tools (Codex, Claude Code, any ACP
 *   agent, another DSH over the SDK). Their packages are not installed and the
 *   SDK profile does not mount them; the rows are disabled anyway so a later
 *   DSH version that mounts one cannot start it. Disabling a row that is not
 *   mounted is accepted silently.
 * - `schedule` and `tool-schedule`: scheduled tasks survive restarts and start
 *   turns later, outside every workline, where OMA could neither see nor stop
 *   them.
 *
 * DSH's in-process subagents (`subagent`, `subagent_fork`, `workflow`) stay on.
 */
export const DISABLED_ROWS: readonly string[] = [
  'tool-plugin-manager',
  'subagent-codex',
  'tool-subagent-codex',
  'subagent-claude-code',
  'tool-subagent-claude-code',
  'subagent-acp',
  'subagent-dsh-sdk',
  'schedule',
  'tool-schedule',
]

/**
 * Tools that must never reach the model. A session whose request lists one
 * is stopped (see `workline.ts`): it means a patch row above stopped working.
 */
export function isForbiddenTool(name: string): boolean {
  return name === 'plugin_manager' || name.startsWith('schedule_') || (name.startsWith('subagent_') && name !== 'subagent_fork')
}

/** Where the service reaches one runtime's control channel. */
export interface DshControlEndpoint {
  readonly address: string
  readonly token: string
}

/** Longest Unix socket path that works everywhere (macOS allows 104 bytes with the terminator). */
const MAX_SOCKET_PATH = 100

/**
 * A fresh endpoint: a socket path in the per-user temp folder (or `/tmp`
 * when that folder's path is too long for a socket), or a named pipe on
 * Windows; and a token of 48 hex characters.
 */
export function newControlEndpoint(platform: NodeJS.Platform = process.platform, temp: string = tmpdir()): DshControlEndpoint {
  const id = randomBytes(8).toString('hex')
  const file = `oma-dsh-${id}.sock`
  const inTemp = join(temp, file)
  return {
    address: platform === 'win32' ? `\\\\.\\pipe\\oma-dsh-${id}` : inTemp.length <= MAX_SOCKET_PATH ? inTemp : `/tmp/${file}`,
    token: randomBytes(24).toString('hex'),
  }
}

/** The profile patch for one runtime: the disabled rows, then the plugin with its config. */
export function patchFor(pluginPath: string, endpoint: DshControlEndpoint): string {
  const rows: unknown[] = DISABLED_ROWS.map((id) => ({ id, disabled: true }))
  rows.push({ insert: [{ id: OMA_PLUGIN_ID, name: pluginPath, config: { control: { address: endpoint.address, token: endpoint.token } } }] })
  return `# Written by OMA Projects for one runtime; removed when it stops.\n${stringify(rows)}`
}

/** A patch's name: `runtime-<service pid>-<id>`. */
const PATCH_NAME = /^runtime-(\d+)-[0-9a-f]+\.patch\.yml$/

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Write the patch for one runtime into the DSH home, readable by this user
 * only since it holds the token. Patches left by a service that was killed
 * are removed first. Returns the patch path.
 */
export async function prepareDshHome(dshHome: string, endpoint: DshControlEndpoint, patchName: string, pluginPath: string): Promise<string> {
  const dir = join(dshHome, OMA_HOME_DIR)
  await mkdir(dir, { recursive: true })
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const pid = PATCH_NAME.exec(name)?.[1]
    if (pid !== undefined && Number(pid) !== process.pid && !alive(Number(pid))) await rm(join(dir, name), { force: true }).catch(() => undefined)
  }
  const patchPath = join(dir, `${patchName}.patch.yml`)
  await writeFile(patchPath, patchFor(pluginPath, endpoint), { mode: 0o600 })
  return patchPath
}
