/** The service's error body: `{ "error": { "code", "message" } }`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function parse<T>(response: Response, what: string): Promise<T> {
  if (response.ok) {
    // A 204, or any success without a body, has nothing to parse.
    const text = await response.text()
    return (text === '' ? undefined : JSON.parse(text)) as T
  }
  let code = 'http_error'
  let message = `${what} returned ${response.status}`
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } }
    if (typeof body.error?.code === 'string') code = body.error.code
    if (typeof body.error?.message === 'string') message = body.error.message
  } catch {
    // Not a JSON error body; keep the status line.
  }
  throw new ApiError(response.status, code, message)
}

/** GET a JSON route of the local service. Throws ApiError on a non-2xx answer. */
export async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  return parse<T>(await fetch(path, { signal }), `GET ${path}`)
}

/** POST (or another write method) a JSON body to the local service. Throws ApiError on a non-2xx answer. */
export async function sendJson<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = { method, signal }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  return parse<T>(await fetch(path, init), `${method} ${path}`)
}
