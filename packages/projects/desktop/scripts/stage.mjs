#!/usr/bin/env node
// Copies the built service into stage/service, laid out the way it runs from
// this checkout: dist/, templates/, and a node_modules/ with exactly the
// production dependencies of @open-multi-agent/projects, taken from the
// versions the repository's lockfile installed. electron-builder ships the
// folder unchanged as Resources/service.
//
// Run `npm run build -w @open-multi-agent/projects` at the repository root
// first. Then this script starts the staged service with plain Node and loads
// its home page, so a missing dependency fails here and not on a user's Mac.
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = fileURLToPath(new URL('..', import.meta.url))
const projects = join(desktop, '..')
const out = join(desktop, 'stage', 'service')

const exists = (path) => stat(path).then(() => true, () => false)
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))

if (!(await exists(join(projects, 'dist', 'cli.js'))) || !(await exists(join(projects, 'dist', 'web', 'index.html')))) {
  console.error('stage: build the service first: npm run build -w @open-multi-agent/projects')
  process.exit(1)
}

await rm(join(desktop, 'stage'), { recursive: true, force: true })
await mkdir(out, { recursive: true })

const manifest = await readJson(join(projects, 'package.json'))
await writeFile(
  join(out, 'package.json'),
  `${JSON.stringify({ name: manifest.name, version: manifest.version, private: true, type: manifest.type, license: manifest.license, dependencies: manifest.dependencies }, null, 2)}\n`,
)
// Source maps and type declarations do nothing at run time.
const skipBuildNoise = (src) => !/\.(map|d\.[cm]?ts)$/.test(src)
await cp(join(projects, 'dist'), join(out, 'dist'), { recursive: true, filter: skipBuildNoise })
await cp(join(projects, 'templates'), join(out, 'templates'), { recursive: true })
await cp(join(projects, 'LICENSE'), join(out, 'LICENSE'))
// Apache-2.0 asks every distribution of the ported code to carry its license.
for (const file of ['LICENSE', 'README.md']) {
  await cp(join(projects, 'src', 'third_party', 'open-design', file), join(out, 'dist', 'third_party', 'open-design', file))
}

// Production dependencies, resolved the way Node resolves them from each
// package's real location and copied to the same place relative to the
// service, so Node finds the same copies under stage/service. Optional peer
// dependencies stay out, as they do for anyone who installs core without its
// optional integrations.
const repoRoot = await realpath(join(projects, '..', '..'))
const projectsReal = await realpath(projects)
const placed = new Map() // staged folder -> source folder
const isWorkspace = (dir) => !dir.split(sep).includes('node_modules')

async function findPackage(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (await exists(join(candidate, 'package.json'))) return realpath(candidate)
    if (dirname(dir) === dir) return undefined
  }
}

/** Where a package folder goes: the service stands in for both the repository root and its own workspace. */
async function stagedPath(source) {
  const parts = relative(repoRoot, source).split(sep)
  const first = parts.indexOf('node_modules')
  const owner = join(repoRoot, ...parts.slice(0, first === -1 ? parts.length : first))
  const inner = first === -1 ? [] : parts.slice(first)
  if (owner === repoRoot || owner === projectsReal) return join(out, ...inner)
  // Another workspace package, such as core, and anything nested inside it.
  const { name } = await readJson(join(owner, 'package.json'))
  return join(out, 'node_modules', name, ...inner)
}

async function copyPackage(source, target) {
  if (isWorkspace(source)) {
    // A workspace package ships what npm would publish, not its sources.
    const { name, files = [] } = await readJson(join(source, 'package.json'))
    const patterns = files.filter((entry) => /[*?[\]!]/.test(entry))
    if (patterns.length > 0) throw new Error(`stage: ${name} lists patterns in "files" (${patterns.join(', ')}); copy them here explicitly.`)
    await mkdir(target, { recursive: true })
    for (const entry of ['package.json', ...files]) {
      if (await exists(join(source, entry))) await cp(join(source, entry), join(target, entry), { recursive: true, filter: skipBuildNoise })
    }
    return
  }
  await cp(source, target, {
    recursive: true,
    filter: (src) => skipBuildNoise(src) && !relative(source, src).split(sep).includes('node_modules'),
  })
}

async function install(source) {
  const target = await stagedPath(source)
  if (placed.has(target)) {
    if (placed.get(target) === source) return
    // Two installed copies would land in one place, so one of them would
    // resolve differently than it does in this checkout.
    throw new Error(`stage: ${relative(repoRoot, placed.get(target))} and ${relative(repoRoot, source)} would both go to ${relative(out, target)}.`)
  }
  placed.set(target, source)
  await copyPackage(source, target)
  await installDependencies(source)
}

async function installDependencies(source) {
  const pkg = await readJson(join(source, 'package.json'))
  const optionalPeers = new Set(Object.entries(pkg.peerDependenciesMeta ?? {}).filter(([, meta]) => meta?.optional).map(([name]) => name))
  const required = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {}).filter((name) => !optionalPeers.has(name))]
  const optional = Object.keys(pkg.optionalDependencies ?? {})
  for (const name of [...new Set([...required, ...optional])]) {
    const found = await findPackage(name, source)
    if (found === undefined) {
      if (optional.includes(name)) continue
      throw new Error(`stage: ${pkg.name} needs ${name}, which is not installed. Run npm ci at the repository root.`)
    }
    await install(found)
  }
}

await installDependencies(projectsReal)
console.log(`stage: ${placed.size} packages in ${relative(process.cwd(), join(out, 'node_modules')) || '.'}`)
for (const target of [...placed.keys()].sort()) console.log(`  ${relative(out, target)}`)

// Start a copy of the staged service with plain Node, outside this checkout
// so the repository's node_modules cannot stand in for a missing package,
// and load the home page.
const scratch = await mkdtemp(join(tmpdir(), 'oma-desktop-stage-'))
await cp(out, join(scratch, 'service'), { recursive: true, verbatimSymlinks: true })
const child = spawn(process.execPath, [join(scratch, 'service', 'dist', 'cli.js'), '--port', '0', '--dir', join(scratch, 'projects')], {
  cwd: scratch,
  env: { ...process.env, OMA_PROJECTS_CONFIG_DIR: join(scratch, 'config') },
  stdio: ['ignore', 'pipe', 'inherit'],
})
try {
  const url = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`staged service did not start within 20 s:\n${output}`)), 20_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      output += chunk
      const match = /running at (http:\/\/\S+)/.exec(output)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`staged service exited with code ${code}:\n${output}`))
    })
  })
  const page = await fetch(url)
  if (page.status !== 200 || !(await page.text()).includes('<div id="root">')) throw new Error(`staged service answered ${page.status} for its home page`)
  const health = await (await fetch(`${url}/api/health`)).json()
  if (health.ok !== true) throw new Error('staged service health check failed')
  console.log(`stage: the staged service starts and serves the UI (${url})`)
} finally {
  child.kill('SIGTERM')
  await rm(scratch, { recursive: true, force: true })
}
