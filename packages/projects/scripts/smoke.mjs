#!/usr/bin/env node
// Smoke-tests the BUILT service the way a user starts it: runs dist/cli.js on a
// free port against a throwaway projects folder, loads the home page and its
// script bundle, creates a project through the API and reads it back, then
// lists the agents found on this machine.
// Run `npm run build -w @open-multi-agent/projects` first.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const base = await mkdtemp(join(tmpdir(), 'oma-projects-smoke-'))
const projectsRoot = join(base, 'OMA Projects')

const child = spawn(process.execPath, [cli, '--port', '0', '--dir', projectsRoot], {
  stdio: ['ignore', 'pipe', 'inherit'],
  // App settings go to the throwaway folder, not the real per-user one.
  env: { ...process.env, OMA_PROJECTS_CONFIG_DIR: join(base, 'config') },
})
const exited = new Promise((resolve) => child.once('exit', resolve))

try {
  const url = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`service did not start within 20s; output:\n${output}`)), 20_000)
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
      reject(new Error(`service exited with code ${code} before it started; output:\n${output}`))
    })
  })
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)

  const page = await fetch(url)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /<div id="root"><\/div>/)
  const script = /<script type="module" crossorigin src="([^"]+)"/.exec(html)?.[1]
  assert.ok(script, 'index.html references a module script')

  const bundle = await fetch(new URL(script, url))
  assert.equal(bundle.status, 200)
  assert.equal(bundle.headers.get('content-type'), 'text/javascript; charset=utf-8')
  const code = await bundle.text()
  // Both string tables ship in the bundle, so switching language needs no request.
  assert.ok(code.includes('工作台正在搭建中'), 'bundle carries the Chinese table')
  assert.ok(code.includes('The workbench is under construction'), 'bundle carries the English table')

  const created = await fetch(`${url}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '冒烟测试 smoke', goal: 'Prove the built service works' }),
  })
  assert.equal(created.status, 201)
  const snapshot = await created.json()
  const onDisk = JSON.parse(await readFile(join(projectsRoot, '冒烟测试 smoke', 'project.json'), 'utf8'))
  assert.deepEqual(onDisk, snapshot.project)

  const read = await fetch(`${url}/api/projects/${snapshot.project.id}`)
  assert.equal(read.status, 200)
  assert.deepEqual(await read.json(), snapshot)

  // Real detection: on CI no agent is installed, on a workstation some are.
  const agents = await fetch(`${url}/api/agents`)
  assert.equal(agents.status, 200)
  const overview = await agents.json()
  assert.deepEqual(overview.agents.map((a) => a.id), ['claude', 'codex', 'dsh'])
  const states = new Set(['ready', 'not_installed', 'not_runnable', 'signed_out', 'connection_failed'])
  for (const agent of overview.agents) assert.ok(states.has(agent.state), `${agent.id} has a known state, got ${agent.state}`)
  const summary = overview.agents.map((a) => `${a.id}=${a.state}`).join(' ')

  console.log(`projects smoke OK: ${url} served the home page, round-tripped project ${snapshot.project.id}, agents ${summary}, default ${overview.defaultAgent}`)
} finally {
  child.kill()
  await exited
  await rm(base, { recursive: true, force: true })
}
