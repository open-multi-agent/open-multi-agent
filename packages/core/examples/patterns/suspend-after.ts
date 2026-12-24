/**
 * Suspend After: Stop and Ask When an Agent Gets Nowhere
 *
 * This agent never repeats a call and none of its calls fails, so loop detection
 * has nothing to catch. suspendAfter() holds its fourth search and asks a person.
 * The reviewer first approves, which runs that search and allows three more, and
 * then rejects with a reason, which the agent reads and acts on.
 *
 * Run:
 *   npx tsx packages/core/examples/patterns/suspend-after.ts
 *
 * Prerequisites:
 *   None. This example makes no model or network request.
 */

import { z } from 'zod'
import {
  decideApproval,
  defineTool,
  InMemoryStore,
  OpenMultiAgent,
  suspendAfter,
} from '../../src/index.js'
import type {
  ApprovalRequest,
  LLMAdapter,
  LLMResponse,
  TeamRunResult,
} from '../../src/types.js'

const QUERIES = [
  'pump P-17 inspection 2019', 'P-17 annual report', 'pump 17 certificate',
  'maintenance log P-17', 'pressure test 2019', 'inspection contractor 2019',
  'pump room B reports', 'P17 scan', 'equipment binder 2019',
]

const searchArchive = defineTool({
  name: 'search_archive',
  description: 'Search the document archive.',
  inputSchema: z.object({ query: z.string() }),
  execute: async ({ query }) => {
    console.log(`  searched "${query}": no matches`)
    return { data: 'No matches.' }
  },
})

/** Stands in for a model: a new query every turn, until a reviewer rejects one. */
const adapter: LLMAdapter = {
  name: 'suspend-after-example',
  async chat(messages, options): Promise<LLMResponse> {
    const results = messages.flatMap((message) => message.content)
      .filter((block) => block.type === 'tool_result')
    const latest = String(results.at(-1)?.content ?? '')
    const reason = latest.split('denied by durable approval: ')[1]
    return {
      id: `turn-${results.length + 1}`,
      content: reason !== undefined
        ? [{ type: 'text', text: `Report not found. Reviewer's note: ${reason}` }]
        : [{
            type: 'tool_use',
            id: `search-${results.length + 1}`,
            name: 'search_archive',
            input: { query: QUERIES[results.length % QUERIES.length] },
          }],
      model: options.model,
      stop_reason: reason !== undefined ? 'end_turn' : 'tool_use',
      usage: { input_tokens: 1, output_tokens: 1 },
    }
  },
  async *stream() {
    yield { type: 'done' as const, data: {} }
  },
}

const store = new InMemoryStore()

/** Rebuild everything, as a restarted process would. The count starts at zero either way. */
function build() {
  const orchestrator = new OpenMultiAgent({ onToolCall: suspendAfter({ toolCalls: 3 }) })
  const team = orchestrator.createTeam('archive', {
    name: 'archive',
    agents: [{
      name: 'archivist',
      model: 'local-demo',
      adapter,
      customTools: [searchArchive],
      // The default of 10 turns would end the agent without asking anyone.
      maxTurns: 50,
    }],
    sharedMemory: false,
  })
  return { orchestrator, team }
}

function heldRequest(result: TeamRunResult): ApprovalRequest {
  const request = result.pendingApprovals?.[0]
  if (result.status?.code !== 'suspended' || request?.content.kind !== 'tool_call') {
    throw new Error(`Expected a held tool call, got ${result.status?.code ?? 'no status'}.`)
  }
  console.log(`Held: ${request.content.toolName} ${JSON.stringify(request.content.input)}`)
  console.log(`  ${request.reason}`)
  return request
}

async function restore(): Promise<TeamRunResult> {
  const { orchestrator, team } = build()
  return orchestrator.restore(team, { checkpoint: { store } })
}

const { orchestrator, team } = build()
const first = heldRequest(await orchestrator.runTasks(team, [{
  title: 'Find the report',
  description: 'Find the 2019 inspection report for pump P-17.',
  assignee: 'archivist',
}], { checkpoint: { store } }))

console.log('Reviewer: approve')
await decideApproval(store, {
  requestId: first.id,
  requestHash: first.requestHash,
  decision: 'approve',
  reviewer: { id: 'records-manager' },
})
const second = heldRequest(await restore())

const reason = 'The archive starts in 2021. Report the document as missing.'
console.log(`Reviewer: reject, "${reason}"`)
await decideApproval(store, {
  requestId: second.id,
  requestHash: second.requestHash,
  decision: 'reject',
  reason,
  reviewer: { id: 'records-manager' },
})
const result = await restore()

if (!result.success) throw new Error(`Restore failed: ${result.status?.code ?? 'unknown'}`)
console.log(`Agent: ${result.agentResults.get('archivist')?.output ?? 'missing output'}`)
