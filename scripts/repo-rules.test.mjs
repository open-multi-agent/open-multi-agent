// Repository rules that used to live as prose in AGENTS.md files. Each test
// names the rule it enforces, so a failure explains itself without the prose.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (path) => readFileSync(join(root, path), 'utf8')
const readJson = (path) => JSON.parse(read(path))
const workspaces = readdirSync(join(root, 'packages')).filter((name) => existsSync(join(root, 'packages', name, 'package.json')))

function walk(dir, keep) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist') return []
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return walk(path, keep)
    return keep(path) ? [path] : []
  })
}

test('devDependencies are pinned exactly everywhere, and so are the private release bot dependencies', () => {
  const offenders = []
  const check = (manifestPath, block, allow = () => false) => {
    for (const [name, spec] of Object.entries(readJson(manifestPath)[block] ?? {})) {
      if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(spec) && !allow(name, spec)) offenders.push(`${manifestPath} ${block}.${name}@${spec}`)
    }
  }
  check('package.json', 'devDependencies')
  for (const ws of workspaces) check(`packages/${ws}/package.json`, 'devDependencies')
  check('packages/release-bot/package.json', 'dependencies', (name, spec) => name === '@open-multi-agent/core' && spec === '*')
  assert.deepEqual(offenders, [], 'Pin these exactly; ranges belong only in published dependencies/peerDependencies blocks.')
})

test('core runtime dependencies stay on an explicit allowlist', () => {
  // Core must install and run without optional integrations. A new runtime
  // dependency is a product decision: widen this list in the same change, or
  // make it an optional peer loaded with dynamic import().
  const allowed = ['openai']
  assert.deepEqual(Object.keys(readJson('packages/core/package.json').dependencies ?? {}).filter((name) => !allowed.includes(name)), [])
})

test('relative imports in workspace sources carry a runtime extension (ESM requires ./foo.js)', () => {
  const offenders = []
  for (const ws of workspaces) {
    const src = join(root, 'packages', ws, 'src')
    if (!existsSync(src)) continue
    for (const file of walk(src, (p) => p.endsWith('.ts'))) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]*)['"]/g)) {
        if (!/\.(js|mjs|cjs|json)$/.test(match[1])) offenders.push(`${relative(root, file)}: ${match[1]}`)
      }
    }
  }
  assert.deepEqual(offenders, [])
})

test('core entry points never statically load an optional peer dependency', () => {
  const core = readJson('packages/core/package.json')
  const optional = Object.entries(core.peerDependenciesMeta ?? {}).filter(([, meta]) => meta.optional).map(([name]) => name)
  const srcFor = (distPath) => join(root, 'packages/core', distPath.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'))
  const entries = Object.values(core.exports).flatMap((value) => (typeof value === 'object' ? [srcFor(value.import)] : []))
  const seen = new Set()
  const offenders = []
  const visit = (file, via) => {
    if (seen.has(file)) return
    seen.add(file)
    const text = readFileSync(file, 'utf8')
    // Static value imports and re-exports only; `import type` and dynamic import() are fine.
    for (const match of text.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      const spec = match[1]
      if (spec.startsWith('.')) {
        visit(resolve(dirname(file), spec.replace(/\.js$/, '.ts')), [...via, relative(join(root, 'packages/core'), file)])
      } else if (optional.some((peer) => spec === peer || spec.startsWith(`${peer}/`))) {
        offenders.push(`${[...via, relative(join(root, 'packages/core'), file)].join(' -> ')} imports ${spec}`)
      }
    }
  }
  for (const entry of entries) visit(entry, [])
  assert.deepEqual(offenders, [], 'Load optional peers with dynamic import() so consumers without the SDK can still import core.')
})

test('core lint excludes every self-contained example project', () => {
  const lint = readJson('packages/core/tsconfig.lint.json')
  const examples = join(root, 'packages/core/examples')
  const selfContained = walk(examples, (p) => p.endsWith('/package.json')).map((p) => relative(join(root, 'packages/core'), dirname(p)))
  const missing = selfContained.filter((dir) => !lint.exclude.includes(dir))
  assert.deepEqual(missing, [], 'Add these to packages/core/tsconfig.lint.json "exclude": lint cannot resolve @open-multi-agent/core before dist exists.')
})

test('every built-in provider is documented in providers.md and in the egress-policy matrix', () => {
  const adapter = read('packages/core/src/llm/adapter.ts')
  const ids = [...adapter.match(/export type SupportedProvider =([^\n]+)/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  // Display names as the egress-policy matrix spells them. A new provider fails
  // here until it gets a name and a row that states how egressPolicy treats it.
  const egressName = {
    anthropic: 'Anthropic', 'azure-openai': 'Azure OpenAI', bedrock: 'AWS Bedrock', copilot: 'GitHub Copilot',
    deepseek: 'DeepSeek', doubao: 'Doubao', grok: 'Grok', nvidia: 'NVIDIA', venice: 'Venice', fluence: 'Fluence', hunyuan: 'Hunyuan',
    minimax: 'MiniMax', mimo: 'MiMo', openai: 'OpenAI', gemini: 'Gemini', qiniu: 'Qiniu',
  }
  const providersDoc = read('docs/providers.md')
  const egressMatrix = read('docs/egress-policy.md').split('\n').filter((line) => line.startsWith('|')).join('\n')
  const problems = ids.flatMap((id) => [
    ...(providersDoc.includes(`provider: '${id}'`) ? [] : [`docs/providers.md lacks provider: '${id}'`]),
    ...(egressName[id] === undefined ? [`no egress display name for ${id} in this test`]
      : egressMatrix.includes(egressName[id]) ? [] : [`docs/egress-policy.md matrix lacks ${egressName[id]}`]),
  ])
  assert.deepEqual(problems, [])
})

test('the Chinese core README keeps the English section structure and docs links', () => {
  for (const [en, zh] of [['packages/core/README.md', 'packages/core/README_zh.md'], ['README.md', 'README_zh.md']]) {
    const headings = (path) => read(path).split('\n').filter((line) => /^#{2,3} /.test(line)).map((line) => line.match(/^#+/)[0])
    // A Chinese page may link the _zh translation of a doc.
    const docLinks = (path) => [...new Set((read(path).match(/\]\((?:\.\.\/)*docs\/[^)#]*/g) ?? []).map((l) => l.replace(/_zh\.md$/, '.md')))].sort()
    assert.deepEqual(headings(zh), headings(en), `${zh} heading levels drifted from ${en}`)
    assert.deepEqual(docLinks(zh), docLinks(en), `${zh} docs/ links drifted from ${en}`)
  }
})

test('create-oma-app templates ship only what scaffold() can stamp and npm can publish', () => {
  const pkg = 'packages/create-oma-app'
  const base = join(root, pkg, 'template')
  const overlays = readdirSync(join(root, pkg, 'templates')).filter((name) => statSync(join(root, pkg, 'templates', name)).isDirectory())
  const shipped = [base, ...overlays.map((name) => join(root, pkg, 'templates', name))].flatMap((dir) => walk(dir, () => true))

  // npm strips real dotfiles, and anything here reaches end users.
  const forbidden = shipped.filter((p) => /\/\.[^/]+$/.test(p) || /\/(AGENTS|CLAUDE)\.md$/.test(p)).map((p) => relative(root, p))
  assert.deepEqual(forbidden, [], 'Ship dotfiles as _name and rename them in scaffold() via restoreDotfile; keep repo-internal files out of templates.')

  // Base files that overlays do not overwrite must be listed in package.json#files.
  const files = readJson(`${pkg}/package.json`).files
  const overwritten = new Set(['package.json', 'README.md', 'tsconfig.json', 'src/index.ts'])
  for (const name of overlays) for (const f of overwritten) assert.ok(existsSync(join(root, pkg, 'templates', name, f)), `templates/${name} must ship ${f}`)
  const unlisted = walk(base, () => true).map((p) => relative(base, p)).filter((p) => !overwritten.has(p) && !files.includes(`template/${p}`))
  assert.deepEqual(unlisted, [], 'Add these to create-oma-app package.json "files" or published scaffolds omit them.')

  // Every template manifest keeps the placeholder and pins the current core exactly.
  const coreVersion = readJson('packages/core/package.json').version
  for (const manifest of [join(base, 'package.json'), ...overlays.map((name) => join(root, pkg, 'templates', name, 'package.json'))]) {
    const json = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.equal(json.name, '__PROJECT_NAME__', `${relative(root, manifest)} must keep the __PROJECT_NAME__ placeholder`)
    if (json.dependencies?.['@open-multi-agent/core'] !== undefined) {
      assert.equal(json.dependencies['@open-multi-agent/core'], coreVersion, `${relative(root, manifest)} must pin core ${coreVersion} exactly`)
    }
  }

  // Template membership is listed in three places; keep them equal to the directory.
  const ids = [...read(`${pkg}/src/args.ts`).match(/TEMPLATE_IDS = \[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()
  assert.deepEqual(ids, [...overlays].sort(), 'TEMPLATE_IDS in src/args.ts must match templates/')
  for (const script of ['scripts/typecheck-templates.mjs', 'scripts/test-scaffold.mjs']) {
    const lists = [...read(`${pkg}/${script}`).matchAll(/for \(const template of \[([^\]]+)\]\)/g)]
    assert.ok(lists.length > 0, `${script} no longer loops over a template list`)
    for (const list of lists) assert.deepEqual([...list[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort(), [...overlays].sort(), `${script} template list must match templates/`)
  }
})

test('CI reports on merge groups and finishes on every commit pushed to main', () => {
  const ci = read('.github/workflows/ci.yml')
  const triggers = ci.match(/^on:\n((?:[ ].*\n|\n)+)/m)[1]
  assert.match(triggers, /^  merge_group:/m, 'The merge queue waits for the required checks on merge groups; without this trigger nothing can merge.')
  const group = ci.match(/^concurrency:\n(?:  .*\n)*?  group: (.*)$/m)[1]
  assert.match(group, /github\.event_name == 'push' && github\.sha/, 'publish.yml needs a finished CI run on the exact release commit, so a later push must not cancel it.')
})
