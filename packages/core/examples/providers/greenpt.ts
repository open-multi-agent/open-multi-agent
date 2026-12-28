/**
 * Build and review a small REST API using GreenPT's EU endpoint.
 *
 * Run:
 *   npx tsx packages/core/examples/providers/greenpt.ts
 *   npx tsx packages/core/examples/providers/greenpt.ts --glm-review
 *
 * Prerequisites:
 *   Set GREENPT_API_KEY. DeepSeek accepts a plan key or API credits.
 *   Reviewing with GLM-5.4 requires API credits.
 */

import { OpenMultiAgent } from '../../src/index.js'

const apiKey = process.env.GREENPT_API_KEY?.trim()
if (!apiKey) throw new Error('Set GREENPT_API_KEY before running this example.')

const orchestrator = new OpenMultiAgent({
  defaultProvider: 'openai',
  defaultBaseURL: 'https://api.greenpt.ai/v1',
  defaultApiKey: apiKey,
  defaultModel: 'deepseek-v4.1-flash-1214',
})

// Override only the reviewer's model. It inherits the same endpoint and key.
const team = orchestrator.createTeam('api-team', {
  name: 'api-team',
  agents: [
    { name: 'architect' },
    { name: 'developer' },
    {
      name: 'reviewer',
      model: process.argv.includes('--glm-review') ? 'glm-5.4' : undefined,
      thinking: { enabled: true, effort: 'low' },
    },
  ],
})

// Pass each output directly to the next task without running generated code.
const result = await orchestrator.runTasks(team, [
  {
    title: 'Design',
    assignee: 'architect',
    description: 'Specify a small REST API for GET /health, GET /users and POST /users. Include input validation.',
  },
  {
    title: 'Implement',
    assignee: 'developer',
    dependsOn: ['Design'],
    description: 'Implement the API in a single Express.js file using in-memory storage. Return the code.',
  },
  {
    title: 'Review',
    assignee: 'reviewer',
    dependsOn: ['Design', 'Implement'],
    description: 'Compare the implementation to the API contract. Identify missing checks and suggest a test.',
  },
])

if (!result.success) throw new Error('The API team did not complete all tasks.')
console.log(result.agentResults.get('developer')?.output)
console.log(result.agentResults.get('reviewer')?.output)
