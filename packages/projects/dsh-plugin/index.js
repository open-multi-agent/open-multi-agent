/**
 * The OMA Projects plugin for DSH.
 *
 * Every DSH runtime the service starts mounts this plugin through the
 * runtime's profile patch (`src/dsh/home.ts`), loading this file by its
 * absolute path. It runs inside the DSH process, where it reaches DSH's
 * services through `ctx`; that is how the service does what the SDK protocol
 * cannot.
 *
 * Each feature is a module with its own part of the config, applied below:
 *
 * - `control.js` (`config.control`): the channel the service uses to stop a
 *   workline's sessions, ask whether they still have work, and check that the
 *   plugin is running.
 *
 * Rules for this folder:
 *
 * - Plain ES modules, no build step and no dependencies beyond Node's
 *   built-ins: DSH loads the files as they are, from a folder outside the DSH
 *   runtime's node_modules, so a package import would not resolve.
 * - Everything from DSH comes through `ctx`. A service listed in `inject`
 *   must exist in the SDK profile, or the plugin never starts; reach optional
 *   services with `ctx.get(name)`.
 */
import { applyControl } from './control.js'

export const name = 'oma-projects'
export const inject = ['agents', 'subagents']

/**
 * @param {any} ctx DSH's plugin context.
 * @param {{ control?: { address: string, token: string } }} config From the runtime's patch.
 */
export function apply(ctx, config = {}) {
  applyControl(ctx, config.control)
}
