#!/usr/bin/env node
// Stands in for `claude` or `codex` in coordinator tests. It records how it was
// called, then prints a recorded CLI transcript or hangs until it is killed.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { stdin += chunk })
process.stdin.on('end', () => {
  if (process.env.FAKE_CLI_RECORD) {
    const args = process.argv.slice(2)
    // The schema file only exists while the call runs, so read it now.
    const schemaAt = args.indexOf('--output-schema')
    const outputSchema = schemaAt === -1 ? null : readFileSync(args[schemaAt + 1], 'utf8')
    appendFileSync(process.env.FAKE_CLI_RECORD, `${JSON.stringify({ pid: process.pid, args, stdin, cwd: process.cwd(), claudecode: process.env.CLAUDECODE ?? null, outputSchema })}\n`)
  }
  if (process.env.FAKE_CLI_ORPHAN === '1') {
    // Leave a child that holds stdout open after this process exits.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] })
    appendFileSync(process.env.FAKE_CLI_RECORD, `${JSON.stringify({ orphan: child.pid })}\n`)
    child.unref()
    return
  }
  if (process.env.FAKE_CLI_HANG === '1') {
    setInterval(() => {}, 1000)
    return
  }
  if (process.env.FAKE_CLI_OUTPUT) process.stdout.write(readFileSync(process.env.FAKE_CLI_OUTPUT, 'utf8'))
  if (process.env.FAKE_CLI_STDERR) process.stderr.write(process.env.FAKE_CLI_STDERR)
  process.exitCode = Number(process.env.FAKE_CLI_EXIT ?? 0)
})
