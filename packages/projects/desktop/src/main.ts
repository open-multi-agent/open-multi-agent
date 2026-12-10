// Electron main process. The desktop app is a window onto the local service
// and nothing more: it starts the service that ships inside the app, points
// one window at it, and stops the service when the app quits.
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, net, session, shell, type IpcMainInvokeEvent } from 'electron'
import { IPC, type DesktopAppInfo } from './bridge.js'
import { startService, ServiceStartError, type RunningService } from './service.js'
import { checkForUpdate, type UpdateCheck } from './update.js'

const PRODUCT_NAME = 'OMA Projects'
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(['clipboard-sanitized-write', 'fullscreen'])
const here = dirname(fileURLToPath(import.meta.url))

// Electron's own data (cache, local storage) goes in a subfolder, beside the
// service's settings.json rather than mixed in with it.
app.setPath('userData', join(app.getPath('appData'), PRODUCT_NAME, 'Desktop'))

const strings = {
  en: {
    startFailed: 'OMA Projects could not start its local service.',
    stopped: 'The OMA Projects local service stopped unexpectedly.',
    restart: 'Restart',
    quit: 'Quit',
    logHint: 'Details are in',
  },
  zh: {
    startFailed: 'OMA Projects 无法启动本机服务。',
    stopped: 'OMA Projects 本机服务意外停止。',
    restart: '重新启动',
    quit: '退出',
    logHint: '详细信息见',
  },
}
const text = () => (app.getLocale().toLowerCase().startsWith('zh') ? strings.zh : strings.en)

let service: RunningService | undefined
let window: BrowserWindow | undefined
let quitting = false
let log: WriteStream | undefined
let update: Promise<UpdateCheck> | undefined

/** The service as built in this checkout, or as shipped inside the packaged app. */
function serviceCli(): string {
  return app.isPackaged ? join(process.resourcesPath, 'service', 'dist', 'cli.js') : join(here, '..', '..', 'dist', 'cli.js')
}

const stateFile = () => join(app.getPath('userData'), 'desktop-state.json')

/**
 * The port the service had last time. The UI keeps its language choice in
 * local storage, which belongs to one origin, so a stable port keeps it
 * across launches; when that port is taken the system picks another.
 */
async function lastPort(): Promise<number> {
  try {
    const port = (JSON.parse(await readFile(stateFile(), 'utf8')) as { port?: unknown }).port
    return typeof port === 'number' && Number.isInteger(port) && port > 1024 && port < 65_536 ? port : 0
  } catch {
    return 0
  }
}

function writeLog(text: string): void {
  if (log !== undefined && !log.writableEnded) log.write(text)
}

async function launchService(): Promise<RunningService> {
  const logFile = join(app.getPath('logs'), 'service.log')
  await mkdir(dirname(logFile), { recursive: true })
  log?.end()
  // Keep the previous run's log, which explains a crash the person restarts from.
  await rename(logFile, join(dirname(logFile), 'service.previous.log')).catch(() => undefined)
  log = createWriteStream(logFile, { flags: 'w' })
  // A log that cannot be written must not take the app down.
  log.on('error', () => undefined)
  const start = (port: number) =>
    startService({
      // Electron's binary runs the service as plain Node. The variable stays
      // set for the service's own children, so workline runners and the DSH
      // runtime started with process.execPath run as Node too. Worklines run
      // on the DSH runtime the app ships, unless the environment picks
      // another runtime.
      execPath: process.execPath,
      cliPath: serviceCli(),
      port,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', OMA_PROJECTS_RUNTIME: process.env.OMA_PROJECTS_RUNTIME ?? 'dsh' },
      onOutput: writeLog,
    })
  const preferred = await lastPort()
  let running: RunningService
  try {
    running = await start(preferred)
  } catch (error) {
    if (preferred === 0 || !(error instanceof ServiceStartError) || error.code !== 'EADDRINUSE') throw error
    running = await start(0)
  }
  await writeFile(stateFile(), `${JSON.stringify({ port: running.port })}\n`).catch(() => undefined)
  void running.exited.then(() => {
    if (service === running) onServiceExit()
  })
  return running
}

function onServiceExit(): void {
  service = undefined
  if (quitting) return
  const t = text()
  const choice = dialog.showMessageBoxSync({
    type: 'error',
    message: t.stopped,
    detail: `${t.logHint} ${join(app.getPath('logs'), 'service.log')}`,
    buttons: [t.restart, t.quit],
    defaultId: 0,
    cancelId: 1,
  })
  if (choice === 1) {
    app.quit()
    return
  }
  void launchService()
    .then((running) => {
      service = running
      return window?.loadURL(running.url)
    })
    .catch(failStartup)
}

function failStartup(error: unknown): void {
  const t = text()
  dialog.showErrorBox(PRODUCT_NAME, `${t.startFailed}\n\n${error instanceof Error ? error.message : String(error)}\n\n${t.logHint} ${join(app.getPath('logs'), 'service.log')}`)
  quitting = true
  app.exit(1)
}

function isServiceUrl(url: string): boolean {
  return service !== undefined && URL.canParse(url) && new URL(url).origin === new URL(service.url).origin
}

function openOutside(url: string): void {
  if (URL.canParse(url) && ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)) void shell.openExternal(url)
}

function createWindow(running: RunningService): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: PRODUCT_NAME,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  // The window shows the service and nothing else. Links elsewhere open in
  // the person's browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isServiceUrl(url)) return
    event.preventDefault()
    openOutside(url)
  })
  win.once('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (window === win) window = undefined
  })
  void win.loadURL(running.url)
  return win
}

/** Only the service's own page may call the bridge. */
function fromServicePage(event: IpcMainInvokeEvent): boolean {
  return isServiceUrl(event.senderFrame?.url ?? '')
}

function startUpdateCheck(): Promise<UpdateCheck> {
  // Electron's net.fetch uses the system's proxy settings; Node's fetch does not.
  const fetchWithSystemProxy = ((input, init) => net.fetch(input instanceof URL ? input.href : input, init)) as typeof globalThis.fetch
  update = checkForUpdate({ currentVersion: app.getVersion(), fetch: fetchWithSystemProxy }).then((result) => {
    writeLog(`update check: ${result.status}${result.latestVersion ? ` (latest ${result.latestVersion})` : ''}${result.error ? `: ${result.error}` : ''}\n`)
    return result
  })
  return update
}

function registerBridge(): void {
  ipcMain.handle(IPC.appInfo, (event): DesktopAppInfo | null =>
    fromServicePage(event) ? { version: app.getVersion(), platform: process.platform, arch: process.arch } : null,
  )
  ipcMain.handle(IPC.getUpdate, (event) => (fromServicePage(event) ? (update ?? startUpdateCheck()) : null))
  ipcMain.handle(IPC.checkForUpdate, (event) => (fromServicePage(event) ? startUpdateCheck() : null))
}

/** Tell the page the app is in front again, for example so it detects agents installed meanwhile. */
function notifyForeground(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.webContents.isLoading()) win.webContents.send(IPC.foreground)
  }
}

async function stopServiceAndQuit(): Promise<void> {
  const running = service
  service = undefined
  try {
    // The service's own stop path, the same as SIGTERM: RunningServer.close(),
    // then exit. Whatever the service must clean up on exit belongs there.
    await running?.stop()
  } finally {
    log?.end()
    app.quit()
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (window === undefined && service !== undefined) window = createWindow(service)
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('before-quit', (event) => {
    quitting = true
    if (service === undefined) return
    event.preventDefault()
    void stopServiceAndQuit()
  })
  app.on('window-all-closed', () => {
    // On macOS the app stays open without windows, as Mac apps do; runs keep going.
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => {
    if (window === undefined && service !== undefined) window = createWindow(service)
  })
  if (process.platform === 'darwin') app.on('did-become-active', notifyForeground)
  else app.on('browser-window-focus', notifyForeground)
  // A plain `kill` or Ctrl-C in a terminal goes through the same quit path.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => app.quit())

  registerBridge()
  void app
    .whenReady()
    .then(async () => {
      // The page needs no device or location access. Copy buttons write to
      // the clipboard; everything else is refused.
      session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
      session.defaultSession.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission))
      service = await launchService()
      window = createWindow(service)
      void startUpdateCheck()
    })
    .catch(failStartup)
}
