import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { AGENT_IDS, isAgentId } from './agents/catalog.js'
import { AgentRegistry } from './agents/registry.js'
import { ProjectFormatError, ProjectInputError, ProjectStore, type CreateProjectInput } from './projects.js'
import { defaultConfigDir, SETTINGS_FILE } from './settings.js'
import { createCoordinator, DEFAULT_COORDINATOR_SETTINGS, loadCoordinatorSettings, type CoordinatorSettings } from './coordinator/settings.js'
import type { Coordinator } from './coordinator/coordinator.js'
import { RunManager, type ReviewHook } from './runs/manager.js'
import { startWorkline as startDriver } from './drivers/index.js'
import { defaultDshHome, loadDshHarnessFactory } from './dsh/runtime.js'
import { DshRuntimes } from './dsh/runtimes.js'
import { RunInputError } from './runs/store.js'
import type { AnswerSource, RunUpdate } from './runs/types.js'

/** Port the service listens on when the caller does not pick one. */
export const DEFAULT_PORT = 7420

/** Only loopback addresses: the service runs agents on this machine and must not be reachable from the network. */
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1'])
const MAX_BODY_BYTES = 1024 * 1024

/** Connect-style middleware, the shape Vite's dev server exposes. */
export type WebMiddleware = (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void

export interface StartServerOptions {
  /** Projects root folder. */
  readonly projectsRoot: string
  /** Defaults to {@link DEFAULT_PORT}; `0` picks a free port. */
  readonly port?: number
  /** `127.0.0.1` (default) or `::1`. Anything else is rejected. */
  readonly host?: string
  /** Built web UI to serve as static files. */
  readonly webRoot?: string
  /** Serves the web UI instead of `webRoot`, for example Vite in middleware mode. */
  readonly webMiddleware?: WebMiddleware
  /** App settings file. Defaults to `settings.json` in {@link defaultConfigDir}. Ignored when `agents` is given. */
  readonly settingsFile?: string
  /** Agent registry to serve, for example one with fake detection in tests. */
  readonly agents?: AgentRegistry
  /** Run manager to serve, for example one with stand-in agents in tests. Built from `agents` when absent. */
  readonly runs?: RunManager
  /** Checks a finished workline's deliverables; passed to the run manager built here. */
  readonly review?: ReviewHook
  /**
   * What runs worklines; see `RunManagerOptions.runtime`. Defaults to `dsh`
   * when `OMA_PROJECTS_RUNTIME=dsh`, else `agents`. Ignored when `runs` is given.
   */
  readonly runtime?: 'agents' | 'dsh'
  /**
   * DSH runtimes for the `dsh` runtime, for example with a stand-in SDK in
   * tests. Built from the environment when absent: `OMA_DSH_HOME` (default
   * `dsh/` next to the settings file), `OMA_DSH_PROVIDER`, `OMA_DSH_MODEL`, and the
   * runtime folder from `OMA_DSH_RUNTIME_DIR`. Closed with the server.
   */
  readonly dsh?: DshRuntimes
}

export interface RunningServer {
  /** Origin the UI and API are served from, such as `http://127.0.0.1:7420`. */
  readonly url: string
  readonly port: number
  readonly store: ProjectStore
  /** Agents on this computer; the run machinery takes executables from here. */
  readonly agents: AgentRegistry
  /** Runs worklines; every workline route goes through it. */
  readonly runs: RunManager
  /** The coordinator the service's routes share; restarting it stops its calls in flight. */
  readonly coordinator: Coordinator
  readonly server: Server
  close(): Promise<void>
}

interface ApiResponse {
  readonly status: number
  readonly body: unknown
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** DSH runtimes configured from the environment; see `StartServerOptions.dsh`. */
function dshFromEnv(env: NodeJS.ProcessEnv, configDir: string): DshRuntimes {
  const value = (name: string) => env[name]?.trim() || undefined
  const provider = value('OMA_DSH_PROVIDER')
  const model = value('OMA_DSH_MODEL')
  return new DshRuntimes({
    loadHarness: () => loadDshHarnessFactory(),
    dshHome: value('OMA_DSH_HOME') ?? defaultDshHome(configDir),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  })
}

/** Start the local service: the JSON API under `/api/` and the web UI everywhere else. */
export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const host = options.host ?? '127.0.0.1'
  if (!LOOPBACK_ADDRESSES.has(host)) {
    throw new Error(`OMA Projects only listens on a loopback address (127.0.0.1 or ::1), not "${host}".`)
  }
  const store = new ProjectStore(options.projectsRoot)
  const settingsFile = options.settingsFile ?? join(defaultConfigDir(), SETTINGS_FILE)
  const agents = options.agents ?? new AgentRegistry({ settingsFile })
  let coordinatorSettings: CoordinatorSettings = DEFAULT_COORDINATOR_SETTINGS
  try {
    coordinatorSettings = await loadCoordinatorSettings(settingsFile)
  } catch (error) {
    console.error(`Coordinator settings in ${settingsFile} are invalid; using the default. ${(error as Error).message}`)
  }
  const coordinator = createCoordinator(coordinatorSettings)
  const runtime = options.runtime ?? (process.env.OMA_PROJECTS_RUNTIME === 'dsh' ? 'dsh' : 'agents')
  const dsh = options.runs ? undefined : runtime === 'dsh' ? (options.dsh ?? dshFromEnv(process.env, dirname(settingsFile))) : undefined
  const runs =
    options.runs ??
    new RunManager({
      store,
      agents,
      ...(options.review ? { review: options.review } : {}),
      restartCoordinator: () => coordinator.restart(),
      ...(dsh
        ? { runtime: 'dsh' as const, startWorkline: (o) => (o.agent === 'dsh' ? dsh.startWorkline(o) : startDriver(o)) }
        : {}),
    })
  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => sendError(res, error))
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(options.port ?? DEFAULT_PORT, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const port = (server.address() as AddressInfo).port
  const url = `http://${host === '::1' ? '[::1]' : host}:${port}`
  // A browser page on another site can still send requests to a loopback
  // port. The Host check stops DNS rebinding; the Origin check stops other
  // sites from writing through the API.
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`))

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allowedHosts.has(req.headers.host ?? '')) {
      throw new HttpError(403, 'forbidden_host', 'Requests must address the service by its loopback host and port.')
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const method = req.method ?? 'GET'
      const origin = req.headers.origin
      if (method !== 'GET' && method !== 'HEAD' && origin !== undefined && !allowedOrigins.has(origin)) {
        throw new HttpError(403, 'forbidden_origin', 'Cross-origin writes are not allowed.')
      }
      if (url.pathname === '/api/events') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.')
        streamUpdates(runs, req, res)
        return
      }
      const { status, body } = await routeApi({ store, agents, runs }, method, url, req)
      sendJson(res, status, body)
      return
    }
    if (options.webMiddleware) {
      options.webMiddleware(req, res, (error) => sendError(res, error ?? new HttpError(404, 'not_found', 'Not found.')))
      return
    }
    await serveStatic(options.webRoot, req, res, url)
  }

  return {
    url,
    port,
    store,
    agents,
    runs,
    coordinator,
    server,
    close: async () => {
      // Agents stop first, so their worklines are saved as paused before the service goes away.
      try {
        await runs.close()
      } finally {
        // Then the DSH runtimes, so no DSH process outlives the service.
        await dsh?.close()
      }
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()))
        server.closeAllConnections()
      })
    },
  }
}

interface Services {
  readonly store: ProjectStore
  readonly agents: AgentRegistry
  readonly runs: RunManager
}

async function routeApi({ store, agents, runs }: Services, method: string, url: URL, req: IncomingMessage): Promise<ApiResponse> {
  const pathname = url.pathname
  if (pathname === '/api/health') {
    allow(method, ['GET'])
    return { status: 200, body: { ok: true } }
  }
  if (pathname === '/api/projects') {
    allow(method, ['GET', 'POST'])
    if (method === 'GET') {
      const { projects, unreadable } = await store.list()
      return { status: 200, body: { root: store.root, projects, unreadable } }
    }
    // create() validates its input at run time, so untrusted JSON can go straight in.
    return { status: 201, body: await store.create((await readJsonBody(req)) as CreateProjectInput) }
  }
  const match = /^\/api\/projects\/([^/]+)$/.exec(pathname)
  if (match) {
    allow(method, ['GET'])
    // Ids are UUIDs, so the raw path segment needs no decoding; anything else is not found.
    const snapshot = await store.read(match[1])
    if (snapshot === undefined) throw new HttpError(404, 'project_not_found', 'No project has this id.')
    return { status: 200, body: snapshot }
  }
  if (pathname === '/api/agents') {
    allow(method, ['GET'])
    return { status: 200, body: await agents.list() }
  }
  if (pathname === '/api/agents/rescan') {
    allow(method, ['POST'])
    await readJsonBody(req)
    return { status: 200, body: await agents.rescan() }
  }
  if (pathname === '/api/agents/default') {
    allow(method, ['PUT'])
    const body = (await readJsonBody(req)) as { agent?: unknown } | null
    const agent = body !== null && typeof body === 'object' ? body.agent : undefined
    if (agent !== null && !isAgentId(agent)) {
      throw new HttpError(400, 'invalid_input', `"agent" must be null or one of ${AGENT_IDS.join(', ')}.`)
    }
    return { status: 200, body: await agents.setPreferredAgent(agent) }
  }
  const agentTest = /^\/api\/agents\/([^/]+)\/test$/.exec(pathname)
  if (agentTest) {
    allow(method, ['POST'])
    if (!isAgentId(agentTest[1])) throw new HttpError(404, 'agent_not_found', 'No agent has this id.')
    await readJsonBody(req)
    return { status: 200, body: await agents.testConnection(agentTest[1]) }
  }
  if (pathname === '/api/inbox') {
    allow(method, ['GET'])
    return { status: 200, body: await runs.inbox() }
  }
  if (pathname === '/api/inbox/dismiss') {
    allow(method, ['POST'])
    const body = (await readJsonBody(req)) as { id?: unknown } | null
    if (typeof body?.id !== 'string') throw new HttpError(400, 'invalid_input', '"id" must be an inbox item id.')
    return { status: 200, body: await runs.dismiss(body.id) }
  }
  const projectRoute = /^\/api\/projects\/([^/]+)\/(.+)$/.exec(pathname)
  if (projectRoute) return routeProject(runs, method, projectRoute[1], projectRoute[2], url, req)
  throw new HttpError(404, 'not_found', `No API route for ${pathname}.`)
}

/** Routes under `/api/projects/:id/`: the run, its worklines, activity, and memory. */
async function routeProject(runs: RunManager, method: string, projectId: string, rest: string, url: URL, req: IncomingMessage): Promise<ApiResponse> {
  const ok = (body: unknown): ApiResponse => ({ status: 200, body })
  const project = () => runs.project(projectId)
  switch (rest) {
    case 'run':
      allow(method, ['GET'])
      return ok((await project()).view())
    case 'run/start':
    case 'run/pause':
    case 'run/resume': {
      allow(method, ['POST'])
      await readJsonBody(req)
      const run = await project()
      return ok(rest === 'run/start' ? await run.start() : rest === 'run/pause' ? await run.pause() : await run.resume())
    }
    case 'run/settings': {
      allow(method, ['GET', 'PATCH'])
      const run = await project()
      if (method === 'GET') return ok(run.view().settings)
      return ok(await run.updateSettings(await readJsonBody(req)))
    }
    case 'activity':
      allow(method, ['GET'])
      return ok({ entries: await (await project()).activity(intParam(url, 'after') ?? -1) })
    case 'coordinator/restart':
      allow(method, ['POST'])
      await readJsonBody(req)
      ;(await project()).restartCoordinator()
      return ok({ restarted: true })
    case 'memory': {
      allow(method, ['GET', 'POST'])
      const { memory } = await project()
      if (method === 'GET') return ok({ index: await memory.index(), entries: await memory.files() })
      return { status: 201, body: await memory.add(((await readJsonBody(req)) ?? {}) as { name?: unknown; text?: unknown }) }
    }
  }
  const memoryEntry = /^memory\/([^/]+)$/.exec(rest)
  if (memoryEntry) {
    allow(method, ['DELETE'])
    await (await project()).memory.remove(decodeSegment(memoryEntry[1]))
    return { status: 200, body: { deleted: true } }
  }
  const workline = /^worklines\/([^/]+)(?:\/([a-z]+))?$/.exec(rest)
  if (workline) {
    const worklineId = decodeSegment(workline[1])
    const action = workline[2]
    const run = await project()
    if (action === undefined) {
      allow(method, ['GET'])
      return ok(await run.detail(worklineId))
    }
    if (action === 'events') {
      allow(method, ['GET'])
      return ok(await run.events(worklineId, intParam(url, 'attempt'), intParam(url, 'after') ?? -1))
    }
    allow(method, ['POST'])
    const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>
    switch (action) {
      case 'interject':
        return ok(await run.interject(worklineId, body.text))
      case 'answer':
        return ok(await run.answer(worklineId, body.questionId, body.answer, parseAnswerSource(body.via)))
      case 'stop':
        return ok(await run.stop(worklineId))
      case 'rerun':
        return ok(await run.rerun(worklineId))
      case 'close':
        return ok(await run.close(worklineId))
    }
  }
  throw new HttpError(404, 'not_found', `No API route for /api/projects/${projectId}/${rest}.`)
}

function parseAnswerSource(value: unknown): AnswerSource | undefined {
  if (value === undefined) return undefined
  if (value === 'inbox' || value === 'board') return value
  throw new RunInputError('"via" must be "inbox" or "board".')
}

function intParam(url: URL, name: string): number | undefined {
  const text = url.searchParams.get(name)
  if (text === null) return undefined
  if (!/^-?\d+$/.test(text)) throw new HttpError(400, 'invalid_input', `"${name}" must be a whole number.`)
  return Number(text)
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new HttpError(400, 'bad_path', 'The path is not valid.')
  }
}

/** `GET /api/events`: live run updates as server-sent events, one JSON `RunUpdate` per event. */
function streamUpdates(runs: RunManager, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-content-type-options': 'nosniff',
  })
  res.write('retry: 2000\n\n')
  const send = (update: RunUpdate) => res.write(`data: ${JSON.stringify(update)}\n\n`)
  const unsubscribe = runs.subscribe(send)
  // Comments keep idle connections from being closed by the browser or a proxy.
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000)
  const end = () => {
    clearInterval(ping)
    unsubscribe()
  }
  req.on('close', end)
  res.on('error', end)
}

function allow(method: string, methods: readonly string[]): void {
  if (!methods.includes(method)) throw new HttpError(405, 'method_not_allowed', `Use ${methods.join(' or ')}.`)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const type = req.headers['content-type'] ?? ''
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new HttpError(415, 'unsupported_media_type', 'Send the body as application/json.')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large', `The body is larger than ${MAX_BODY_BYTES} bytes.`)
    chunks.push(chunk as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_json', 'The body is not valid JSON.')
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

async function serveStatic(webRoot: string | undefined, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', 'Use GET or HEAD.')
  if (webRoot === undefined) throw new HttpError(404, 'web_not_built', 'The web UI is not built. Run `npm run build`.')
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    throw new HttpError(400, 'bad_path', 'The path is not valid.')
  }
  const root = resolve(webRoot)
  let file = resolve(root, `.${pathname}`)
  if (pathname.includes('\0') || (file !== root && !file.startsWith(root + sep))) {
    throw new HttpError(404, 'not_found', 'Not found.')
  }
  let info = await statOrUndefined(file)
  if (info?.isDirectory()) {
    file = join(file, 'index.html')
    info = await statOrUndefined(file)
  }
  if (!info?.isFile()) {
    // Unknown asset paths stay 404; any other path is a client-side route.
    if (extname(pathname) !== '') throw new HttpError(404, 'not_found', 'Not found.')
    file = join(root, 'index.html')
    info = await statOrUndefined(file)
    if (!info?.isFile()) throw new HttpError(404, 'web_not_built', 'The web UI is not built. Run `npm run build`.')
  }
  const isHtml = extname(file) === '.html'
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
    'content-length': info.size,
    'cache-control': isHtml ? 'no-cache' : 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(file).pipe(res)
}

async function statOrUndefined(path: string) {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, { error: { code: error.code, message: error.message } })
  } else if (error instanceof ProjectInputError) {
    sendJson(res, 400, { error: { code: 'invalid_input', message: error.message } })
  } else if (error instanceof RunInputError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400
    sendJson(res, status, { error: { code: error.code, message: error.message } })
  } else if (error instanceof ProjectFormatError) {
    sendJson(res, 500, { error: { code: 'project_unreadable', message: error.message } })
  } else {
    console.error(error)
    sendJson(res, 500, { error: { code: 'internal_error', message: 'Internal error.' } })
  }
}
