// A DSH plugin for tests: registers the model route `oma-script`, whose
// replies follow a script named in the prompt ("SCRIPT:<name>"), so a real
// DSH runtime runs a workline with no network and no API key. It imports
// DSH's own LLM package, so the test places it next to a node_modules link to
// the runtime folder.
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'oma-test-script-model'
export const inject = ['llm']

const textOf = (message) => (Array.isArray(message.content) ? message.content : [])
  .map((block) => (block.type === 'text' ? block.text : '')).join('')

let calls = 0
function* toolCall(name, args) {
  const id = `call_${++calls}`
  const json = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } }
  yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}
function* text(value) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: value }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: value } }
  yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 5 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
function hang(signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    signal?.addEventListener('abort', () => resolve(), { once: true })
  })
}

class ScriptAdapter extends LlmAdapter {
  async *stream(options) {
    const messages = options.messages
    let start = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user' && /SCRIPT:/.test(textOf(messages[i]))) {
        start = i
        break
      }
    }
    const script = start >= 0 ? /SCRIPT:(\w+)/.exec(textOf(messages[start]))[1] : 'none'
    const step = messages.slice(start + 1).filter((m) => m.role === 'assistant').length
    const last = messages[messages.length - 1]
    switch (script) {
      case 'write':
        if (step === 0) return yield* toolCall('todo_write', { todos: [{ content: 'Write hello', status: 'in_progress' }, { content: 'Report', status: 'pending' }] })
        if (step === 1) return yield* toolCall('write', { file_path: 'hello.txt', content: 'hello from script\n' })
        if (step === 2) return yield* toolCall('bash', { command: 'echo shell-made > shell.txt', description: 'Write shell.txt' })
        if (step === 3) return yield* toolCall('todo_write', { todos: [{ content: 'Write hello', status: 'completed' }, { content: 'Report', status: 'in_progress' }] })
        return yield* text('wrote hello.txt')
      case 'ask':
        if (step === 0) return yield* toolCall('ask_user_question', { questions: [{ id: 'q1', question: 'Pick a color?', options: [{ label: 'red' }, { label: 'blue' }] }] })
        return yield* text(`answer: ${JSON.stringify(last.content)}`)
      case 'sub':
        if (step === 0) return yield* toolCall('subagent', { description: 'child work', name: 'child-a', prompt: 'SCRIPT:hang child' })
        return yield* text('parent done')
      case 'sleep':
        // A shell command that outlives the test unless stopping ends it.
        if (step === 0) return yield* toolCall('bash', { command: 'sleep 3017', description: 'Wait' })
        return yield* text('slept')
      case 'subsleep':
        if (step === 0) return yield* toolCall('subagent', { description: 'child sleep', name: 'child-s', prompt: 'SCRIPT:sleep child' })
        return yield* text('parent done')
      case 'bgwait':
        // A background job; DSH wakes the model again when it ends.
        if (step === 0) return yield* toolCall('bash', { command: 'sleep 1; echo bg > bg.txt', description: 'Write bg.txt later', run_in_background: true })
        if (step === 1) return yield* text('started')
        return yield* text('job finished')
      case 'bgsleep':
        // A background job that outlives the test unless stopping ends it.
        if (step === 0) return yield* toolCall('bash', { command: 'sleep 3019', description: 'Wait in the background', run_in_background: true })
        return yield* text('waiting')
      case 'subbgsleep':
        // A subagent that starts a long background job and ends; the parent then ends too.
        if (step === 0) return yield* toolCall('subagent', { description: 'child background sleep', name: 'child-z', prompt: 'SCRIPT:bgsleep child' })
        return yield* text('parent done')
      case 'subbghang':
        // The same subagent, but the parent keeps running until it is stopped.
        if (step === 0) return yield* toolCall('subagent', { description: 'child background sleep', name: 'child-h', prompt: 'SCRIPT:bgsleep child' })
        await hang(options.signal)
        return yield* text('stopped')
      case 'tools':
        return yield* text(`tools: ${(options.tools ?? []).map((t) => t.name).sort().join(',')}`)
      case 'hang':
        await hang(options.signal)
        return yield* text('stopped')
      case 'fail':
        throw new Error('scripted model failure')
      default:
        return yield* text(`done: ${textOf(last).slice(0, 80)}`)
    }
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['oma-script'], new ScriptAdapter())
}
