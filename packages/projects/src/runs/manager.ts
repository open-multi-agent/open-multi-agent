/**
 * Runs a project's plan: worklines start when their dependencies are done,
 * at most `maxParallel` at once, each on a local agent through its driver.
 * Workline state follows the agent's process events, never the
 * coordinator's account of them. Everything is written to the project's
 * `.oma/` folder as it happens, so a restarted service shows the last state.
 *
 * The plan is an OMA `PlanArtifact` and its graph is checked the same way as
 * before planning (`planProblems`). Scheduling is done here rather than with
 * `runFromPlan`, because a workbench run has to stop, rerun, or hold one
 * workline for a person's answer while the others go on; a `runFromPlan` run
 * has one abort for the whole graph and skips the dependents of a failed task.
 */
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlanArtifact, PlanTaskArtifact } from '@open-multi-agent/core'
import { isAgentId, type AgentId } from '../agents/catalog.js'
import type { AgentExecutable } from '../agents/discovery.js'
import { agentEnv } from '../agents/probe.js'
import { AgentUnavailableError } from '../agents/registry.js'
import { BRIEFS_DIR, planProblems } from '../coordinator/plan.js'
import type { WorklineSnapshot } from '../coordinator/coordinator.js'
import { startWorkline as startDriver } from '../drivers/index.js'
import type { WorklineAgentId, WorklineEventRecord } from '../drivers/events.js'
import { readWorklineEvents } from '../drivers/backend.js'
import type { StartWorklineOptions, WorklineResult, WorklineRun } from '../drivers/session.js'
import { INSTRUCTIONS_FILE, OUTPUTS_DIR, PLAN_FILE, type ProjectSnapshot, type ProjectStore, type ProjectSummary } from '../projects.js'
import { defaultTemplateDirs, listTemplates } from '../templates/loader.js'
import { installWorklineSkills } from '../templates/install.js'
import type { ProjectTemplate } from '../templates/types.js'
import { decideOnFailure, DEFAULT_RETRY_DELAYS_MS } from './failure.js'
import { ProjectMemory } from './memory.js'
import { answerText, worklinePrompt, type DependencyResult } from './prompt.js'
import {
  activityFile,
  appendJsonLine,
  eventsFile,
  mergeRunSettings,
  promptFile,
  readActivity,
  readOptional,
  readRunSettings,
  readRunState,
  RunInputError,
  StateWriter,
  worklineRunDir,
  worktreePath,
  writeRunSettings,
} from './store.js'
import type {
  ActivityEntry,
  ActivityRecord,
  AnswerSource,
  Attention,
  AttemptReason,
  AttemptRecord,
  InboxItem,
  InboxOverview,
  InboxProject,
  ProjectRunView,
  RunNotification,
  RunSettings,
  RunStateFile,
  RunUpdate,
  WorklineCounts,
  WorklineDetail,
  WorklineRecord,
  WorklineState,
  WorklineView,
} from './types.js'
import { WORKLINE_STATES } from './types.js'
import { baseCommit, branchHead, commitWorkline, INSTALLED_DIRS, prepareWorktree, worklineBranch, WorkspaceError } from './workspace.js'

/** Agents a run can start: the service's `AgentRegistry` fits. */
export interface RunAgents {
  requireExecutable(id: AgentId): Promise<AgentExecutable>
  defaultAgent(): Promise<AgentId | null>
}

/** What a review gets: the workline that just finished and where its deliverables are. */
export interface ReviewRequest {
  readonly projectId: string
  readonly projectDir: string
  readonly worklineId: string
  readonly title: string
  readonly brief: string
  readonly workdir: string
  readonly outputDir: string
  readonly attempt: number
  /** The agent's final answer. */
  readonly output: string
  readonly templateId?: string
}

/** A review verdict. `null` from the hook means there is nothing to review and the workline completes. */
export interface ReviewOutcome {
  readonly pass: boolean
  /** Why it failed, in words the agent can act on; sent with the redo. */
  readonly feedback?: string
  /** Where the full review result was written, for the deliverables view. */
  readonly reportPath?: string
}

export type ReviewHook = (request: ReviewRequest) => Promise<ReviewOutcome | null>

export interface RunManagerOptions {
  readonly store: ProjectStore
  readonly agents: RunAgents
  /** Starts one agent session. Defaults to the drivers' `startWorkline`; tests pass a stand-in. */
  readonly startWorkline?: (options: StartWorklineOptions) => WorklineRun
  /** Checks a finished workline's deliverables. Without one, a workline that finishes completes. */
  readonly review?: ReviewHook
  /** Folders to find the project's template in, by id. Defaults to the bundled and user template folders. */
  readonly templateDirs?: readonly string[]
  /** Waits before automatic retries of a rate-limited workline. */
  readonly retryDelaysMs?: readonly number[]
  /** Called by `restartCoordinator`. */
  readonly restartCoordinator?: () => void
  /** Length of a minute for `limits.maxMinutes`; tests shorten it. Default 60,000. */
  readonly msPerMinute?: number
  /**
   * What runs worklines. `agents` (default): the coding agent each task names
   * or the default agent, found on this computer. `dsh`: every workline runs
   * on the DSH runtime bundled with the service, whatever the task names; no
   * agent on this computer is needed. `startWorkline` must handle the `dsh`
   * driver (the server passes `DshRuntimes.startWorkline`).
   */
  readonly runtime?: 'agents' | 'dsh'
}

/** Driver for each agent; DeepSeek Harness has none yet. */
const DRIVERS: Partial<Record<AgentId, WorklineAgentId>> = { claude: 'claude-code', codex: 'codex' }

const REVIEW_REDO_LIMIT = 1
/** The longest delay `setTimeout` honors. */
const MAX_TIMEOUT_MS = 2_147_483_647

interface LiveRun {
  readonly attempt: number
  run?: WorklineRun
  /** Why the run is being stopped, when it is. */
  intent?: 'user' | 'pause' | 'time_limit' | 'close' | 'rerun' | 'shutdown'
  timer?: NodeJS.Timeout
  readonly events: WorklineEventRecord[]
  readonly done: Promise<void>
}

/** The plan task behind a workline. */
type Task = PlanTaskArtifact

export class RunManager {
  private readonly projects = new Map<string, ProjectRun>()
  private readonly loading = new Map<string, Promise<ProjectRun | undefined>>()
  private readonly listeners = new Set<(update: RunUpdate) => void>()
  readonly startWorkline: (options: StartWorklineOptions) => WorklineRun
  readonly retryDelaysMs: readonly number[]
  readonly templateDirs: readonly string[]
  readonly msPerMinute: number

  constructor(readonly options: RunManagerOptions) {
    this.msPerMinute = options.msPerMinute ?? 60_000
    this.startWorkline = options.startWorkline ?? startDriver
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    this.templateDirs = options.templateDirs ?? defaultTemplateDirs(options.store.root)
  }

  /** Receive every live update. Returns the unsubscribe function. */
  subscribe(listener: (update: RunUpdate) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit(update: RunUpdate): void {
    for (const listener of this.listeners) {
      try {
        listener(update)
      } catch {
        // one broken listener must not stop the run
      }
    }
  }

  /** The run of one project; throws `RunInputError` (`not_found`) for an unknown id. */
  async project(projectId: string): Promise<ProjectRun> {
    const run = await this.tryProject(projectId)
    if (!run) throw new RunInputError('No project has this id.', 'not_found')
    return run
  }

  private async tryProject(projectId: string, refresh = true): Promise<ProjectRun | undefined> {
    const cached = this.projects.get(projectId)
    if (cached) {
      if (refresh) await cached.refresh()
      return cached
    }
    let loading = this.loading.get(projectId)
    if (!loading) {
      loading = (async () => {
        const snapshot = await this.options.store.read(projectId)
        if (!snapshot) return undefined
        const run = new ProjectRun(this, snapshot)
        await run.load()
        this.projects.set(projectId, run)
        return run
      })().finally(() => this.loading.delete(projectId))
      this.loading.set(projectId, loading)
    }
    return loading
  }

  /** Everything that waits on the person, across projects, plus how each project stands. */
  async inbox(): Promise<InboxOverview> {
    const { projects } = await this.options.store.list()
    const items: InboxItem[] = []
    const rows: InboxProject[] = []
    for (const summary of projects) {
      let run: ProjectRun | undefined
      try {
        run = await this.tryProject(summary.id, false)
        await run?.refreshFrom(summary)
      } catch {
        continue
      }
      if (!run) continue
      const own = run.inboxItems()
      items.push(...own)
      const view = run.view()
      if (view.worklines.length === 0 && !view.started) continue
      rows.push({
        projectId: summary.id,
        name: summary.name,
        waiting: own.length,
        started: view.started,
        paused: view.paused,
        done: view.done,
        counts: view.counts,
      })
    }
    items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    return { items, total: items.length, projects: rows }
  }

  /** Dismiss an inbox item that needs no action: only `deliverables_ready`. */
  async dismiss(itemId: string): Promise<InboxOverview> {
    const [projectId, kind] = itemId.split(':')
    if (kind !== 'deliverables_ready') throw new RunInputError('Only a "deliverables ready" item can be dismissed; the others go away when handled.', 'conflict')
    await (await this.project(projectId)).markDoneSeen()
    return this.inbox()
  }

  /** Stop every running agent, keeping their worklines `paused`, and wait for them to exit. */
  async close(): Promise<void> {
    await Promise.all([...this.projects.values()].map((run) => run.shutdown()))
  }
}

/** One project's run. Created by {@link RunManager.project}. */
export class ProjectRun {
  readonly projectId: string
  private dir: string
  private name: string
  private updatedAt: string
  private plan: PlanArtifact
  private settings: RunSettings = { maxParallel: 3, workspace: { kind: 'folder' }, materials: [] }
  private state: RunStateFile | undefined
  private readonly live = new Map<string, LiveRun>()
  private readonly finalizations = new Set<Promise<void>>()
  private readonly retryTimers = new Map<string, NodeJS.Timeout>()
  /** Commits in progress, so a next attempt in the same worktree waits for them. */
  private readonly commits = new Map<string, Promise<unknown>>()
  /** Bumped by every pause and resume, so a resume still waiting for agents to exit can tell it was overtaken. */
  private resumeToken = 0
  private readonly dirs = new Set<string>()
  private writer: StateWriter
  private activityCount = 0
  private template: ProjectTemplate | null | undefined
  private closed = false
  readonly memory: ProjectMemory

  constructor(
    private readonly manager: RunManager,
    snapshot: ProjectSnapshot,
  ) {
    this.projectId = snapshot.project.id
    this.dir = snapshot.dir
    this.name = snapshot.project.name
    this.updatedAt = snapshot.project.updatedAt
    this.plan = snapshot.plan
    this.memory = new ProjectMemory(this.dir)
    this.writer = new StateWriter(this.dir, () => this.state as RunStateFile)
  }

  get projectDir(): string {
    return this.dir
  }

  /** Read state, settings, and activity back from `.oma/`. Worklines that were running when the service stopped become `paused`. */
  async load(): Promise<void> {
    this.settings = await readRunSettings(this.dir)
    this.activityCount = (await readActivity(this.dir)).length
    this.state = await readRunState(this.dir)
    if (!this.state) return
    let interrupted = false
    for (const rec of Object.values(this.state.worklines)) {
      if (rec.state === 'running' || rec.state === 'reviewing') {
        rec.state = 'paused'
        delete rec.retryAt
        interrupted = true
        const last = rec.attempts.at(-1)
        if (last && !last.endedAt) {
          last.endedAt = rec.updatedAt
          last.outcome = 'stopped'
          last.error = 'The service stopped while the agent was running.'
        }
      }
    }
    if (interrupted) {
      this.state.paused = true
      await this.writer.save()
    }
  }

  /** Pick up plan and name changes made on disk. */
  async refresh(): Promise<void> {
    const snapshot = await this.manager.options.store.read(this.projectId)
    if (!snapshot) return
    this.dir = snapshot.dir
    this.name = snapshot.project.name
    this.updatedAt = snapshot.project.updatedAt
    this.plan = snapshot.plan
  }

  /** The same from a project list entry, reading only `plan.json`. */
  async refreshFrom(summary: ProjectSummary): Promise<void> {
    this.dir = summary.dir
    this.name = summary.name
    this.updatedAt = summary.updatedAt
    const text = await readOptional(join(summary.dir, PLAN_FILE))
    if (text === undefined) return
    try {
      const plan = JSON.parse(text) as PlanArtifact
      if (plan?.version === 1 && Array.isArray(plan.tasks)) this.plan = plan
    } catch {
      // keep the last good plan
    }
  }

  // ---------- reading ----------

  view(): ProjectRunView {
    const worklines = this.tasks().map((task) => this.worklineView(task))
    const counts = Object.fromEntries(WORKLINE_STATES.map((s) => [s, 0])) as Record<WorklineState, number>
    if (this.state) for (const w of worklines) counts[w.state] += 1
    return {
      projectId: this.projectId,
      started: this.state !== undefined,
      paused: this.state?.paused ?? false,
      done: this.isDone(),
      settings: this.settings,
      worklines,
      counts: counts as WorklineCounts,
      ...(this.state ? { startedAt: this.state.startedAt } : {}),
      ...(this.state?.doneAt ? { doneAt: this.state.doneAt } : {}),
    }
  }

  async detail(worklineId: string): Promise<WorklineDetail> {
    const task = this.requireTask(worklineId)
    return { ...this.worklineView(task), brief: await this.brief(task), attemptLog: this.state?.worklines[worklineId]?.attempts ?? [] }
  }

  /** Events of one attempt (the latest by default), after `afterSeq` when given. */
  async events(worklineId: string, attempt?: number, afterSeq = -1): Promise<{ attempt: number; events: WorklineEventRecord[] }> {
    this.requireTask(worklineId)
    const n = attempt ?? this.state?.worklines[worklineId]?.attempts.length ?? 0
    if (n < 1) return { attempt: 0, events: [] }
    const events = await readWorklineEvents(eventsFile(this.dir, worklineId, n))
    return { attempt: n, events: events.filter((e) => e.seq > afterSeq) }
  }

  async activity(afterSeq = -1): Promise<ActivityRecord[]> {
    return (await readActivity(this.dir)).filter((e) => e.seq > afterSeq)
  }

  /** Worklines as the coordinator sees them, for `Coordinator.reply` and `summarize`. */
  async coordinatorSnapshots(): Promise<WorklineSnapshot[]> {
    const out: WorklineSnapshot[] = []
    for (const task of this.tasks()) {
      const view = this.worklineView(task)
      const status: WorklineSnapshot['status'] =
        view.state === 'completed' || view.state === 'closed'
          ? 'done'
          : view.state === 'running' || view.state === 'reviewing'
            ? 'running'
            : view.state === 'needs_you'
              ? view.attention?.kind === 'question' ? 'blocked' : 'failed'
              : view.state === 'queued'
                ? 'queued'
                : 'stopped'
      const deliverables = view.state === 'completed' ? await listFiles(view.outputDir) : []
      out.push({ id: task.id, title: task.title, status, ...(view.agent ? { agent: view.agent } : {}), ...(deliverables.length > 0 ? { deliverables } : {}) })
    }
    return out
  }

  inboxItems(): InboxItem[] {
    const base = { projectId: this.projectId, projectName: this.name }
    if (!this.state) {
      const count = this.tasks().length
      return count > 0 ? [{ ...base, id: `${this.projectId}:plan_ready`, kind: 'plan_ready', count, at: this.updatedAt }] : []
    }
    const items: InboxItem[] = []
    for (const task of this.tasks()) {
      const rec = this.state.worklines[task.id]
      if (!rec || rec.state !== 'needs_you' || !rec.attention) continue
      const line = { ...base, worklineId: task.id, worklineTitle: task.title, agent: this.agentOf(task, rec) }
      if (rec.attention.kind === 'question') {
        for (const q of rec.questions) items.push({ ...line, id: `${this.projectId}:question:${task.id}:${q.id}`, kind: 'question', question: q, at: q.askedAt })
      } else {
        const kind = rec.attention.kind === 'error' ? 'error' : rec.attention.kind
        items.push({ ...line, id: `${this.projectId}:${kind}:${task.id}`, kind, attention: rec.attention, at: rec.updatedAt })
      }
    }
    if (this.state.doneAt && !this.state.doneSeenAt) {
      const completed = Object.values(this.state.worklines).filter((w) => w.state === 'completed').length
      items.push({ ...base, id: `${this.projectId}:deliverables_ready`, kind: 'deliverables_ready', count: completed, at: this.state.doneAt })
    }
    return items
  }

  // ---------- actions ----------

  /**
   * Start the plan, or add worklines the plan gained since it started. The plan
   * must be valid; a code project's repository must have a commit.
   */
  async start(): Promise<ProjectRunView> {
    await this.refresh()
    const tasks = this.tasks()
    if (tasks.length === 0) throw new RunInputError('The plan has no worklines yet.', 'conflict')
    const problems = planProblems(this.plan)
    if (problems.length > 0) throw new RunInputError(`The plan cannot run: ${problems[0]}.`, 'conflict')
    const now = iso()
    const first = !this.state
    if (!this.state) this.state = { schemaVersion: 1, startedAt: now, paused: false, worklines: {} }
    if (this.settings.workspace.kind === 'git' && !this.state.baseCommit) {
      try {
        this.state.baseCommit = await baseCommit(this.settings.workspace.repo)
      } catch (error) {
        if (first) this.state = undefined
        throw new RunInputError((error as Error).message, 'conflict')
      }
    }
    for (const task of tasks) {
      if (!this.state.worklines[task.id]) this.state.worklines[task.id] = newRecord(task.id, now)
    }
    if (this.state.doneAt && tasks.some((t) => !isSettled(this.state!.worklines[t.id].state))) {
      delete this.state.doneAt
      delete this.state.doneSeenAt
    }
    if (first) this.log({ type: 'run_started', at: now, worklines: tasks.length })
    await this.save()
    this.pump()
    this.emitRun()
    this.manager.emit({ type: 'inbox_changed' })
    return this.view()
  }

  async pause(): Promise<ProjectRunView> {
    const state = this.requireStarted()
    this.resumeToken += 1
    if (state.paused) return this.view()
    state.paused = true
    for (const live of this.live.values()) {
      live.intent ??= 'pause'
      void live.run?.stop()
    }
    for (const [id, timer] of this.retryTimers) {
      clearTimeout(timer)
      this.retryTimers.delete(id)
      const rec = state.worklines[id]
      delete rec.retryAt
      this.setState(rec, 'paused')
    }
    this.log({ type: 'project_paused', at: iso() })
    await this.save()
    this.emitRun()
    return this.view()
  }

  async resume(): Promise<ProjectRunView> {
    const state = this.requireStarted()
    if (!state.paused) return this.view()
    const token = ++this.resumeToken
    // Agents stopped by the pause may still be exiting; their worklines turn `paused` when they do.
    await Promise.all([...this.live.values()].map((l) => l.done))
    // A pause or another resume came in meanwhile and decides instead.
    if (token !== this.resumeToken || !state.paused) return this.view()
    state.paused = false
    for (const rec of Object.values(state.worklines)) {
      if (rec.state === 'paused') this.queue(rec, 'resume')
    }
    this.log({ type: 'project_resumed', at: iso() })
    await this.save()
    this.pump()
    this.emitRun()
    return this.view()
  }

  async updateSettings(change: unknown): Promise<RunSettings> {
    const next = mergeRunSettings(this.settings, change)
    if (this.state && JSON.stringify(next.workspace) !== JSON.stringify(this.settings.workspace)) {
      throw new RunInputError('The workspace cannot change after the run has started.', 'conflict')
    }
    if (next.templateId !== this.settings.templateId) this.template = undefined
    this.settings = next
    await writeRunSettings(this.dir, next)
    this.pump()
    this.emitRun()
    return next
  }

  /** Send the person's message to a workline: to the running agent, or to its next attempt. */
  async interject(worklineId: string, text: unknown): Promise<WorklineView> {
    if (typeof text !== 'string' || !text.trim()) throw new RunInputError('"text" must be a non-empty string.')
    const { rec, task } = this.requireRecord(worklineId)
    if (rec.state === 'closed') throw new RunInputError('This workline is closed; rerun it first.', 'conflict')
    const live = this.live.get(worklineId)
    if (live?.run && !live.intent) {
      try {
        await live.run.interject(text)
        return this.worklineView(task)
      } catch {
        // the run finished meanwhile: the message goes to the next attempt
      }
    }
    rec.carryOver.push(text.trim())
    // A message gets a stopped, failed, or finished workline going again. One that waits for answers keeps waiting.
    const handled = rec.state === 'needs_you' && rec.attention?.kind === 'question' && rec.questions.length > 0
    if (!this.live.has(worklineId) && !handled && ['needs_you', 'stopped', 'completed'].includes(rec.state)) {
      if (rec.state === 'completed') this.reopenProject()
      this.queue(rec, 'continue')
    }
    await this.save()
    this.pump()
    this.emitWorkline(task)
    return this.worklineView(task)
  }

  /** Answer one of the agent's questions. Either place in the UI may answer; the second answer finds the question gone. */
  async answer(worklineId: string, questionId: unknown, answer: unknown, via: AnswerSource = 'board'): Promise<WorklineView> {
    if (typeof questionId !== 'string' || typeof answer !== 'string' || !answer.trim()) {
      throw new RunInputError('"questionId" and a non-empty "answer" are required.')
    }
    const { rec, task } = this.requireRecord(worklineId)
    const index = rec.questions.findIndex((q) => q.id === questionId)
    if (index < 0) throw new RunInputError('This question is no longer waiting for an answer.', 'conflict')
    const [question] = rec.questions.splice(index, 1)
    const text = answerText(question.text, answer)
    this.log({ type: 'answered', at: iso(), worklineId, title: task.title, question: question.text, answer: answer.trim(), via })
    const live = this.live.get(worklineId)
    let delivered = false
    if (live?.run && !live.intent) {
      try {
        await live.run.interject(text)
        delivered = true
      } catch {
        // finished meanwhile
      }
    }
    if (!delivered) rec.carryOver.push(text)
    if (rec.questions.length === 0 && rec.state === 'needs_you' && rec.attention?.kind === 'question') {
      if (this.live.has(worklineId)) {
        delete rec.attention
        this.setState(rec, 'running')
      } else {
        this.queue(rec, 'continue')
      }
    }
    await this.save()
    this.pump()
    this.emitWorkline(task)
    this.manager.emit({ type: 'inbox_changed' })
    return this.worklineView(task)
  }

  async stop(worklineId: string): Promise<WorklineView> {
    const { rec, task } = this.requireRecord(worklineId)
    if (rec.state === 'completed' || rec.state === 'closed') throw new RunInputError('This workline is not running.', 'conflict')
    const live = this.live.get(worklineId)
    if (live) {
      live.intent = 'user'
      await live.run?.stop()
      await live.done
      return this.worklineView(task)
    }
    this.clearRetry(worklineId, rec)
    rec.questions = []
    delete rec.attention
    this.setState(rec, 'stopped')
    await this.save()
    this.emitWorkline(task)
    this.manager.emit({ type: 'inbox_changed' })
    return this.worklineView(task)
  }

  /** Run a workline again from its current folder, whatever state it is in. */
  async rerun(worklineId: string): Promise<WorklineView> {
    const { rec, task } = this.requireRecord(worklineId)
    const live = this.live.get(worklineId)
    if (live) {
      live.intent = 'rerun'
      await live.run?.stop()
      await live.done
      return this.worklineView(task)
    }
    this.resetForRerun(worklineId, rec)
    this.queue(rec, 'rerun')
    await this.save()
    this.pump()
    this.emitWorkline(task)
    this.manager.emit({ type: 'inbox_changed' })
    return this.worklineView(task)
  }

  /** Mark a workline as no longer needed. Its dependents go on without it. */
  async close(worklineId: string): Promise<WorklineView> {
    const { rec, task } = this.requireRecord(worklineId)
    const live = this.live.get(worklineId)
    if (live) {
      live.intent = 'close'
      await live.run?.stop()
      await live.done
      return this.worklineView(task)
    }
    this.clearRetry(worklineId, rec)
    rec.questions = []
    delete rec.attention
    this.setState(rec, 'closed')
    this.checkDone()
    await this.save()
    this.pump()
    this.emitWorkline(task)
    this.manager.emit({ type: 'inbox_changed' })
    return this.worklineView(task)
  }

  async markDoneSeen(): Promise<void> {
    const state = this.requireStarted()
    if (!state.doneAt) throw new RunInputError('Not every workline is done yet.', 'conflict')
    state.doneSeenAt ??= iso()
    await this.save()
    this.manager.emit({ type: 'inbox_changed' })
  }

  /** Add a coordinator message to the conversation and notify. */
  recordCoordinatorMessage(text: string): ActivityRecord {
    const entry = this.log({ type: 'coordinator_message', at: iso(), text })
    this.notify({ kind: 'coordinator_message', projectId: this.projectId, text, at: entry.at })
    return entry
  }

  restartCoordinator(): void {
    this.manager.options.restartCoordinator?.()
    this.log({ type: 'coordinator_restarted', at: iso() })
  }

  async shutdown(): Promise<void> {
    this.closed = true
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    const lives = [...this.live.values()]
    const finalizations = [...this.finalizations]
    for (const live of lives) {
      live.intent ??= 'shutdown'
      void live.run?.stop()
    }
    await Promise.all(finalizations)
    if (this.state && lives.length > 0) this.state.paused = true
    if (this.state) await this.save()
  }

  // ---------- scheduling ----------

  /** Start every queued workline whose dependencies are done, up to the parallel limit. */
  private pump(): void {
    const state = this.state
    if (!state || state.paused || this.closed) return
    const tasks = this.tasks()
    // A workline coming back (continue, redo, resume) goes before one that has not started.
    const queued = tasks
      .filter((t) => state.worklines[t.id]?.state === 'queued' && this.waitingOn(t).length === 0)
      .sort((a, b) => Number(state.worklines[a.id].attempts.length === 0) - Number(state.worklines[b.id].attempts.length === 0))
    for (const task of queued) {
      if (this.live.size >= this.settings.maxParallel) break
      this.launch(task, state.worklines[task.id])
    }
  }

  private launch(task: Task, rec: WorklineRecord): void {
    const reason: AttemptReason = rec.next ?? 'start'
    delete rec.next
    delete rec.attention
    delete rec.retryAt
    rec.toolCalls = 0
    delete rec.currentStep
    delete rec.planProgress
    rec.startedAt = iso()
    delete rec.endedAt
    this.setState(rec, 'running')
    let finish!: () => void
    const live: LiveRun = { attempt: rec.attempts.length + 1, events: [], done: new Promise((r) => (finish = r)) }
    this.live.set(task.id, live)
    this.trackFinalization(live.done)
    this.emitWorkline(task)
    void this.runAttempt(task, rec, live, reason)
      .catch((error: unknown) => this.endWithError(task, rec, live, 'unknown', (error as Error).message ?? String(error)))
      .finally(finish)
  }

  /** Track an attempt until review, commit, and its final state save finish. */
  private trackFinalization(done: Promise<void>): void {
    this.finalizations.add(done)
    void done.then(
      () => this.finalizations.delete(done),
      () => this.finalizations.delete(done),
    )
  }

  private async runAttempt(task: Task, rec: WorklineRecord, live: LiveRun, reason: AttemptReason): Promise<void> {
    const attempt: AttemptRecord = { n: live.attempt, reason, agent: null, startedAt: rec.startedAt ?? iso() }
    rec.attempts.push(attempt)

    // Which agent, and its executable. The bundled DSH runtime needs neither detection nor an executable.
    const builtIn = this.manager.options.runtime === 'dsh'
    const agent = builtIn ? 'dsh' : agentIdOf(task.assignee) ?? (await this.manager.options.agents.defaultAgent())
    attempt.agent = agent
    if (!agent) return this.endWithError(task, rec, live, 'agent_unavailable', 'No agent is ready to run this workline.')
    const driver = builtIn ? 'dsh' : DRIVERS[agent]
    if (!driver) return this.endWithError(task, rec, live, 'agent_unsupported', `Worklines cannot run on ${agent} yet.`)
    let executable: AgentExecutable | undefined
    if (!builtIn) {
      try {
        executable = await this.manager.options.agents.requireExecutable(agent)
      } catch (error) {
        if (error instanceof AgentUnavailableError) {
          const state = error.status.state
          const code = state === 'signed_out' || state === 'not_installed' ? state : 'agent_unavailable'
          return this.endWithError(task, rec, live, code, error.message)
        }
        throw error
      }
    }

    // Where it works.
    const outputDir = await this.manager.options.store.ensureOutputDir(this.projectId, task.id)
    let workdir = outputDir
    if (this.settings.workspace.kind === 'git') {
      const repo = this.settings.workspace.repo
      const branch = worklineBranch(this.projectId, task.id)
      workdir = worktreePath(this.dir, task.id)
      await this.commits.get(task.id)?.catch(() => {})
      try {
        await prepareWorktree({ repo, path: workdir, branch, startPoint: await this.startPoint(task, repo) })
      } catch (error) {
        if (error instanceof WorkspaceError) return this.endWithError(task, rec, live, 'workspace_failed', error.message)
        throw error
      }
      rec.branch = branch
    }
    rec.workdir = workdir

    // Skills and limits from the template.
    const template = await this.loadTemplate()
    const templateLine = template?.worklines.find((w) => w.id === task.id)
    if (template && templateLine) {
      try {
        await installWorklineSkills(template, task.id, workdir)
      } catch (error) {
        return this.endWithError(task, rec, live, 'workspace_failed', `Could not install the workline's skills: ${(error as Error).message}`)
      }
    }
    const maxMinutes = templateLine?.limits.maxMinutes

    if (live.intent) return this.finishAttempt(task, rec, live, { ok: false, reason: 'stopped', output: '', durationMs: 0 }, true)

    // The prompt, built last so it carries every message that arrived meanwhile.
    const carryOver = rec.carryOver.splice(0)
    // Messages go back to the workline unless an agent really starts with them.
    const restore = () => rec.carryOver.unshift(...carryOver.filter((m) => !rec.carryOver.includes(m)))
    let prompt: string
    try {
      prompt = await this.buildPrompt(task, rec, { workdir, outputDir, reason, carryOver, ...(maxMinutes !== undefined ? { maxMinutes } : {}) })
      await mkdir(worklineRunDir(this.dir, task.id), { recursive: true })
      await writeFile(promptFile(this.dir, task.id, live.attempt), prompt)
    } catch (error) {
      restore()
      throw error
    }
    if (live.intent) {
      restore()
      return this.finishAttempt(task, rec, live, { ok: false, reason: 'stopped', output: '', durationMs: 0 }, true)
    }

    const file = eventsFile(this.dir, task.id, live.attempt)
    const env = executable ? agentEnv(executable) : {}
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    const run = this.manager.startWorkline({
      agent: driver,
      prompt,
      cwd: workdir,
      projectDir: this.dir,
      ...(executable ? { executable: executable.path } : {}),
      ...(env[pathKey] ? { env: { [pathKey]: env[pathKey] as string } } : {}),
      trackFiles: { ignore: INSTALLED_DIRS },
      onEvent: (event) => this.onEvent(task, rec, live, file, event),
    })
    live.run = run
    const limitMs = maxMinutes !== undefined ? maxMinutes * this.manager.msPerMinute : undefined
    // Node fires longer timeouts at once, so a limit past about 24 days is not enforced.
    if (limitMs !== undefined && limitMs <= MAX_TIMEOUT_MS) {
      live.timer = setTimeout(() => {
        live.intent ??= 'time_limit'
        void run.stop()
      }, limitMs)
    }
    await this.save()
    const result = await run.done
    if (live.timer) clearTimeout(live.timer)
    await this.finishAttempt(task, rec, live, result, false)
  }

  private async buildPrompt(
    task: Task,
    rec: WorklineRecord,
    input: { workdir: string; outputDir: string; reason: AttemptReason; carryOver: string[]; maxMinutes?: number },
  ): Promise<string> {
    const { workdir, outputDir, reason, carryOver, maxMinutes } = input
    return worklinePrompt({
      title: task.title,
      brief: await this.brief(task),
      instructions: (await readOptional(join(this.dir, INSTRUCTIONS_FILE))) ?? '',
      projectDir: this.dir,
      workdir,
      outputDir,
      ...(rec.branch ? { branch: rec.branch } : {}),
      materials: this.settings.materials,
      dependencies: await this.dependencyResults(task),
      ...(maxMinutes !== undefined ? { maxMinutes } : {}),
      reason,
      carryOver,
      previousOutput: await readOptional(join(worklineRunDir(this.dir, task.id), 'output.md')),
      ...(rec.review?.feedback ? { reviewFeedback: rec.review.feedback } : {}),
    })
  }

  private onEvent(task: Task, rec: WorklineRecord, live: LiveRun, file: string, event: WorklineEventRecord): void {
    try {
      appendJsonLine(file, event, this.dirs)
    } catch {
      // a full disk must not break the run; the state still follows the process
    }
    this.manager.emit({ type: 'workline_event', projectId: this.projectId, worklineId: task.id, attempt: live.attempt, event })
    let changed = true
    switch (event.type) {
      case 'step':
        rec.currentStep = event.title
        rec.planProgress = { done: event.plan.filter((s) => s.status === 'completed').length, total: event.plan.length }
        break
      case 'tool_start':
        rec.toolCalls += 1
        if (!rec.planProgress) rec.currentStep = event.title
        break
      case 'usage': {
        const { type: _t, seq: _s, at: _a, ...usage } = event
        rec.usage = usage
        break
      }
      case 'error':
        live.events.push(event)
        changed = false
        break
      case 'status':
        // Output after a stall: the agent is working again.
        if (event.status !== 'running' || rec.state !== 'needs_you' || rec.attention?.kind !== 'error' || rec.attention.code !== 'stalled') {
          changed = false
          break
        }
        delete rec.attention
        rec.state = rec.questions.length > 0 ? 'needs_you' : 'running'
        if (rec.questions.length > 0) rec.attention = { kind: 'question' }
        this.manager.emit({ type: 'inbox_changed' })
        break
      case 'question': {
        if (live.intent) break
        const id = `${live.attempt}-${event.id || rec.questions.length}`
        if (rec.questions.some((q) => q.id === id)) break
        rec.questions.push({ id, text: event.text, ...(event.options ? { options: event.options } : {}), askedAt: new Date(event.at).toISOString(), attempt: live.attempt })
        if (rec.state !== 'needs_you') this.needsYou(task, rec, { kind: 'question' })
        this.manager.emit({ type: 'inbox_changed' })
        break
      }
      default:
        // The drivers' no-output watchdog. The agent keeps running; the person decides whether to wait or stop it.
        if ((event as { type: string }).type === 'stalled' && !live.intent && rec.state === 'running') {
          const minutes = Math.round(Number((event as { silentMs?: unknown }).silentMs ?? 0) / 60_000)
          this.needsYou(task, rec, { kind: 'error', code: 'stalled', message: `No output for ${minutes} minutes.` })
          this.manager.emit({ type: 'inbox_changed' })
        } else {
          changed = false
        }
    }
    if (changed) {
      rec.updatedAt = iso()
      void this.save()
      this.emitWorkline(task)
    }
  }

  /** Decide where a workline goes after its agent exited (or never started). */
  private async finishAttempt(task: Task, rec: WorklineRecord, live: LiveRun, result: WorklineResult, notStarted: boolean): Promise<void> {
    const attempt = rec.attempts.at(-1)
    if (attempt) {
      attempt.endedAt = iso()
      attempt.outcome = notStarted ? 'not_started' : result.reason
      if (result.error) attempt.error = result.error
      attempt.durationMs = result.durationMs
    }
    if (result.filesChanged) rec.filesChanged = result.filesChanged
    if (result.usage) rec.usage = result.usage
    if (result.output.trim()) await writeFile(join(worklineRunDir(this.dir, task.id), 'output.md'), result.output).catch(() => {})
    await this.memory.rebuildIndex().catch(() => {})
    rec.endedAt = iso()
    this.live.delete(task.id)

    switch (live.intent) {
      case 'user':
        rec.questions = []
        delete rec.attention
        this.setState(rec, 'stopped')
        break
      case 'pause':
      case 'shutdown':
        // An open question keeps waiting for its answer through the pause.
        if (rec.questions.length > 0) {
          rec.attention = { kind: 'question' }
          this.setState(rec, 'needs_you')
        } else {
          this.setState(rec, 'paused')
        }
        break
      case 'close':
        rec.questions = []
        delete rec.attention
        this.setState(rec, 'closed')
        this.checkDone()
        break
      case 'rerun':
        this.resetForRerun(task.id, rec)
        this.queue(rec, 'rerun')
        break
      case 'time_limit':
        this.needsYou(task, rec, { kind: 'error', code: 'time_limit', message: 'The workline ran past its time limit and was stopped.' })
        break
      default:
        if (rec.questions.length > 0) {
          // The agent asked and the person has not answered: it waits, however the session ended.
          if (rec.state !== 'needs_you' || rec.attention?.kind !== 'question') this.needsYou(task, rec, { kind: 'question' })
        } else if (rec.carryOver.length > 0) {
          this.queue(rec, 'continue')
        } else if (result.ok) {
          rec.retries = 0
          await this.review(task, rec, result)
        } else {
          this.onFailure(task, rec, live, result)
        }
    }
    // The finished workline is reported before the dependents it unblocks start.
    this.emitWorkline(task)
    this.pump()
    this.emitRun()
    this.manager.emit({ type: 'inbox_changed' })
    await this.save()
  }

  private onFailure(task: Task, rec: WorklineRecord, live: LiveRun, result: WorklineResult): void {
    const decision = decideOnFailure(live.events, result.error, rec.retries, this.manager.retryDelaysMs)
    if (decision.action === 'retry') {
      rec.retries += 1
      rec.retryAt = new Date(Date.now() + decision.delayMs).toISOString()
      this.setState(rec, 'running')
      const timer = setTimeout(() => {
        this.retryTimers.delete(task.id)
        const state = this.state
        if (!state || state.paused || this.closed || rec.state !== 'running' || !rec.retryAt) return
        delete rec.retryAt
        this.queue(rec, 'retry')
        this.pump()
        this.emitWorkline(task)
        void this.save()
      }, decision.delayMs)
      this.retryTimers.set(task.id, timer)
      return
    }
    const agent = rec.attempts.at(-1)?.agent ?? null
    if (decision.action === 'quota') this.needsYou(task, rec, { kind: 'quota_exhausted', agent, message: decision.message })
    else this.needsYou(task, rec, { kind: 'error', code: decision.code, message: decision.message })
  }

  private async review(task: Task, rec: WorklineRecord, result: WorklineResult): Promise<void> {
    const hook = this.manager.options.review
    if (!hook) return this.complete(task, rec, result)
    this.setState(rec, 'reviewing')
    this.emitWorkline(task)
    let outcome: ReviewOutcome | null
    try {
      outcome = await hook({
        projectId: this.projectId,
        projectDir: this.dir,
        worklineId: task.id,
        title: task.title,
        brief: await this.brief(task),
        workdir: rec.workdir ?? join(this.dir, OUTPUTS_DIR, task.id),
        outputDir: join(this.dir, OUTPUTS_DIR, task.id),
        attempt: rec.attempts.length,
        output: result.output,
        ...(this.settings.templateId ? { templateId: this.settings.templateId } : {}),
      })
    } catch (error) {
      if (rec.state === 'reviewing') this.needsYou(task, rec, { kind: 'error', code: 'unknown', message: `The review could not run: ${(error as Error).message}` })
      return
    }
    // The person may have stopped, closed, or rerun the workline while it was reviewed.
    if (rec.state !== 'reviewing') return
    if (!outcome) return this.complete(task, rec, result)
    rec.review = { pass: outcome.pass, ...(outcome.feedback ? { feedback: outcome.feedback } : {}), ...(outcome.reportPath ? { reportPath: outcome.reportPath } : {}), at: iso() }
    if (outcome.pass) return this.complete(task, rec, result)
    rec.reviewFailures += 1
    if (rec.reviewFailures > REVIEW_REDO_LIMIT) {
      this.needsYou(task, rec, { kind: 'review_failed', feedback: outcome.feedback ?? '', ...(outcome.reportPath ? { reportPath: outcome.reportPath } : {}) })
    } else {
      this.queue(rec, 'review_redo')
    }
  }

  private async complete(task: Task, rec: WorklineRecord, result: WorklineResult): Promise<void> {
    const before = { state: rec.state, attempts: rec.attempts.length }
    // The person may stop, close, or rerun the workline while its work is committed.
    const unchanged = () => rec.state === before.state && rec.attempts.length === before.attempts
    if (this.settings.workspace.kind === 'git' && rec.workdir) {
      const commit = commitWorkline(rec.workdir, `${task.title}\n\nWork of the OMA Projects workline "${task.id}".`)
      this.commits.set(task.id, commit)
      try {
        await commit
      } catch (error) {
        if (unchanged()) this.needsYou(task, rec, { kind: 'error', code: 'workspace_failed', message: `Could not commit the workline's changes: ${(error as Error).message}` })
        return
      } finally {
        if (this.commits.get(task.id) === commit) this.commits.delete(task.id)
      }
    }
    if (!unchanged()) return
    // A message that came in while the work was reviewed or committed starts another attempt.
    if (rec.carryOver.length > 0) return this.queue(rec, 'continue')
    rec.conclusion = oneSentence(result.output) || 'Finished.'
    this.setState(rec, 'completed')
    this.log({ type: 'workline_done', at: iso(), worklineId: task.id, title: task.title, conclusion: rec.conclusion })
    this.checkDone()
  }

  private checkDone(): void {
    const state = this.state
    if (!state || state.doneAt || !this.isDone()) return
    state.doneAt = iso()
    this.log({ type: 'project_done', at: state.doneAt })
  }

  private isDone(): boolean {
    const state = this.state
    const tasks = this.tasks()
    return !!state && tasks.length > 0 && tasks.every((t) => isSettled(state.worklines[t.id]?.state))
  }

  private endWithError(task: Task, rec: WorklineRecord, live: LiveRun, code: Extract<Attention, { kind: 'error' }>['code'], message: string): Promise<void> {
    if (live.intent) return this.finishAttempt(task, rec, live, { ok: false, reason: 'stopped', output: '', durationMs: 0 }, true)
    const attempt = rec.attempts.at(-1)
    if (attempt && !attempt.endedAt) {
      attempt.endedAt = iso()
      attempt.outcome = 'not_started'
      attempt.error = message
    }
    this.live.delete(task.id)
    rec.endedAt = iso()
    this.needsYou(task, rec, { kind: 'error', code, message })
    return this.save().then(() => {
      this.pump()
      this.emitWorkline(task)
      this.emitRun()
      this.manager.emit({ type: 'inbox_changed' })
    })
  }

  private needsYou(task: Task, rec: WorklineRecord, attention: Attention): void {
    rec.attention = attention
    this.setState(rec, 'needs_you')
    this.log({ type: 'workline_needs_you', at: iso(), worklineId: task.id, title: task.title, attention })
    const at = iso()
    this.notify({ kind: 'needs_you', projectId: this.projectId, worklineId: task.id, attention, at })
    if (attention.kind === 'error' || attention.kind === 'quota_exhausted') {
      this.notify({ kind: 'workline_error', projectId: this.projectId, worklineId: task.id, attention, at })
    }
  }

  private queue(rec: WorklineRecord, reason: AttemptReason): void {
    rec.next = reason
    delete rec.attention
    this.setState(rec, 'queued')
  }

  /** Reopen a project whose settled work has been queued again. */
  private reopenProject(): void {
    if (!this.state) return
    delete this.state.doneAt
    delete this.state.doneSeenAt
  }

  private resetForRerun(worklineId: string, rec: WorklineRecord): void {
    this.clearRetry(worklineId, rec)
    rec.questions = []
    rec.reviewFailures = 0
    rec.retries = 0
    delete rec.review
    delete rec.conclusion
    this.reopenProject()
  }

  private clearRetry(worklineId: string, rec: WorklineRecord): void {
    const timer = this.retryTimers.get(worklineId)
    if (timer) clearTimeout(timer)
    this.retryTimers.delete(worklineId)
    delete rec.retryAt
  }

  private setState(rec: WorklineRecord, state: WorklineState): void {
    rec.state = state
    rec.updatedAt = iso()
  }

  // ---------- helpers ----------

  private tasks(): Task[] {
    return Array.isArray(this.plan.tasks) ? this.plan.tasks : []
  }

  private requireTask(worklineId: string): Task {
    const task = this.tasks().find((t) => t.id === worklineId)
    if (!task) throw new RunInputError('No workline has this id.', 'not_found')
    return task
  }

  private requireStarted(): RunStateFile {
    if (!this.state) throw new RunInputError('The plan has not been started.', 'conflict')
    return this.state
  }

  private requireRecord(worklineId: string): { rec: WorklineRecord; task: Task } {
    const task = this.requireTask(worklineId)
    const rec = this.requireStarted().worklines[worklineId]
    if (!rec) throw new RunInputError('This workline has not been added to the run; start the plan again.', 'conflict')
    return { rec, task }
  }

  private waitingOn(task: Task): string[] {
    const worklines = this.state?.worklines ?? {}
    return (task.dependsOn ?? []).filter((dep) => !isSettled(worklines[dep]?.state))
  }

  private agentOf(task: Task, rec: WorklineRecord | undefined): AgentId | null {
    return rec?.attempts.at(-1)?.agent ?? agentIdOf(task.assignee) ?? null
  }

  private worklineView(task: Task): WorklineView {
    const rec = this.state?.worklines[task.id]
    const outputDir = join(this.dir, OUTPUTS_DIR, task.id)
    const maxMinutes = this.template?.worklines.find((w) => w.id === task.id)?.limits.maxMinutes
    return {
      id: task.id,
      title: task.title,
      agent: this.agentOf(task, rec),
      dependsOn: task.dependsOn ?? [],
      waitingOn: this.waitingOn(task),
      state: rec?.state ?? 'queued',
      ...(rec?.attention ? { attention: rec.attention } : {}),
      questions: rec?.questions ?? [],
      attempts: rec?.attempts.length ?? 0,
      ...(rec?.currentStep ? { currentStep: rec.currentStep } : {}),
      ...(rec?.planProgress ? { planProgress: rec.planProgress } : {}),
      toolCalls: rec?.toolCalls ?? 0,
      ...(rec?.conclusion ? { conclusion: rec.conclusion } : {}),
      ...(rec?.review ? { review: rec.review } : {}),
      ...(rec?.retryAt ? { retryAt: rec.retryAt } : {}),
      ...(rec?.filesChanged ? { filesChanged: rec.filesChanged } : {}),
      ...(rec?.usage ? { usage: rec.usage } : {}),
      ...(rec?.workdir ? { workdir: rec.workdir } : {}),
      outputDir,
      ...(rec?.branch ? { branch: rec.branch } : {}),
      ...(maxMinutes !== undefined ? { maxMinutes } : {}),
      ...(rec?.startedAt ? { startedAt: rec.startedAt } : {}),
      ...(rec?.endedAt ? { endedAt: rec.endedAt } : {}),
      ...(rec ? { updatedAt: rec.updatedAt } : {}),
    }
  }

  private async brief(task: Task): Promise<string> {
    return (await readOptional(join(this.dir, BRIEFS_DIR, `${task.id}.md`)))?.trim() || task.description
  }

  private async dependencyResults(task: Task): Promise<DependencyResult[]> {
    const out: DependencyResult[] = []
    for (const depId of task.dependsOn ?? []) {
      const dep = this.tasks().find((t) => t.id === depId)
      const rec = this.state?.worklines[depId]
      if (!dep || rec?.state !== 'completed') continue
      const output = await readOptional(join(worklineRunDir(this.dir, depId), 'output.md'))
      out.push({
        id: depId,
        title: dep.title,
        ...(rec.conclusion ? { conclusion: rec.conclusion } : {}),
        ...(output ? { output } : {}),
        outputDir: join(this.dir, OUTPUTS_DIR, depId),
        ...(rec.branch ? { branch: rec.branch } : {}),
      })
    }
    return out
  }

  /** A code workline with one dependency starts from that dependency's branch; otherwise from the run's base commit. */
  private async startPoint(task: Task, repo: string): Promise<string> {
    const deps = task.dependsOn ?? []
    if (deps.length === 1) {
      const branch = this.state?.worklines[deps[0]]?.branch
      const head = branch ? await branchHead(repo, branch) : undefined
      if (head) return head
    }
    return this.state?.baseCommit ?? 'HEAD'
  }

  private async loadTemplate(): Promise<ProjectTemplate | null> {
    if (this.template !== undefined) return this.template
    const id = this.settings.templateId
    if (!id) return (this.template = null)
    const { templates } = await listTemplates(this.manager.templateDirs)
    return (this.template = templates.find((t) => t.id === id) ?? null)
  }

  private log(entry: ActivityEntry): ActivityRecord {
    const record = { ...entry, seq: this.activityCount++ } as ActivityRecord
    try {
      appendJsonLine(activityFile(this.dir), entry, this.dirs)
    } catch {
      // the conversation log is best-effort; state is what counts
    }
    this.manager.emit({ type: 'activity', projectId: this.projectId, entry: record })
    return record
  }

  private notify(notification: RunNotification): void {
    this.manager.emit({ type: 'notification', notification })
  }

  private emitWorkline(task: Task): void {
    this.manager.emit({ type: 'workline', projectId: this.projectId, workline: this.worklineView(task) })
  }

  private emitRun(): void {
    const view = this.view()
    this.manager.emit({ type: 'run', projectId: this.projectId, started: view.started, paused: view.paused, done: view.done, counts: view.counts })
  }

  private save(): Promise<void> {
    if (!this.state) return Promise.resolve()
    return this.writer.save().catch((error: unknown) => {
      console.error(`Could not save the run state of ${this.dir}:`, error)
    })
  }
}

function newRecord(id: string, now: string): WorklineRecord {
  return { id, state: 'queued', questions: [], carryOver: [], attempts: [], reviewFailures: 0, retries: 0, toolCalls: 0, updatedAt: now }
}

function isSettled(state: WorklineState | undefined): boolean {
  return state === 'completed' || state === 'closed'
}

/** The plan's `assignee` as an agent id; anything else means the default agent. */
export function agentIdOf(assignee: string | undefined): AgentId | undefined {
  if (!assignee) return undefined
  const name = assignee.trim().toLowerCase()
  if (name === 'claude-code') return 'claude'
  return isAgentId(name) ? name : undefined
}

/** The first sentence of the agent's final answer, for the conversation's one-line event. */
export function oneSentence(text: string): string {
  const line = text
    .split('\n')
    .map((l) =>
      l
        .replace(/^\s*(#+|[-*>]|\d+\.)\s*/, '')
        // Links keep their text: agents link deliverables by long absolute paths.
        .replace(/\[([^\]]*)\]\((?:<[^>]*>|[^)\s]*)\)/g, '$1')
        .replace(/\*\*|`/g, '')
        .trim(),
    )
    .find(Boolean)
  if (!line) return ''
  // Latin sentence ends need a space after them (so "v1.2" stays whole); CJK ones do not.
  const match = /^(.+?(?:[.!?](?=\s|$)|[。！？]))/u.exec(line)
  const sentence = match ? match[1] : line
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true, recursive: true })
    return entries
      .filter((e) => e.isFile() && !relativeHasDotSegment(join(e.parentPath, e.name).slice(dir.length + 1)))
      .map((e) => join(e.parentPath, e.name))
      .sort()
  } catch {
    return []
  }
}

/** Installed skills and run records live in dot folders; they are never deliverables. */
function relativeHasDotSegment(rel: string): boolean {
  return rel.split(/[\\/]/).some((part) => part.startsWith('.'))
}

function iso(): string {
  return new Date().toISOString()
}
