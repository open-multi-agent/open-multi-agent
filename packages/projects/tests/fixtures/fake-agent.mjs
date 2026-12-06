#!/usr/bin/env node
// Stands in for claude, codex, and dsh in tests. Behaviour comes from the
// arguments (which CLI is being imitated) and from FAKE_* variables:
//   FAKE_LOGGED_IN=1  signed in; otherwise every command reports signed out
//   FAKE_REPLY        what the agent answers (default "ok")
//   FAKE_HANG=1       never answer
//   FAKE_LOG          file to append received prompts and permission answers to
//   FAKE_ORPHAN=1     leave a child behind that keeps stdout open after exiting
//   FAKE_RECONNECT=1  Codex reports a transient error before answering
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
const env = process.env
const loggedIn = env.FAKE_LOGGED_IN === '1'
const reply = env.FAKE_REPLY ?? 'ok'
const log = (line) => {
  if (env.FAKE_LOG) appendFileSync(env.FAKE_LOG, `${line}\n`)
}

async function readStdin() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

if (env.FAKE_HANG === '1') {
  setInterval(() => {}, 1000)
} else if (args[0] === '--version') {
  console.log('fake-agent 1.2.3-rc.4 (Fake)')
  if (env.FAKE_ORPHAN === '1') {
    // Inherits stdout, so the pipe stays open after this process exits.
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'inherit'] }).unref()
  }
} else if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' }, null, 2))
  process.exitCode = loggedIn ? 0 : 1
} else if (args[0] === 'login' && args[1] === 'status') {
  if (loggedIn) console.log('Logged in using ChatGPT')
  else console.error('Not logged in')
  process.exitCode = loggedIn ? 0 : 1
} else if (args[0] === '-p') {
  const prompt = await readStdin()
  log(`claude ${JSON.stringify(prompt)} ${JSON.stringify(args)}`)
  const frame = loggedIn
    ? { type: 'result', subtype: 'success', is_error: false, result: reply }
    : { type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }
  console.log(JSON.stringify(frame))
  process.exitCode = loggedIn ? 0 : 1
} else if (args[0] === 'exec') {
  const prompt = await readStdin()
  log(`codex ${JSON.stringify(prompt)} ${JSON.stringify(args)}`)
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }))
  console.log(JSON.stringify({ type: 'turn.started' }))
  if (loggedIn) {
    if (env.FAKE_RECONNECT === '1') console.log(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }))
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: reply } }))
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }))
  } else {
    console.log(JSON.stringify({ type: 'error', message: 'unexpected status 401 Unauthorized' }))
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }))
    process.exitCode = 1
  }
} else if (args[0] === '--profile' && args[1] === 'acp') {
  // Just enough of ACP for one prompt.
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  let buffer = ''
  let promptId
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
      else if (message.method === 'session/new') send({ id: message.id, result: { sessionId: 's1' } })
      else if (message.method === 'session/prompt') {
        log(`dsh ${JSON.stringify(message.params.prompt[0].text)}`)
        if (!loggedIn) {
          send({ id: message.id, error: { code: -32603, message: 'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"' } })
          continue
        }
        promptId = message.id
        // Ask for a permission first; the client must decline it.
        send({ id: 900, method: 'session/request_permission', params: { sessionId: 's1', options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }] } })
      } else if (message.id === 900) {
        log(`permission ${JSON.stringify(message.result)}`)
        for (const part of [reply.slice(0, 1), reply.slice(1)]) {
          send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } } } })
        }
        send({ id: promptId, result: { stopReason: 'end_turn' } })
      }
    }
  })
} else {
  console.error(`fake-agent: unknown arguments ${JSON.stringify(args)}`)
  process.exitCode = 2
}
