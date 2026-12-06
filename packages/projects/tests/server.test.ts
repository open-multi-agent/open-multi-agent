import { request } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startServer, type RunningServer } from '../src/index.js'

let base: string
let projectsRoot: string
let webRoot: string
let service: RunningServer

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'oma-projects-server-'))
  projectsRoot = join(base, 'OMA Projects')
  webRoot = join(base, 'web')
  await mkdir(join(webRoot, 'assets'), { recursive: true })
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><div id="root"></div>')
  await writeFile(join(webRoot, 'assets', 'app.js'), 'console.log("app")')
  await writeFile(join(base, 'secret.txt'), 'outside the web root')
  service = await startServer({ port: 0, projectsRoot, webRoot })
})

afterEach(async () => {
  await service.close()
  await rm(base, { recursive: true, force: true })
})

/** Raw request, so the path and Host header reach the server exactly as written. */
function raw(
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: service.port, path, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

// fetch's Response.json() is typed unknown under @types/node; these tests check shapes at run time.
const json = async (response: Response): Promise<any> => response.json()

const postProject = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${service.url}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

describe('listening', () => {
  it('binds to the IPv4 loopback address only', () => {
    expect(service.server.address()).toMatchObject({ address: '127.0.0.1' })
    expect(service.url).toBe(`http://127.0.0.1:${service.port}`)
  })

  it('refuses a non-loopback host', async () => {
    await expect(startServer({ port: 0, projectsRoot, host: '0.0.0.0' })).rejects.toThrow(/loopback/)
  })
})

describe('project API', () => {
  it('creates a project on disk and reads it back through the API', async () => {
    const created = await postProject({ name: '发布计划', goal: 'Launch on Dec 31', instructions: 'Use English.' })
    expect(created.status).toBe(201)
    const snapshot = await json(created)
    expect(snapshot).toMatchObject({
      folderName: '发布计划',
      dir: join(projectsRoot, '发布计划'),
      project: { schemaVersion: 1, name: '发布计划', goal: 'Launch on Dec 31' },
      plan: { version: 1, goal: 'Launch on Dec 31', tasks: [] },
      instructions: 'Use English.',
      memoryIndex: '',
      outputs: [],
    })

    // The files the API reported are the files on disk.
    const dir = join(projectsRoot, '发布计划')
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toEqual(snapshot.project)
    expect(JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'))).toEqual(snapshot.plan)
    expect(await readFile(join(dir, 'instructions.md'), 'utf8')).toBe('Use English.')
    expect(await readFile(join(dir, 'memory', 'MEMORY.md'), 'utf8')).toBe('')

    const read = await fetch(`${service.url}/api/projects/${snapshot.project.id}`)
    expect(read.status).toBe(200)
    expect(await json(read)).toEqual(snapshot)

    const list = await json(await fetch(`${service.url}/api/projects`))
    expect(list).toEqual({
      root: projectsRoot,
      projects: [{ ...snapshot.project, folderName: '发布计划', dir }],
      unreadable: [],
    })
  })

  it('answers 404 for an unknown project and an unknown route', async () => {
    const missing = await fetch(`${service.url}/api/projects/00000000-0000-4000-8000-000000000000`)
    expect(missing.status).toBe(404)
    expect(await json(missing)).toEqual({ error: { code: 'project_not_found', message: expect.any(String) } })
    expect((await fetch(`${service.url}/api/nope`)).status).toBe(404)
  })

  it('reports invalid input as 400 and creates nothing', async () => {
    const response = await postProject({ name: '' })
    expect(response.status).toBe(400)
    expect((await json(response)).error.code).toBe('invalid_input')
    expect((await json(await fetch(`${service.url}/api/projects`))).projects).toEqual([])
  })

  it('requires a JSON body', async () => {
    const plain = await fetch(`${service.url}/api/projects`, { method: 'POST', body: '{"name":"x"}' })
    expect(plain.status).toBe(415)
    const broken = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ nope',
    })
    expect(broken.status).toBe(400)
    expect((await json(broken)).error.code).toBe('invalid_json')
  })

  it('rejects a body over 1 MiB', async () => {
    const response = await postProject({ name: 'big', goal: 'x'.repeat(1024 * 1024) })
    expect(response.status).toBe(413)
  })

  it('answers 405 for a method a route does not take', async () => {
    expect((await fetch(`${service.url}/api/health`, { method: 'DELETE' })).status).toBe(405)
  })
})

describe('local-only protections', () => {
  it('rejects a Host header that is not the loopback address and port (DNS rebinding)', async () => {
    const response = await raw('/api/projects', { headers: { host: `attacker.example:${service.port}` } })
    expect(response.status).toBe(403)
    expect(JSON.parse(response.text).error.code).toBe('forbidden_host')
  })

  it('accepts localhost as the Host', async () => {
    const response = await raw('/api/health', { headers: { host: `localhost:${service.port}` } })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.text)).toEqual({ ok: true })
  })

  it('rejects writes from another origin and creates nothing', async () => {
    const response = await postProject({ name: 'csrf' }, { origin: 'https://attacker.example' })
    expect(response.status).toBe(403)
    expect((await json(response)).error.code).toBe('forbidden_origin')
    expect((await json(await fetch(`${service.url}/api/projects`))).projects).toEqual([])
  })

  it('accepts writes from its own origin', async () => {
    const response = await postProject({ name: 'same origin' }, { origin: service.url })
    expect(response.status).toBe(201)
  })
})

describe('web UI', () => {
  it('serves index.html at the root and for client-side routes', async () => {
    for (const path of ['/', '/projects/some-id']) {
      const response = await raw(path, { headers: { host: `127.0.0.1:${service.port}` } })
      expect(response.status, path).toBe(200)
      expect(response.headers['content-type']).toBe('text/html; charset=utf-8')
      expect(response.text).toContain('<div id="root"></div>')
    }
  })

  it('serves built assets with their content type', async () => {
    const response = await fetch(`${service.url}/assets/app.js`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await response.text()).toBe('console.log("app")')
  })

  it('answers 404 for a missing asset instead of the page', async () => {
    expect((await fetch(`${service.url}/assets/missing.js`)).status).toBe(404)
  })

  it('never serves a file outside the web root', async () => {
    for (const path of ['/..%2fsecret.txt', '/..%5csecret.txt', '/%2e%2e/secret.txt', '/../secret.txt']) {
      const response = await raw(path, { headers: { host: `127.0.0.1:${service.port}` } })
      expect(response.status, path).toBe(404)
      expect(response.text, path).not.toContain('outside the web root')
    }
  })

  it('says the UI is not built when there is no web root', async () => {
    const bare = await startServer({ port: 0, projectsRoot })
    try {
      const response = await fetch(bare.url)
      expect(response.status).toBe(404)
      expect((await json(response)).error.code).toBe('web_not_built')
    } finally {
      await bare.close()
    }
  })

  it('hands non-API requests to web middleware when one is given', async () => {
    const withMiddleware = await startServer({
      port: 0,
      projectsRoot,
      webMiddleware: (req, res, next) => {
        if (req.url === '/') res.end('from middleware')
        else next()
      },
    })
    try {
      expect(await (await fetch(withMiddleware.url)).text()).toBe('from middleware')
      expect((await fetch(`${withMiddleware.url}/other`)).status).toBe(404)
      expect((await fetch(`${withMiddleware.url}/api/health`)).status).toBe(200)
    } finally {
      await withMiddleware.close()
    }
  })
})
