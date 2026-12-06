// What the desktop app adds to the web UI's `window`. The UI must work
// without it, in a plain browser, so it checks `window.omaDesktop` first.
import type { UpdateCheck } from './update.js'

export type { UpdateCheck, UpdateStatus } from './update.js'

export interface DesktopAppInfo {
  /** Version of the desktop app, such as `0.1.0`. */
  readonly version: string
  readonly platform: NodeJS.Platform
  readonly arch: string
}

/** `window.omaDesktop`, present only inside the desktop app. */
export interface OmaDesktopBridge {
  getAppInfo(): Promise<DesktopAppInfo>
  /** Result of the update check started at launch; waits for it if it is still running. */
  getUpdate(): Promise<UpdateCheck>
  /** Checks GitHub again and returns the new result. */
  checkForUpdate(): Promise<UpdateCheck>
}

/** DOM event the desktop app dispatches on `window` each time the app comes back to the foreground. */
export const FOREGROUND_EVENT = 'oma:foreground'

/** IPC channels between the preload script and the main process. The preload script repeats them, since a sandboxed preload cannot import files. */
export const IPC = {
  appInfo: 'oma:get-app-info',
  getUpdate: 'oma:get-update',
  checkForUpdate: 'oma:check-update',
  foreground: 'oma:foreground',
} as const
