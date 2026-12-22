// Stand-in for `claude -p --input-format stream-json --output-format stream-json`.
//
// FAKE_FIXTURE    stream-json lines answering the first user message
// FAKE_LOG        JSON Lines file receiving { argv, env } and every user message
// FAKE_DELAY_MS   pause between replayed lines (default 0)
// FAKE_EXIT_CODE  exit code after stdin closes (default 0, or 1 when the fixture's result is an error)
// FAKE_GRANDCHILD when set, start a long-running child in a process group of its own
//
// Every later user message is answered with one short assistant message and
// a `result`, as the CLI answers each queued message in turn. The process
// exits once stdin closes and every message has been answered.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const log = (record) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(record)}\n`)
const lines = readFileSync(process.env.FAKE_FIXTURE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const delay = Number(process.env.FAKE_DELAY_MS ?? 0)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const failed = lines.some((l) => l.type === 'result' && l.is_error)

log({ pid: process.pid, argv: process.argv.slice(2), env: { CLAUDECODE: process.env.CLAUDECODE ?? null, CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT ?? null } })
if (process.env.FAKE_GRANDCHILD) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true, detached: true })
  log({ grandchild: child.pid })
}

const queue = []
let busy = false
let ended = false
let answered = 0

async function answer() {
  if (busy) return
  busy = true
  while (queue.length > 0) {
    queue.shift()
    if (answered === 0) {
      for (const line of lines) {
        if (delay) await sleep(delay)
        send(line)
      }
    } else {
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Noted message ${answered + 1}.` }] }, parent_tool_use_id: null, session_id: 'fake' })
      send({ type: 'result', subtype: 'success', is_error: false, result: `Noted message ${answered + 1}.`, session_id: 'fake', usage: { input_tokens: 10, output_tokens: 5 } })
    }
    answered++
  }
  busy = false
  if (ended) finish()
}

function finish() {
  process.exit(Number(process.env.FAKE_EXIT_CODE ?? (failed ? 1 : 0)))
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  log({ message: msg })
  queue.push(msg)
  void answer()
})
process.stdin.on('end', () => {
  ended = true
  if (!busy && queue.length === 0) finish()
})
