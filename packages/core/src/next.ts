/**
 * @fileoverview `@open-multi-agent/core/next` — sessions: conversations that go
 * on for as long as they are needed, work in the background, wait for people, and
 * carry on where they were when the program is started again.
 *
 * Experimental. All of it may change in any release, also in a minor one. Only files
 * can be opened by every later version. What the package exports elsewhere is not
 * affected by it, and nothing there is deprecated.
 *
 * ```ts
 * import { OpenMultiAgent } from '@open-multi-agent/core/next'
 *
 * const oma = new OpenMultiAgent({ store: './sessions.db' })
 * const chat = oma.openSession('support', { name: 'helper', provider: 'anthropic', model: 'claude-sonnet-4-6' })
 * chat.on((event) => { if (event.type === 'answer') console.log(event.output) })
 * await chat.say('Hello')
 * ```
 *
 * See docs/sessions.md.
 */

import { OpenMultiAgent as Sessions, type OpenMultiAgentOptions as SessionsOptions } from './session/open-multi-agent.js'
import type { Tool } from './session/types.js'

export interface OpenMultiAgentOptions extends Omit<SessionsOptions, 'store'> {
  /**
   * A file to keep sessions in, which needs Node 22.13 or later. Without it,
   * sessions are gone when the program ends. One program at a time can have a file
   * open.
   */
  readonly store?: string
}

/** Opens sessions, and answers what they ask people. One for the whole program is enough. */
export class OpenMultiAgent extends Sessions {
  constructor(options: OpenMultiAgentOptions = {}) {
    super(options)
  }
}

/**
 * Returns the tool as it is, with the type of its input taken from `inputSchema`.
 * Unlike the one in the main entry point, it knows what only sessions use:
 * `repeatable`, `carryOut`, and `lookBack`.
 *
 * ```ts
 * const sendMail = defineTool({
 *   name: 'send_mail',
 *   description: 'Sends a letter.',
 *   inputSchema: z.object({ to: z.string(), body: z.string() }),
 *   execute: async ({ to, body }, { callId }) => ({ data: await mail.send({ to, body, key: callId }) }),
 * })
 * ```
 */
export function defineTool<I>(tool: Tool<I>): Tool<I> {
  return tool
}

export { SessionError } from './session/types.js'
export type {
  AfterTurn,
  AgentFor,
  Answer,
  AnswerOptions,
  Ask,
  AskPage,
  AskResult,
  AskState,
  BackgroundOptions,
  Decision,
  DoOptions,
  Entry,
  HistoryPage,
  ListResult,
  LookedBack,
  PendingCall,
  Plan,
  Result,
  Said,
  SayOptions,
  Session,
  SessionAgent,
  SessionErrorCode,
  SessionEvent,
  SessionOptions,
  SessionToolCall,
  StartOptions,
  State,
  Step,
  StepStands,
  Team,
  TeamAgent,
  TeamSession,
  Tool,
  ToolContext,
  ToolEntry,
  Turn,
  Who,
  Words,
} from './session/types.js'
export type { StepError, StepErrorCode, StepListError, StepListErrorCode, StepState } from './session/steps.js'
export type { JournalSource } from './session/recording.js'
