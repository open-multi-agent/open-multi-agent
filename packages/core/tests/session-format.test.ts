/**
 * The file that the first format has left: `fixtures/session-v1.db`, which has one of
 * everything in it, see `fixtures/session-v1.make.ts`. Whatever becomes of the format,
 * a later version has to read all of it and go on with it. When something here fails,
 * it is not the file that has to change, but the code, or a step in `FORMATS` is missing.
 */

import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import type { OpenMultiAgent } from '../src/session/open-multi-agent.js'
import { FORMATS } from '../src/session/sqlite-format.js'
import type { Entry, Session } from '../src/session/types.js'
import { atRest, shape, until, type Model } from './helpers/session-kit.js'
import { DOT, GOALS, LISTS, obeys, openList, openOne, type World } from './helpers/session-everything.js'
import { useLab } from './helpers/session-lab.js'
import { line, whole } from './helpers/session-screen.js'

// Vite takes this for a file when it is imported.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const LAYOUT = `SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name`
const V1 = fileURLToPath(new URL('fixtures/session-v1.db', import.meta.url))
const lab = useLab()

beforeEach(() => {
  copyFileSync(V1, lab.file)
})

interface Now {
  readonly oma: OpenMultiAgent
  readonly model: Model
  readonly world: World
  readonly open: (name: string) => Session
  /** What tools were called for, and whether as the same call as before. */
  readonly did: { readonly tool: string; readonly input: unknown; readonly callId: string }[]
}

/** A program of today, in which nothing gets stuck any more. */
async function today(): Promise<Now> {
  const model = await lab.model(obeys(true))
  const did: Now['did'] = []
  const oma = lab.program({}, { onAsk: () => {} })
  const world: World = { model, stuck: false, did: (tool, input, { callId }) => did.push({ tool, input, callId }) }
  return { oma, model, world, did, open: (name) => openOne(oma, name, world) }
}

const brief = (text: string): string => text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')
const lines = (entries: readonly Entry[]): string[] => entries.map((entry) => brief(`${entry.step ? `${entry.step}: ` : ''}${line(entry)}`))
const told = (model: Model): string[] => shape(model.requests.at(-1)!.body.messages).map(brief)
const code = (error: Error | undefined): unknown => (error as { code?: unknown } | undefined)?.code

/** What was in the file, and nothing of what has come after it. Even reading it would leave other files beside it. */
const then = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'oma-session-format-'))
  copyFileSync(V1, join(dir, 'v1.db'))
  const db = new DatabaseSync(join(dir, 'v1.db'))
  const { last } = db.prepare('SELECT max(id) AS last FROM entry').get() as { last: number }
  const names = db.prepare('SELECT name FROM session ORDER BY id').all().map(({ name }) => JSON.parse(String(name)) as string)
  const layout = db.prepare(LAYOUT).all()
  const version = db.prepare('PRAGMA user_version').get()
  db.close()
  rmSync(dir, { recursive: true, force: true })
  return { names, layout, version, last, entries: async (session: Session) => (await whole(session)).filter(({ id }) => id <= last) }
})()

// ---------------------------------------------------------------------------

it('the first format still makes the file that it made then', () => {
  const db = new DatabaseSync(':memory:')
  FORMATS[0]!(db)
  expect(then.version).toEqual({ user_version: 1 })
  expect(db.prepare(LAYOUT).all()).toEqual(then.layout)
  db.close()
})

describe('what was in it is all there', () => {
  it('the history of every session', async () => {
    const submitted = 'tool send: Submitted, and not done yet: a person has to agree first. This is ask <id>. You will be told what comes of it. Until then go on with something else, or finish, and do not submit it again. Why a person is asked: It leaves the house.'
    const letter = (to: string, state: string, more = ''): string[] =>
      [`said call send {"to":"${to}"${more}}`, submitted, `ask send: ${state}`, 'answer done']
    const neighbour = 'report Ask <id>, "send" with {"to":"the neighbour","stuck":true,"signed":"The office"}. The program ended while it was being done,'
    const unsure = 'tool work: Tool "work" was interrupted, because the program ended. Whether it had done all, part, or nothing of its work is not known, and it was not run again. Find out before you repeat it.'
    const stopped = 'tool work: Tool "work" was stopped by the user before it was done. Part of its work may have been done. It ended with: Tool "work" threw an error: Somebody stopped the session before this was done.'
    const still = 'they stand still. They only go on when a person says so, or when you start them once more with the same ids.'
    const much = (i: number): string => `${i} and so on, `.repeat(30)
    const begun = (steps: string, how: string): string[] => [`steps ${steps}`, `tool start_steps: ${how} begun. You will be told when all is done.`, 'answer done']
    const all = 'All steps are done.'
    const notAll = 'The steps have ended, and not all of them are done.'
    const came = (head: string, ...steps: readonly (readonly [id: string, state: string, what: string])[]): string =>
      [head, ...steps.map(([id, state, what]) => `## Step ${id} (${id}): ${state}\n${what}`)].join('\n\n')
    const why = 'Step "B" failed: 401 {"type":"error","error":{"type":"api_error","message":"status 401"}}'
    const failed = ['B', 'failed', why] as const
    const skipped = ['C', 'not done, because a step it needs failed', 'Step "C" was not done, because step "B" failed.'] as const
    const poor = 'Step "D" failed, because its result was not accepted.\njudge: Too short.'

    const { open } = await today()
    const histories: Record<string, readonly string[]> = {}
    // Steps are done beside everything else, so only what comes after what in the same one is sure.
    const each = (entries: readonly Entry[]): readonly Entry[] => [...entries].sort((a, b) => (a.step ?? '').localeCompare(b.step ?? ''))
    for (const name of then.names) histories[name] = lines(each(await then.entries(open(name))))
    expect(histories).toEqual({
      talk: [
        'said [more than text]', 'answer a red dot', 'note It is late.', 'said call read {}', 'tool read: two rows', 'answer done',
        'report (talk/prices, done) 12 each', 'answer done',
      ],
      'talk/prices': ['said say 12 each', 'answer 12 each'],
      'talk/slow': ['said call work {"stuck":true}'],
      fresh: ['said say forget this', 'answer forget this', 'fresh', 'said say from here on', 'answer from here on'],
      long: [0, 1, 2].flatMap((i) => [`said say ${much(i)}`, ...(i === 2 ? ['summary IN SHORT'] : []), `answer ${much(i)}`]),
      stopped: ['said silence', 'stopped'],
      halted: ['said say one', 'answer (midway) one', 'nudge say two', 'answer (midway) two', 'halt That is enough.'],
      budget: ['said say this much', 'answer this much'],
      asks: [
        ...letter('the office', 'done'), ...letter('a stranger', 'refused'), ...letter('nobody', 'cancelled'), ...letter('nowhere', 'failed'),
        ...letter('the other side', 'unsure', ',"stuck":true'), ...letter('the archive', 'waiting'),
        'report Ask <id>, "send" with {"to":"the office","signed":"The office"}. A person agreed, and it was done.\nThe person who agreed said: Good.\nIt returned: sent to the office',
        'answer done',
        'report Ask <id>, "send" with {"to":"a stranger","signed":"The office"}. A person rejected it. Nothing was done.\nThe person who rejected it said: Not today.',
        'answer done',
        'report Ask <id>, "send" with {"to":"nobody","signed":"The office"}. It was withdrawn. Nothing was done.',
        'report Ask <id>, "send" with {"to":"nowhere","signed":"The office"}. A person agreed, but it failed.\nIt returned: Tool "send" threw an error: There is no such address.',
        'answer done',
        'report Ask <id>, "send" with {"to":"the other side","stuck":true,"signed":"The office"}. The program ended while it was being done, and it is not known whether it was. A person is asked to find out. Do not submit it again.',
      ],
      totals: ['said say {"total":3}', 'answer {"total":3}'],
      job: letter('a customer', 'waiting'),
      'list-done': [
        'steps A, B, C, D', `note ${came(all, ['A', 'done', 'done'], ['B', 'done', 'a good result'], ['C', 'done', '{"total":3}'], ['D', 'done', 'all of it'])}`,
        'A: tool read: two rows', 'A: answer done', 'B: answer a good result', 'C: answer {"total":3}', 'D: answer all of it',
      ],
      'list-failed': [
        ...[1, 2].flatMap(() => ['steps A, B, C, D', `note ${came(notAll, ['A', 'done', 'fine'], failed, skipped, ['D', 'failed', `${poor}\nnoted`])}`]),
        'A: answer fine', ...[1, 2].map(() => `B: failed ${why}`), ...[1, 2].map(() => `D: failed ${poor}`),
      ],
      'list-half': ['steps A, B, C, D, E', 'A: answer fine', 'B: ask send: waiting', 'C: tool read: two rows'],
      'list-half/clerk': letter('helper', 'waiting'),
      goal: [
        `said ${GOALS.first}`, ...begun('A, B', '2 steps have'), `said ${GOALS.second}`,
        'tool start_steps: Another list of steps is being done. There is one at a time. You are told when that one is over, and can start other steps then.', 'answer done',
        'A: answer fine',
      ],
      'goal-failed': [`said ${GOALS.failed}`, ...begun('A, B', '2 steps have'), `report ${came(notAll, ['A', 'done', 'fine'], failed)}`, 'answer done', 'A: answer fine', `B: failed ${why}`],
      'goal-twice': [
        `said ${GOALS.twice}`, ...begun('A, B, C', '3 steps have'),
        `report ${came(notAll, ['A', 'done', 'done'], failed, ['C', 'done', GOALS.third])}`, ...begun('N', 'One step has'),
        'A: tool start: started', 'A: answer done', `B: failed ${why}`, `C: answer ${GOALS.third}`,
      ],
      'goal-twice/clerk': ['said call work {"stuck":true}'],
      'goal-plan': [`said ${GOALS.plan}`, submitted.replace('send', 'start_steps').replace(' Why a person is asked: It leaves the house.', ''), 'ask start_steps: waiting', 'answer done'],
      thought: ['said call photo {}', 'tool photo: [more than text]', 'answer done', 'said think deep', 'answer deep'],
      failed: ['said fail'],
      cut: ['said begin half of it', 'answer (cut) half of it', 'stopped'],
      'list-stopped': ['steps A, B, C', 'stopped', 'A: answer fine', `B: ${stopped}`],
      'goal-stopped': [
        `said ${GOALS.first}`, ...begun('A, B', '2 steps have').slice(0, 2), 'answer done', 'stopped',
        `note A person has stopped the steps, and ${still}\n- Step A (A): done\n- Step B (B): begun, and not done`, 'said say hello', 'answer hello',
        'A: answer fine', `B: ${stopped}`,
      ],
      sending: letter('the bank', 'unsure', ',"stuck":true'),
      found: [
        ...letter('the neighbour', 'done', ',"stuck":true'), `${neighbour} and it is not known whether it was. A person is asked to find out. Do not submit it again.`,
        `${neighbour} but a person has found out that it was done.\nThe person who found out said: They have it.`, 'answer done',
      ],
      misfit: ['said say nonsense >> {"total":4}', 'answer (midway) nonsense', expect.stringMatching(/^nudge Your previous response did not produce valid JSON/)],
      last: ['said say nearly', 'answer (midway) nearly', 'nudge silence'],
      reviewed: ['said say this far'],
      lost: ['said call work {"stuck":true} >> found out', unsure],
      'list-midway': ['steps A, B, C, D', `A: ${unsure}`],
      unwanted: ['said call start {"name":"clerk","words":"call work {\\"stuck\\":true}"}', 'tool start: started', 'answer done', 'stopped'],
      'unwanted/clerk': ['said call work {"stuck":true}'],
      busy: ['said call read {} > read {}; work {"stuck":true}', 'tool read: two rows', 'tool read: two rows', 'note an aside'],
      closed: ['said call read {"stuck":true}'],
      crashed: ['said silence'],
      'list-crashed': ['steps A', `note The steps could not go on, and ${still}\n- Step A (A): begun, and not done`],
    })
  })

  it('what goes with the words, and whose they are', async () => {
    const { open } = await today()
    const talk = await then.entries(open('talk'))
    expect(talk[0]).toMatchObject({
      at: expect.any(Number), key: 'm-1', data: { from: 'phone' },
      words: [{ type: 'text', text: 'say a red dot' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: expect.stringMatching(/^iVBOR/) } }],
    })
    expect(talk[2]).toMatchObject({ key: 'n-1', data: [1, null, 'ü'] })
    expect(talk[4]).toMatchObject({ callId: expect.any(String), input: {}, ok: true, data: { rows: 2 } })
    expect((await then.entries(open('halted'))).flatMap((entry) => 'data' in entry ? [entry.data] : [])).toEqual([{ rule: 1 }, { rule: 2 }])
    const failed = await then.entries(open('list-failed'))
    expect(failed.filter(({ kind }) => kind === 'steps')).toMatchObject([
      { steps: LISTS.failed }, { again: true, steps: [{ id: 'A' }, { id: 'B' }, { id: 'C', description: 'say not yet' }, { id: 'D' }] },
    ])
    expect(new Set(failed.flatMap((entry) => entry.kind === 'failed' ? [`${entry.step} ${entry.code} ${entry.output}`] : [])))
      .toEqual(new Set(['B STEP_FAILED undefined', 'D STEP_REJECTED noted']))
    expect((await then.entries(open('list-done')))[0]).toMatchObject({ key: 'l-1', steps: LISTS.done })
  })

  it('what people were asked, and everything they have answered', async () => {
    const { oma } = await today()
    const ann = { id: 'u-1', name: 'Ann' }
    const { items } = await oma.asks({ all: true })
    const bo = { id: 'u-2' }
    expect(items.map(({ session, step, plan, state, answers }) => [session, step, plan['to'], state, answers.map(({ at: _at, ...given }) => given)])).toEqual([
      ['found', undefined, 'the neighbour', 'done', [{ kind: 'approved', by: ann }, { kind: 'already done', by: bo, note: 'They have it.' }]],
      ['sending', undefined, 'the bank', 'doing', [{ kind: 'approved', by: ann }]],
      ['goal-plan', undefined, undefined, 'waiting', []],
      ['list-half/clerk', undefined, 'helper', 'waiting', []],
      ['list-half', 'B', 'step', 'waiting', []],
      ['job', undefined, 'a customer', 'waiting', []],
      ['asks', undefined, 'the archive', 'waiting', []],
      ['asks', undefined, 'the other side', 'unsure', [{ kind: 'approved', by: ann }]],
      ['asks', undefined, 'nowhere', 'failed', [{ kind: 'approved', by: ann }]],
      ['asks', undefined, 'nobody', 'cancelled', [{ kind: 'cancelled' }]],
      ['asks', undefined, 'a stranger', 'refused', [{ kind: 'rejected', by: bo, note: 'Not today.' }]],
      ['asks', undefined, 'the office', 'done', [{ kind: 'approved', by: ann, note: 'Good.' }]],
    ])
    expect(items.at(-1)).toMatchObject({ tool: 'send', plan: { to: 'the office', signed: 'The office' }, reason: 'It leaves the house.', result: { words: 'sent to the office' } })
  })

  it('which sessions have something left, and how those stand that wait for somebody', async () => {
    const { oma, world, open } = await today()
    expect(await oma.unfinished()).toEqual([
      'talk', 'talk/slow', 'halted', 'budget', 'asks', 'job', 'list-failed', 'list-half', 'list-half/clerk',
      'goal', 'goal-twice', 'goal-twice/clerk', 'goal-plan', 'unwanted', 'unwanted/clerk', 'busy',
      'failed', 'goal-stopped', 'sending', 'misfit', 'last', 'reviewed', 'lost', 'list-midway', 'closed', 'crashed', 'list-crashed',
    ])
    const states = await Promise.all(['fresh', 'stopped', 'halted', 'budget', 'asks', 'job', 'crashed'].map((name) => open(name).state()))
    expect(states.map(({ doing, error, spentInAll }) => [doing, code(error), spentInAll.input_tokens])).toEqual([
      ['idle', undefined, 1_000], ['stopped', undefined, expect.any(Number)], ['failed', 'SESSION_HALTED', 1_000], ['failed', 'TOKEN_BUDGET_EXCEEDED', 500],
      ['waiting', undefined, 7_500], ['waiting', undefined, 1_000], ['failed', 'SESSION_KEEPS_CRASHING', 0],
    ])
    expect(states[3]!.unread).toMatchObject([{ words: 'say no more' }])
    // The program still has not said what it thinks of it.
    expect(await openOne(oma, 'reviewed', { ...world, stuck: true }).state()).toMatchObject({ doing: 'working', text: 'this far' })
    const waits = (await open('list-half').state()).calls.filter(({ askId }) => askId !== undefined)
    expect(waits).toEqual([{ step: 'B', callId: expect.any(String), tool: 'send', input: { to: 'step' }, askId: (await oma.asks({ session: 'list-half' })).items[0]!.id }])
  })
})

describe('every session goes on', () => {
  it('with all that the model knew', async () => {
    const { model, open } = await today()
    const asks = async (name: string): Promise<string[]> => {
      await open(name).say('say hello')
      await atRest(open(name))
      return told(model)
    }
    expect(await asks('talk')).toEqual([
      'user: say a red dot + image', 'assistant: a red dot', 'user: It is late. + call read {}', 'assistant: <read>', 'user: [two rows]', 'assistant: done',
      expect.stringMatching(/^user: .*"prices".*12 each/s), 'assistant: done', expect.stringMatching(/say hello$/),
    ])
    expect(await asks('fresh')).toEqual(['user: say from here on', 'assistant: from here on', 'user: say hello'])
    expect((await asks('long')).join()).toContain('IN SHORT')
    expect((await asks('long')).join()).not.toContain('0 and so on')
    expect(await asks('thought')).toEqual([
      'user: call photo {}', 'assistant: <photo>', 'user: [here it is]', 'assistant: done', 'user: think deep', 'assistant: thinking + deep', 'user: say hello',
    ])
    const sent = model.requests.at(-1)!.body.messages as readonly { readonly content: readonly unknown[] }[]
    expect(sent[2]).toMatchObject({ content: [{ content: [{ type: 'text' }, { type: 'image', source: DOT }] }] })
    expect(sent[5]).toMatchObject({ content: [{ type: 'thinking', thinking: 'hm', signature: 'sig-1' }, { type: 'text' }] })
    // Nobody has heard the end of it, so the model is not told that it has said half.
    expect(await asks('cut')).toEqual(['user: begin half of it + say hello'])
  })

  it('from the call that it was at, which is only made again when that does no harm', async () => {
    const { did, open } = await today()
    for (const name of ['closed', 'talk', 'talk/slow']) open(name)
    await until('they are done', async () => lines(await whole(open('talk'))).some((text) => text.startsWith('report (talk/slow')))
    expect((await atRest(open('closed'))).doing).toBe('idle')
    expect(did.map(({ tool }) => tool)).toEqual(['read'])
    expect(lines(await whole(open('talk/slow'))).slice(1)).toEqual([expect.stringMatching(/^tool work: .*not known/s), 'answer done'])
  })

  it('from the answer that it was at, whatever was to be done with that', async () => {
    const { model, did, open } = await today()
    const since = async (name: string): Promise<readonly string[]> => {
      expect((await atRest(open(name))).doing).toBe('idle')
      return lines((await whole(open(name))).filter(({ id }) => id > then.last))
    }
    // It was told that its answer does not fit.
    expect(await since('misfit')).toEqual(['answer {"total":4}'])
    // The program wanted one more answer, which is the last.
    expect(await since('last')).toEqual(['answer awake'])
    // It was told that nobody knows what has become of its call.
    expect(await since('lost')).toEqual(['answer found out'])
    expect(model.requests).toHaveLength(3)
    // The program had yet to say what it thinks of the answer, and the model has nothing to do with that.
    expect(await since('reviewed')).toEqual(['answer this far'])
    expect(model.requests).toHaveLength(3)
    expect(did).toEqual([])
  })

  it('with the words that were still to be read, in their order, and each once', async () => {
    const { model, open } = await today()
    const busy = open('busy')
    await busy.say('say that, too', { id: 'm-2' })
    await busy.say('say later', { id: 'm-3', after: true })
    await atRest(busy)
    expect(lines(await whole(busy)).slice(3)).toEqual([
      'note an aside', expect.stringMatching(/^tool work: .*not known/s), 'said say that, too', 'answer that, too', 'said say later', 'answer later',
    ])
    expect((await whole(busy)).find(({ kind, ...entry }) => kind === 'said' && 'key' in entry && entry.key === 'm-2')).toMatchObject({ data: { urgent: true } })
    expect(model.requests).toHaveLength(2)
  })

  it('once whatever has stopped it is out of the way', async () => {
    const { oma, model, world, open } = await today()
    expect((await open('failed').state()).error).toMatchObject({ message: expect.stringContaining('status 401') })
    for (const name of ['halted', 'crashed', 'stopped', 'failed']) {
      await open(name).goOn()
      await atRest(open(name))
    }
    expect((await open('crashed').state()).doing).toBe('idle')
    expect(lines(await whole(open('failed')))).toEqual(['said fail', 'answer mended'])
    expect(await open('stopped').do('silence', { id: 'w-1' })).toMatchObject({ ok: true, output: 'awake', doneBefore: expect.any(Number) })
    const budget = openOne(oma, 'budget', world, { maxTokenBudget: 6_000 })
    expect((await atRest(budget)).doing).toBe('idle')
    expect(told(model)).toEqual(['user: say this much', 'assistant: this much', 'user: say no more'])
  })

  it('with what somebody answers now', async () => {
    const { oma, did, open } = await today()
    open('asks')
    const items = (await oma.asks({ session: 'asks' })).items
    const of = (to: string): string => items.find(({ plan }) => plan['to'] === to)!.id
    expect(await oma.alreadyDone(of('the other side'), { by: { id: 'u-2' } })).toBe(true)
    expect(await oma.approve(of('the archive'))).toBe(true)
    await until('both are settled', async () => (await oma.asks({ session: 'asks' })).items.length === 0)
    expect((await atRest(open('asks'))).doing).toBe('idle')
    expect(did).toEqual([{ tool: 'send', input: { to: 'the archive', signed: 'The office' }, callId: of('the archive') }])
  })

  it('with what somebody answers when the program died while it was being done', async () => {
    const { oma, did, open } = await today()
    open('sending')
    await until('nobody knows', async () => (await oma.asks({ session: 'sending' })).items[0]?.state === 'unsure')
    expect(did).toEqual([])
    const { id } = (await oma.asks({ session: 'sending' })).items[0]!
    expect(await oma.approve(id)).toBe(true)
    await until('it is done', async () => (await oma.asks({ session: 'sending' })).items.length === 0)
    expect(did).toEqual([{ tool: 'send', input: { to: 'the bank', stuck: true, signed: 'The office' }, callId: id }])
  })
})

describe('a team with a lead', () => {
  it('goes on with the steps of its goals, one list after the other, and each goal has its answer', async () => {
    const { did, open } = await today()
    const goal = open('goal')
    const [first, second] = await Promise.all([goal.do('whatever it was', { id: 'g-1' }), goal.do('whatever it was', { id: 'g-2' })])
    expect([first, second]).toMatchObject([{ ok: true, output: 'done' }, { ok: true, output: 'done' }])
    expect((await goal.state()).steps).toMatchObject([{ id: 'Z', state: 'done', output: 'the last' }])
    // What was at work may have been done, so it is not done again.
    expect(did).toEqual([])
    const history = await whole(goal)
    expect(history.flatMap((entry) => entry.kind === 'steps' ? [[entry.callId === undefined, ...entry.steps.map(({ id }) => id)]] : [])).toEqual([[false, 'A', 'B'], [false, 'Z']])
    expect(history.flatMap((entry) => entry.kind === 'report' ? [entry.ok] : [])).toEqual([true, true])
  })

  it('has the steps done that somebody agrees to now', async () => {
    const { oma, open } = await today()
    const goal = open('goal-plan')
    const [ask] = (await oma.asks({ session: 'goal-plan' })).items
    expect(ask).toMatchObject({ tool: 'start_steps', plan: { steps: [{ id: 'A', title: 'Step A', description: 'say as planned', assignee: 'doer' }] } })
    expect(await oma.approve(ask!.id)).toBe(true)
    expect(await goal.do('whatever it was', { id: 'g-1' })).toMatchObject({ ok: true, output: 'done' })
    expect((await goal.state()).steps).toMatchObject([{ id: 'A', state: 'done', output: 'as planned' }])
  })

  it('leaves steps alone that somebody has stopped, until their own goal is handed in again', async () => {
    const { did, open } = await today()
    const goal = open('goal-stopped')
    expect(await goal.state()).toMatchObject({ doing: 'stopped', steps: [{ id: 'A', state: 'done' }, { id: 'B', state: 'working' }] })
    expect(await goal.do('say something else')).toMatchObject({ ok: true, output: 'something else' })
    expect((await atRest(goal))).toMatchObject({ doing: 'stopped', steps: [{ id: 'A', state: 'done' }, { id: 'B', state: 'working' }] })
    expect(await goal.do('whatever it was', { id: 'g-1' })).toMatchObject({ ok: true, output: 'noted' })
    expect((await goal.state()).steps).toMatchObject([{ id: 'A', state: 'done' }, { id: 'B', state: 'done', output: 'done' }])
    expect(did).toEqual([])
  })

  it('is not woken by what steps of an earlier list have sent out', async () => {
    const { model, open } = await today()
    const goal = open('goal-twice')
    expect(await goal.do('whatever it was', { id: 'g-1' })).toMatchObject({ ok: true, output: 'done' })
    const asked = model.requests.length
    open('goal-twice/clerk')
    await until('that is in the history', async () => (await whole(goal)).some((entry) => entry.kind === 'report' && entry.from === 'goal-twice/clerk'))
    await atRest(goal)
    // Only the one that was out was asked.
    expect(model.requests.slice(asked).map(({ body }) => shape(body.messages)[0])).toEqual(['user: call work {"stuck":true}'])
  })

  it('knows what has failed, and has only that done again', async () => {
    const { model, open } = await today()
    const goal = open('goal-failed')
    expect((await goal.state())).toMatchObject({ doing: 'idle', steps: [{ id: 'A', state: 'done' }, { id: 'B', state: 'failed' }] })
    expect(await goal.do(GOALS.failed)).toMatchObject({ ok: true, output: 'done' })
    expect((await goal.state()).steps).toMatchObject([{ id: 'A', state: 'done', output: 'fine' }, { id: 'B', state: 'done', output: 'mended' }])
    expect(model.requests.filter(({ body }) => JSON.stringify(body.messages[0]).includes('# Task: Step A'))).toEqual([])
  })

  it('knows of the lists of the program once somebody speaks', async () => {
    const { model, open } = await today()
    expect(await open('list-done').do('say hello')).toMatchObject({ ok: true, output: 'hello' })
    expect(told(model)).toEqual([expect.stringMatching(/^user: All steps are done\.[^]*a good result[^]* \+ say hello$/)])
  })
})

describe('whoever hands in the same again', () => {
  it('has what came of it', async () => {
    const { oma, model, world, open } = await today()
    expect(await open('totals').do('say {"total":3}', { id: 'w-1' })).toEqual({
      ok: true, output: '{"total":3}', structured: { total: 3 }, tokens: { input_tokens: 500, output_tokens: 100 }, doneBefore: expect.any(Number),
    })
    expect(await openList(oma, 'list-done', world).do(LISTS.done, { id: 'l-1' })).toMatchObject({
      ok: true, output: 'all of it', doneBefore: expect.any(Number),
      steps: [{ id: 'A', output: 'done' }, { id: 'B', output: 'a good result' }, { id: 'C', structured: { total: 3 } }, { id: 'D', output: 'all of it' }],
    })
    expect(model.requests).toHaveLength(0)
  })

  it('waits for it, when that waits for a person', async () => {
    const { oma, open } = await today()
    const result = open('job').do('whatever it was', { id: 'w-1' })
    await oma.approve((await oma.asks({ session: 'job' })).items[0]!.id)
    expect(await result).toMatchObject({ ok: true, output: 'done', tokens: { input_tokens: 1_500 } })
  })

  it('has those who were sent out for it stopped, when that was not wanted any more', async () => {
    const { did, open } = await today()
    const clerk = open('unwanted/clerk')
    open('unwanted')
    await until('it has heard of that', async () => (await clerk.state()).doing === 'stopped')
    expect(did).toEqual([])
  })

  it('goes on with a list that has failed, with what it says since', async () => {
    const { oma, world } = await today()
    const list = openList(oma, 'list-failed', world)
    await list.goOn()
    expect((await atRest(list)).steps).toMatchObject([{ state: 'done', output: 'fine' }, { state: 'done', output: 'mended' }, { state: 'done', output: 'not yet' }, { state: 'done', output: 'a poor result' }])
  })

  it('goes on with a list that somebody has stopped', async () => {
    const { oma, did, world } = await today()
    const list = openList(oma, 'list-stopped', world)
    expect(await list.state()).toMatchObject({ doing: 'stopped', calls: [], steps: [{ state: 'done' }, { state: 'working' }, { state: 'waiting' }] })
    expect(await list.do(LISTS.stopped, { id: 'l-1' })).toMatchObject({ ok: true, output: 'the end', steps: [{ output: 'fine' }, { output: 'done' }, {}] })
    expect(did).toEqual([])
  })

  it('goes on with one that has crashed too often, with what it says since', async () => {
    const { oma, world } = await today()
    const list = openList(oma, 'list-crashed', world)
    expect(code((await list.state()).error)).toBe('SESSION_KEEPS_CRASHING')
    await list.goOn()
    expect(await atRest(list)).toMatchObject({ doing: 'idle', steps: [{ state: 'done', output: 'no more of that' }] })
    expect((await whole(list)).filter(({ kind }) => kind === 'steps')).toMatchObject([{ steps: LISTS.crashed }, { again: true, steps: [{ description: 'say no more of that' }] }])
  })

  it('goes on with steps of which each was at something else', async () => {
    const { oma, model, did, world } = await today()
    expect(await openList(oma, 'list-midway', world).do(LISTS.midway, { id: 'l-1' })).toMatchObject({
      ok: true, steps: [{ output: 'found out' }, { structured: { total: 4 } }, { output: 'a doubtful result' }, { output: 'a better one' }],
    })
    expect(did).toEqual([])
    // What others did not accept is not asked for from the start, and the agent hears why.
    const poor = model.requests.map(({ body }) => shape(body.messages)).filter((messages) => messages[0]!.includes('say a poor result') && !messages.join().includes('## Your verdict'))
    expect(poor).toEqual([[expect.any(String), 'assistant: a poor result', expect.stringContaining('Too short.')]])
  })

  it('goes on with a list that was in the middle of everything', async () => {
    const { oma, model, did, world, open } = await today()
    open('list-half/clerk')
    const list = openList(oma, 'list-half', world)
    const result = list.do(LISTS.half, { id: 'l-1' })
    for (const session of ['list-half', 'list-half/clerk']) {
      for (const { id } of (await oma.asks({ session })).items) expect(await oma.approve(id)).toBe(true)
    }
    expect(await result).toMatchObject({ ok: true, output: 'the end', steps: LISTS.half.map(({ id }) => ({ id, state: 'done' })) })
    // Nothing that was done is done again: not the first step, and not what the others had done by then.
    expect(did.map(({ tool }) => tool).sort()).toEqual(['help', 'send', 'send'])
    expect(model.requests.some(({ body }) => JSON.stringify(body.messages).includes('# Task: Step A'))).toBe(false)
  })
})
