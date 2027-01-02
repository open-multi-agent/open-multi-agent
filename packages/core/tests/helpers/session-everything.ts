/**
 * Who does what in the sessions of `fixtures/session-v1.db`. The program that has made
 * that file and the test that opens it share this, because a session goes on with
 * whatever agent and tools it is given. Nothing here may import Vitest.
 */

import { z } from 'zod'
import type { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import type { Session, SessionAgent, Step, Team, TeamSession, Tool, ToolContext } from '../../src/session/types.js'
import type { ToolResultContent } from '../../src/types.js'
import { agentFor, answer, resultsIn, tool, use, type Answer, type Model, type WireMessage } from './session-kit.js'

export interface World {
  readonly model: Pick<Model, 'origin'>
  /** Tools that are told to get stuck do, and never return. */
  readonly stuck: boolean
  /** The program is asked about an answer of `reviewed`, and says nothing while tools get stuck. */
  reviews?(): void
  /** A tool has begun. */
  did?(tool: string, input: Readonly<Record<string, unknown>>, context: ToolContext): void
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

/**
 * A model that does what it is told: `say <text>`, `think <text>`, which it says after
 * it has thought, `begin <text>`, which it says and then does not end,
 * `call <tool> <input>; <tool> <input>`, with ` > ` before what comes after that, `fail`,
 * or `silence`, at the beginning of a line. After its tools it says `done`, and `noted`
 * to anything else. But after ` >> ` there is what it says then, which it only comes to
 * once it is `awake`. By then it also has an answer to `fail` and `silence`, accepts poor
 * results of others, and has made up its mind about doubtful ones. When it had to wait
 * with steps for others, it does what it was told once it hears that there is room.
 */
export const obeys = (awake: boolean) => (messages: readonly WireMessage[]): Answer => {
  const text = (message: WireMessage): string => message.content.map((block) => block.type === 'text' ? block.text : '').join('\n')
  const told = messages.map((message) => message.role === 'user' ? /^(say|think|begin|call|fail|silence)\b ?(.*)$/m.exec(text(message)) : null)
  const last = told.reduce((latest, found, i) => found ? i : latest, -1)
  const all = messages.map(text).join('\n')
  if (all.includes('Summarize the following')) return answer('IN SHORT')
  if (all.includes('## Your verdict')) {
    if (!awake && all.includes('a doubtful result')) return 'silence'
    const accept = awake || !all.includes('a poor result')
    return answer(JSON.stringify({ accept, critique: accept ? '' : 'Too short.' }))
  }
  const [, how = '', said = ''] = told[last] ?? []
  const [what = '', then] = said.split(' >> ')
  const since = messages.slice(last + 1)
  const turns = text(messages.at(-1)!).includes('you can start others now') ? 0 : since.filter(({ role }) => role === 'assistant').length
  const calls = how === 'call' ? what.split(' > ')[turns] : undefined
  if (calls) return use(...calls.split('; ').map((call) => [call.split(' ', 1)[0]!, JSON.parse(call.slice(call.indexOf(' ')))] as const))
  if (turns > 0 && then !== undefined) return awake ? answer(then) : 'silence'
  if (turns > 0) return answer(resultsIn(since) > 0 ? 'done' : 'noted')
  switch (how) {
    case 'say': return answer(what)
    case 'think': return { ...answer(what), reasoning: ['hm'] }
    case 'begin': return awake ? answer(what) : { begins: what }
    case 'fail': return awake ? answer('mended') : { status: 401 }
    case 'silence': return awake ? answer('awake') : 'silence'
    default: return answer('noted')
  }
}

// ---------------------------------------------------------------------------
// The agents
// ---------------------------------------------------------------------------

/** One red dot. */
export const DOT = { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==' } as const
const PHOTO: ToolResultContent = [{ type: 'text', text: 'here it is' }, { type: 'image', source: DOT }]

function toolsOf(world: World): readonly Tool[] {
  const does = async (name: string, input: Readonly<Record<string, unknown>>, context: ToolContext): Promise<void> => {
    world.did?.(name, input, context)
    if (input['stuck'] && world.stuck) {
      await new Promise((_, fail) => context.abortSignal!.addEventListener('abort', () => fail(context.abortSignal!.reason)))
    }
  }
  return [
    tool('read', async (input, context) => {
      await does('read', input, context)
      return { data: { rows: 2 }, modelOutput: 'two rows' }
    }, { consequential: false }),
    tool('photo', () => ({ data: null, modelOutput: PHOTO }), { consequential: false }),
    tool('work', async (input, context) => {
      await does('work', input, context)
      return 'worked'
    }),
    tool('send', () => { throw new Error('Nobody has seen this.') }, {
      carryOut: async (letter, context) => {
        await does('send', letter, context)
        if (letter['to'] === 'nowhere') throw new Error('There is no such address.')
        return { data: `sent to ${String(letter['to'])}` }
      },
    }),
    tool('start', async (input, context) => {
      await does('start', input, context)
      await context.start(String(input['name']), String(input['words']))
      return 'started'
    }, { repeatable: true }),
    tool('help', async (input, context) => {
      await does('help', input, context)
      const { ok, output, error } = await (await context.start(String(input['name']))).do(String(input['words']))
      return ok ? output : { data: error!.message, isError: true }
    }, { repeatable: true }),
  ]
}

function agentOf(world: World, more: Partial<SessionAgent> = {}): SessionAgent {
  return agentFor(world.model, {
    customTools: toolsOf(world),
    onToolCall: ({ toolName, input }) => toolName === 'send'
      ? { action: 'suspend', plan: { ...input, signed: 'The office' }, reason: 'It leaves the house.' } : { action: 'allow' },
    ...more,
  })
}

const totals = z.object({ total: z.number() })

/** A program that always says the same. */
const outside: Team['agents'][number] = {
  name: 'outside', backend: { kind: 'process', command: process.execPath, args: ['-e', 'process.stdout.write("a doubtful result")'] },
}

const teamOf = (agent: SessionAgent): Team => ({
  agents: [{ ...agent, name: 'doer' }, { ...agent, name: 'judge' }, { ...agent, name: 'counter', outputSchema: totals }, outside], maxAtOnce: 4,
})

/** Opens one of the sessions the way it was opened before. Those in the background are like any other. */
export function openOne(oma: OpenMultiAgent, name: string, world: World, { maxTokenBudget = 600 }: { readonly maxTokenBudget?: number } = {}): Session {
  const agent = agentOf(world)
  // Nobody in the background is a team.
  if (/^(list|goal)[^/]*$/.test(name)) {
    const showsPlan: SessionAgent['onToolCall'] = ({ toolName }) => ({ action: toolName === 'start_steps' ? 'suspend' : 'allow' })
    return oma.openSession(name, { ...teamOf(agent), ...(name === 'goal-plan' ? { lead: { ...agent, name: 'boss', onToolCall: showsPlan } } : {}) })
  }
  switch (name) {
    case 'totals': case 'misfit': return oma.openSession(name, { ...agent, outputSchema: totals })
    case 'long': return oma.openSession(name, { ...agent, contextStrategy: { type: 'summarize', maxTokens: 300 } })
    case 'budget': return oma.openSession(name, agent, { maxTokenBudget })
    case 'halted': return oma.openSession(name, agent, {
      onTurn: ({ text }) => text === 'one' ? { say: 'say two', data: { rule: 1 } } : text === 'two' ? { stop: 'That is enough.', data: { rule: 2 } } : undefined,
    })
    case 'reviewed': return oma.openSession(name, agent, {
      onTurn: () => {
        world.reviews?.()
        return world.stuck ? new Promise(() => {}) : undefined
      },
    })
    case 'last': return oma.openSession(name, agent, { onTurn: ({ text }) => text === 'nearly' ? { say: 'silence', last: true } : undefined })
    default: return oma.openSession(name, agent)
  }
}

export function openList(oma: OpenMultiAgent, name: `list${string}`, world: World): TeamSession {
  return openOne(oma, name, world) as TeamSession
}

// ---------------------------------------------------------------------------
// The lists
// ---------------------------------------------------------------------------

const step = (id: string, description: string, more: Partial<Step> = {}): Step =>
  ({ id, title: `Step ${id}`, description, assignee: 'doer', ...more })

export const LISTS = {
  /** All done. */
  done: [
    step('A', 'call read {}'),
    step('B', 'say a good result', { dependsOn: ['A'], retries: 1, verify: { by: ['judge'], quorum: 1 } }),
    step('C', 'say {"total":3}', { assignee: 'counter', pass: 'structured' }),
    step('D', 'say all of it', { dependsOn: ['B', 'C'] }),
  ],
  /** One fails, another one is never begun, and what came of the last one is not accepted. */
  failed: [
    step('A', 'say fine'),
    step('B', 'fail', { dependsOn: ['A'] }),
    step('C', 'say never', { dependsOn: ['B'] }),
    step('D', 'say a poor result', { dependsOn: ['A'], verify: { by: ['judge'] } }),
  ],
  /** In the middle: one is done, one waits for a person, one is at work, one waits for a helper, and one for the others. */
  half: [
    step('A', 'say fine'),
    step('B', 'call send {"to":"step"}', { dependsOn: ['A'] }),
    step('C', 'call read {}; work {"stuck":true}'),
    step('D', 'call help {"name":"clerk","words":"call send {\\"to\\":\\"helper\\"}"}'),
    step('E', 'say the end', { dependsOn: ['B', 'C', 'D'] }),
  ],
  /** Somebody stops it while one is at work. */
  stopped: [step('A', 'say fine'), step('B', 'call work {"stuck":true}', { dependsOn: ['A'] }), step('C', 'say the end', { dependsOn: ['B'] })],
  /**
   * All of them have begun: a tool did not return before the program died, an answer does not
   * fit, somebody has yet to accept what another program has said, and a poor result has to be better.
   */
  midway: [
    step('A', 'call work {"stuck":true} >> found out'),
    step('B', 'say nonsense >> {"total":4}', { assignee: 'counter' }),
    step('C', 'look around', { assignee: 'outside', verify: { by: ['judge'] } }),
    step('D', 'say a poor result >> a better one', { verify: { by: ['judge'] } }),
  ],
  /** It takes the program down. */
  crashed: [step('A', 'silence')],
} as const satisfies Record<string, readonly Step[]>

/** What a lead is told, so that it has the others do these steps. */
const starts = (...steps: readonly Step[]): string => `call start_steps ${JSON.stringify({ steps })}`

const third = starts(step('N', 'call work {"stuck":true}'))
export const GOALS = {
  /** One of its steps is done, and one is at work. */
  first: starts(step('A', 'say fine'), step('B', 'call work {"stuck":true}', { dependsOn: ['A'] })),
  /** And this one has to wait until they are over. */
  second: starts(step('Z', 'say the last')),
  /** One fails, and the lead has said so. */
  failed: starts(step('A', 'say fine'), step('B', 'fail')),
  /** One fails while somebody is still out for another one, and the lead has more steps done for what the third one says. */
  twice: starts(
    step('A', 'call start {"name":"clerk","words":"call work {\\"stuck\\":true}"}'), step('B', 'fail', { dependsOn: ['A'] }),
    step('C', `say ${third}`, { dependsOn: ['A'] }),
  ),
  third,
  /** Somebody wants to see it first. */
  plan: starts(step('A', 'say as planned')),
} as const
