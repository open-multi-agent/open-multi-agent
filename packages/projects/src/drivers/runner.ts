/**
 * The command behind {@link worklineBackend}: runs one workline inside OMA's
 * `process` backend.
 *
 *   node runner.js --agent codex --events <file> [--inbox <file>] [--executable <path>]
 *                  [--effort <level>] [--model <name>] [--ignore <rel path>]... [--no-track-files]
 *                  [--keep-env <name>]... [--stall-after-ms <ms>]
 *
 * The task prompt arrives on stdin and the working directory is the agent's.
 * Every event is appended to the events file as it happens; the agent's final
 * answer goes to stdout and the exit code is 0 only when the agent finished.
 *
 * The agent runs in this process's group. OMA starts the runner as a group
 * leader and stops a run by killing that group, which then reaches the agent
 * and whatever it started; after a normal finish the runner kills what the
 * agent left in the group itself. If the process that started the runner goes
 * away without stopping it (the host crashed or was killed), the runner stops
 * the agent itself.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { killGroupMembers, listProcessGroup } from '../proc.js'
import type { LocalWorklineAgentId } from './events.js'
import { startWorkline } from './index.js'

const INBOX_POLL_MS = 250

const { values } = parseArgs({
  options: {
    agent: { type: 'string' },
    events: { type: 'string' },
    inbox: { type: 'string' },
    executable: { type: 'string' },
    effort: { type: 'string' },
    model: { type: 'string' },
    ignore: { type: 'string', multiple: true },
    'keep-env': { type: 'string', multiple: true },
    'no-track-files': { type: 'boolean' },
    'stall-after-ms': { type: 'string' },
  },
  strict: true,
})

if (!values.agent || !values.events) {
  process.stderr.write('workline runner: --agent and --events are required\n')
  process.exit(2)
}
const stallAfterMs = values['stall-after-ms'] === undefined ? undefined : Number(values['stall-after-ms'])
if (stallAfterMs !== undefined && !(Number.isInteger(stallAfterMs) && stallAfterMs >= 0)) {
  process.stderr.write('workline runner: --stall-after-ms must be a whole number of milliseconds\n')
  process.exit(2)
}

const eventsFile = values.events
mkdirSync(path.dirname(eventsFile), { recursive: true })
const prompt = readFileSync(0, 'utf8')
const leader = process.platform !== 'win32' && listProcessGroup(process.pid).includes(process.pid)

// Variables the caller set on purpose for the agent; host-session cleaning keeps them.
const keepEnv: Record<string, string> = {}
for (const key of values['keep-env'] ?? []) {
  const value = process.env[key]
  if (value !== undefined) keepEnv[key] = value
}

let finished = false
const run = startWorkline({
  agent: values.agent as LocalWorklineAgentId,
  prompt,
  cwd: process.cwd(),
  ...(values.executable ? { executable: values.executable } : {}),
  ...(values.effort ? { effort: values.effort } : {}),
  ...(values.model ? { model: values.model } : {}),
  trackFiles: values['no-track-files'] ? false : { ignore: values.ignore ?? [] },
  ...(Object.keys(keepEnv).length > 0 ? { env: keepEnv } : {}),
  processGroup: leader ? 'inherit' : 'own',
  ...(stallAfterMs !== undefined ? { stallAfterMs } : {}),
  onEvent: (event) => appendFileSync(eventsFile, `${JSON.stringify(event)}\n`),
})

let inboxTimer: NodeJS.Timeout | undefined
if (values.inbox) {
  const inbox = values.inbox
  let offset = 0
  try {
    // Only messages written after the run started belong to it.
    offset = statSync(inbox).size
  } catch {
    // not created yet
  }
  let reading = false
  let partial = ''
  inboxTimer = setInterval(async () => {
    if (reading || finished) return
    reading = true
    try {
      const size = statSync(inbox).size
      if (size > offset) {
        const handle = await open(inbox, 'r')
        const buffer = Buffer.alloc(size - offset)
        await handle.read(buffer, 0, buffer.length, offset)
        await handle.close()
        offset = size
        const lines = (partial + buffer.toString('utf8')).split('\n')
        partial = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          let text: unknown
          try {
            text = (JSON.parse(line) as { text?: unknown }).text
          } catch {
            continue
          }
          if (typeof text !== 'string' || !text.trim() || finished) continue
          // Delivery shows up as a `user_message` event; a failure only goes to stderr,
          // so the events file stays numbered and ends with `done`.
          run.interject(text).catch((err: Error) => {
            process.stderr.write(`Message not delivered: ${err.message}\n`)
          })
        }
      }
    } catch {
      // inbox missing or unreadable for now
    } finally {
      reading = false
    }
  }, INBOX_POLL_MS)
}

let stopping = false
const stopRun = () => {
  if (stopping) return
  stopping = true
  void run.stop()
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, stopRun)

// The host normally stops the runner; if the host itself dies, nothing would.
const PARENT_POLL_MS = 1000
const parentPid = process.ppid
const parentWatch = setInterval(() => {
  // POSIX re-parents an orphan, so a changed ppid means the host is gone even
  // if its PID was reused. EPERM means the process exists under another user.
  if (process.ppid !== parentPid) return stopRun()
  try {
    process.kill(parentPid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') stopRun()
  }
}, PARENT_POLL_MS)
parentWatch.unref()

const result = await run.done
finished = true
clearInterval(parentWatch)
if (inboxTimer) clearInterval(inboxTimer)
if (leader) killGroupMembers(process.pid)
if (result.ok) {
  process.stdout.write(result.output)
  process.exitCode = 0
} else {
  process.stderr.write(`${result.reason === 'stopped' ? 'Stopped' : 'Failed'}: ${result.error ?? 'the agent did not finish'}\n`)
  process.exitCode = result.reason === 'stopped' ? 130 : 1
}
