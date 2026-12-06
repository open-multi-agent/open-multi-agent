// Runs in the window before the web UI, in an isolated world. A sandboxed
// preload can only require `electron`, so the channel names are repeated
// here instead of imported from bridge.ts.
import { contextBridge, ipcRenderer } from 'electron'
import type { OmaDesktopBridge } from './bridge.js'

const bridge: OmaDesktopBridge = {
  getAppInfo: () => ipcRenderer.invoke('oma:get-app-info'),
  getUpdate: () => ipcRenderer.invoke('oma:get-update'),
  checkForUpdate: () => ipcRenderer.invoke('oma:check-update'),
}

contextBridge.exposeInMainWorld('omaDesktop', bridge)

// The page listens with window.addEventListener('oma:foreground', ...). A DOM
// event reaches the page's own world, and a page opened in a browser simply
// never receives it.
ipcRenderer.on('oma:foreground', () => {
  window.dispatchEvent(new Event('oma:foreground'))
})
