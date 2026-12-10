/**
 * Where the DSH runtime and the OMA Projects plugin are, and how to load the
 * runtime's SDK client.
 *
 * DSH is not a dependency of this package: with its bundles it is about 750 MB
 * on disk, so it lives in its own folder, `dsh-runtime/` next to `dist/`, with
 * its own lockfile and one exact version, installed with `npm ci` in that
 * folder. The service loads the SDK client from there when the first
 * workline starts and never falls back to a DSH the user installed. The
 * plugin is `dsh-plugin/`, also next to `dist/`.
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { DshHarnessFactory, DshHarnessOptions } from './types.js'

/** The DSH version the service is built and tested against. `dsh-runtime/package.json` pins the same one. */
export const DSH_VERSION = '0.2.3-alpha.4'

/** Overrides the runtime folder, for example in tests or a custom build. */
export const DSH_RUNTIME_DIR_ENV = 'OMA_DSH_RUNTIME_DIR'

const SDK_PACKAGE = '@deepseek-ai/dsh-sdk-client'
const DSH_PACKAGE = '@deepseek-ai/dsh'

/** The DSH runtime is missing or is not the pinned version. */
export class DshRuntimeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DshRuntimeError'
  }
}

/**
 * The runtime folder: `OMA_DSH_RUNTIME_DIR`, else `dsh-runtime/` in the
 * package root. This file sits two levels below the root both as source
 * (`src/dsh/`) and built (`dist/dsh/`), and the desktop app keeps that layout.
 */
export function dshRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[DSH_RUNTIME_DIR_ENV]?.trim()
  if (override) return override
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dsh-runtime')
}

/** The OMA Projects plugin's entry file, which every runtime mounts: `dsh-plugin/index.js` in the package root. */
export function dshPluginPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dsh-plugin', 'index.js')
}

/** The DSH home inside the app's config folder. It is ours alone: nothing reads or writes the user's own `~/.dsh`. */
export function defaultDshHome(configDir: string): string {
  return join(configDir, 'dsh')
}

async function installedVersion(resolveFrom: NodeRequire, name: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(resolveFrom.resolve(`${name}/package.json`), 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

/**
 * Load the SDK client from the runtime folder and return a factory for
 * runtimes. Throws {@link DshRuntimeError} when the folder has no runtime, or
 * when the SDK client or DSH there is not {@link DSH_VERSION}.
 */
export async function loadDshHarnessFactory(runtimeDir: string = dshRuntimeDir()): Promise<DshHarnessFactory> {
  const fromRuntime = createRequire(join(runtimeDir, 'package.json'))
  const sdkVersion = await installedVersion(fromRuntime, SDK_PACKAGE)
  if (sdkVersion === undefined) {
    throw new DshRuntimeError(`The DSH runtime is not installed in ${runtimeDir}. Run "npm ci" in that folder.`)
  }
  // The SDK client resolves DSH from its own folder; check the copy it will find.
  const fromSdk = createRequire(fromRuntime.resolve(`${SDK_PACKAGE}/package.json`))
  const dshVersion = await installedVersion(fromSdk, DSH_PACKAGE)
  if (sdkVersion !== DSH_VERSION || dshVersion !== DSH_VERSION) {
    throw new DshRuntimeError(
      `The DSH runtime in ${runtimeDir} is SDK ${sdkVersion}, DSH ${dshVersion ?? 'missing'}; this build needs ${DSH_VERSION}. Run "npm ci" in that folder.`,
    )
  }
  const sdk = (await import(pathToFileURL(fromRuntime.resolve(SDK_PACKAGE)).href)) as {
    DeepSeekHarness: new (options: Record<string, unknown>) => ReturnType<DshHarnessFactory>
  }
  return (options: DshHarnessOptions) => new sdk.DeepSeekHarness({ ...options, patches: [...options.patches] })
}
