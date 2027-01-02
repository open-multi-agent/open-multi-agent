/**
 * Session: Chat, Ask a Person, Restart, Go On
 *
 * A conversation in which the agent wants to send a letter. Somebody has to agree
 * to that first, and the program ends before anybody has. The next one finds the
 * letter still waiting, sends it once it is agreed to, and the agent hears of it.
 *
 * Sessions are experimental, see docs/sessions.md.
 *
 * Run:
 *   npx tsx packages/core/examples/patterns/session-approval.ts
 *
 * Prerequisites:
 *   Node 22.13 or later. The model is a script, so there is no key and no request.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { OpenMultiAgent, defineTool, type Ask, type Session, type SessionAgent } from '../../src/next.js'
import type { LLMAdapter, LLMMessage, LLMResponse } from '../../src/types.js'

// ---------------------------------------------------------------------------
// The agent and its tool
// ---------------------------------------------------------------------------

const post: string[] = []

const sendMail = defineTool({
  name: 'send_mail',
  description: 'Sends a letter to a customer.',
  inputSchema: z.object({ to: z.string(), body: z.string() }),
  async execute({ to, body }, { callId }) {
    post.push(`to ${to}: ${body}`)
    return { data: `sent as ${callId.slice(0, 8)}` }
  },
})

const agent: SessionAgent = {
  name: 'assistant',
  model: 'script',
  adapter: scriptedModel(),
  customTools: [sendMail],
  onToolCall: ({ toolName }) => toolName === 'send_mail'
    ? { action: 'suspend', reason: 'It goes to a customer.' }
    : { action: 'allow' },
}

// ---------------------------------------------------------------------------
// The program, which runs twice
// ---------------------------------------------------------------------------

const folder = mkdtempSync(join(tmpdir(), 'oma-session-'))

function program(): { readonly oma: OpenMultiAgent; readonly chat: Session } {
  const oma = new OpenMultiAgent({
    store: join(folder, 'sessions.db'),
    onAsk: ({ tool, state }) => console.log(`  [${tool} is ${state}]`),
  })
  // The same name is the same conversation.
  const chat = oma.openSession('customer-a', agent)
  chat.on((event) => {
    if (event.type === 'answer') console.log(`agent: ${event.output}`)
    if (event.type === 'error') throw event.error
  })
  return { oma, chat }
}

try {
  console.log('--- The first program')
  const first = program()
  console.log('you:   Tell Lin that the meeting is on Monday.')
  await first.chat.say('Tell Lin that the meeting is on Monday.')
  await atRest(first.chat)
  console.log(`In the post: ${post.length}`)
  await first.oma.close()

  console.log('--- The second program')
  const second = program()
  const [ask] = (await second.oma.asks()).items as [Ask]
  console.log(`Still waiting: ${ask.tool} ${JSON.stringify(ask.plan)}`)
  await second.oma.approve(ask.id, { by: { id: 'u-17', name: 'Ann' } })
  await atRest(second.chat)
  console.log(`In the post: ${post.length} (${post.join()})`)

  // Clicking twice does not send it twice.
  if (await second.oma.approve(ask.id)) throw new Error('It was agreed to already.')
  if (post.length !== 1) throw new Error(`Expected one letter, and there are ${post.length}.`)
  await second.oma.close()
} finally {
  rmSync(folder, { recursive: true, force: true })
}

/** Until it has nothing more to do by itself. */
function atRest(session: Session): Promise<void> {
  return new Promise((resolve) => {
    const leave = session.on((event) => {
      if (event.type !== 'state' || event.state.doing === 'working') return
      // The first event comes before `on` has returned.
      queueMicrotask(() => leave())
      resolve()
    })
  })
}

// ---------------------------------------------------------------------------
// A model that follows a script
// ---------------------------------------------------------------------------

function scriptedModel(): LLMAdapter {
  const answer = (messages: readonly LLMMessage[]): LLMResponse => {
    const last = messages.at(-1)!.content
    const text = last.map((block) => block.type === 'text' ? block.text : '').join('')
    const content: LLMResponse['content'] =
      last.some(({ type }) => type === 'tool_result') ? [{ type: 'text', text: 'I have written it. It goes out when somebody has agreed.' }]
        : text.includes('A person agreed') ? [{ type: 'text', text: 'Lin has the letter now.' }]
          : [{ type: 'tool_use', id: 'call-1', name: 'send_mail', input: { to: 'Lin', body: 'The meeting is on Monday.' } }]
    return {
      id: 'scripted', model: 'script', content,
      stop_reason: content[0]!.type === 'tool_use' ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 100, output_tokens: 20 },
    }
  }
  return {
    name: 'script',
    chat: async (messages) => answer(messages),
    async *stream(messages) {
      const response = answer(messages)
      for (const block of response.content) if (block.type === 'text') yield { type: 'text', data: block.text }
      yield { type: 'done', data: response }
    },
  }
}
