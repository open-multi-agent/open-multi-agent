// Starts the OMA Projects service as a child process and stops it again.
// Nothing here imports Electron, so the unit tests run it with plain Node.
import { fork, type ChildProcess } from 'node:child_process'

export interface StartServiceOptions {
  /** Executable that runs the service as Node: Electron's own binary with `ELECTRON_RUN_AS_NODE=1` in `env`, or `node`. */
  readonly execPath: string
  /** The built `dist/cli.js` of `@open-multi-agent/projects`. */
  readonly cliPath: string
  /** `0` lets the system pick a free port. */
  readonly port: number
  readonly env: NodeJS.ProcessEnv
  /** Extra CLI arguments, such as `--dir` in tests. */
  readonly args?: readonly string[]
  /** Node options for the service process, such as a loader in tests. Default none. */
  readonly execArgv?: readonly string[]
  /** Receives everything the service writes to stdout and stderr. */
  readonly onOutput?: (chunk: string) => void
  /** How long to wait for the service to report its URL. Default 30 s. */
  readonly startTimeoutMs?: number
}

export interface RunningService {
  /** Origin the UI and API are served from, such as `http://127.0.0.1:52817`. */
  readonly url: string
  readonly port: number
  readonly pid: number
  /** Settles with the exit code (or the signal name) once the process has exited, whoever stopped it. */
  readonly exited: Promise<number | string | null>
  /**
   * Ask the service to stop through its own cleanup path, then wait for it to
   * exit. Kills it if it is still running after `timeoutMs` (default 10 s).
   * Resolves `true` when it stopped on its own.
   */
  stop(timeoutMs?: number): Promise<boolean>
}

/** The service could not start. `code` is the system error code when there is one, such as `EADDRINUSE`. */
export class ServiceStartError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message)
    this.name = 'ServiceStartError'
  }
}

type ServiceMessage = { type: 'ready'; url: string } | { type: 'error'; code: string | null; message: string }

/** Start the service and resolve once it listens. */
export function startService(options: StartServiceOptions): Promise<RunningService> {
  const child = fork(options.cliPath, ['--port', String(options.port), ...(options.args ?? [])], {
    execPath: options.execPath,
    execArgv: [...(options.execArgv ?? [])],
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'json',
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding('utf8')
    stream?.on('data', (chunk: string) => {
      if (output.length < 8_000) output += chunk
      options.onOutput?.(chunk)
    })
  }
  const exited = new Promise<number | string | null>((resolve) => {
    child.once('exit', (code, signal) => resolve(code ?? signal))
  })

  return new Promise<RunningService>((resolve, reject) => {
    let settled = false
    const fail = (error: ServiceStartError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      reject(error)
    }
    const timer = setTimeout(
      () => fail(new ServiceStartError(`The service did not start within ${options.startTimeoutMs ?? 30_000} ms.\n${output}`, null)),
      options.startTimeoutMs ?? 30_000,
    )
    child.once('error', (error: NodeJS.ErrnoException) => fail(new ServiceStartError(error.message, error.code ?? null)))
    child.on('message', (raw: unknown) => {
      const message = raw as ServiceMessage | null
      if (message?.type === 'error') {
        fail(new ServiceStartError(message.message, message.code))
        return
      }
      if (message?.type !== 'ready' || settled) return
      settled = true
      clearTimeout(timer)
      const port = Number(new URL(message.url).port)
      resolve({ url: message.url, port, pid: child.pid ?? -1, exited, stop: (timeoutMs) => stopChild(child, exited, timeoutMs) })
    })
    void exited.then((code) => fail(new ServiceStartError(`The service exited (${code}) before it started.\n${output}`, null)))
  })
}

async function stopChild(child: ChildProcess, exited: Promise<unknown>, timeoutMs = 10_000): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  // The IPC message is the stop path on every platform; a signal is the
  // fallback, since Windows has no SIGTERM to catch.
  if (child.connected) child.send({ type: 'stop' })
  else child.kill('SIGTERM')
  let timer: NodeJS.Timeout | undefined
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs)
    }),
  ])
  clearTimeout(timer)
  if (!timedOut) return true
  child.kill('SIGKILL')
  await exited
  return false
}
