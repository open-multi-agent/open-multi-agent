/**
 * Goals that a team could be given before there were sessions, taken from
 * `examples/`, and handed to a session with `do()`. The models are played, so this
 * is about what each of them is given, and not about how well they do.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { Session, SessionAgent, Step } from '../src/session/types.js'
import { agentFor, answer, use, type Answer, type Model, type WireMessage } from './helpers/session-kit.js'
import { useLab } from './helpers/session-lab.js'
import { whole } from './helpers/session-screen.js'
import { about } from './helpers/session-steps-kit.js'

const lab = useLab()

const textIn = (message: WireMessage | undefined): string => (message?.content ?? []).map(({ text, content }) => text ?? String(content)).join('\n')
const last = (messages: readonly WireMessage[]): string => textIn(messages.at(-1))
const json = (value: unknown): Answer => answer(JSON.stringify(value))

/** `who` is how the prompt of that agent begins. */
function play(parts: Readonly<Record<string, (messages: readonly WireMessage[]) => Answer>>): Promise<Model> {
  return lab.model((messages, _n, { body }) => {
    const system = JSON.stringify(body.system)
    const who = Object.keys(parts).find((part) => system.includes(part))
    if (!who) throw new Error(`Nobody plays ${system}.`)
    return parts[who]!(messages)
  })
}
const stepsIn = async (chat: Session): Promise<readonly (readonly Step[])[]> => (await whole(chat)).flatMap((entry) => entry.kind === 'steps' ? [entry.steps] : [])

describe('a goal that runTeam() could do', () => {
  it('team-collaboration: one designs, one writes files, and one reads them', async () => {
    const dir = join(lab.file, '..', '.agent-workspace')
    mkdirSync(dir)
    const file = join(dir, 'server.js')
    const llm = await play({
      'You lead a team': (messages) => last(messages).includes('Create a minimal') ? use(['start_steps', { steps: [
        { id: 'design', title: 'Design the API', description: 'Design GET /health.', assignee: 'architect' },
        { id: 'write', title: 'Write it', description: `Write ${file}.`, assignee: 'developer', dependsOn: ['design'] },
        { id: 'review', title: 'Review it', description: `Review ${file}.`, assignee: 'reviewer', dependsOn: ['write'] },
      ] }]) : answer(last(messages).includes('LGTM: listen(3001)') ? `The API is in ${file}, and has been reviewed.` : 'They are at it.'),
      'You are a software architect': () => answer('GET /health returns { status: "ok" } on port 3001.'),
      'You are a TypeScript/Node.js developer': (messages) => about(messages).used === 0
        ? use(['file_write', { path: file, content: about(messages).prompt.includes('on port 3001') ? 'listen(3001)' : 'listen()' }]) : answer('Written.'),
      'You are a senior code reviewer': (messages) => about(messages).used === 0 ? use(['file_read', { path: file }])
        : answer(`LGTM: ${/listen\(\d*\)/.exec(last(messages))?.[0]}`),
    })
    const one = (name: string, systemPrompt: string, tools: SessionAgent['tools']) => agentFor(llm, { name, systemPrompt, tools, cwd: dir, temperature: 0.2 })
    const chat = lab.program().openSession('api-team', { maxAtOnce: 1, agents: [
      one('architect', 'You are a software architect.', ['bash', 'file_write']),
      one('developer', 'You are a TypeScript/Node.js developer.', ['bash', 'file_read', 'file_write', 'file_edit']),
      one('reviewer', 'You are a senior code reviewer.', ['bash', 'file_read', 'grep']),
    ] })
    const result = await chat.do('Create a minimal Express.js REST API')
    expect(result).toMatchObject({ ok: true, output: `The API is in ${file}, and has been reviewed.` })
    expect([existsSync(file), readFileSync(file, 'utf8')]).toEqual([true, 'listen(3001)'])
    // What each could do was told to the lead, which has not been given any of it.
    const { tools } = llm.requests[0]!.body as unknown as { tools: { name: string; description: string }[] }
    expect(tools.map(({ name }) => name)).toEqual(['start_steps', 'check_steps'])
    expect(tools[0]!.description).toMatch(/- "developer": You are a TypeScript\/Node\.js developer\. Tools: .*file_edit/)
  })

  it('adaptive-customer-support: only those who are needed, each with a form of its own', async () => {
    const llm = await play({
      'Choose only specialists': (messages) => {
        const now = last(messages)
        if (now.includes('has not arrived')) {
          const evidence = now.slice(now.indexOf('## Ticket'))
          const step = (id: string, assignee: string, dependsOn: string[] = []) => ({ id, title: id, assignee, dependsOn, description: `Your part of this.\n${evidence}` })
          return use(['start_steps', { steps: [step('triage', 'triage-specialist'), step('order', 'order-specialist'), step('policy', 'policy-specialist'),
            step('reply', 'response-specialist', ['triage', 'order', 'policy'])] }])
        }
        return answer(now.includes('We are sorry') ? 'Ready to send: We are sorry.' : 'Looking into it.')
      },
      'Classify': () => json({ category: 'shipping', urgency: 'high' }),
      'Investigate shipping': (messages) => json({ findings: [about(messages).prompt.includes('six days ago') ? 'stuck' : 'nothing known'] }),
      'Apply only': () => json({ allowedActions: ['replacement'] }),
      'Draft the final': (messages) => json({ customerReply: ['shipping', 'stuck', 'replacement'].every((word) => about(messages).prompt.includes(word)) ? 'We are sorry.' : '?' }),
    })
    const one = (name: string, systemPrompt: string, outputSchema: z.ZodType<unknown>) => agentFor(llm, { name, systemPrompt, outputSchema, maxTurns: 2 })
    const chat = lab.program().openSession('adaptive-support-team', {
      lead: agentFor(llm, { name: 'lead', systemPrompt: 'Choose only specialists that matter for the ticket. The reply comes after all that is found out.' }),
      maxAtOnce: 3,
      agents: [
        one('triage-specialist', 'Classify the ticket.', z.object({ category: z.string(), urgency: z.string() })),
        one('order-specialist', 'Investigate shipping.', z.object({ findings: z.array(z.string()) })),
        one('billing-specialist', 'Investigate payment.', z.object({ findings: z.array(z.string()) })),
        one('policy-specialist', 'Apply only the policy.', z.object({ allowedActions: z.array(z.string()) })),
        one('response-specialist', 'Draft the final reply.', z.object({ customerReply: z.string() })),
      ],
    })
    expect(await chat.do('Resolve this.\n## Ticket\nOrder #12345 has not arrived\n## Evidence\nThe last scan was six days ago.')).toMatchObject({ ok: true, output: 'Ready to send: We are sorry.' })
    expect((await chat.state()).steps!.find(({ id }) => id === 'reply')!.structured).toEqual({ customerReply: 'We are sorry.' })
    expect((await stepsIn(chat))[0]!.map(({ assignee }) => assignee)).not.toContain('billing-specialist')
  })

  it('personalized-interview-simulator: one goal after the other in one conversation, over a restart, with a form in the end', async () => {
    const debrief = { weak_spots: ['caching'], recommendation: 'lean-hire' }
    const llm = await play({
      'You are a senior technical interviewer': (messages) => {
        const now = last(messages)
        if (now.startsWith('Begin')) return answer('How did you scale it?')
        if (now.startsWith('Candidate:')) return use(['start_steps', { steps: [{ id: `flags on ${now}`, title: 'Flags', description: now, assignee: 'observer' }] }])
        if (now.startsWith('Report')) return use(['start_steps', { steps: [{ id: 'debrief', title: 'Debrief', description: messages.map(textIn).filter((line) => line.startsWith('Candidate:')).join('\n'), assignee: 'reporter' }] }])
        if (now.includes('lean-hire')) return answer('The report is done.')
        return answer(/vague about (\w+)/.exec(now) ? `Tell me more about ${/vague about (\w+)/.exec(now)![1]}.` : 'One moment.')
      },
      'You are an interview observer': (messages) => answer(`- vague about ${about(messages).prompt.includes('cache') ? 'caching' : 'numbers'}`),
      'You are writing a compact interview debrief': (messages) => json(['cache', 'twice as fast'].every((word) => about(messages).prompt.includes(word)) ? debrief : { weak_spots: [], recommendation: '?' }),
    })
    const team = {
      lead: agentFor(llm, { name: 'interviewer', systemPrompt: 'You are a senior technical interviewer.', temperature: 0.3 }),
      agents: [
        agentFor(llm, { name: 'observer', systemPrompt: 'You are an interview observer.', maxTurns: 1 }),
        agentFor(llm, { name: 'reporter', systemPrompt: 'You are writing a compact interview debrief.', outputSchema: z.object({ weak_spots: z.array(z.string()), recommendation: z.string() }) }),
      ],
    }
    const first = lab.program()
    const chat = first.openSession('interview', team)
    const asked = [await chat.do('Begin with the resume.', { id: '0' }), await chat.do('Candidate: with a cache', { id: '1' })]
    await first.close()
    const again = lab.program().openSession('interview', team)
    asked.push(await again.do('Candidate: it was twice as fast', { id: '2' }), await again.do('Report on all of it.', { id: 'end' }))
    expect(asked.map(({ ok, output }) => [ok, output])).toEqual([
      [true, 'How did you scale it?'], [true, 'Tell me more about caching.'], [true, 'Tell me more about numbers.'], [true, 'The report is done.'],
    ])
    expect((await again.state()).steps).toMatchObject([{ id: 'debrief', structured: debrief }])
  })
})
