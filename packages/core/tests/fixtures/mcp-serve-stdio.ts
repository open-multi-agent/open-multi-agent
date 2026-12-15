// Child process for the serveMCP() stdio test: serves one agent and one team
// on stdin/stdout. No tool is called, so no LLM provider is contacted.
import { Agent } from '../../src/agent/agent.js'
import { OpenMultiAgent } from '../../src/orchestrator/orchestrator.js'
import { ToolExecutor } from '../../src/tool/executor.js'
import { ToolRegistry } from '../../src/tool/framework.js'
import { serveMCP } from '../../src/mcp.js'

const registry = new ToolRegistry()
const agent = new Agent({ name: 'helper', model: 'mock-model' }, registry, new ToolExecutor(registry))
const orchestrator = new OpenMultiAgent({ defaultModel: 'mock-model' })
const team = orchestrator.createTeam('crew', { name: 'crew', agents: [{ name: 'member' }] })

const handle = await serveMCP([agent, team], { orchestrator, name: 'stdio-fixture' })
process.stderr.write(`serving ${handle.tools.join(',')}\n`)
