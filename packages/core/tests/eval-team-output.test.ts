import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { targetFromTeam } from '../src/eval/index.js'
import type { EvalTargetContext, Scorer, ScorerContext } from '../src/eval/index.js'
import { teamFinalOutput } from '../src/eval/team-output.js'
import { Checkpoint } from '../src/memory/checkpoint.js'
import { InMemoryStore } from '../src/memory/store.js'
import { OpenMultiAgent } from '../src/orchestrator/orchestrator.js'
import { TaskQueue } from '../src/task/queue.js'
import { createTask } from '../src/task/task.js'
import { Team } from '../src/team/team.js'
import type {
  AgentConfig,
  AgentRunResult,
  LLMAdapter,
  LLMChatOptions,
  LLMResponse,
  RunTeamOptions,
  TeamRunResult,
} from '../src/types.js'

const PLAN = '```json\n'
  + '[{"title":"Task A","description":"Do A","assignee":"worker-a"},'
  + '{"title":"Task B","description":"Do B","assignee":"worker-b","dependsOn":["Task A"]}]'
  + '\n```'
const SINGLE_PLAN = '```json\n[{"title":"Task A","description":"Do A","assignee":"worker-a"}]\n```'
const GOAL = 'First do A, then do B'

let plan = PLAN

function response(text: string): LLMResponse {
  return {
    id: `response-${text.length}`,
    content: [{ type: 'text', text }],
    model: 'mock-model',
    stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 5 },
  }
}

// The coordinator has no explicit adapter, so it resolves through createAdapter.
vi.mock('../src/llm/adapter.js', () => ({
  createAdapter: async () => ({
    name: 'coordinator-mock',
    async chat(_messages: unknown, options: LLMChatOptions): Promise<LLMResponse> {
      return response(options.systemPrompt?.includes('## Output Format') ? plan : 'synthesized answer')
    },
    async *stream() { /* unused */ },
  }),
}))

function worker(name: string, output: string): AgentConfig {
  const adapter: LLMAdapter = {
    name: `${name}-adapter`,
    async chat() { return response(output) },
    async *stream() { /* unused */ },
  }
  return { name, model: 'mock-model', provider: 'openai', adapter }
}

function team(workers: readonly AgentConfig[]): Team {
  return new Team({ name: 'eval-team', agents: [...workers], sharedMemory: false })
}

const twoWorkers = (): Team => team([worker('worker-a', 'A result'), worker('worker-b', 'B result')])

function context(): EvalTargetContext {
  return { caseId: 'case', repeat: 1, signal: new AbortController().signal, metadata: {} }
}

/** Runs once with online evaluation and returns the output the scorer saw. */
async function onlineScoredOutput(
  run: (oma: OpenMultiAgent) => Promise<TeamRunResult>,
  maxTokenBudget?: number,
): Promise<{ readonly output: unknown; readonly result: TeamRunResult }> {
  const seen: unknown[] = []
  const scorer: Scorer = {
    name: 'capture',
    score(ctx: ScorerContext) {
      seen.push(ctx.output)
      return { score: 1 }
    },
  }
  const oma = new OpenMultiAgent({
    defaultModel: 'mock-model',
    defaultProvider: 'openai',
    ...(maxTokenBudget !== undefined ? { maxTokenBudget } : {}),
    evaluation: { scorers: [scorer], sample: 1, diagnostics: 'silent' },
  })
  const result = await run(oma)
  await oma.evaluation.forceFlush()
  expect(seen).toHaveLength(1)
  return { output: seen[0], result }
}

const runGoal = (evalTeam: Team, options?: RunTeamOptions) =>
  (oma: OpenMultiAgent) => oma.runTeam(evalTeam, GOAL, options)

describe('team final answer used by evaluation', () => {
  beforeEach(() => { plan = PLAN })
  afterEach(() => { vi.restoreAllMocks() })

  describe('online evaluation', () => {
    it('scores the synthesized answer of a fresh run, not the plan kept beside it', async () => {
      const { output, result } = await onlineScoredOutput(runGoal(twoWorkers()))

      expect(result.agentResults.get('coordinator:decompose')?.output).toBe(PLAN)
      expect(output).toBe('synthesized answer')
    })

    it('scores the synthesized answer of a restored run, which has no plan key', async () => {
      const store = new InMemoryStore()
      const queue = new TaskQueue()
      queue.add(createTask({ title: 'Task A', description: 'Do A', assignee: 'worker-a' }))
      queue.add(createTask({ title: 'Task B', description: 'Do B', assignee: 'worker-b' }))
      const [first] = queue.list()
      queue.complete(first!.id, 'A result')
      await new Checkpoint(store, {}).save({
        version: 1,
        mode: 'runTeam',
        createdAt: new Date().toISOString(),
        goal: GOAL,
        queue: queue.snapshot(),
        completedTaskResults: [{ taskId: first!.id, assignee: 'worker-a', result: 'A result' }],
      })

      const { output, result } = await onlineScoredOutput((oma) => oma.restore(twoWorkers(), {
        checkpoint: { store },
        coordinator: { model: 'mock-model' },
      }))

      expect(result.success).toBe(true)
      expect(result.agentResults.has('coordinator:decompose')).toBe(false)
      expect(result.agentResults.get('coordinator')?.output).toBe('synthesized answer')
      expect(output).toBe('synthesized answer')
    })

    it('scores the plan of a plan-only run, the only output it has', async () => {
      const { output, result } = await onlineScoredOutput(runGoal(twoWorkers(), { planOnly: true }))

      expect(result.planOnly).toBe(true)
      expect(result.success).toBe(true)
      expect(output).toBe(PLAN)
    })

    it('scores worker output, not the plan, when a budget stop skipped synthesis', async () => {
      // Decomposition (10) + two tasks (20) exceed 25, so synthesis never runs.
      const { output, result } = await onlineScoredOutput(runGoal(twoWorkers()), 25)

      expect(result.status?.code).toBe('budget_exhausted')
      expect(result.agentResults.has('coordinator:decompose')).toBe(false)
      expect(result.agentResults.get('coordinator')?.output).toBe(PLAN)
      expect(output).toBe('## worker-a\n\nA result\n\n## worker-b\n\nB result')
    })

    it('scores the single worker output verbatim when a budget stop skipped synthesis', async () => {
      plan = SINGLE_PLAN
      const { output } = await onlineScoredOutput(runGoal(team([worker('worker-a', 'A result')])), 15)

      expect(output).toBe('A result')
    })
  })

  describe('targetFromTeam', () => {
    it('returns the synthesized answer when coordinator synthesis ran', async () => {
      const output = await targetFromTeam(twoWorkers())(GOAL, context())

      expect(output.output).toBe('synthesized answer')
    })

    it('returns worker output, not the plan, when a budget stop skipped synthesis', async () => {
      // targetFromTeam has no budget option; cap the real run so synthesis is skipped.
      const runTeam = OpenMultiAgent.prototype.runTeam
      vi.spyOn(OpenMultiAgent.prototype, 'runTeam').mockImplementation(function (
        this: OpenMultiAgent,
        ...args: Parameters<OpenMultiAgent['runTeam']>
      ) {
        return runTeam.call(this, args[0], args[1], { ...args[2], maxTokenBudget: 25 })
      })

      const output = await targetFromTeam(twoWorkers())(GOAL, context())
      const result = output.result as TeamRunResult

      expect(result.agentResults.get('coordinator')?.output).toBe(PLAN)
      expect(output.output).toBe('## worker-a\n\nA result\n\n## worker-b\n\nB result')
    })
  })

  describe('teamFinalOutput', () => {
    function agentResult(output: string): AgentRunResult {
      return { success: true, output, messages: [], tokenUsage: { input_tokens: 0, output_tokens: 0 }, toolCalls: [] }
    }
    function teamResult(entries: Record<string, string>, outcome: Partial<TeamRunResult> = {}): TeamRunResult {
      return {
        success: true,
        ...outcome,
        agentResults: new Map(Object.entries(entries).map(([key, output]) => [key, agentResult(output)])),
        totalTokenUsage: { input_tokens: 0, output_tokens: 0 },
      } as TeamRunResult
    }

    it('returns the coordinator output when no worker ran, as for a plan-only run', () => {
      expect(teamFinalOutput(teamResult({ coordinator: PLAN }))).toBe(PLAN)
      expect(teamFinalOutput(teamResult({}))).toBe('')
    })

    it('leaves out workers with empty output when joining several', () => {
      expect(teamFinalOutput(teamResult({
        coordinator: PLAN,
        'worker-a': '',
        'worker-b': 'B result',
      }, { success: false, status: { code: 'budget_exhausted' } }))).toBe('## worker-b\n\nB result')
    })
  })
})
