/**
 * DSH runtimes for the service: one runtime process per project, started on
 * the project's first workline, shared by its worklines as separate
 * sessions, and closed once it has had no workline for a while. Closing the
 * service closes every runtime, so no DSH process outlives it.
 *
 * Settings every runtime gets:
 * - Its own DSH home (`OMA_DSH_HOME`, default `dsh/` in the app's config
 *   folder), never the user's `~/.dsh`. Credentials live there
 *   (`.credentials.yaml`, written by DSH's own credential store) or come from
 *   `DEEPSEEK_API_KEY` in the service's environment; this module reads neither.
 * - `DSH_PERMISSION_MODE=danger-full-access`: DSH's full-access permission
 *   preset, which runs tools without a sandbox and with the approval policy
 *   `never`, so a workline never stops to ask for permission.
 *   Subagents inherit it.
 * - The profile patch from `home.ts`: the OMA Projects plugin
 *   (`dsh-plugin/`) mounted with this runtime's control endpoint; plugin
 *   installation, external-agent subagents, and scheduled tasks turned off.
 *
 * A runtime counts as started once DSH has answered the SDK handshake and the
 * plugin answers on its control channel.
 */
import { rm } from 'node:fs/promises'
import { cpus } from 'node:os'
import { cleanAgentEnv } from '../env.js'
import type { StartWorklineOptions, WorklineRun } from '../drivers/session.js'
import { pingControl } from './control.js'
import { newControlEndpoint, prepareDshHome, type DshControlEndpoint } from './home.js'
import { DshRuntimeError, dshPluginPath } from './runtime.js'
import type { DshHarness, DshHarnessFactory, DshNotification, DshQuestionRequest, DshQuestionResult } from './types.js'
import { DshWorkline } from './workline.js'

/** A runtime with no workline for this long is closed. */
export const DEFAULT_IDLE_CLOSE_MS = 120_000
/**
 * How long DSH gets to answer the SDK handshake. Measured on an M1 with the
 * packaged app: under 1 s, and 2 to 3 s the first time after an install, when
 * nothing is cached and the profile is created in the DSH home. The only
 * healthy start seen near the limit is the Intel build under Rosetta (see
 * {@link runsTranslated}): 34 to 53 s.
 */
export const INITIALIZE_TIMEOUT_MS = 60_000

/**
 * True for an Intel build that macOS is translating on an Apple silicon Mac
 * (Rosetta). Rosetta translates again the machine code V8 compiles while DSH
 * loads, so the handshake takes tens of times longer than on either native
 * build. An Intel Mac reports an Intel CPU here.
 */
export function runsTranslated(platform: string = process.platform, arch: string = process.arch, cpuModel: string = cpus()[0]?.model ?? ''): boolean {
  return platform === 'darwin' && arch === 'x64' && cpuModel.startsWith('Apple')
}

/**
 * The message for a runtime that did not start. The SDK reports a handshake
 * that ran out of time as `RequestTimeoutError`, and a DSH that exited as
 * another error, so a timeout means DSH was running and still loading.
 */
export function startFailureMessage(error: Error, translated: boolean = runsTranslated()): string {
  const message = `DSH could not start: ${error.message}`
  if (error.name !== 'RequestTimeoutError') return message
  return translated
    ? `${message}. DSH was still loading: this is the Intel build of OMA Projects running under Rosetta on an Apple silicon Mac, where DSH loads many times slower than in the Apple silicon build.`
    : `${message}. DSH was running and still loading when the time ran out.`
}

/** Environment that puts DSH on its full-access permission preset. */
export const PERMISSION_ENV = { DSH_PERMISSION_MODE: 'danger-full-access' } as const

export interface DshRuntimesOptions {
  /** Loads the SDK client; see `loadDshHarnessFactory`. Called once, on the first workline. */
  readonly loadHarness: () => Promise<DshHarnessFactory>
  readonly dshHome: string
  /** Model route; DSH's default (`deepseek-official`) when absent. */
  readonly provider?: string
  /** Model; DSH's default for the provider when absent. */
  readonly model?: string
  /** Base environment for the runtimes. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  readonly idleCloseMs?: number
  /** More profile patches, applied after OMA's own. Tests mount a scripted model with one. */
  readonly extraPatches?: readonly string[]
  /** The plugin's entry file; {@link dshPluginPath} by default. */
  readonly pluginPath?: string
}

/** One runtime process and the worklines running in it. */
class DshRuntime {
  readonly worklines = new Set<DshWorkline>()
  readonly endpoint: DshControlEndpoint = newControlEndpoint()
  private harness: DshHarness | undefined
  private patchPath: string | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private closing: Promise<void> | undefined
  readonly ready: Promise<DshHarness>

  constructor(
    readonly key: string,
    private readonly cwd: string,
    private readonly owner: DshRuntimes,
  ) {
    this.ready = this.start()
    // Each workline awaits `ready` only after snapshotting its folder; until then a failed start must not go unhandled.
    this.ready.catch(() => undefined)
  }

  get pid(): number | undefined {
    return this.harness?.client.child?.pid
  }

  private async start(): Promise<DshHarness> {
    const factory = await this.owner.factory()
    const options = this.owner.options
    this.patchPath = await prepareDshHome(options.dshHome, this.endpoint, `runtime-${process.pid}-${this.endpoint.token.slice(0, 8)}`, options.pluginPath ?? dshPluginPath())
    const base = options.env ?? process.env
    // Host-session variables are dropped as for any agent. ELECTRON_RUN_AS_NODE
    // goes back in: the SDK starts DSH with the service's own executable, which
    // in the desktop app is Electron.
    const env = {
      ...cleanAgentEnv(base).env,
      ...(base.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: base.ELECTRON_RUN_AS_NODE } : {}),
      ...PERMISSION_ENV,
    }
    const harness = factory({
      dshHome: options.dshHome,
      patches: [this.patchPath, ...(options.extraPatches ?? [])],
      cwd: this.cwd,
      env,
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
      initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
      onUserQuestion: (request, context) => this.ask(request, context.signal),
    })
    this.harness = harness
    await harness.start()
    try {
      await pingControl(this.endpoint, 10_000)
    } catch (error) {
      await harness.close().catch(() => undefined)
      throw new Error(`the OMA Projects plugin did not start in DSH: ${(error as Error).message}`)
    }
    void this.pump(harness)
    return harness
  }

  private ask(request: DshQuestionRequest, signal: AbortSignal): Promise<DshQuestionResult> {
    const owner = [...this.worklines].find((w) => w.owns(request.sessionId))
    return owner ? owner.ask(request, signal) : Promise.resolve({ cancelled: true })
  }

  /** Deliver every notification to every workline; each keeps what concerns its own tree. */
  private async pump(harness: DshHarness): Promise<void> {
    const subscription = harness.client.subscribe()
    try {
      for (;;) {
        const notification: DshNotification = await subscription.next()
        for (const workline of [...this.worklines]) {
          try {
            workline.onNotification(notification)
          } catch (error) {
            workline.fail(`Could not read a DSH event: ${(error as Error).message}`)
          }
        }
      }
    } catch (error) {
      // The transport closed: the runtime exited, on purpose or not.
      if (this.closing === undefined) {
        void this.close()
        for (const workline of [...this.worklines]) workline.fail(`The DSH runtime stopped unexpectedly: ${(error as Error).message}`)
      }
    } finally {
      subscription.close()
    }
  }

  attach(workline: DshWorkline): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    this.worklines.add(workline)
    void workline.session.done.then(() => this.detach(workline))
  }

  private detach(workline: DshWorkline): void {
    this.worklines.delete(workline)
    if (this.worklines.size > 0 || this.closing) return
    this.idleTimer = setTimeout(() => void this.close(), this.owner.idleCloseMs)
    this.idleTimer.unref()
  }

  /** Close the process and remove this runtime's files. Worklines still in it fail. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      clearTimeout(this.idleTimer)
      // A runtime still in its handshake is closed at once, not after the handshake times out.
      const harness = this.harness
      await (harness ? harness.close() : this.ready.then((started) => started.close(), () => undefined)).catch(() => undefined)
      for (const workline of [...this.worklines]) workline.fail('The DSH runtime was closed.')
      if (this.patchPath) await rm(this.patchPath, { force: true }).catch(() => undefined)
      if (process.platform !== 'win32') await rm(this.endpoint.address, { force: true }).catch(() => undefined)
    })()
    this.owner.forget(this, this.closing)
    return this.closing
  }
}

/** The runtimes of one service. */
export class DshRuntimes {
  private readonly runtimes = new Map<string, DshRuntime>()
  /** Runtimes closing now, until their processes have exited. */
  private readonly closing = new Map<DshRuntime, Promise<void>>()
  private loading: Promise<DshHarnessFactory> | undefined
  private closed = false
  readonly idleCloseMs: number
  private readonly onExit = () => this.killSync()

  constructor(readonly options: DshRuntimesOptions) {
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS
    // The service's last moment: nothing asynchronous runs, so kill what is left.
    process.on('exit', this.onExit)
  }

  /** The SDK client, loaded once. A failed load is retried on the next workline. */
  factory(): Promise<DshHarnessFactory> {
    this.loading ??= this.options.loadHarness().catch((error: unknown) => {
      this.loading = undefined
      throw error
    })
    return this.loading
  }

  /** Runtimes running now, by key. For tests and diagnostics. */
  get size(): number {
    return this.runtimes.size
  }

  /**
   * Start a workline as a session in its project's runtime. Returns at once;
   * a runtime that cannot start fails the workline with an `error` event.
   */
  startWorkline(options: StartWorklineOptions): WorklineRun {
    const workline = new DshWorkline(options)
    workline.session.emit({ type: 'status', status: 'connecting' })
    if (this.closed) {
      workline.fail('The service is shutting down.')
      return workline.run()
    }
    const key = options.projectDir ?? options.cwd
    let runtime = this.runtimes.get(key)
    if (!runtime) {
      runtime = new DshRuntime(key, options.projectDir ?? options.cwd, this)
      this.runtimes.set(key, runtime)
    }
    runtime.attach(workline)
    const host = runtime
    void (async () => {
      await workline.session.prepare()
      let harness: DshHarness
      try {
        harness = await host.ready
      } catch (error) {
        void host.close()
        const missing = error instanceof DshRuntimeError
        workline.fail(startFailureMessage(error as Error), missing ? { category: 'not_installed', next: 'install' } : undefined)
        return
      }
      await workline.begin({ client: harness.client, endpoint: host.endpoint, closeRuntime: () => host.close() })
    })().catch((error: unknown) => workline.fail((error as Error).message))
    return workline.run()
  }

  /** @internal Called by a runtime as it starts closing; it stays tracked until its process has exited. */
  forget(runtime: DshRuntime, closed: Promise<void>): void {
    if (this.runtimes.get(runtime.key) === runtime) this.runtimes.delete(runtime.key)
    if (this.closing.has(runtime)) return
    this.closing.set(runtime, closed)
    void closed.finally(() => this.closing.delete(runtime))
  }

  /** Close every runtime, including those already closing, and wait for their processes to exit. */
  async close(): Promise<void> {
    this.closed = true
    await Promise.all([...[...this.runtimes.values()].map((runtime) => runtime.close()), ...this.closing.values()])
    process.off('exit', this.onExit)
  }

  private killSync(): void {
    for (const runtime of [...this.runtimes.values(), ...this.closing.keys()]) {
      const pid = runtime.pid
      if (pid === undefined) continue
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }
}
