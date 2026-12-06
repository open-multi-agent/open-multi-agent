#!/usr/bin/env node
// Runs the checks a change needs, chosen from the files it touches.
//
//   npm run verify                 # changes since the merge base with origin/main, plus uncommitted and untracked files
//   npm run verify -- --dry-run    # print the plan only
//   npm run verify -- --base <ref> # compare against another ref
//
// Every command runs even after one fails, and a summary lists each outcome.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const baseArg = args.includes('--base') ? args[args.indexOf('--base') + 1] : undefined

const git = (...a) => {
  const r = spawnSync('git', a, { cwd: root, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : undefined
}
const base = baseArg ?? git('merge-base', 'HEAD', 'origin/main') ?? git('merge-base', 'HEAD', 'main') ?? 'HEAD'
const changed = [...new Set([
  ...(git('diff', '--name-only', base) ?? '').split('\n'),
  ...(git('ls-files', '--others', '--exclude-standard') ?? '').split('\n'),
].filter(Boolean))]

const coreManifest = JSON.parse(readFileSync(new URL('../packages/core/package.json', import.meta.url), 'utf8'))
const coreEntrySources = new Set(
  Object.values(coreManifest.exports)
    .filter((v) => typeof v === 'object')
    .map((v) => `packages/core/${v.import.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')}`),
)

const plan = new Set()
const add = (...commands) => commands.forEach((c) => plan.add(c))
const isDoc = (f) => f.endsWith('.md') && !f.startsWith('packages/core/examples/')

for (const f of changed) {
  if (isDoc(f) || f.startsWith('.github/brand/')) continue
  if (f.startsWith('packages/core/examples/')) add('npm run test:example-catalog', 'npm run lint -w @open-multi-agent/core')
  else if (f.startsWith('packages/core/')) {
    add('npm run lint -w @open-multi-agent/core', 'npm run test -w @open-multi-agent/core')
    // Public surface: build, and type-check the workspaces that consume core.
    if (coreEntrySources.has(f) || f === 'packages/core/package.json' || f.startsWith('packages/core/src/cli/') || f === 'packages/core/src/types.ts') {
      add('npm run build -w @open-multi-agent/core', 'npm run lint', 'npm run typecheck:template -w create-oma-app')
    }
  } else if (f.startsWith('packages/otel/')) {
    add('npm run lint -w @open-multi-agent/otel', 'npm run test -w @open-multi-agent/otel')
    if (f === 'packages/otel/package.json' || f === 'packages/otel/src/index.ts') add('npm run build -w @open-multi-agent/otel')
  } else if (f.startsWith('packages/release-bot/')) {
    add('npm run lint -w @open-multi-agent/release-bot', 'npm run test -w @open-multi-agent/release-bot')
  } else if (f.startsWith('packages/projects/')) {
    // Build and smoke too: the web UI bundle and the built service are what the shell will load.
    add(
      'npm run lint -w @open-multi-agent/projects',
      'npm run test -w @open-multi-agent/projects',
      'npm run build -w @open-multi-agent/projects',
      'npm run smoke -w @open-multi-agent/projects',
    )
  } else if (f.startsWith('packages/create-oma-app/')) {
    add('npm run lint -w create-oma-app', 'npm run test -w create-oma-app', 'npm run typecheck:template -w create-oma-app')
    if (/^packages\/create-oma-app\/(template|templates)\//.test(f) || f.endsWith('src/scaffold.ts')) add('npm run test:scaffold -w create-oma-app')
  } else {
    // Root manifests, lockfile, scripts, bench, workflows: everything.
    add('npm run lint', 'npm test', 'npm run build')
  }
}
// Cheap, and covers docs too (provider docs, README translation structure).
if (changed.length > 0) add('npm run test:repo-rules')
const commands = [`git diff --check ${base}`, ...plan]

console.log(`verify: ${changed.length} changed file(s) since ${base.slice(0, 12)}`)
for (const c of commands) console.log(`  - ${c}`)
if (dryRun) process.exit(0)

const results = commands.map((command) => {
  console.log(`\n$ ${command}`)
  const r = spawnSync(command, { cwd: root, stdio: 'inherit', shell: true })
  return { command, ok: r.status === 0 }
})
console.log('\nverify summary:')
for (const r of results) console.log(`  ${r.ok ? 'pass' : 'FAIL'}  ${r.command}`)
process.exit(results.every((r) => r.ok) ? 0 : 1)
