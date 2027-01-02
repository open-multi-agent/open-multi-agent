/**
 * Behavioral contract for `SessionStore` implementations.
 *
 * The store is internal, so unlike the other contract suites this one imports
 * from `src/session/` rather than from the public barrel. What a store owes
 * across processes (locking, surviving a kill, upgrading) is not here: it
 * depends on the backend, and for SQLite is in `session-store-sqlite.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  ListRecord, NewAsk, NewEntry, SessionChange, SessionStore, StepChange, StepRecord,
} from '../../src/session/store.js'
import type { InFlightTaskCheckpoint, LLMMessage } from '../../src/types.js'
import { applied, history } from './session-store-kit.js'

export interface SessionStoreContractOptions {
  /** Close `store` and open what it kept again. Only for stores that outlive the process. */
  readonly reopen?: (store: SessionStore) => Promise<SessionStore>
}

/** Strings that break quoting, C strings, UTF-8, or objects used as maps. */
export const AWKWARD = [
  '',
  ' ',
  `it's "quoted" \\ ; DROP TABLE session; --`,
  'line\nbreak\r\n\ttab',
  '👩‍👩‍👧 合同 é',
  'before\0after',
  '\0',
  'lone \ud83d surrogate',
  'lone \ud83e surrogate',
  '__proto__',
  'constructor',
  '%_*?',
]

const LONG = '合同 contract 📄\n'.repeat(4_700).slice(0, 60_000)

const PICTURE = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo'.repeat(500) },
} as const

const text = (role: 'user' | 'assistant', words: string): LLMMessage =>
  ({ role, content: [{ type: 'text', text: words }] })

const said = (words: string): NewEntry => ({ kind: 'said', words })

const asking = (id: string, more: Partial<NewAsk> = {}): NewAsk =>
  ({ id, tool: 'send', plan: { to: id }, round: 1, own: false, at: 5, ...more })

export function runSessionStoreContractSuite(
  name: string,
  createStore: () => Promise<SessionStore>,
  options: SessionStoreContractOptions = {},
): void {
  describe(`${name} SessionStore contract`, () => {
    let store: SessionStore

    beforeEach(async () => {
      store = await createStore()
    })

    afterEach(async () => {
      await store.close()
    })

    /** Everything the store will say about these sessions. */
    const everything = async (...sessions: string[]): Promise<unknown> => ({
      sessions: await store.sessions(),
      each: await Promise.all(sessions.map(async (session) => ({
        session: await store.load(session),
        entries: await history(store, session),
      }))),
      asks: await store.asks({ all: true }),
    })

    // -----------------------------------------------------------------------
    // Sessions
    // -----------------------------------------------------------------------

    it('knows nothing about a session nobody has written to', async () => {
      expect(await store.load('nobody')).toBeUndefined()
      expect(await store.entries('nobody')).toEqual({ items: [] })
      expect(await store.receipt('nobody', 'id')).toBeUndefined()
      expect(await store.sessions()).toEqual([])
      expect(await store.sessions({ parent: 'nobody' })).toEqual([])
      expect(await store.ask('nothing')).toBeUndefined()
      expect(await store.asks({ all: true, session: 'nobody' })).toEqual({ items: [] })
    })

    it('creates a session with the first change to it, and overwrites only what a change names', async () => {
      const before = Date.now()
      await store.commit([{ session: 'a' }])
      const { record } = (await store.load('a'))!
      expect(record).toEqual({
        name: 'a',
        createdAt: expect.any(Number),
        stopped: false,
        closedCleanly: false,
        crashes: 0,
        spent: { input_tokens: 0, output_tokens: 0 },
      })
      expect(record.createdAt).toBeGreaterThanOrEqual(before)
      expect(record.createdAt).toBeLessThanOrEqual(Date.now())

      const error = { kind: 'provider', message: 'overloaded\0', httpStatus: 529 } as const
      const spent = { input_tokens: 1_200, output_tokens: 80, cache_read_input_tokens: 900 }
      await store.commit([{ session: 'a', state: { stopped: true, crashes: 3, error, spent } }])
      await store.commit([{ session: 'a', state: { closedCleanly: true } }])
      expect((await store.load('a'))!.record)
        .toEqual({ ...record, stopped: true, closedCleanly: true, crashes: 3, error, spent })

      await store.commit([{ session: 'a', state: { stopped: false, error: null } }])
      expect((await store.load('a'))!.record)
        .toEqual({ ...record, closedCleanly: true, crashes: 3, spent })
    })

    it('remembers who started a session, for good', async () => {
      await store.commit([{ session: 'main' }, { session: 'job', parent: 'main' }])
      await store.commit([{ session: 'job', parent: 'main', state: { crashes: 1 } }])
      expect((await store.load('job'))!.record).toMatchObject({ parent: 'main', crashes: 1 })
      expect((await store.load('main'))!.record).not.toHaveProperty('parent')

      const invalid = { code: 'SESSION_STORE_INVALID' }
      await expect(store.commit([{ session: 'job', parent: 'other' }])).rejects.toMatchObject(invalid)
      await expect(store.commit([{ session: 'main', parent: 'job' }])).rejects.toMatchObject(invalid)
      await expect(store.commit([{ session: 'new', parent: 'nobody' }])).rejects.toMatchObject(invalid)
      await expect(store.commit([{ session: 'new', parent: 'new' }])).rejects.toMatchObject(invalid)
      expect(await store.load('new')).toBeUndefined()
    })

    it('lists sessions by who started them and by whether work is left', async () => {
      const state = { taskId: 't', assignee: 'a', phase: 'awaiting_model', turns: 0, tokenUsage: { input_tokens: 0, output_tokens: 0 } } as const
      const { queued } = applied(await store.commit([
        { session: 'main', entries: [said('hello')] },
        { session: 'working', parent: 'main', loop: { state } },
        { session: 'spoken to', parent: 'main', enqueue: [{ kind: 'said', words: 'go' }] },
        { session: 'only noted', enqueue: [{ kind: 'note', words: 'by the way' }] },
        { session: 'stopped', state: { stopped: true }, loop: { state } },
      ]))
      const names = async (filter?: Parameters<SessionStore['sessions']>[0]): Promise<string[]> =>
        (await store.sessions(filter)).map((record) => record.name)

      expect(await names()).toEqual(['main', 'working', 'spoken to', 'only noted', 'stopped'])
      expect(await names({ unfinished: true })).toEqual(['working', 'spoken to', 'stopped'])
      expect(await names({ parent: 'main' })).toEqual(['working', 'spoken to'])

      await store.commit([
        { session: 'working', loop: null },
        { session: 'spoken to', dequeue: [queued[0]!] },
      ])
      expect(await names({ unfinished: true })).toEqual(['stopped'])
      expect(await names({ unfinished: true, parent: 'main' })).toEqual([])
    })

    it('lists all that are related by one having started the other, whoever of them is named', async () => {
      await store.commit([
        { session: 'main' }, { session: 'other' }, { session: 'a', parent: 'main' }, { session: 'x', parent: 'other' },
        { session: 'b', parent: 'main', state: { stopped: true } }, { session: 'a of a', parent: 'a', enqueue: [said('go')] },
      ])
      await store.commit([{ session: 'last', parent: 'a of a' }, { session: 'alone' }])
      const names = async (filter: Parameters<SessionStore['sessions']>[0]): Promise<string[]> =>
        (await store.sessions(filter)).map((record) => record.name)
      for (const family of ['main', 'a', 'b', 'a of a', 'last']) {
        expect(await names({ family }), family).toEqual(['main', 'a', 'b', 'a of a', 'last'])
      }
      expect(await names({ family: 'x' })).toEqual(['other', 'x'])
      expect(await names({ family: 'alone' })).toEqual(['alone'])
      expect(await names({ family: 'nobody' })).toEqual([])
      expect(await names({ family: 'last', parent: 'main' })).toEqual(['a', 'b'])
      expect(await names({ family: 'b', unfinished: true })).toEqual(['a of a'])
      expect(await store.sessions({ family: 'alone' })).toEqual([(await store.load('alone'))!.record])
    })

    it('keeps what a session may spend until that is changed, or lifted', async () => {
      await store.commit([{ session: 'a', state: { budget: 5_000 } }])
      await store.commit([{ session: 'a', state: { crashes: 1 } }])
      expect((await store.load('a'))!.record).toMatchObject({ budget: 5_000, crashes: 1 })
      await store.commit([{ session: 'a', state: { budget: 0.5 } }])
      expect((await store.sessions())[0]!.budget).toBe(0.5)
      for (const budget of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(store.commit([{ session: 'a', state: { budget } }])).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
      }
      expect((await store.load('a'))!.record.budget).toBe(0.5)
      await store.commit([{ session: 'a', state: { budget: null } }])
      expect((await store.load('a'))!.record).not.toHaveProperty('budget')
    })

    it('keeps the work that a session has at hand, and has something left to do when somebody can ask for it', async () => {
      const before = { input_tokens: 5, output_tokens: 1 }
      const work = [
        { id: AWKWARD[2]!, named: true, words: '"plan it"', before, job: 'call c-1', inHand: true, asks: ['a-1'], shared: ['a-1'], jobs: [] },
        { id: 'nameless', words: '"look at it"', before, inHand: false, asks: [], jobs: [{ session: 'a/b', key: 'words w-1' }] },
      ]
      await store.commit([{ session: 'a', state: { work } }, { session: 'b', state: { work: [work[1]!] } }, { session: 'c' }])
      await store.commit([{ session: 'a', state: { crashes: 1 } }])
      expect((await store.load('a'))!.record).toMatchObject({ work, crashes: 1 })
      expect((await store.load('c'))!.record).not.toHaveProperty('work')
      const unfinished = async (): Promise<string[]> => (await store.sessions({ unfinished: true })).map((record) => record.name)
      expect(await unfinished()).toEqual(['a'])
      await store.commit([{ session: 'a', state: { work: [] } }])
      expect(await unfinished()).toEqual([])
      expect((await store.load('a'))!.record).not.toHaveProperty('work')
    })

    it('keeps what others need not do any more, which is nothing to do for the session itself', async () => {
      const calledOff = [{ session: `a/${AWKWARD[2]!}`, key: 'call c-1' }]
      await store.commit([{ session: 'a', state: { calledOff } }, { session: 'b', state: { stopped: true } }])
      await store.commit([{ session: 'a', state: { crashes: 1 } }])
      expect(await store.sessions()).toMatchObject([{ name: 'a', calledOff, crashes: 1 }, { name: 'b' }])
      expect((await store.load('b'))!.record).not.toHaveProperty('calledOff')
      expect(await store.sessions({ unfinished: true })).toEqual([])
      await store.commit([{ session: 'a', state: { calledOff: [] } }])
      expect((await store.load('a'))!.record).not.toHaveProperty('calledOff')
    })

    // -----------------------------------------------------------------------
    // One commit
    // -----------------------------------------------------------------------

    it('stores all of a commit or none of it, whatever is wrong and wherever', async () => {
      const state = { taskId: 't', assignee: 'a', phase: 'awaiting_model', turns: 1, tokenUsage: { input_tokens: 5, output_tokens: 5 } } as const
      const first = applied(await store.commit([
        {
          session: 'a',
          claim: 'id-1',
          state: { crashes: 1 },
          entries: [said('one')],
          enqueue: [said('waiting')],
          context: { from: 0, items: [text('user', 'one'), text('assistant', 'two')] },
          loop: { state, messages: { from: 0, items: [text('assistant', 'two')] } },
          newAsks: [asking('open'), asking('settled')],
          acts: [{ id: 'act', begun: false, tries: 1, system: 's' }],
        },
        { session: 'b', parent: 'a', entries: [said('of b')], enqueue: [said('of b')], newAsks: [asking('of b')] },
      ]))
      await store.commit([{ session: 'a', asks: [{ id: 'settled', state: 'refused' }] }])
      const before = await everything('a', 'b')

      const good: SessionChange = {
        session: 'a',
        claim: 'id-2',
        release: ['id-1'],
        state: { stopped: true, crashes: 9 },
        dequeue: [first.queued[0]!],
        enqueue: [said('more')],
        entries: [said('two'), said('three')],
        context: { from: 1, items: [] },
        loop: null,
        newAsks: [asking('new')],
        asks: [{ id: 'open', state: 'doing', answer: { kind: 'approved', at: 6 } }],
        acts: [{ id: 'open', begun: true, tries: 2, system: 's' }],
        over: ['act'],
      }
      const bad: Record<string, SessionChange> = {
        'a number that is not on the queue': { session: 'a', dequeue: [999] },
        'a number on the queue of another session': { session: 'a', dequeue: [first.queued[1]!] },
        'the same number twice': { session: 'b', dequeue: [first.queued[1]!, first.queued[1]!] },
        'a gap in the context': { session: 'a', context: { from: 7, items: [text('user', 'x')] } },
        'a parent that is not there': { session: 'c', parent: 'nobody' },
        'an id claimed twice': { session: 'a', claim: 'id-2' },
        'a result for an id nobody claimed': { session: 'b', results: [{ key: 'x', result: 1 }] },
        'the release of an id nobody claimed': { session: 'b', release: ['x'] },
        'data that JSON cannot hold': { session: 'b', entries: [{ kind: 'note', data: new Map() }] },
        'a count that is not a number': { session: 'b', state: { crashes: Number.NaN } },
        'a time that is not a whole number': { session: 'b', entries: [{ kind: 'note', at: 1.5 }] },
        'an ask that is there already': { session: 'b', newAsks: [asking('settled')] },
        'the same ask twice': { session: 'b', newAsks: [asking('x'), asking('x')] },
        'a change of an ask nobody has handed in': { session: 'b', asks: [{ id: 'x', state: 'refused' }] },
        'a change of an ask of another session': { session: 'b', asks: [{ id: 'open', state: 'refused' }] },
        'a change of an ask that is settled': { session: 'a', asks: [{ id: 'settled', state: 'doing' }] },
        'the end of an act that there is not': { session: 'b', over: ['act'] },
      }
      for (const [what, change] of Object.entries(bad)) {
        for (const changes of [[good, { session: 'new' }, change], [change, good]]) {
          await expect(store.commit(changes), what)
            .rejects.toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_INVALID' })
          expect(await everything('a', 'b'), what).toEqual(before)
        }
      }

      // A commit that failed has not used up any numbers that were seen, and the store goes on.
      const next = applied(await store.commit([good]))
      expect(Math.min(...next.entries)).toBeGreaterThan(Math.max(...first.entries))
      expect((await history(store, 'a')).map((entry) => entry.words)).toEqual(['one', 'two', 'three'])
      const after = (await store.load('a'))!
      expect(after).toMatchObject({ record: { stopped: true, crashes: 9 }, context: [text('user', 'one')] })
      expect(after.queue.map((item) => item.words)).toEqual(['more'])
      expect(after).not.toHaveProperty('loop')
      expect(after.asks.map(({ id, state }) => [id, state])).toEqual([['open', 'doing'], ['new', 'waiting']])
      expect(after.acts).toEqual(good.acts)
    })

    it('keeps commits made at the same time whole and in order', async () => {
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
        store.commit([{ session: i % 2 ? 'odd' : 'even', entries: [said(`${i}a`), said(`${i}b`)] }])))
      const numbers = results.flatMap((result) => applied(result).entries)
      expect(numbers).toEqual([...new Set(numbers)].sort((x, y) => x - y))
      expect((await history(store, 'odd')).map((entry) => entry.words))
        .toEqual(Array.from({ length: 30 }, (_, i) => i).filter((i) => i % 2).flatMap((i) => [`${i}a`, `${i}b`]))
    })

    // -----------------------------------------------------------------------
    // History
    // -----------------------------------------------------------------------

    it('gives every kind of entry back as it came', async () => {
      const entries: NewEntry[] = [
        { kind: 'said', at: 1_700_000_000_000, key: 'm-17', words: [{ type: 'text', text: 'look' }, PICTURE], data: { files: ['a.pdf'] } },
        { kind: 'note', words: 'the template changed', data: null },
        { kind: 'answer', words: '' },
        {
          kind: 'tool',
          step: 'changes',
          words: [
            { type: 'text', text: 'for the model' },
            { type: 'file', filename: 'q.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
          ],
          data: { forTheScreen: [1, 2.5, -3e-7, true, null, { deep: [[], {}] }] },
          detail: { tool: 'read', input: { path: 'q.pdf' }, callId: 'c-1', isError: false },
        },
        { kind: 'ask' },
        { kind: 'summary', words: LONG },
        { kind: 'fresh' },
        { kind: 'stopped', data: false },
      ]
      const before = Date.now()
      const { entries: numbers } = applied(await store.commit([{ session: 'a', entries }]))
      const stored = await history(store, 'a')
      expect(stored).toEqual(entries.map((entry, i) => ({ at: expect.any(Number), ...entry, id: numbers[i] })))
      expect(stored[0]!.at).toBe(1_700_000_000_000)
      expect(stored[1]!.at).toBeGreaterThanOrEqual(before)
      expect(stored[2]).not.toHaveProperty('step')
      expect(stored[2]).not.toHaveProperty('data')
      expect(stored[5]!.words).toHaveLength(60_000)
    })

    it('pages back from the newest entry without missing or repeating one', async () => {
      const mine: number[] = []
      for (let i = 0; i < 25; i++) {
        const result = applied(await store.commit([
          { session: 'mine', entries: [said(`${i}`)] },
          { session: 'other', entries: [said('not mine')] },
        ]))
        mine.push(result.entries[0]!)
      }
      expect(mine).toEqual([...new Set(mine)].sort((x, y) => x - y))

      const newest = await store.entries('mine', { limit: 4 })
      expect(newest.items.map((entry) => entry.id)).toEqual(mine.slice(-4).reverse())
      // What is added in the meantime does not move the pages behind it.
      await store.commit([{ session: 'mine', entries: [said('later')] }])
      const seen = [...newest.items]
      for (let { earlier } = newest; earlier !== undefined;) {
        const page = await store.entries('mine', { before: earlier, limit: 4 })
        expect(page.items.length).toBeGreaterThan(0)
        seen.push(...page.items)
        earlier = page.earlier
      }
      expect(seen.map((entry) => entry.id)).toEqual([...mine].reverse())
      expect(seen.map((entry) => entry.words)).toEqual(mine.map((_, i) => `${i}`).reverse())

      const whole = await store.entries('mine', { limit: 26 })
      expect(whole.items).toHaveLength(26)
      expect(whole).not.toHaveProperty('earlier')
      expect(await store.entries('mine', { before: mine[0]! })).toEqual({ items: [] })
      for (const page of [{ limit: 0 }, { limit: -1 }, { limit: 1.5 }, { before: Number.NaN }]) {
        await expect(store.entries('mine', page)).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
      }
    })

    it('gives 100 entries at a time unless told otherwise', async () => {
      await store.commit([{ session: 'a', entries: Array.from({ length: 101 }, (_, i) => said(`${i}`)) }])
      const page = await store.entries('a')
      expect(page.items.map((entry) => entry.words)).toEqual(Array.from({ length: 100 }, (_, i) => `${100 - i}`))
      const last = await store.entries('a', { before: page.earlier! })
      expect(last.items.map((entry) => entry.words)).toEqual(['0'])
      expect(last).not.toHaveProperty('earlier')
    })

    // -----------------------------------------------------------------------
    // Ids of the caller
    // -----------------------------------------------------------------------

    it('takes an id once in each session, and does nothing the second time', async () => {
      await store.commit([{ session: 'a', claim: 'm-1', enqueue: [said('once')] }])
      const before = await everything('a', 'b')

      const again = await store.commit([
        { session: 'b', enqueue: [said('goes with it')] },
        { session: 'a', claim: 'm-1', enqueue: [said('twice')], state: { stopped: true } },
      ], { flush: true })
      expect(again).toEqual({ applied: false, receipt: { session: 'a', key: 'm-1', at: expect.any(Number) } })
      expect(await everything('a', 'b')).toEqual(before)

      expect((await store.commit([{ session: 'b', claim: 'm-1', enqueue: [said('mine')] }])).applied).toBe(true)
      expect(await store.receipt('a', 'm-2')).toBeUndefined()
    })

    it('gives back what came of an id', async () => {
      await store.commit([{ session: 'a', claim: 'job' }])
      expect(await store.receipt('a', 'job')).not.toHaveProperty('result')

      const result = { ok: true, output: LONG, structured: { yen: 1_200 }, tokens: { input_tokens: 1, output_tokens: 2 } }
      await store.commit([{ session: 'a', results: [{ key: 'job', result }] }])
      const receipt = { session: 'a', key: 'job', at: expect.any(Number), result }
      expect(await store.receipt('a', 'job')).toEqual(receipt)
      expect(await store.commit([{ session: 'a', claim: 'job' }])).toEqual({ applied: false, receipt })

      await store.commit([{ session: 'a', claim: 'nothing', results: [{ key: 'nothing', result: null }] }])
      expect(await store.receipt('a', 'nothing')).toMatchObject({ result: null })
    })

    it('takes an id again after it was released', async () => {
      const { queued } = applied(await store.commit([{ session: 'a', claim: 'm-1', enqueue: [said('first')] }]))
      await store.commit([{ session: 'a', dequeue: queued, release: ['m-1'] }])
      expect(await store.receipt('a', 'm-1')).toBeUndefined()
      expect((await store.commit([{ session: 'a', claim: 'm-1', enqueue: [said('second')] }])).applied).toBe(true)
      expect((await store.load('a'))!.queue.map((item) => item.words)).toEqual(['second'])
    })

    // -----------------------------------------------------------------------
    // What the model has not seen
    // -----------------------------------------------------------------------

    it('hands queued words back as they came, in order', async () => {
      const words = [{ type: 'text', text: 'see' }, PICTURE] as const
      const given = [
        { kind: 'said', key: 'm-1', at: 5, words, data: { files: [{ name: 'a\0b' }] } },
        { kind: 'said', words: LONG, after: true },
        { kind: 'note', words: 'noted', step: 's', detail: { from: 'job' } },
      ] as const
      const first = applied(await store.commit([{ session: 'a', enqueue: given.slice(0, 2) }]))
      const second = applied(await store.commit([{ session: 'a', enqueue: given.slice(2) }]))
      const numbers = [...first.queued, ...second.queued]

      const queue = (await store.load('a'))!.queue
      expect(queue).toEqual(given.map((item, i) =>
        ({ at: expect.any(Number), after: false, ...item, id: numbers[i] })))

      // The model has seen the first one: off the queue and into the history at once.
      const { id, after, ...seen } = queue[0]!
      await store.commit([{ session: 'a', dequeue: [id], entries: [seen] }])
      expect(after).toBe(false)
      expect(await history(store, 'a')).toEqual([{ ...given[0], id: expect.any(Number) }])
      expect((await store.load('a'))!.queue.map((item) => item.id)).toEqual(numbers.slice(1))

      // Its number is not given to anybody else.
      await store.commit([{ session: 'a', dequeue: numbers.slice(1) }])
      const later = applied(await store.commit([{ session: 'a', enqueue: [said('later')] }]))
      expect(later.queued[0]).toBeGreaterThan(Math.max(...numbers))
    })

    // -----------------------------------------------------------------------
    // What waits for a person
    // -----------------------------------------------------------------------

    it('gives an ask back as it was handed in, with every answer and with what came of it', async () => {
      const plan = { to: 'lin', body: [LONG, { ['__proto__']: null, nested: [1.5, true] }], empty: {} }
      const full = asking('one', { plan, own: true, round: 12, reason: 'a\0b', data: { risk: [2] }, at: 1_700_000_000_000 })
      await store.commit([{ session: 'a', newAsks: [full] }, { session: 'a', newAsks: [asking('two')] }])
      const waiting = { session: 'a', state: 'waiting', answers: [] }
      const loaded = async () => (await store.load('a'))!.asks
      expect(await loaded()).toEqual([{ ...full, ...waiting }, { ...asking('two'), ...waiting }])
      expect(await store.ask('one')).toEqual({ ...full, ...waiting })
      expect(await store.asks()).toEqual({ items: [{ ...asking('two'), ...waiting }, { ...full, ...waiting }] })

      const answers = [
        { kind: 'approved', at: 7, by: { id: 'u-1', name: 'Lin' }, note: '' },
        { kind: 'cancelled', at: 8 },
        { kind: 'already done', at: 9, by: { id: 'u-2' }, note: LONG },
      ] as const
      await store.commit([{ session: 'a', asks: [{ id: 'one', state: 'doing', answer: answers[0] }] }])
      await store.commit([{ session: 'a', asks: [{ id: 'one', state: 'doing', answer: answers[1] }] }])
      const result = { at: 10, words: [{ type: 'text', text: 'half of it' }], data: { part: 1 } } as const
      await store.commit([{ session: 'a', asks: [{ id: 'one', state: 'unsure', result }] }])
      expect((await loaded())[0]).toEqual({ ...full, session: 'a', state: 'unsure', answers: answers.slice(0, 2), result })

      // It is settled now, so nobody has to go on with it. But it can still be looked up.
      await store.commit([{ session: 'a', asks: [{ id: 'one', state: 'done', answer: answers[2] }] }])
      expect((await loaded()).map(({ id }) => id)).toEqual(['two'])
      expect(await store.ask('one')).toEqual({ ...full, session: 'a', state: 'done', answers, result })
    })

    it('has those that are not settled apart from all there ever were', async () => {
      const states = ['waiting', 'doing', 'done', 'failed', 'refused', 'cancelled', 'unsure'] as const
      await store.commit([{ session: 'a', newAsks: states.map((state) => asking(state)) }])
      await store.commit([{ session: 'a', asks: states.slice(1).map((state) => ({ id: state, state })) }])
      const ids = async (page?: Parameters<SessionStore['asks']>[0]) => (await store.asks(page)).items.map(({ id }) => id)
      expect(await ids()).toEqual(['unsure', 'doing', 'waiting'])
      expect(await ids({ all: true })).toEqual([...states].reverse())
      expect((await store.load('a'))!.asks.map(({ id }) => id)).toEqual(['waiting', 'doing', 'unsure'])
    })

    it('pages back through the asks of one session or of all, without missing or repeating one', async () => {
      for (let i = 0; i < 9; i++) {
        await store.commit([{ session: i % 3 ? 'a' : 'b', newAsks: [asking(`${i}`)] }])
        if (i % 2) await store.commit([{ session: i % 3 ? 'a' : 'b', asks: [{ id: `${i}`, state: 'refused' }] }])
      }
      const pages = async (filter: Parameters<SessionStore['asks']>[0]): Promise<string[][]> => {
        const seen: string[][] = []
        for (let before: number | undefined; ;) {
          const { items, earlier } = await store.asks({ ...filter, before, limit: 2 })
          seen.push(items.map(({ id }) => id))
          // What is handed in meanwhile does not move the pages behind it.
          if (seen.length === 1) await store.commit([{ session: 'a', newAsks: [asking(JSON.stringify(filter))] }])
          if (earlier === undefined) return seen
          before = earlier
        }
      }
      expect(await pages({ all: true })).toEqual([['8', '7'], ['6', '5'], ['4', '3'], ['2', '1'], ['0']])
      expect(await pages({ session: 'b' })).toEqual([['6', '0']])
      expect(await pages({ session: 'b', all: true })).toEqual([['6', '3'], ['0']])
      expect((await pages({})).flat()).toEqual(['{"session":"b","all":true}', '{"session":"b"}', '{"all":true}', '8', '6', '4', '2', '0'])
      for (const page of [{ limit: 0 }, { before: -1 }]) {
        await expect(store.asks(page)).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
      }
      await store.commit([{ session: 'c', newAsks: Array.from({ length: 101 }, (_, i) => asking(`c${i}`)) }])
      const { items, earlier } = await store.asks({ session: 'c' })
      expect([items.length, (await store.asks({ session: 'c', before: earlier })).items.map(({ id }) => id)]).toEqual([100, ['c0']])
    })

    it('knows which sessions have asked something that is not settled, and that they have work left', async () => {
      await store.commit([
        { session: 'asks', newAsks: [asking('1')] },
        { session: 'did', parent: 'asks', newAsks: [asking('2')], asks: [{ id: '2', state: 'refused' }] },
        { session: 'asks too', parent: 'asks', state: { stopped: true }, newAsks: [asking('3')], asks: [{ id: '3', state: 'unsure' }] },
        { session: 'spoken to', enqueue: [said('go')] },
      ])
      const names = async (filter: Parameters<SessionStore['sessions']>[0]): Promise<string[]> =>
        (await store.sessions(filter)).map(({ name }) => name)
      expect(await names({ asking: true })).toEqual(['asks', 'asks too'])
      expect(await names({ unfinished: true })).toEqual(['asks', 'asks too', 'spoken to'])
      expect(await names({ asking: true, unfinished: true, parent: 'asks' })).toEqual(['asks too'])
    })

    it('keeps an act under its id until it is over, in each session apart', async () => {
      const act = (id: string, begun = false, tries = 1) => ({ id, begun, tries, system: 'a\0b' })
      const acts = async (session: string) => (await store.load(session))!.acts
      await store.commit([{ session: 'a', acts: [act('1'), act('2')] }, { session: 'b', acts: [act('1', true, 5)] }])
      await store.commit([{ session: 'a', acts: [act('1', true, 2)] }])
      expect(new Set(await acts('a'))).toEqual(new Set([act('1', true, 2), act('2')]))
      await store.commit([{ session: 'a', over: ['1'] }])
      expect([await acts('a'), await acts('b')]).toEqual([[act('2')], [act('1', true, 5)]])
      // One that begins and is over in the same change leaves nothing.
      await store.commit([{ session: 'b', acts: [act('3')], over: ['3', '1'] }])
      expect(await acts('b')).toEqual([])
    })

    // -----------------------------------------------------------------------
    // Lists of steps
    // -----------------------------------------------------------------------

    const list = (more: Partial<ListRecord> = {}): ListRecord =>
      ({ id: 'l-1', named: true, state: 'working', before: { input_tokens: 1, output_tokens: 2 }, ...more })
    const step = (id: string, more: Partial<StepRecord> = {}): StepRecord =>
      ({ step: { id, title: `The ${id}`, description: 'do it', assignee: 'p', state: 'waiting' }, ...more })

    it('keeps one list of steps in their order, and overwrites only what a change names', async () => {
      const names = ['z', AWKWARD[2]!, 'a']
      await store.commit([{ session: 's', newList: { list: list(), steps: names.map((id) => step(id)) } }, { session: 'other' }])
      const call = { callId: 'c', agent: 'p', tool: 'send', input: { ['__proto__']: 1 } }
      const working = step(names[1]!, { crashes: 2, calls: [call], did: true, lost: ['send'] })
      await store.commit([{ session: 's', steps: [working] }])
      const jobs = [{ session: 's/b', key: 'words w-1' }]
      await store.commit([{ session: 's', list: list({ state: 'stopped', jobs }) }])
      const all = names.map((id) => ({ ...step(id), talks: [] }))
      expect((await store.load('s'))!.list).toEqual({ ...list({ state: 'stopped', jobs }), steps: [all[0], { ...working, talks: [] }, all[2]] })
      // A step is replaced as a whole.
      await store.commit([{ session: 's', steps: [step(names[1]!)] }])
      expect((await store.load('s'))!.list!.steps).toEqual(all)
      expect(await store.load('other')).not.toHaveProperty('list')
    })

    it('keeps each conversation of a step message by message', async () => {
      const talks = async (): Promise<unknown> => (await store.load('s'))!.list!.steps.map((one) =>
        one.talks.map((talk) => talk.map(({ content }) => content.map((block) => block.type === 'text' ? block.text : block.type).join())))
      const change = (id: string, ...spliced: NonNullable<StepChange['talks']>): SessionChange => ({ session: 's', steps: [{ ...step(id), talks: spliced }] })
      await store.commit([{ session: 's', newList: { list: list(), steps: [step('a'), step('b')] } }])
      await store.commit([change('a', { run: 0, from: 0, items: [text('user', 'one'), text('assistant', LONG)] })])
      await store.commit([change('b', { run: 0, from: 0, items: [text('user', 'of b')] }), change('a', { run: 0, from: 2, items: [text('user', 'three')] })])
      expect(await talks()).toEqual([[['one', LONG, 'three']], [['of b']]])
      // Another one begins while the first is over, and is cut short in the middle.
      await store.commit([change('a', { run: 0, from: 0, items: [] }, { run: 2, from: 0, items: [text('user', 'x'), text('assistant', 'y')] })])
      await store.commit([change('a', { run: 2, from: 1, items: [text('assistant', 'z')] })])
      const [a, b] = await talks() as string[][][]
      expect([a!.map((talk) => talk ?? []), b]).toEqual([[[], [], ['x', 'z']], [['of b']]])
      // What a change does not mention stays, also when the step is another one by then.
      await store.commit([{ session: 's', steps: [step('b', { did: true })] }])
      expect((await talks() as unknown[])[1]).toEqual([['of b']])
    })

    it('puts another list in the place of one, or none, and leaves nothing of it', async () => {
      await store.commit([{ session: 's', newList: { list: list(), steps: [step('a'), step('b')] } }])
      await store.commit([{ session: 's', steps: [{ ...step('a'), talks: [{ run: 0, from: 0, items: [text('user', 'old')] }] }] }])
      await store.commit([{ session: 's', newList: { list: list({ id: 'l-2' }), steps: [step('a')] } }])
      expect((await store.load('s'))!.list).toEqual({ ...list({ id: 'l-2' }), steps: [{ ...step('a'), talks: [] }] })
      await store.commit([{ session: 's', newList: null }])
      expect(await store.load('s')).not.toHaveProperty('list')
    })

    it('has something left to do in a session whose list is not done, whatever keeps it', async () => {
      const unfinished = async (): Promise<string[]> => (await store.sessions({ unfinished: true })).map((record) => record.name)
      await store.commit([{ session: 's', newList: { list: list(), steps: [step('a')] } }])
      for (const [state, left] of [['working', ['s']], ['stopped', ['s']], ['failed', ['s']], ['done', []]] as const) {
        await store.commit([{ session: 's', list: list({ state }) }])
        expect([state, await unfinished()]).toEqual([state, left])
      }
    })

    it('stores nothing of a change that does not fit the list', async () => {
      await store.commit([{ session: 's', newList: { list: list(), steps: [step('a')] } }, { session: 'none' }])
      const before = await everything('s', 'none')
      const bad: Record<string, SessionChange> = {
        'a list where there is none': { session: 'none', list: list() },
        'a step where there is no list': { session: 'none', steps: [step('a')] },
        'a step that is not in the list': { session: 's', steps: [step('a', { crashes: 1 }), step('b')] },
        'two steps with the same id': { session: 's', newList: { list: list({ id: 'l-2' }), steps: [step('a'), step('a')] } },
        'a gap in a conversation': { session: 's', steps: [{ ...step('a'), talks: [{ run: 0, from: 1, items: [text('user', 'x')] }] }] },
        'something in a step that JSON cannot hold': { session: 's', steps: [step('a', { calls: [{ callId: 'c', agent: 'p', tool: 't', input: new Map() }] })] },
        'something in a conversation that JSON cannot hold': { session: 's', steps: [{ ...step('a'), talks: [{ run: 0, from: 0, items: [{ role: 'user', content: [new Map() as never] }] }] }] },
      }
      for (const [what, change] of Object.entries(bad)) {
        await expect(store.commit([{ session: 's', entries: [said('before')] }, change]), what)
          .rejects.toMatchObject({ name: 'SessionStoreError', code: 'SESSION_STORE_INVALID' })
        expect(await everything('s', 'none'), what).toEqual(before)
      }
    })

    // -----------------------------------------------------------------------
    // Where the loop is
    // -----------------------------------------------------------------------

    it('takes a checkpoint of the loop apart and puts it together again', async () => {
      const call = { type: 'tool_use', id: 'c-1', name: 'read', input: { path: 'a\0b', ['__proto__']: 1 } } as const
      const result = { type: 'tool_result', tool_use_id: 'c-1', content: LONG } as const
      const checkpoint: InFlightTaskCheckpoint = {
        taskId: 'round-1',
        assignee: 'main',
        phase: 'executing_tools',
        conversationMessages: [
          { role: 'user', content: [{ type: 'text', text: 'look' }, PICTURE] },
          { role: 'assistant', content: [{ type: 'reasoning', text: 'hm', signature: 's' }, call] },
        ],
        conversationLineage: [[[1], null], [[2, 3], [2]]],
        journalSeq: 9,
        messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'hm', signature: 's' }, call] }],
        tokenUsage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0 },
        toolCalls: [{ toolName: 'read', input: { path: 'x' }, output: 'y', duration: 12 }],
        turns: 1,
        pendingToolCalls: [{ call, commit: { result, record: { toolName: 'read', input: {}, output: LONG, duration: 1 } } }],
        loopWarned: true,
        lastRequest: { inputTokens: 10, messageCount: 1 },
      }
      const { conversationMessages, conversationLineage, messages, toolCalls, ...state } = checkpoint
      await store.commit([{
        session: 'a',
        context: { from: 0, items: conversationMessages },
        loop: {
          state,
          messages: { from: 0, items: messages },
          toolCalls: { from: 0, items: toolCalls },
          lineage: { from: 0, items: conversationLineage! },
        },
      }])

      const { context, loop } = (await store.load('a'))!
      expect({
        ...loop!.state,
        conversationMessages: context,
        conversationLineage: loop!.lineage,
        messages: loop!.messages,
        toolCalls: loop!.toolCalls,
      }).toEqual(checkpoint)
    })

    it('appends to the context, or replaces it from any point on', async () => {
      const m = (i: number): LLMMessage => text(i % 2 ? 'assistant' : 'user', `m${i}`)
      const context = async (): Promise<readonly LLMMessage[]> => (await store.load('a'))!.context
      await store.commit([{ session: 'a', context: { from: 0, items: [m(0), m(1), m(2)] } }])
      await store.commit([{ session: 'b', context: { from: 0, items: [m(9)] } }])
      await store.commit([{ session: 'a', context: { from: 3, items: [m(3), m(4)] } }])
      expect(await context()).toEqual([m(0), m(1), m(2), m(3), m(4)])

      await store.commit([{ session: 'a', context: { from: 1, items: [text('user', 'summary'), m(4)] } }])
      expect(await context()).toEqual([m(0), text('user', 'summary'), m(4)])
      await store.commit([{ session: 'a', context: { from: 2, items: [] } }])
      expect(await context()).toEqual([m(0), text('user', 'summary')])
      await store.commit([{ session: 'a', context: { from: 0, items: [] } }])
      expect(await context()).toEqual([])
      await store.commit([{ session: 'a', context: { from: 0, items: [m(7)] } }])
      expect(await context()).toEqual([m(7)])
      expect((await store.load('b'))!.context).toEqual([m(9)])
    })

    it('ends the loop and keeps the context', async () => {
      const state = { taskId: 't', assignee: 'a', phase: 'awaiting_model', turns: 1, tokenUsage: { input_tokens: 0, output_tokens: 0 } } as const
      const answer = text('assistant', 'done')
      const record = { toolName: 't', input: {}, output: '', duration: 0 }
      await store.commit([{
        session: 'a',
        context: { from: 0, items: [answer] },
        loop: { state, messages: { from: 0, items: [answer] }, toolCalls: { from: 0, items: [record] } },
      }])
      // Lists that a change does not name stay as they are.
      await store.commit([{ session: 'a', loop: { state: { ...state, turns: 2 } } }])
      expect((await store.load('a'))!.loop)
        .toEqual({ state: { ...state, turns: 2 }, messages: [answer], toolCalls: [record], lineage: [] })

      await store.commit([{ session: 'a', loop: null }])
      const ended = (await store.load('a'))!
      expect(ended).not.toHaveProperty('loop')
      expect(ended.context).toEqual([answer])

      // The next one starts with empty lists.
      await store.commit([{ session: 'a', loop: { state, messages: { from: 0, items: [] } } }])
      expect((await store.load('a'))!.loop).toEqual({ state, messages: [], toolCalls: [], lineage: [] })
    })

    // -----------------------------------------------------------------------
    // Values
    // -----------------------------------------------------------------------

    it('keeps awkward strings apart and intact, wherever they are', async () => {
      for (const [i, name] of AWKWARD.entries()) {
        await store.commit([{
          session: name,
          claim: name,
          entries: [{ kind: 'said', words: name, key: name, step: name, data: { [name]: name }, detail: { [name]: i } }],
          enqueue: [{ kind: 'said', words: name, key: name }],
          context: { from: 0, items: [text('user', name)] },
          newAsks: [asking(name, { tool: name, plan: { [name]: name }, reason: name })],
          asks: [{ id: name, state: 'doing', answer: { kind: 'approved', at: i, by: { id: name, name }, note: name }, result: { at: i, words: name } }],
          acts: [{ id: name, begun: false, tries: 1, system: name }],
        }])
      }
      expect((await store.sessions()).map((record) => record.name)).toEqual(AWKWARD)
      for (const [i, name] of AWKWARD.entries()) {
        const [entry, ...rest] = await history(store, name)
        expect(rest).toEqual([])
        expect(entry).toMatchObject({ words: name, key: name, step: name })
        expect(Object.entries(entry!.data as object)).toEqual([[name, name]])
        expect(Object.entries(entry!.detail!)).toEqual([[name, i]])
        const loaded = (await store.load(name))!
        expect(loaded.queue).toMatchObject([{ words: name, key: name }])
        expect(loaded.context).toEqual([text('user', name)])
        for (const key of AWKWARD) {
          expect((await store.receipt(name, key))?.key).toBe(key === name ? name : undefined)
        }
        const ask = {
          id: name, session: name, tool: name, reason: name, answers: [{ by: { id: name, name }, note: name }], result: { words: name },
        }
        expect(await store.ask(name)).toMatchObject(ask)
        expect((await store.asks({ session: name })).items).toMatchObject([ask])
        expect(Object.entries(loaded.asks[0]!.plan)).toEqual([[name, name]])
        expect(loaded.acts).toEqual([{ id: name, begun: false, tries: 1, system: name }])
      }
    })

    it('refuses what JSON would change, and says where it is', async () => {
      const circle: Record<string, unknown> = {}
      circle['self'] = circle
      class Invoice { total = 1 }
      const refused: [unknown, string][] = [
        [{ files: [{ at: new Date(0) }] }, 'data.files[0].at is a Date'],
        [[1, undefined], 'data[1] is undefined'],
        [{ n: Number.NaN }, 'data.n is NaN'],
        [Number.POSITIVE_INFINITY, 'data is Infinity'],
        [{ n: 1n }, 'data.n is bigint'],
        [{ f: () => 1 }, 'data.f is function'],
        [new Map([[1, 2]]), 'data is a Map'],
        [new Uint8Array(2), 'data is a Uint8Array'],
        [new Invoice(), 'data is a Invoice'],
        [{ toJSON: () => 1 }, 'data is an object with toJSON()'],
        [circle, 'data is too large, too deeply nested, or refers to itself'],
      ]
      for (const [data, message] of refused) {
        await expect(store.commit([{ session: 'a', entries: [{ kind: 'note', data }] }]), message)
          .rejects.toMatchObject({ code: 'SESSION_STORE_INVALID', message: expect.stringContaining(message) })
      }
      for (const change of [
        { newAsks: [asking('x', { plan: { at: new Date(0) } })] },
        { newAsks: [asking('x')], asks: [{ id: 'x', state: 'done', result: { at: 1, words: 'x', data: 1n } }] },
      ] as const) {
        await expect(store.commit([{ session: 'a', ...change }])).rejects.toMatchObject({ code: 'SESSION_STORE_INVALID' })
      }
      expect(await store.load('a')).toBeUndefined()

      const bare = Object.assign(Object.create(null) as object, { x: 1, left: undefined })
      await store.commit([{ session: 'a', entries: [{ kind: 'note', data: bare }] }])
      expect((await history(store, 'a'))[0]!.data).toEqual({ x: 1 })
    })

    it('cannot be changed through an object that went in or came out', async () => {
      const data = { files: ['a'] }
      const message = { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }
      await store.commit([{
        session: 'a', entries: [{ kind: 'said', data }], context: { from: 0, items: [message] }, newAsks: [asking('1', { plan: data })],
      }])
      const before = await everything('a')
      ;((await store.ask('1'))!.plan['files'] as string[]).push('c')
      data.files.push('b')
      message.content.push({ type: 'text', text: 'more' })
      ;((await history(store, 'a'))[0]!.data as typeof data).files.push('c')
      ;((await store.load('a'))!.context as LLMMessage[]).pop()
      expect(await everything('a')).toEqual(before)
    })

    // -----------------------------------------------------------------------
    // Closing
    // -----------------------------------------------------------------------

    it('does nothing more once it is closed', async () => {
      await store.commit([{ session: 'a' }])
      await store.close()
      await store.close()
      for (const call of [
        () => store.commit([{ session: 'a' }]),
        () => store.load('a'),
        () => store.sessions(),
        () => store.entries('a'),
        () => store.receipt('a', 'x'),
        () => store.asks(),
        () => store.ask('x'),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: 'SESSION_STORE_CLOSED' })
      }
    })

    const { reopen } = options
    if (reopen) {
      it('has a list and its conversations after it was closed and opened again', async () => {
        await store.commit([{ session: 's', newList: { list: list(), steps: [step('b'), step('a')] } }])
        await store.commit([{ session: 's', steps: [{ ...step('a', { crashes: 1 }), talks: [{ run: 1, from: 0, items: [text('user', LONG), text('assistant', 'x')] }] }] }])
        const before = await everything('s')
        store = await reopen(store)
        expect(await everything('s')).toEqual(before)
      })

      it('has everything after it was closed and opened again', async () => {
        const state = { taskId: 't', assignee: 'a', phase: 'awaiting_model', turns: 1, tokenUsage: { input_tokens: 0, output_tokens: 0 } } as const
        const first = applied(await store.commit([
          {
            session: AWKWARD[2]!,
            claim: 'm-1',
            state: { stopped: true, crashes: 2, spent: { input_tokens: 7, output_tokens: 8 }, budget: 9 },
            entries: [{ kind: 'said', words: [PICTURE], data: { a: 1 }, step: 's' }, said(LONG)],
            enqueue: [{ kind: 'said', words: 'x', after: true }],
            context: { from: 0, items: [text('user', LONG)] },
            loop: { state, messages: { from: 0, items: [text('assistant', 'y')] } },
            newAsks: [asking('1'), asking('2')],
            asks: [{ id: '1', state: 'unsure', answer: { kind: 'approved', at: 6 }, result: { at: 7, words: 'x' } }],
            acts: [{ id: '1', begun: true, tries: 3, system: 's' }],
          },
          { session: 'b', parent: AWKWARD[2]!, claim: 'do', results: [{ key: 'do', result: [1] }] },
        ]))
        const before = await everything(AWKWARD[2]!, 'b')
        store = await reopen(store)
        expect(await everything(AWKWARD[2]!, 'b')).toEqual(before)
        expect(await store.receipt('b', 'do')).toMatchObject({ result: [1] })
        expect((await store.commit([{ session: AWKWARD[2]!, claim: 'm-1' }])).applied).toBe(false)
        const next = applied(await store.commit([{ session: 'b', entries: [said('on')], enqueue: [said('on')] }]))
        expect(next.entries[0]).toBeGreaterThan(Math.max(...first.entries))
        expect(next.queued[0]).toBeGreaterThan(Math.max(...first.queued))
        await store.commit([{ session: 'b', newAsks: [asking('3')] }])
        expect((await store.asks()).items.map(({ id }) => id)).toEqual(['3', '2', '1'])
      })
    }
  })
}
