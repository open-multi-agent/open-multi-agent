import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { oneSentence, readRunState, type RunUpdate, type WorklineState } from '../src/index.js'
import { harness, sleep, task, waitFor, type Harness } from './runs-helpers.js'

let h: Harness
afterEach(async () => {
  await h?.cleanup()
})

const stateOf = async (id: string): Promise<WorklineState> =>
  (await h.manager.project(h.projectId)).view().worklines.find((w) => w.id === id)!.state

describe('queueing and parallel runs', () => {
  it('runs three independent worklines at once and starts the dependent one when all three are done', async () => {
    h = await harness([task('a'), task('b'), task('c'), task('d', ['a', 'b', 'c'])])
    const seen: Record<string, WorklineState[]> = {}
    h.manager.subscribe((u: RunUpdate) => {
      if (u.type !== 'workline') return
      const list = (seen[u.workline.id] ??= [])
      if (list.at(-1) !== u.workline.state) list.push(u.workline.state)
    })
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 3, 'three runs')
    expect(h.fake.runs.map((r) => r.options.prompt.split('\n')[0]).sort()).toEqual(['# Line a', '# Line b', '# Line c'])
    let d = run.view().worklines.find((w) => w.id === 'd')!
    expect(d).toMatchObject({ state: 'queued', waitingOn: ['a', 'b', 'c'] })

    h.fake.last('a').finish({ output: 'Found 12 sources. Details below.' })
    h.fake.last('b').finish()
    await waitFor(async () => (await stateOf('a')) === 'completed' && (await stateOf('b')) === 'completed', 'a and b completed')
    d = run.view().worklines.find((w) => w.id === 'd')!
    expect(d).toMatchObject({ state: 'queued', waitingOn: ['c'] })
    expect(h.fake.of('d')).toHaveLength(0)

    h.fake.last('c').finish()
    await waitFor(() => h.fake.of('d').length === 1, 'd started')
    const prompt = h.fake.last('d').options.prompt
    expect(prompt).toContain('## Results from earlier worklines')
    expect(prompt).toContain('Found 12 sources.')
    expect(prompt).toContain('Write plainly.')
    h.fake.last('d').finish()
    await waitFor(() => run.view().done && seen.d?.at(-1) === 'completed', 'project done')

    expect(h.fake.maxLive).toBe(3)
    expect(run.view().counts.completed).toBe(4)
    expect(run.view().worklines.find((w) => w.id === 'a')!.conclusion).toBe('Found 12 sources.')
    expect(seen.a).toEqual(['running', 'completed'])
    expect(seen.d).toEqual(['running', 'completed'])
    const activity = await run.activity()
    expect(activity.filter((e) => e.type === 'workline_done').map((e) => (e as { worklineId: string }).worklineId).sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(activity.at(-1)?.type).toBe('project_done')

    const inbox = await h.manager.inbox()
    expect(inbox.items.map((i) => i.kind)).toEqual(['deliverables_ready'])
    expect(inbox.projects[0]).toMatchObject({ waiting: 1, done: true })
    const after = await h.manager.dismiss(inbox.items[0].id)
    expect(after.total).toBe(0)
  })

  it('runs one workline at a time when the parallel limit is 1', async () => {
    h = await harness([task('a'), task('b'), task('c')])
    const run = await h.manager.project(h.projectId)
    await run.updateSettings({ maxParallel: 1 })
    await run.start()
    for (const id of ['a', 'b', 'c']) {
      await waitFor(() => h.fake.of(id).length === 1, `${id} started`)
      expect(h.fake.live()).toHaveLength(1)
      await sleep(20)
      expect(h.fake.live()).toHaveLength(1)
      h.fake.last(id).finish()
    }
    await waitFor(() => run.view().done, 'done')
    expect(h.fake.maxLive).toBe(1)
  })

  it('starts queued worklines as soon as the limit is raised', async () => {
    h = await harness([task('a'), task('b')])
    const run = await h.manager.project(h.projectId)
    await run.updateSettings({ maxParallel: 1 })
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'one run')
    await run.updateSettings({ maxParallel: 2 })
    await waitFor(() => h.fake.runs.length === 2, 'second run')
  })

  it('shows a plan that has not started as a plan waiting in the inbox', async () => {
    h = await harness([task('a'), task('b')])
    const inbox = await h.manager.inbox()
    expect(inbox.items).toEqual([expect.objectContaining({ kind: 'plan_ready', count: 2, projectId: h.projectId })])
    expect((await h.manager.project(h.projectId)).view()).toMatchObject({ started: false, done: false })
  })

  it('refuses a plan with a dependency cycle', async () => {
    h = await harness([task('a', ['b']), task('b')])
    const run = await h.manager.project(h.projectId)
    // savePlanAndBriefs refuses cycles, so write the broken plan directly.
    const plan = { version: 1, tasks: [task('a', ['b']), task('b', ['a'])] }
    await (await import('node:fs/promises')).writeFile(join(h.projectDir, 'plan.json'), JSON.stringify(plan))
    await expect(run.start()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('cycle') })
    expect(h.fake.runs).toHaveLength(0)
  })
})

describe('stop, rerun, pause, continue', () => {
  it('stops one workline, keeps its dependents waiting, and reruns it from its folder', async () => {
    h = await harness([task('a'), task('b', ['a'])])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a started')
    const stopped = await run.stop('a')
    expect(stopped.state).toBe('stopped')
    expect(h.fake.last('a').finished).toBe(true)
    await sleep(20)
    expect(h.fake.of('b')).toHaveLength(0)
    expect(run.view().worklines.find((w) => w.id === 'b')!.waitingOn).toEqual(['a'])

    await run.rerun('a')
    await waitFor(() => h.fake.of('a').length === 2, 'a rerun')
    expect(h.fake.last('a').options.prompt).toContain('## This is a rerun')
    expect((await run.detail('a')).attemptLog.map((x) => [x.reason, x.outcome])).toEqual([['start', 'stopped'], ['rerun', undefined]])
    h.fake.last('a').finish()
    await waitFor(() => h.fake.of('b').length === 1, 'b started')
  })

  it('reruns a running workline by stopping it first', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a started')
    await run.rerun('a')
    await waitFor(() => h.fake.of('a').length === 2, 'second attempt')
    expect(h.fake.runs[0].finished).toBe(true)
    expect(await stateOf('a')).toBe('running')
  })

  it('pauses the project: running agents stop, nothing new starts, and continuing resumes them', async () => {
    h = await harness([task('a'), task('b'), task('c')])
    const run = await h.manager.project(h.projectId)
    await run.updateSettings({ maxParallel: 2 })
    await run.start()
    await waitFor(() => h.fake.runs.length === 2, 'two running')
    const paused = await run.pause()
    expect(paused.paused).toBe(true)
    await waitFor(() => run.view().counts.paused === 2, 'two paused')
    expect(h.fake.live()).toHaveLength(0)
    expect(run.view().worklines.find((w) => w.id === 'c')!.state).toBe('queued')
    await sleep(20)
    expect(h.fake.runs).toHaveLength(2)

    await run.resume()
    await waitFor(() => h.fake.runs.length === 4, 'two resumed')
    expect(h.fake.runs.slice(2).every((r) => r.options.prompt.includes('## Resume'))).toBe(true)
    expect(run.view().worklines.find((w) => w.id === 'c')!.state).toBe('queued')
    const kinds = (await run.activity()).map((e) => e.type)
    expect(kinds).toContain('project_paused')
    expect(kinds).toContain('project_resumed')
  })

  it('closes a workline so its dependents go on without it', async () => {
    h = await harness([task('a'), task('b', ['a'])])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a started')
    expect((await run.close('a')).state).toBe('closed')
    await waitFor(() => h.fake.of('b').length === 1, 'b started')
    h.fake.last('b').finish()
    await waitFor(() => run.view().done, 'done')
  })

  it('sends an interjection to the running agent, and to the next attempt when none runs', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a started')
    await run.interject('a', 'Use metric units.')
    expect(h.fake.last('a').interjections).toEqual(['Use metric units.'])
    h.fake.last('a').finish()
    await waitFor(async () => (await stateOf('a')) === 'completed', 'completed')
    const firstDoneAt = run.view().doneAt
    expect(firstDoneAt).toBeDefined()
    const firstInbox = await h.manager.inbox()
    expect(firstInbox.items.map((i) => i.kind)).toEqual(['deliverables_ready'])
    await h.manager.dismiss(firstInbox.items[0].id)
    expect(await readRunState(h.projectDir)).toMatchObject({ doneAt: firstDoneAt, doneSeenAt: expect.any(String) })

    await run.interject('a', 'Add a summary table.')
    await waitFor(() => h.fake.of('a').length === 2, 'continuation')
    expect(run.view()).toMatchObject({ done: false })
    expect(run.view().doneAt).toBeUndefined()
    expect(await readRunState(h.projectDir)).not.toHaveProperty('doneAt')
    expect(await readRunState(h.projectDir)).not.toHaveProperty('doneSeenAt')
    expect(h.fake.last('a').options.prompt).toContain('- Add a summary table.')
    expect(h.fake.last('a').options.prompt).toContain('## Continue')
    h.fake.last('a').finish()
    await waitFor(() => run.view().done, 'completed again')
    await waitFor(async () => (await readRunState(h.projectDir))?.doneAt !== undefined, 'completion saved')
    expect((await run.activity()).filter((e) => e.type === 'project_done')).toHaveLength(2)
    expect((await h.manager.inbox()).items.map((i) => i.kind)).toEqual(['deliverables_ready'])
  })
})

describe('questions', () => {
  it('waits for an answer however long it takes, then continues with it', async () => {
    h = await harness([task('a'), task('b', ['a'])])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a started')
    h.fake.last('a').emit({ type: 'question', id: 'q1', text: 'Which market?', options: ['US', 'EU'] })
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'needs you')
    // The driver answers nothing and the agent ends its turn: the workline still waits.
    h.fake.last('a').finish({ output: 'I need to know the market.' })
    await sleep(100)
    expect(await stateOf('a')).toBe('needs_you')
    expect(h.fake.runs).toHaveLength(1)
    const view = run.view().worklines.find((w) => w.id === 'a')!
    expect(view.attention).toEqual({ kind: 'question' })
    expect(view.questions).toEqual([expect.objectContaining({ text: 'Which market?', options: ['US', 'EU'] })])

    const inbox = await h.manager.inbox()
    const item = inbox.items.find((i) => i.kind === 'question')!
    expect(item).toMatchObject({ worklineId: 'a', question: { text: 'Which market?' } })
    expect(inbox.projects[0].waiting).toBe(1)

    await run.answer('a', item.question!.id, 'EU', 'inbox')
    await waitFor(() => h.fake.of('a').length === 2, 'continued')
    expect(h.fake.last('a').options.prompt).toContain('Answer to your question "Which market?": EU')
    expect((await h.manager.inbox()).items.filter((i) => i.kind === 'question')).toHaveLength(0)
    // The board answering the same question afterwards finds it gone.
    await expect(run.answer('a', item.question!.id, 'US', 'board')).rejects.toMatchObject({ code: 'conflict' })
    const answered = (await run.activity()).find((e) => e.type === 'answered')
    expect(answered).toMatchObject({ answer: 'EU', via: 'inbox', question: 'Which market?' })
  })

  it('delivers an answer to the agent that is still running', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'a started')
    h.fake.last('a').emit({ type: 'question', id: 'q1', text: 'Formal or casual?' })
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'needs you')
    const q = run.view().worklines[0].questions[0]
    const after = await run.answer('a', q.id, 'Formal', 'board')
    expect(after.state).toBe('running')
    expect(h.fake.last('a').interjections).toEqual(['Answer to your question "Formal or casual?": Formal'])
    h.fake.last('a').finish()
    await waitFor(async () => (await stateOf('a')) === 'completed', 'completed')
    expect(h.fake.runs).toHaveLength(1)
  })
})

describe('errors', () => {
  it('retries a rate-limited workline on its own, then asks the person', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'started')
    h.fake.last('a').fail('429 Too Many Requests', 'rate_limited')
    await waitFor(() => run.view().worklines[0].retryAt !== undefined, 'retry scheduled')
    expect(run.view().worklines[0].state).toBe('running')
    await waitFor(() => h.fake.runs.length === 2, 'first retry')
    expect(h.fake.last('a').options.prompt).toContain('## Retry')
    h.fake.last('a').fail('429', 'rate_limited')
    await waitFor(() => h.fake.runs.length === 3, 'second retry')
    h.fake.last('a').fail('429', 'rate_limited')
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'gave up')
    expect(run.view().worklines[0].attention).toEqual({ kind: 'error', code: 'rate_limited', message: '429' })
  })

  it('does not retry when the quota is used up, and says whose', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'started')
    h.fake.last('a').fail('You have hit your usage limit.', 'quota_exhausted')
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'needs you')
    await sleep(60)
    expect(h.fake.runs).toHaveLength(1)
    expect(run.view().worklines[0].attention).toEqual({ kind: 'quota_exhausted', agent: 'codex', message: 'You have hit your usage limit.' })
    expect((await h.manager.inbox()).items[0]).toMatchObject({ kind: 'quota_exhausted', worklineId: 'a' })
  })

  it('treats an uncategorized failure as an error that needs the person, and notifies', async () => {
    h = await harness([task('a'), task('b', ['a'])])
    const notes: string[] = []
    h.manager.subscribe((u) => u.type === 'notification' && notes.push(u.notification.kind))
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'started')
    h.fake.last('a').fail('segfault')
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'needs you')
    expect(run.view().worklines[0].attention).toEqual({ kind: 'error', code: 'unknown', message: 'segfault' })
    expect(notes).toEqual(['needs_you', 'workline_error'])
    expect(h.fake.of('b')).toHaveLength(0)
    // Handling it brings it back: a message starts the next attempt.
    await run.interject('a', 'Try the other approach.')
    await waitFor(() => h.fake.runs.length === 2, 'continued')
  })

  it('says so when the agent is signed out', async () => {
    const { AgentUnavailableError } = await import('../src/index.js')
    h = await harness([task('a')], {
      agents: {
        defaultAgent: async () => 'codex',
        requireExecutable: async () => {
          throw new AgentUnavailableError({ id: 'codex', name: 'Codex', state: 'signed_out' } as never)
        },
      },
    })
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'needs you')
    expect(run.view().worklines[0].attention).toMatchObject({ kind: 'error', code: 'signed_out' })
    expect(h.fake.runs).toHaveLength(0)
  })

  it('keeps an open question through a pause and does not rerun the agent on resume', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    h.fake.last('a').emit({ type: 'question', id: 'q1', text: 'Which color?' })
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'asked')
    await run.pause()
    await waitFor(() => h.fake.last('a').finished, 'agent stopped')
    expect(run.view().worklines[0]).toMatchObject({ state: 'needs_you', attention: { kind: 'question' } })
    expect((await h.manager.inbox()).items.filter((i) => i.kind === 'question')).toHaveLength(1)

    await run.resume()
    await sleep(30)
    expect(h.fake.runs).toHaveLength(1)
    expect(run.view().worklines[0].state).toBe('needs_you')
    const [q] = run.view().worklines[0].questions
    await run.answer('a', q.id, 'Blue', 'inbox')
    await waitFor(() => h.fake.runs.length === 2, 'continued')
    expect(h.fake.last('a').options.prompt).toContain('Answer to your question "Which color?": Blue')
  })

  it('lets a pause made while a resume waits for agents win', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    // An agent that takes a moment to exit after the pause.
    const fake = h.fake.last('a')
    const stop = fake.stop.bind(fake)
    fake.stop = async () => {
      await sleep(50)
      await stop()
    }
    await run.pause()
    const resuming = run.resume()
    await run.pause()
    await resuming
    expect(run.view().paused).toBe(true)
    await sleep(30)
    expect(h.fake.runs).toHaveLength(1)
    expect((await run.activity()).filter((e) => e.type === 'project_resumed')).toHaveLength(0)
  })

  it('keeps a message sent during review for another attempt', async () => {
    let release!: (outcome: null) => void
    h = await harness([task('a')], { review: () => new Promise((r) => (release = r)) })
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    h.fake.last('a').finish()
    // It is reviewing a moment before the review itself begins.
    await waitFor(async () => (await stateOf('a')) === 'reviewing' && release !== undefined, 'reviewing')
    await run.interject('a', 'Also add a summary.')
    release(null)
    await waitFor(() => h.fake.runs.length === 2, 'next attempt')
    expect(h.fake.last('a').options.prompt).toContain('Also add a summary.')
  })

  it('flags a silent agent without stopping it and clears the flag when output resumes', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    const fake = h.fake.last('a')
    fake.emit({ type: 'stalled', silentMs: 600_000 } as never)
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'stalled')
    expect(run.view().worklines[0].attention).toEqual({ kind: 'error', code: 'stalled', message: 'No output for 10 minutes.' })
    expect((await h.manager.inbox()).items.map((i) => i.kind)).toContain('error')
    expect(fake.finished).toBe(false)

    fake.emit({ type: 'status', status: 'running' })
    await waitFor(async () => (await stateOf('a')) === 'running', 'running again')
    expect(run.view().worklines[0].attention).toBeUndefined()
    expect((await h.manager.inbox()).items).toHaveLength(0)
    fake.finish()
    await waitFor(() => run.view().done, 'done')
    expect(run.view().worklines[0].state).toBe('completed')
  })

  it('treats an error without a known category as unknown and ignores errors the agent retries itself', async () => {
    const { decideOnFailure } = await import('../src/index.js')
    const ev = (e: object) => ({ seq: 0, at: 0, ...e }) as never
    expect(decideOnFailure([ev({ type: 'error', message: 'slow down', retrying: true, category: 'rate_limited' }), ev({ type: 'error', message: 'expired', retrying: false, category: 'signed_out' })], undefined, 0)).toEqual({ action: 'needs_you', code: 'signed_out', message: 'expired' })
    expect(decideOnFailure([ev({ type: 'error', message: 'odd', retrying: false, category: 'made_up' })], undefined, 0)).toEqual({ action: 'needs_you', code: 'unknown', message: 'odd' })
    expect(decideOnFailure([], 'exit 1', 0)).toEqual({ action: 'needs_you', code: 'unknown', message: 'exit 1' })
    expect(decideOnFailure([ev({ type: 'error', message: 'limit', retrying: false, category: 'rate_limited' })], undefined, 2, [1, 1])).toEqual({ action: 'needs_you', code: 'rate_limited', message: 'limit' })
  })

  it('refuses agents that have no workline driver yet', async () => {
    h = await harness([task('a', [], { assignee: 'dsh' })])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'needs you')
    expect(run.view().worklines[0].attention).toMatchObject({ kind: 'error', code: 'agent_unsupported' })
  })
})

describe('review hook', () => {
  it('redoes once with the reviewer feedback, then hands it to the person', async () => {
    const verdicts = [
      { pass: false, feedback: 'Missing the sources table.' },
      { pass: false, feedback: 'Still missing the table.', reportPath: '/tmp/review.md' },
    ]
    h = await harness([task('a')], { review: async () => verdicts.shift() ?? { pass: true } })
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'started')
    h.fake.last('a').finish()
    await waitFor(() => h.fake.runs.length === 2, 'redo')
    expect(h.fake.last('a').options.prompt).toContain('Missing the sources table.')
    h.fake.last('a').finish()
    await waitFor(async () => (await stateOf('a')) === 'needs_you', 'needs you')
    expect(run.view().worklines[0].attention).toEqual({ kind: 'review_failed', feedback: 'Still missing the table.', reportPath: '/tmp/review.md' })
    // A rerun starts the review count again, and a pass completes it.
    await run.rerun('a')
    await waitFor(() => h.fake.runs.length === 3, 'rerun')
    h.fake.last('a').finish()
    await waitFor(async () => (await stateOf('a')) === 'completed', 'completed')
    expect(run.view().worklines[0].review).toMatchObject({ pass: true })
  })
})

describe('restart', () => {
  it('reads the last state back after the service restarts, with running worklines paused', async () => {
    h = await harness([task('a'), task('b'), task('c', ['a'])])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 2, 'two running')
    h.fake.last('a').finish({ output: 'A is done.' })
    await waitFor(async () => (await stateOf('c')) === 'running', 'c running')
    h.fake.last('b').emit({ type: 'step', title: 'Reading the brief', plan: [{ title: 'Reading the brief', status: 'in_progress' }, { title: 'Write', status: 'pending' }] })
    await waitFor(async () => (await readRunState(h.projectDir))?.worklines.b.currentStep === 'Reading the brief', 'saved step')

    // A new service on the same folder, as after a crash: nothing was stopped cleanly.
    const fresh = await h.newManager().project(h.projectId)
    const view = fresh.view()
    expect(view.paused).toBe(true)
    expect(Object.fromEntries(view.worklines.map((w) => [w.id, w.state]))).toEqual({ a: 'completed', b: 'paused', c: 'paused' })
    expect(view.worklines.find((w) => w.id === 'a')!.conclusion).toBe('A is done.')
    expect(view.worklines.find((w) => w.id === 'b')!.planProgress).toEqual({ done: 0, total: 2 })
    expect((await fresh.events('a')).events.at(-1)?.type).toBe('done')
    expect((await fresh.activity()).some((e) => e.type === 'workline_done')).toBe(true)
  })

  it('pauses running worklines when the service closes', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    await h.manager.close()
    expect(h.fake.runs[0].finished).toBe(true)
    const saved = await readRunState(h.projectDir)
    expect(saved).toMatchObject({ paused: true, worklines: { a: { state: 'paused' } } })
  })

  it('waits for review finalization when the service closes', async () => {
    let release!: (outcome: null) => void
    h = await harness([task('a')], { review: () => new Promise((r) => (release = r)) })
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    h.fake.last('a').finish()
    await waitFor(async () => (await stateOf('a')) === 'reviewing' && release !== undefined, 'reviewing')

    let closed = false
    const closing = h.manager.close().then(() => (closed = true))
    try {
      await sleep(30)
      expect(closed).toBe(false)
    } finally {
      release(null)
      await closing
    }

    const saved = await readRunState(h.projectDir)
    expect(saved).toMatchObject({ worklines: { a: { state: 'completed' } } })
  })
})

describe('records', () => {
  it('writes each attempt\'s events and prompt to .oma/runs', async () => {
    h = await harness([task('a')])
    const run = await h.manager.project(h.projectId)
    await run.start()
    await waitFor(() => h.fake.runs.length === 1, 'running')
    h.fake.last('a').emit({ type: 'tool_start', id: 't1', tool: 'shell', kind: 'shell', title: 'ls' })
    h.fake.last('a').finish()
    await waitFor(async () => (await stateOf('a')) === 'completed', 'completed')
    const { events } = await run.events('a')
    expect(events.map((e) => e.type)).toEqual(['tool_start', 'done'])
    expect((await run.events('a', 1, 0)).events.map((e) => e.type)).toEqual(['done'])
    const prompt = await readFile(join(h.projectDir, '.oma', 'runs', 'a', '1.prompt.md'), 'utf8')
    expect(prompt).toBe(h.fake.runs[0].options.prompt)
    expect(h.fake.runs[0].options.cwd).toBe(join(h.projectDir, 'outputs', 'a'))
    expect(run.view().worklines[0]).toMatchObject({ toolCalls: 1, currentStep: 'ls' })
    expect((await run.detail('a')).brief).toBe('Do the work of a.')
  })
})

describe('conclusions', () => {
  it('takes the first sentence of the final answer, without Markdown or link targets', () => {
    expect(oneSentence('已在 [sources.md](/var/x/Live%20run/outputs/sources/sources.md) 整理了 7 个可靠来源。来源覆盖标准。')).toBe('已在 sources.md 整理了 7 个可靠来源。')
    expect(oneSentence('I wrote [explainer.md](</var/f/Live run/explainer.md>) for backend engineers. More follows.')).toBe('I wrote explainer.md for backend engineers.')
    expect(oneSentence('\n## **Done**: `a.md` is ready! Next')).toBe('Done: a.md is ready!')
    expect(oneSentence('')).toBe('')
  })
})
