/**
 * Shared setup for the run manager tests: a scripted stand-in for the
 * workline drivers, so each test decides when an agent asks, fails, or
 * finishes, and a project folder with a saved plan.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlanArtifact, PlanTaskArtifact } from '@open-multi-agent/core'
import {
  ProjectStore,
  RunManager,
  savePlanAndBriefs,
  WorklineInterjectError,
  type RunManagerOptions,
  type StartWorklineOptions,
  type WorklineEvent,
  type WorklineEventRecord,
  type WorklineResult,
  type WorklineRun,
} from '../src/index.js'

export class FakeRun implements WorklineRun {
  readonly agent: WorklineRun['agent']
  readonly done: Promise<WorklineResult>
  readonly interjections: string[] = []
  finished = false
  private seq = 0
  private resolve!: (result: WorklineResult) => void

  constructor(readonly options: StartWorklineOptions) {
    this.agent = options.agent
    this.done = new Promise((r) => (this.resolve = r))
  }

  get events(): AsyncIterable<WorklineEventRecord> {
    return { [Symbol.asyncIterator]: () => ({ next: async () => ({ value: undefined, done: true }) }) }
  }

  emit(event: WorklineEvent): void {
    this.options.onEvent?.({ ...event, seq: this.seq++, at: Date.now() } as WorklineEventRecord)
  }

  finish(result: Partial<WorklineResult> = {}): void {
    if (this.finished) return
    this.finished = true
    const full: WorklineResult = { ok: true, reason: 'completed', output: 'Finished the work. More detail follows.', durationMs: 5, ...result }
    this.emit({ type: 'done', ...full })
    this.resolve(full)
  }

  fail(message = 'boom', category?: string): void {
    this.emit({ type: 'error', message, retrying: false, ...(category ? { category } : {}) } as WorklineEvent)
    this.finish({ ok: false, reason: 'failed', output: '', error: message })
  }

  async interject(text: string): Promise<void> {
    if (this.finished) throw new WorklineInterjectError('finished')
    this.interjections.push(text)
    this.emit({ type: 'user_message', text })
  }

  async stop(): Promise<void> {
    this.finish({ ok: false, reason: 'stopped', output: '' })
    await this.done
  }
}

export class FakeAgents {
  readonly runs: FakeRun[] = []
  maxLive = 0

  start = (options: StartWorklineOptions): WorklineRun => {
    const run = new FakeRun(options)
    this.runs.push(run)
    this.maxLive = Math.max(this.maxLive, this.live().length)
    return run
  }

  live(): FakeRun[] {
    return this.runs.filter((r) => !r.finished)
  }

  /** Runs of one workline, oldest first. The prompt starts with `# <title>`; titles in these tests are `Line <id>`. */
  of(id: string): FakeRun[] {
    return this.runs.filter((r) => r.options.prompt.startsWith(`# Line ${id}\n`))
  }

  last(id: string): FakeRun {
    const runs = this.of(id)
    if (runs.length === 0) throw new Error(`no run for ${id}`)
    return runs[runs.length - 1]
  }
}

export const readyAgents: RunManagerOptions['agents'] = {
  requireExecutable: async () => ({ path: process.execPath, source: 'path', viaCmd: false }),
  defaultAgent: async () => 'codex',
}

export function task(id: string, dependsOn: string[] = [], extra: Partial<PlanTaskArtifact> = {}): PlanTaskArtifact {
  return { id, title: `Line ${id}`, description: `Do the work of ${id}.`, assignee: 'codex', ...(dependsOn.length ? { dependsOn } : {}), ...extra }
}

export interface Harness {
  base: string
  store: ProjectStore
  fake: FakeAgents
  manager: RunManager
  projectId: string
  projectDir: string
  newManager(options?: Partial<RunManagerOptions>): RunManager
  cleanup(): Promise<void>
}

export async function harness(tasks: PlanTaskArtifact[], options: Partial<RunManagerOptions> & { instructions?: string } = {}): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), 'oma-runs-'))
  const store = new ProjectStore(join(base, 'projects'))
  const project = await store.create({ name: 'Run test', goal: 'Test the run manager', instructions: options.instructions ?? 'Write plainly.' })
  const plan: PlanArtifact = { version: 1, goal: 'Test the run manager', tasks }
  await savePlanAndBriefs(project.dir, plan)
  const fake = new FakeAgents()
  const managers: RunManager[] = []
  const newManager = (extra: Partial<RunManagerOptions> = {}) => {
    const m = new RunManager({ store, agents: readyAgents, startWorkline: fake.start, retryDelaysMs: [20, 20], templateDirs: [], ...options, ...extra })
    managers.push(m)
    return m
  }
  const manager = newManager()
  return {
    base,
    store,
    fake,
    manager,
    projectId: project.project.id,
    projectDir: project.dir,
    newManager,
    cleanup: async () => {
      for (const m of managers) await m.close()
      await rm(base, { recursive: true, force: true })
    },
  }
}

export async function waitFor(check: () => boolean | Promise<boolean>, what = 'condition', timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
