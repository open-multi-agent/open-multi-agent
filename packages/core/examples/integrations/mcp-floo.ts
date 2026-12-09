/**
 * MCP Floo Tools
 *
 * Connect Floo's remote MCP server and register all exposed MCP tools as
 * standard open-multi-agent tools.
 *
 * Floo (https://getfloo.com) builds and runs production web apps with your
 * agent: hosting, Postgres, auth, scheduled jobs, and storage, managed
 * through MCP. Its MCP server is remote only (Streamable HTTP at
 * https://api.getfloo.com/mcp), while connectMCPTools() speaks stdio, so
 * this example bridges the two with mcp-remote, the standard stdio-to-HTTP
 * MCP proxy. The Floo API key is passed to the server as a Bearer header;
 * mcp-remote expands the ${FLOO_KEY} placeholder from the child
 * environment, so the key itself never appears in the argument list.
 *
 * Run:
 *   npx tsx packages/core/examples/integrations/mcp-floo.ts
 *
 * Prerequisites:
 *   - GEMINI_API_KEY
 *   - FLOO_KEY (a Floo API key; see https://getfloo.com/docs/guides/mcp)
 *   - @modelcontextprotocol/sdk installed
 *   - npm can execute mcp-remote from the public registry
 */

import { Agent, ToolExecutor, ToolRegistry, registerBuiltInTools } from '../../src/index.js'
import { connectMCPTools } from '../../src/mcp.js'

if (!process.env.FLOO_KEY?.trim()) {
  console.error('Missing FLOO_KEY: set a Floo API key in the environment.')
  process.exit(1)
}

const { tools, disconnect } = await connectMCPTools({
  command: 'npm',
  args: [
    'exec',
    '--yes',
    '--package',
    'mcp-remote',
    '--',
    'mcp-remote',
    'https://api.getfloo.com/mcp',
    '--header',
    'Authorization: Bearer ${FLOO_KEY}',
  ],
  env: {
    FLOO_KEY: process.env.FLOO_KEY,
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
  },
  namePrefix: 'floo',
})

const registry = new ToolRegistry()
registerBuiltInTools(registry)
for (const tool of tools) registry.register(tool)
const executor = new ToolExecutor(registry)

const agent = new Agent(
  {
    name: 'floo-agent',
    model: 'gemini-2.5-flash',
    provider: 'gemini',
    tools: tools.map((tool) => tool.name),
    systemPrompt: 'Use Floo MCP tools to answer questions about the apps running on Floo.',
  },
  registry,
  executor,
)

try {
  const result = await agent.run(
    'List the apps in my Floo account and give a one-line summary of each.',
  )

  console.log(result.output)
} finally {
  await disconnect()
}
