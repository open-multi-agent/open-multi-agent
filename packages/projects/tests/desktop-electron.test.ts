/**
 * The desktop app runs the service, and with it the bundled DSH runtime, on
 * its own Electron binary as Node. DSH loads a native module that works only
 * under the Electron versions it was built against, so the app's Electron
 * version is pinned to one of those. Upgrading Electron, or DSH, means
 * checking that list first and updating it here.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DSH_VERSION, dshRuntimeDir } from '../src/index.js'

/**
 * Electron versions DSH's native module (`node-addon-require-builtin`) loads
 * under, per DSH version: the versions its binaries list as supported,
 * without prereleases.
 */
const ELECTRON_FOR_DSH: Readonly<Record<string, readonly string[]>> = {
  '0.2.3-alpha.4': ['43.0.0', '44.0.0', '44.7.0', '44.11.5'],
}

const desktop = join(__dirname, '..', 'desktop')
const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as Record<string, any>

describe('the desktop app Electron version', () => {
  it('is pinned exactly to a version the bundled DSH supports, in the manifest and the lockfile', async () => {
    const supported = ELECTRON_FOR_DSH[DSH_VERSION]
    expect(supported, `no Electron list for DSH ${DSH_VERSION}; check which Electron versions its native module supports`).toBeDefined()
    const manifest = await readJson(join(desktop, 'package.json'))
    const lock = await readJson(join(desktop, 'package-lock.json'))
    const pinned = manifest.devDependencies.electron as string
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/)
    expect(supported).toContain(pinned)
    expect(lock.packages[''].devDependencies.electron).toBe(pinned)
    expect(lock.packages['node_modules/electron'].version).toBe(pinned)
  })

  const addon = join(dshRuntimeDir(), 'node_modules', `node-addon-require-builtin-${process.platform}-${process.arch}`)
  it.skipIf(!existsSync(addon))('lists only versions the installed DSH native module names as supported', async () => {
    const { binaries } = await readJson(join(addon, 'prebuilds.json'))
    const binary = await readFile(join(addon, binaries[0].path), 'latin1')
    const names = /supported Electron versions: /.test(binary) ? new Set(binary.match(/\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?/g)) : new Set<string>()
    for (const version of ELECTRON_FOR_DSH[DSH_VERSION]) expect(names).toContain(version)
  })
})
