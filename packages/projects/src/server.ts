import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, resolve, sep } from 'node:path'
import { ProjectFormatError, ProjectInputError, ProjectStore, type CreateProjectInput } from './projects.js'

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
}

export interface RunningServer {
  /** Origin the UI and API are served from, such as `http://127.0.0.1:7420`. */
  readonly url: string
  readonly port: number
  readonly store: ProjectStore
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

/** Start the local service: the JSON API under `/api/` and the web UI everywhere else. */
export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const host = options.host ?? '127.0.0.1'
  if (!LOOPBACK_ADDRESSES.has(host)) {
    throw new Error(`OMA Projects only listens on a loopback address (127.0.0.1 or ::1), not "${host}".`)
  }
  const store = new ProjectStore(options.projectsRoot)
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
      const { status, body } = await routeApi(store, method, url.pathname, req)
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
    server,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()))
        server.closeAllConnections()
      }),
  }
}

async function routeApi(store: ProjectStore, method: string, pathname: string, req: IncomingMessage): Promise<ApiResponse> {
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
  throw new HttpError(404, 'not_found', `No API route for ${pathname}.`)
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
  } else if (error instanceof ProjectFormatError) {
    sendJson(res, 500, { error: { code: 'project_unreadable', message: error.message } })
  } else {
    console.error(error)
    sendJson(res, 500, { error: { code: 'internal_error', message: 'Internal error.' } })
  }
}
