// Child process for the serveMCP() stdio tests: serves two agents and one team
// on stdin/stdout. The agents use in-process adapters, so no LLM provider is
// contacted. `hang` waits until its run is aborted and reports both on stderr.
import { Agent } from '../../src/agent/agent.js'
import { OpenMultiAgent } from '../../src/orchestrator/orchestrator.js'
import { ToolExecutor } from '../../src/tool/executor.js'
import { ToolRegistry } from '../../src/tool/framework.js'
import { serveMCP } from '../../src/mcp.js'
import type { LLMAdapter, LLMChatOptions, LLMResponse } from '../../src/types.js'

function makeAgent(name: string, chat: (options: LLMChatOptions) => Promise<LLMResponse>): Agent {
  const adapter: LLMAdapter = {
    name: 'fixture',
    chat: (_messages, options) => chat(options),
    async *stream() {},
  }
  const registry = new ToolRegistry()
  return new Agent({ name, model: 'mock-model', adapter }, registry, new ToolExecutor(registry))
}

const helper = makeAgent('helper', async () => ({
  id: 'resp',
  content: [{ type: 'text', text: 'helped' }],
  model: 'mock-model',
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
}))
const hang = makeAgent('hang', (options) => new Promise((_resolve, reject) => {
  // Keeps the process alive, like an open connection to a provider would.
  const timer = setInterval(() => {}, 1_000)
  options.abortSignal?.addEventListener('abort', () => {
    clearInterval(timer)
    process.stderr.write('run aborted\n')
    reject(new Error('aborted'))
  })
  process.stderr.write('run started\n')
}))
const orchestrator = new OpenMultiAgent({ defaultModel: 'mock-model' })
const team = orchestrator.createTeam('crew', { name: 'crew', agents: [{ name: 'member' }] })

const handle = await serveMCP([helper, hang, team], { orchestrator, name: 'stdio-fixture' })
process.stderr.write(`serving ${handle.tools.join(',')}\n`)
