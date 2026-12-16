import { request } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { startServer, type RunningServer, type RunUpdate } from '../src/index.js'
import { harness, task, waitFor, type Harness } from './runs-helpers.js'

let h: Harness
let service: RunningServer
afterEach(async () => {
  await service?.close()
  await h?.cleanup()
})

// fetch's Response.json() is typed unknown under @types/node; these tests check shapes at run time.
const json = async (response: Response): Promise<any> => response.json()
const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(`${service.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

async function setup(tasks = [task('a'), task('b', ['a'])]): Promise<string> {
  h = await harness(tasks)
  service = await startServer({ port: 0, projectsRoot: h.store.root, runs: h.manager, settingsFile: `${h.base}/settings.json` })
  return `/api/projects/${h.projectId}`
}

/** Collect live updates until `until` matches one. */
function listen(until: (u: RunUpdate) => boolean): Promise<RunUpdate[]> {
  return new Promise((resolve, reject) => {
    const updates: RunUpdate[] = []
    const req = request({ host: '127.0.0.1', port: service.port, path: '/api/events' }, (res) => {
      expect(res.headers['content-type']).toMatch(/^text\/event-stream/)
      let buffer = ''
      res.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        const parts = buffer.split('\n\n')
        buffer = parts.pop() ?? ''
        for (const part of parts) {
          const data = part.split('\n').find((l) => l.startsWith('data: '))
          if (!data) continue
          const update = JSON.parse(data.slice(6)) as RunUpdate
          updates.push(update)
          if (until(update)) {
            req.destroy()
            resolve(updates)
          }
        }
      })
    })
    req.on('error', (error) => ((error as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(error)))
    req.end()
  })
}

describe('run routes', () => {
  it('starts a plan, streams updates, and answers a question from either place once', async () => {
    const base = await setup()
    const before = await json(await fetch(`${service.url}/api/inbox`))
    expect(before.items).toEqual([expect.objectContaining({ kind: 'plan_ready', count: 2 })])

    const streamed = listen((u) => u.type === 'workline' && u.workline.id === 'a' && u.workline.state === 'needs_you')
    await new Promise((r) => setTimeout(r, 50))
    const started = await post(`${base}/run/start`)
    expect(started.status).toBe(200)
    expect(await json(started)).toMatchObject({ started: true, worklines: [{ id: 'a', state: 'running' }, { id: 'b', state: 'queued', waitingOn: ['a'] }] })
    await waitFor(() => h.fake.runs.length === 1, 'a running')
    h.fake.last('a').emit({ type: 'question', id: 'q', text: 'Which market?', options: ['US', 'EU'] })
    const updates = await streamed
    expect(updates.some((u) => u.type === 'run' && u.started)).toBe(true)

    const inbox = await json(await fetch(`${service.url}/api/inbox`))
    expect(inbox).toMatchObject({ total: 1, projects: [{ projectId: h.projectId, waiting: 1, started: true }] })
    const item = inbox.items[0]
    expect(item).toMatchObject({ kind: 'question', worklineId: 'a', question: { text: 'Which market?', options: ['US', 'EU'] } })

    const answered = await post(`${base}/worklines/a/answer`, { questionId: item.question.id, answer: 'EU', via: 'inbox' })
    expect(answered.status).toBe(200)
    expect(await json(answered)).toMatchObject({ state: 'running', questions: [] })
    expect(h.fake.last('a').interjections).toEqual(['Answer to your question "Which market?": EU'])
    const twice = await post(`${base}/worklines/a/answer`, { questionId: item.question.id, answer: 'US', via: 'board' })
    expect(twice.status).toBe(409)
    expect((await json(await fetch(`${service.url}/api/inbox`))).total).toBe(0)

    const activity = await json(await fetch(`${service.url}${base}/activity?after=0`))
    expect(activity.entries.map((e: { type: string }) => e.type)).toEqual(['workline_needs_you', 'answered'])
  })

  it('rejects invalid answer sources without side effects and defaults a missing source to board', async () => {
    const base = await setup([task('a')])
    await post(`${base}/run/start`)
    await waitFor(() => h.fake.runs.length === 1, 'a running')
    h.fake.last('a').emit({ type: 'question', id: 'q1', text: 'Which market?' })
    await waitFor(async () => (await json(await fetch(`${service.url}/api/inbox`))).total === 1, 'question in inbox')
    const inbox = await json(await fetch(`${service.url}/api/inbox`))
    const questionId = inbox.items[0].question.id

    for (const via of ['email', null, 1, { source: 'board' }]) {
      const rejected = await post(`${base}/worklines/a/answer`, { questionId, answer: 'EU', via })
      expect(rejected.status).toBe(400)
      expect(await json(rejected)).toEqual({ error: { code: 'invalid_input', message: '"via" must be "inbox" or "board".' } })
    }

    expect((await json(await fetch(`${service.url}/api/inbox`))).total).toBe(1)
    expect((await json(await fetch(`${service.url}${base}/run`))).worklines[0].questions).toEqual([expect.objectContaining({ id: questionId })])
    expect(h.fake.last('a').interjections).toEqual([])
    expect((await json(await fetch(`${service.url}${base}/activity?after=0`))).entries.map((e: { type: string }) => e.type)).toEqual(['workline_needs_you'])

    const defaulted = await post(`${base}/worklines/a/answer`, { questionId, answer: 'EU' })
    expect(defaulted.status).toBe(200)
    expect(h.fake.last('a').interjections).toEqual(['Answer to your question "Which market?": EU'])

    h.fake.last('a').emit({ type: 'question', id: 'q2', text: 'Which format?' })
    await waitFor(async () => (await json(await fetch(`${service.url}/api/inbox`))).total === 1, 'second question in inbox')
    const secondInbox = await json(await fetch(`${service.url}/api/inbox`))
    const boarded = await post(`${base}/worklines/a/answer`, { questionId: secondInbox.items[0].question.id, answer: 'PDF', via: 'board' })
    expect(boarded.status).toBe(200)
    const activity = await json(await fetch(`${service.url}${base}/activity?after=0`))
    expect(activity.entries.filter((e: { type: string }) => e.type === 'answered').map((e: { via: string }) => e.via)).toEqual(['board', 'board'])
  })

  it('reads a workline in full and its events, and runs the workline actions', async () => {
    const base = await setup([task('a')])
    await post(`${base}/run/start`)
    await waitFor(() => h.fake.runs.length === 1, 'a running')
    h.fake.last('a').emit({ type: 'step', title: 'Searching', plan: [{ title: 'Searching', status: 'in_progress' }] })

    const detail = await json(await fetch(`${service.url}${base}/worklines/a`))
    expect(detail).toMatchObject({ id: 'a', title: 'Line a', brief: 'Do the work of a.', state: 'running', currentStep: 'Searching', attemptLog: [{ n: 1, reason: 'start' }] })
    const events = await json(await fetch(`${service.url}${base}/worklines/a/events`))
    expect(events).toMatchObject({ attempt: 1, events: [{ type: 'step', title: 'Searching' }] })

    expect((await json(await post(`${base}/worklines/a/interject`, { text: 'Faster please.' })))).toMatchObject({ state: 'running' })
    expect(h.fake.last('a').interjections).toEqual(['Faster please.'])
    expect(await json(await post(`${base}/worklines/a/stop`))).toMatchObject({ state: 'stopped' })
    expect(await json(await post(`${base}/worklines/a/rerun`))).toMatchObject({ attempts: 2 })
    await waitFor(() => h.fake.runs.length === 2, 'rerun')
    expect(await json(await post(`${base}/run/pause`))).toMatchObject({ paused: true })
    await waitFor(async () => (await json(await fetch(`${service.url}${base}/run`))).worklines[0].state === 'paused', 'paused')
    expect(await json(await post(`${base}/run/resume`))).toMatchObject({ paused: false })
    await waitFor(() => h.fake.runs.length === 3, 'resumed')
    expect(await json(await post(`${base}/worklines/a/close`))).toMatchObject({ state: 'closed' })
    expect(await json(await post(`${base}/coordinator/restart`))).toEqual({ restarted: true })
  })

  it('changes run settings and checks them', async () => {
    const base = await setup()
    const patch = (body: unknown) => fetch(`${service.url}${base}/run/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect(await json(await fetch(`${service.url}${base}/run/settings`))).toEqual({ maxParallel: 3, workspace: { kind: 'folder' }, materials: [] })
    expect(await json(await patch({ maxParallel: 1, materials: ['/data/notes.md'] }))).toEqual({ maxParallel: 1, workspace: { kind: 'folder' }, materials: ['/data/notes.md'] })
    const bad = await patch({ maxParallel: 0 })
    expect(bad.status).toBe(400)
    expect((await json(bad)).error.code).toBe('invalid_input')
    expect((await patch({ materials: ['relative/path'] })).status).toBe(400)
    for (const path of ['/data/a\r\nb.md', '/data/a\nb.md', '/data/a\rb.md', '/data/a\0b.md']) {
      const refused = await patch({ materials: [path] })
      expect(refused.status).toBe(400)
      expect((await json(refused)).error.message).toMatch(/without line breaks/)
      expect((await patch({ workspace: { kind: 'git', repo: path } })).status).toBe(400)
    }
    expect(await json(await fetch(`${service.url}${base}/run/settings`))).toEqual({ maxParallel: 1, workspace: { kind: 'folder' }, materials: ['/data/notes.md'] })
  })

  it('adds, lists, and deletes project memory', async () => {
    const base = await setup()
    const added = await post(`${base}/memory`, { name: 'units', text: 'Use metric units.' })
    expect(added.status).toBe(201)
    expect(await json(await fetch(`${service.url}${base}/memory`))).toMatchObject({ index: '- [units](units.md) — Use metric units.\n', entries: [{ name: 'units', text: 'Use metric units.\n' }] })
    const removed = await fetch(`${service.url}${base}/memory/units`, { method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect((await json(await fetch(`${service.url}${base}/memory`))).entries).toEqual([])
  })

  it('keeps the local-only rules on the new routes', async () => {
    const base = await setup()
    const crossSite = await post(`${base}/run/start`, {}, { origin: 'https://evil.example' })
    expect(crossSite.status).toBe(403)
    const deleteCrossSite = await fetch(`${service.url}${base}/memory/x`, { method: 'DELETE', headers: { origin: 'https://evil.example' } })
    expect(deleteCrossSite.status).toBe(403)
    const notJson = await fetch(`${service.url}${base}/run/start`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
    expect(notJson.status).toBe(415)
    expect(h.fake.runs).toHaveLength(0)
    expect((await fetch(`${service.url}/api/projects/00000000-0000-4000-8000-000000000000/run`)).status).toBe(404)
    expect((await fetch(`${service.url}${base}/worklines/nope`)).status).toBe(404)
    expect((await post(`${base}/worklines/a/stop`)).status).toBe(409)
  })
})
