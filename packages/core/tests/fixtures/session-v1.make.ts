/**
 * How `session-v1.db` was made: a file in the first format that has one of everything
 * a session can have in it. No test runs this. It is here to say what is in that file,
 * and how to make one like it, which takes less than half a minute:
 *
 *   node --import tsx tests/fixtures/session-v1.make.ts <a new file>
 *
 * `session-v1.db` itself is never made again. It stands for the files that people have
 * by now, and those do not change either, so a new one would only hide that they cannot
 * be read any more. When a test that opens it fails, the code is wrong, or a step in
 * `FORMATS` is missing. What this writes is always in the newest format. So when there
 * is another format, or a session can have something in it that is not in that file,
 * add a file beside it, with a test of its own, and leave this one alone.
 *
 * Programs do it one after the other, each with the file open for some of the sessions,
 * and most of them are killed in the middle of things.
 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { OpenMultiAgent } from '../../src/session/open-multi-agent.js'
import type { Ask, Session } from '../../src/session/types.js'
import { DOT, GOALS, LISTS, obeys, openList, openOne, type World } from '../helpers/session-everything.js'
import { startModel, until } from '../helpers/session-kit.js'

const ANN = { id: 'u-1', name: 'Ann' }
const BO = { id: 'u-2' }

// ---------------------------------------------------------------------------
// The programs
// ---------------------------------------------------------------------------

interface Program {
  readonly oma: OpenMultiAgent
  readonly world: World & { readonly reviewed: boolean }
  readonly open: (name: string) => Session
  /** How often this one has asked the model. */
  readonly requests: () => number
}

const rests = (session: Session): Promise<void> => until(`${session.name} comes to rest`, async () => (await session.state()).doing !== 'working')
const does = async (session: Session, words: string, options?: Parameters<Session['say']>[1]): Promise<void> => {
  await session.say(words, options)
  await rests(session)
}
/** Nobody waits for it, and the program does not live to see what comes of it. */
const handIn = (result: Promise<unknown>): void => void result.catch(() => {})

/** Once somebody is asked that. Without `to` it is about a plan. */
async function asked(oma: OpenMultiAgent, session: string, to?: string): Promise<Ask> {
  let found: Ask | undefined
  await until(`somebody is asked about ${to ?? 'a plan'}`, async () => (found = (await oma.asks({ session })).items.find(({ plan }) => plan['to'] === to)) !== undefined)
  return found!
}
const stepsOf = async (session: Session): Promise<string> => ((await session.state()).steps ?? []).map(({ id, state }) => `${id} ${state}`).join(', ')
const answers = async (session: Session): Promise<number> => (await session.history()).items.filter((entry) => entry.kind === 'answer' && entry.step === undefined).length

const PROGRAMS: readonly ((program: Program) => Promise<void>)[] = [
  async ({ oma, world, open }) => {
    const ask = (session: string, to?: string): Promise<Ask> => asked(oma, session, to)
    /** One after the other, or the next file has them in another order. */
    const reported = (to: string): Promise<void> => until(`the model has heard of ${to}`, async () => {
      const { items } = await open('asks').history()
      return items.at(-1)!.kind === 'answer' && items.some((entry) => entry.kind === 'report' && String(entry.words).includes(`"${to}"`))
    })

    // What people say, and what comes of it.
    const talk = open('talk')
    await talk.say([{ type: 'text', text: 'say a red dot' }, { type: 'image', source: DOT }], { id: 'm-1', data: { from: 'phone' } })
    await rests(talk)
    await talk.note('It is late.', { id: 'n-1', data: [1, null, 'ü'] })
    await does(talk, 'call read {}')
    await talk.start('prices', 'say 12 each')
    await until('that is reported', async () => (await talk.history()).items.some(({ kind }) => kind === 'report'))
    await rests(talk)
    await talk.start('slow', 'call work {"stuck":true}')
    const slow = open('talk/slow')
    await until('it is at work', async () => (await slow.state()).calls.length === 1)

    const fresh = open('fresh')
    await does(fresh, 'say forget this')
    await fresh.startOver()
    await does(fresh, 'say from here on')

    const long = open('long')
    for (let i = 0; !(await long.history()).items.some(({ kind }) => kind === 'summary'); i++) await does(long, `say ${`${i} and so on, `.repeat(30)}`)

    // What ends a session before it is done.
    const stopped = open('stopped')
    handIn(stopped.do('silence', { id: 'w-1' }))
    await until('the model is asked', async () => (await stopped.state()).doing === 'working' && (await stopped.state()).unread.length === 0)
    await stopped.stop()
    await does(open('halted'), 'say one')
    const budget = open('budget')
    await does(budget, 'say this much')
    await does(budget, 'say no more')

    // What people are asked.
    const asks = open('asks')
    for (const to of ['the office', 'a stranger', 'nobody', 'nowhere', 'the other side', 'the archive']) {
      await does(asks, `call send ${JSON.stringify({ to, ...(to === 'the other side' ? { stuck: true } : {}) })}`)
      await ask('asks', to)
    }
    await oma.approve((await ask('asks', 'the office')).id, { by: ANN, note: 'Good.' })
    await reported('the office')
    await oma.reject((await ask('asks', 'a stranger')).id, { by: BO, note: 'Not today.' })
    await reported('a stranger')
    await oma.cancel((await ask('asks', 'nobody')).id)
    await oma.approve((await ask('asks', 'nowhere')).id, { by: ANN })
    await reported('nowhere')
    await oma.approve((await ask('asks', 'the other side')).id, { by: ANN })
    await until('it is on its way', async () => (await ask('asks', 'the other side')).state === 'doing')

    // Pieces of work, and lists of them.
    await open('totals').do('say {"total":3}', { id: 'w-1' })
    handIn(open('job').do('call send {"to":"a customer"}', { id: 'w-1', data: { week: 12 } }))
    await ask('job', 'a customer')
    await rests(open('job'))

    await openList(oma, 'list-done', world).do(LISTS.done, { id: 'l-1' })
    const failed = openList(oma, 'list-failed', world)
    await failed.do(LISTS.failed)
    await failed.do(LISTS.failed.map((step) => step.id === 'C' ? { ...step, description: 'say not yet' } : step))
    const half = openList(oma, 'list-half', world)
    handIn(half.do(LISTS.half, { id: 'l-1' }))
    await ask('list-half', 'step')
    await ask('list-half/clerk', 'helper')
    await until('it is at work', async () => (await half.state()).calls.some(({ tool }) => tool === 'work'))

    // And goals of which a lead makes lists.
    const goal = open('goal')
    handIn(goal.do(GOALS.first, { id: 'g-1' }))
    await until('a step is at work, and the lead has said so', async () => await stepsOf(goal) === 'A done, B working' && (await goal.state()).calls.length === 1 && await answers(goal) === 1)
    handIn(goal.do(GOALS.second, { id: 'g-2' }))
    await until('the lead has said that this has to wait', async () => await answers(goal) === 2)
    await open('goal-failed').do(GOALS.failed, { id: 'g-1' })
    const twice = open('goal-twice')
    handIn(twice.do(GOALS.twice, { id: 'g-1' }))
    await until('it is at the second list', async () => await stepsOf(twice) === 'N working' && (await twice.state()).calls.length === 1 && await answers(twice) === 2)
    handIn(open('goal-plan').do(GOALS.plan, { id: 'g-1' }))
    await ask('goal-plan')
    await rests(open('goal-plan'))

    handIn(open('unwanted').do('call start {"name":"clerk","words":"call work {\\"stuck\\":true}"}', { id: 'w-1' }))
    await until('it has sent somebody out', async () => (await open('unwanted').history()).items.some(({ kind }) => kind === 'answer'))
    await until('who is at work', async () => (await open('unwanted/clerk').state()).calls.length === 1)

    // And words that the model has not seen yet.
    const busy = open('busy')
    await busy.say('call read {} > read {}; work {"stuck":true}', { id: 'm-1' })
    await until('it is at work', async () => (await busy.state()).calls.some(({ tool }) => tool === 'work') && (await busy.history()).items.filter(({ kind }) => kind === 'tool').length === 2)
    await busy.note('an aside', { id: 'n-1' })
    await busy.say('say that, too', { id: 'm-2', data: { urgent: true } })
    await busy.say('say later', { id: 'm-3', after: true })
  },

  // What is not as plain as that, and what has to end at just the right moment.
  async ({ oma, world, open, requests }) => {
    await does(open('thought'), 'call photo {}')
    await does(open('thought'), 'think deep')
    await does(open('failed'), 'fail')

    const cut = open('cut')
    await cut.say('begin half of it')
    await until('half of it is there', async () => (await cut.state()).text === 'half of it')
    await cut.stop()
    const list = openList(oma, 'list-stopped', world)
    handIn(list.do(LISTS.stopped, { id: 'l-1' }))
    await until('a step is at work', async () => (await list.state()).calls.length === 1)
    await list.stop()
    // The lead has something else to do since, and the steps stand still.
    const goal = open('goal-stopped')
    handIn(goal.do(GOALS.first, { id: 'g-1' }))
    await until('a step is at work, and the lead has said so', async () => await stepsOf(goal) === 'A done, B working' && (await goal.state()).calls.length === 1 && await answers(goal) === 1)
    await goal.stop()
    await does(goal, 'say hello')

    // Two letters are on their way.
    for (const [name, to] of [['sending', 'the bank'], ['found', 'the neighbour']] as const) {
      await does(open(name), `call send ${JSON.stringify({ to, stuck: true })}`)
      await oma.approve((await asked(oma, name, to)).id, { by: ANN })
      await until('it is on its way', async () => (await asked(oma, name, to)).state === 'doing')
    }

    // Each request is made after all before it is stored.
    const then = requests()
    await open('misfit').say('say nonsense >> {"total":4}')
    await open('last').say('say nearly')
    await until('both are asked once more', () => requests() === then + 4)
    await open('reviewed').say('say this far')
    await until('the program is asked about that', () => world.reviewed)
    await open('lost').say('call work {"stuck":true} >> found out')
    await until('it is at work', async () => (await open('lost').state()).calls.length === 1)
    const now = requests()
    const midway = openList(oma, 'list-midway', world)
    handIn(midway.do(LISTS.midway, { id: 'l-1' }))
    await until('all steps have got that far', async () => requests() === now + 7 && (await midway.state()).calls.length === 1)
  },

  // Nobody knows by now whether some of the letters have arrived, and somebody has found that out for one. Nor whether some tools have done what they were to. Somebody does not want something any more, and who was sent out for it is not there to hear of that. And this one ends as it should.
  async ({ oma, open, requests }) => {
    open('lost')
    open('list-midway')
    await until('the models have heard that nobody knows', () => requests() === 5)
    for (const name of ['asks', 'found']) open(name)
    for (const name of ['asks', 'found']) await until('nobody knows', async () => (await oma.asks({ session: name })).items.some(({ state }) => state === 'unsure'))
    await oma.alreadyDone((await asked(oma, 'found', 'the neighbour')).id, { by: BO, note: 'They have it.' })
    await until('the model has heard of that', async () => await answers(open('found')) === 2)
    const unwanted = new AbortController()
    const given = open('unwanted').do('any words', { id: 'w-1', abortSignal: unwanted.signal })
    await open('unwanted').state()
    unwanted.abort(new Error('We have changed our minds.'))
    await given
    const closed = open('closed')
    await closed.say('call read {"stuck":true}')
    await until('it is at work', async () => (await closed.state()).calls.length === 1)
    await oma.close()
  },

  // Two that take the program down whenever they are there.
  ...Array.from({ length: 5 }, () => async ({ oma, world, open, requests }: Program): Promise<void> => {
    const crashed = open('crashed')
    const list = openList(oma, 'list-crashed', world)
    if ((await crashed.history()).items.length === 0) {
      await crashed.say('silence')
      handIn(list.do(LISTS.crashed))
    }
    await until('both models are asked', () => requests() === 2)
  }),
  // They are given up, and somebody has changed what was wrong with one of them.
  async ({ oma, world, open }) => {
    const list = openList(oma, 'list-crashed', world)
    for (const session of [open('crashed'), list]) await until('it is given up', async () => (await session.state()).doing === 'failed')
    await list.do(LISTS.crashed.map((step) => ({ ...step, description: 'say no more of that' })))
  },
]

// ---------------------------------------------------------------------------
// One after the other
// ---------------------------------------------------------------------------

async function live(file: string, origin: string, which: number): Promise<void> {
  const oma = new OpenMultiAgent({ store: file, onAsk: () => {} }, { retryDelaysMs: [] })
  const world = { model: { origin }, stuck: true, reviewed: false, reviews: () => { world.reviewed = true } }
  let requests = 0
  const { fetch } = globalThis
  globalThis.fetch = (...given) => {
    requests++
    return fetch(...given)
  }
  await PROGRAMS[which]!({ oma, world, requests: () => requests, open: (name) => openOne(oma, name, world) })
  console.log('ready')
  // Until it is killed.
  setInterval(() => {}, 1_000)
}

async function make(file: string): Promise<void> {
  if (existsSync(file)) throw new Error(`${file} is there already.`)
  const model = await startModel(obeys(false))
  for (const which of PROGRAMS.keys()) {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), file, model.origin, String(which)], { stdio: ['ignore', 'pipe', 'inherit'] })
    const gone = once(child, 'exit')
    const ready = once(createInterface({ input: child.stdout }), 'line')
    if (await Promise.race([ready.then(() => true), gone.then(() => false)]) === false) throw new Error(`Program ${which} has failed.`)
    child.kill('SIGKILL')
    await gone
  }
  await model.close()
  // Into one file, as it is when nobody has it open.
  const db = new DatabaseSync(file)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  console.log(`${file}: ${statSync(file).size} bytes`)
}

const [file, origin, which] = process.argv.slice(2)
if (file === undefined) throw new Error('Which file?')
if (origin !== undefined) await live(file, origin, Number(which))
else await make(file)
