#!/usr/bin/env node
// Runs one workline on the DSH runtime of a staged or packaged service, with a
// scripted model route instead of a model service, so it needs no network and
// no key. The workline keeps a plan, writes a file, and runs a shell command.
// Run it with the binary that will run the service (the app's own Electron as
// Node for a packaged app), so a runtime that does not load under it fails the
// build and not on a user's Mac:
//
//   node scripts/check-dsh.mjs <service folder>
//   ELECTRON_RUN_AS_NODE=1 "<app>/Contents/MacOS/OMA Projects" scripts/check-dsh.mjs "<app>/Contents/Resources/service"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const service = process.argv[2] && resolve(process.argv[2])
if (!service) {
  console.error('usage: check-dsh.mjs <service folder>')
  process.exit(2)
}
const fixture = fileURLToPath(new URL('../../tests/fixtures/dsh/script-model.mjs', import.meta.url))
const runner = process.versions.electron ? `Electron ${process.versions.electron} as Node` : `Node ${process.version}`

const { DshRuntimes, dshPluginPath, dshRuntimeDir, loadDshHarnessFactory, DSH_VERSION } = await import(pathToFileURL(join(service, 'dist', 'index.js')).href)

// The service finds the runtime and the plugin next to itself, as it will in the app.
delete process.env.OMA_DSH_RUNTIME_DIR
const runtimeDir = dshRuntimeDir()
if ((await realpath(runtimeDir)) !== (await realpath(join(service, 'dsh-runtime')))) {
  throw new Error(`check-dsh: the service looks for DSH in ${runtimeDir}, not next to itself`)
}
if ((await realpath(dshPluginPath())) !== (await realpath(join(service, 'dsh-plugin', 'index.js')))) {
  throw new Error(`check-dsh: the service looks for its DSH plugin at ${dshPluginPath()}, not next to itself`)
}

const scratch = await mkdtemp(join(tmpdir(), 'oma-check-dsh-'))
let runtimes
try {
  // The scripted model imports DSH's own packages, so it sits next to a link to the runtime's node_modules.
  const plugin = join(scratch, 'plugin')
  await mkdir(plugin)
  await symlink(join(runtimeDir, 'node_modules'), join(plugin, 'node_modules'), 'junction')
  await copyFile(fixture, join(plugin, 'script-model.mjs'))
  const patch = join(plugin, 'script.patch.yml')
  await writeFile(patch, `- insert:\n    - id: oma-check-script-model\n      name: ${JSON.stringify(join(plugin, 'script-model.mjs'))}\n`)
  const cwd = join(scratch, 'project', 'line')
  await mkdir(cwd, { recursive: true })

  runtimes = new DshRuntimes({
    loadHarness: () => loadDshHarnessFactory(),
    dshHome: join(scratch, 'dsh-home'),
    provider: 'oma-script',
    model: 'script',
    extraPatches: [patch],
    env: { ...process.env, DSH_TELEMETRY_MODE: 'DISABLED' },
  })
  const steps = []
  const run = runtimes.startWorkline({
    agent: 'dsh',
    prompt: 'SCRIPT:write',
    cwd,
    projectDir: join(scratch, 'project'),
    onEvent: (event) => (event.type === 'tool_start' ? steps.push(event.tool) : undefined),
  })
  const timer = setTimeout(() => void run.stop(), 120_000)
  const result = await run.done
  clearTimeout(timer)
  const files = (result.filesChanged ?? []).map((f) => f.path).sort().join(', ')
  const written = await readFile(join(cwd, 'hello.txt'), 'utf8').catch(() => '')
  if (!result.ok || files !== 'hello.txt, shell.txt' || written !== 'hello from script\n' || !steps.includes('bash')) {
    throw new Error(`check-dsh: the workline did not finish as scripted: ${JSON.stringify({ ...result, steps })}`)
  }
  console.log(`check-dsh: DSH ${DSH_VERSION} ran a workline under ${runner} (${process.arch}): ${steps.join(', ')}; files ${files}`)
} finally {
  await runtimes?.close()
  await rm(scratch, { recursive: true, force: true })
}
