// Stand-in for `codex app-server`: replays a recorded server transcript.
//
// FAKE_FIXTURE      server lines (JSON-RPC) to replay; responses carry the ids the driver uses
// FAKE_LOG          JSON Lines file receiving every client message, plus { pid, env } records
// FAKE_DELAY_MS     pause between replayed notifications (default 0)
// FAKE_WRITE        comma-separated files to create in cwd before the turn completes (as a shell edit would)
// FAKE_HOLD         when set, stop before `turn/completed` and wait for turn/steer or turn/interrupt
// FAKE_GRANDCHILD   when set, start a long-running child, as Codex leaves `git` behind;
//                   `detached` starts it in a process group of its own, as Codex runs shell commands; any other value leaves it in the agent's
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const log = (record) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(record)}\n`)
const lines = readFileSync(process.env.FAKE_FIXTURE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const delay = Number(process.env.FAKE_DELAY_MS ?? 0)
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

log({ pid: process.pid, env: { CLAUDECODE: process.env.CLAUDECODE ?? null, KEEP_ME: process.env.KEEP_ME ?? null, CLAUDE_CODE_PASSED: process.env.CLAUDE_CODE_PASSED ?? null } })
if (process.env.FAKE_GRANDCHILD) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    stdio: 'ignore',
    windowsHide: true,
    detached: process.env.FAKE_GRANDCHILD === 'detached',
  })
  log({ grandchild: child.pid })
}

let cursor = 0
let threadId
let turnId
let heldResolve

async function flushThrough(id) {
  while (cursor < lines.length) {
    const msg = lines[cursor++]
    if (msg.id === undefined && msg.method === 'turn/completed' && process.env.FAKE_HOLD) {
      cursor--
      await new Promise((resolve) => {
        heldResolve = resolve
      })
      return
    }
    if (msg.id === undefined && delay) await sleep(delay)
    if (msg.id === undefined && msg.method === 'turn/completed' && process.env.FAKE_WRITE) {
      for (const file of process.env.FAKE_WRITE.split(',')) writeFileSync(file, 'written by a shell command\n')
    }
    send(msg)
    if (msg.id === id) return
  }
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line)
  log(msg)
  if (msg.method === 'thread/start') threadId = lines.find((l) => l.id === msg.id)?.result?.thread?.id
  if (msg.method === 'turn/steer') {
    send({ id: msg.id, result: { turnId: msg.params.expectedTurnId } })
    if (heldResolve) {
      heldResolve()
      heldResolve = undefined
      process.env.FAKE_HOLD = ''
      await flushThrough(-1)
    }
    return
  }
  if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, result: {} })
    send({ method: 'turn/completed', params: { threadId, turn: { id: msg.params.turnId, status: 'interrupted', error: null } } })
    heldResolve = undefined
    return
  }
  if (msg.id === undefined) return
  await flushThrough(msg.id)
  if (msg.method === 'turn/start') {
    turnId = lines.find((l) => l.id === msg.id)?.result?.turn?.id
    void turnId
    await flushThrough(-1)
  }
})
process.stdin.on('end', () => process.exit(0))
