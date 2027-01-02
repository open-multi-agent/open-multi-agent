/**
 * A session in another program, which a test can talk to and kill. What a session
 * test sets up besides is in `session-lab.ts`.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach } from 'vitest'
import type { AskPage, Said, State } from '../../src/session/types.js'
import { startModel, until, type Model } from './session-kit.js'

let dir: string
const children = new Set<ChildProcess>()
const models: Model[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oma-session-crash-'))
})

afterEach(async () => {
  for (const child of children) await kill(child)
  await Promise.all(models.splice(0).map((model) => model.close()))
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// The other program
// ---------------------------------------------------------------------------

// In one process, unlike the `tsx` command: a kill has to hit the one with the file.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const fixtureAt = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url))

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, 'exit')
  child.kill('SIGKILL')
  await exit
}

export interface Program {
  /** What it reported without being asked. */
  readonly events: { event: string; output?: string; message?: string }[]
  /** Fails when it dies before it replies. */
  call(method: 'state'): Promise<State>
  call(method: 'stop'): Promise<Said[]>
  call(method: 'say' | 'note' | 'goOn' | 'startOver' | 'close', ...args: unknown[]): Promise<void>
  call(method: 'asks', page?: object): Promise<AskPage>
  call(method: 'approve' | 'alreadyDone', id: string): Promise<boolean>
  /** Settles when it is gone, whoever did it. */
  readonly gone: Promise<unknown>
  kill(): Promise<void>
}

export interface Place {
  readonly file: string
  readonly log: string
  readonly model: Model
}

/**
 * Returns when it has the session open, or is gone already. `started` gets a way
 * to kill it before that.
 */
export async function start(
  { file, log, model }: Place,
  { deadly = false, started, onEvent, fixture = 'session-child.ts', env = {} }: {
    readonly deadly?: boolean
    readonly started?: (kill: () => Promise<void>) => void
    readonly onEvent?: (event: Program['events'][number]) => void
    readonly fixture?: string
    readonly env?: Readonly<Record<string, string>>
  } = {},
): Promise<Program> {
  const child = spawn(
    process.execPath, ['--import', tsx, fixtureAt(fixture), file, model.origin, log, ...(deadly ? ['deadly'] : [])],
    { stdio: 'pipe', env: { ...process.env, ...env } },
  )
  children.add(child)
  started?.(() => kill(child))
  let errors = ''
  child.stderr!.on('data', (chunk) => { errors += String(chunk) })
  const gone = once(child, 'exit').then(() => children.delete(child))
  const waiting = new Map<number, { resolve(value: never): void; reject(error: Error): void }>()
  const events: Program['events'] = []
  let opened!: () => void
  const open = new Promise<void>((resolve) => { opened = resolve })
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const { id, result, error, ...event } = JSON.parse(line)
    if (id === undefined) {
      events.push(event)
      onEvent?.(event)
      if (event.event === 'open') opened()
    } else if (error) waiting.get(id)!.reject(Object.assign(new Error(error.message), { code: error.code }))
    else waiting.get(id)!.resolve(result as never)
  })
  // A write to one that has just been killed.
  child.stdin!.on('error', () => {})
  void gone.then(() => {
    for (const { reject } of waiting.values()) reject(new Error('the program is gone'))
  })
  let calls = 0
  const program: Program = {
    events,
    gone,
    kill: () => kill(child),
    call: (method: string, ...args: unknown[]) => new Promise<never>((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) return reject(new Error('the program is gone'))
      waiting.set(++calls, { resolve, reject })
      child.stdin!.write(`${JSON.stringify({ id: calls, method, args })}\n`)
    }),
  }
  await Promise.race([open, gone.then(() => { if (events.length === 0 && errors) throw new Error(errors) })])
  return program
}

export async function place(script: Parameters<typeof startModel>[0], name = 'main'): Promise<Place> {
  const model = await startModel(script)
  models.push(model)
  return { file: join(dir, `${name}.db`), log: join(dir, `${name}.log`), model }
}

/** What the tool noted down each time it started. */
export interface Started {
  readonly input: { readonly n: number }
  readonly session: string
  readonly round: number
  readonly callId: string
}

export function starts({ log }: Place): Started[] {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

export async function atRest(program: Program): Promise<State> {
  let state!: State
  await until('it comes to rest', async () => (state = await program.call('state')).doing !== 'working', 20_000)
  return state
}
