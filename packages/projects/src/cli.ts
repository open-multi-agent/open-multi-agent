#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { installProcessCleanup, stopAllProcesses } from './proc.js'
import { defaultProjectsRoot } from './projects.js'
import { DEFAULT_PORT, startServer, type WebMiddleware } from './server.js'

const USAGE = `Usage: oma-projects [--port <number>] [--dir <path>]

Starts the OMA Projects local service on 127.0.0.1 and prints its URL.

  --port <number>  Port to listen on (default ${DEFAULT_PORT}, or OMA_PROJECTS_PORT; 0 picks a free one)
  --dir <path>     Projects folder (default "~/OMA Projects", or OMA_PROJECTS_DIR)
  --dev            Serve the web UI from source through Vite (development checkouts only)
  -h, --help       Show this help`

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      dir: { type: 'string' },
      dev: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  // No agent outlives the service, however it exits.
  installProcessCleanup()
  const portText = values.port ?? process.env.OMA_PROJECTS_PORT ?? String(DEFAULT_PORT)
  const port = Number(portText)
  if (!/^\d+$/.test(portText) || port > 65_535) throw new Error(`"${portText}" is not a valid port.`)
  const projectsRoot = values.dir ?? process.env.OMA_PROJECTS_DIR ?? defaultProjectsRoot()

  let webMiddleware: WebMiddleware | undefined
  if (values.dev) {
    const { createServer } = await import('vite')
    const vite = await createServer({
      configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
      server: { middlewareMode: true },
      appType: 'spa',
    })
    webMiddleware = vite.middlewares
  }

  const service = await startServer({
    port,
    projectsRoot,
    webRoot: fileURLToPath(new URL('./web/', import.meta.url)),
    webMiddleware,
  })
  console.log(`OMA Projects is running at ${service.url}`)
  console.log(`Projects folder: ${projectsRoot}`)

  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    // Agents get their grace period first; the exit hook kills anything left.
    Promise.allSettled([stopAllProcesses(), service.close()]).finally(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.once('SIGHUP', stop)

  // Started by a parent over an IPC channel (the desktop app does this): tell
  // the parent where the service is, and stop through the same path as a
  // signal when the parent asks or goes away, so a crashed parent never
  // leaves the service running.
  if (process.send) {
    // The parent went away while the service was starting.
    if (!process.connected) {
      stop()
      return
    }
    process.send({ type: 'ready', url: service.url })
    process.on('message', (message: unknown) => {
      if ((message as { type?: unknown } | null)?.type === 'stop') stop()
    })
    process.once('disconnect', stop)
  }
}

main().catch((error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const message = code === 'EADDRINUSE' ? 'That port is already in use. Pick another with --port.' : error instanceof Error ? error.message : String(error)
  console.error(message)
  if (process.send && process.connected) {
    process.send({ type: 'error', code: code ?? null, message }, () => process.exit(1))
    return
  }
  process.exit(1)
})
