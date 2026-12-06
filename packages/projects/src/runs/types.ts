/**
 * Types for running a project's worklines: the states a workline moves
 * through, what the UI reads, and what is kept in the project's `.oma/`
 * folder. Everything here is plain JSON so it can go over HTTP and to disk.
 */
import type { AgentId } from '../agents/catalog.js'
import type { WorklineEventRecord, WorklineFileChange, WorklineUsage } from '../drivers/events.js'

/**
 * Where a workline stands.
 *
 * - `queued`: waiting for its dependencies or for a free slot.
 * - `running`: an agent is working on it (or it waits for an automatic retry, see `retryAt`).
 * - `reviewing`: the agent finished and the deliverables are being checked.
 * - `completed`: done; dependents may start.
 * - `needs_you`: stopped until the person acts; `attention` says why.
 * - `paused`: was running when the project was paused or the service stopped; continuing the project resumes it.
 * - `stopped`: the person stopped it.
 * - `closed`: the person marked it as no longer needed. Dependents treat it as done.
 */
export type WorklineState = 'queued' | 'running' | 'reviewing' | 'completed' | 'needs_you' | 'paused' | 'stopped' | 'closed'

export const WORKLINE_STATES: readonly WorklineState[] = [
  'queued',
  'running',
  'reviewing',
  'completed',
  'needs_you',
  'paused',
  'stopped',
  'closed',
]

/**
 * Why an ended or failed run needs the person. `code` is stable and the UI words it.
 * The first six are the drivers' error categories:
 * - `signed_out`: the agent is signed out.
 * - `rate_limited`: still rate limited after the automatic retries.
 * - `upstream`: the agent's provider failed.
 * - `not_installed`: the agent's executable is missing.
 * - `bad_config`: the agent's own settings are wrong.
 * - `unknown`: any other failure.
 * The rest come from running the workline:
 * - `stalled`: the agent has produced no output for a while; it is still running, and output clears this.
 * - `time_limit`: the workline ran past its `maxMinutes` and was stopped.
 * - `agent_unavailable`: the agent is not installed or not ready.
 * - `agent_unsupported`: no workline driver exists yet for this agent.
 * - `workspace_failed`: the working folder or git worktree could not be prepared, or its changes could not be committed.
 */
export type WorklineErrorCode =
  | 'signed_out'
  | 'rate_limited'
  | 'upstream'
  | 'not_installed'
  | 'bad_config'
  | 'unknown'
  | 'stalled'
  | 'time_limit'
  | 'agent_unavailable'
  | 'agent_unsupported'
  | 'workspace_failed'

/** A question the agent asked that the person has not answered yet. */
export interface PendingQuestion {
  /** Unique within the workline. */
  readonly id: string
  readonly text: string
  readonly options?: readonly string[]
  readonly askedAt: string
  /** Attempt that asked it. */
  readonly attempt: number
}

/** Why a workline is `needs_you`. */
export type Attention =
  | { readonly kind: 'question' }
  | { readonly kind: 'error'; readonly code: WorklineErrorCode; readonly message: string }
  /** The agent's plan or credit ran out; it is not retried. `agent` says whose, so the person can switch. */
  | { readonly kind: 'quota_exhausted'; readonly agent: AgentId | null; readonly message: string }
  /** The deliverables failed review twice. `feedback` is the last reviewer's reason. */
  | { readonly kind: 'review_failed'; readonly feedback: string; readonly reportPath?: string }

/** Why an attempt was started. */
export type AttemptReason = 'start' | 'rerun' | 'continue' | 'retry' | 'review_redo' | 'resume'

/** One agent session of a workline. A workline gets a new attempt on rerun, continuation, retry, or resume. */
export interface AttemptRecord {
  /** 1-based. */
  readonly n: number
  readonly reason: AttemptReason
  agent: AgentId | null
  readonly startedAt: string
  endedAt?: string
  /** `done.reason` from the driver, or `not_started` when the agent never started. */
  outcome?: 'completed' | 'failed' | 'stopped' | 'not_started'
  error?: string
  durationMs?: number
}

/** The latest review result, as the review hook reported it. */
export interface ReviewRecord {
  readonly pass: boolean
  readonly feedback?: string
  readonly reportPath?: string
  readonly at: string
}

/** What `.oma/runs/state.json` keeps per workline. */
export interface WorklineRecord {
  readonly id: string
  state: WorklineState
  attention?: Attention
  questions: PendingQuestion[]
  /** Answers and messages that wait for the next attempt because no agent was running to take them. */
  carryOver: string[]
  /** Why the next attempt starts, while `queued`; absent means a first start. */
  next?: AttemptReason
  attempts: AttemptRecord[]
  /** Review failures since the last rerun. */
  reviewFailures: number
  review?: ReviewRecord
  /** Automatic retries since the last successful start. */
  retries: number
  /** When an automatic retry is due (ISO time). */
  retryAt?: string
  /** One sentence from the agent's final answer, set when the workline completes. */
  conclusion?: string
  /** The step the agent is on: its plan step, else its latest tool call. */
  currentStep?: string
  /** Position in the agent's own plan, when it keeps one. */
  planProgress?: { readonly done: number; readonly total: number }
  /** Tool calls in the current attempt. */
  toolCalls: number
  filesChanged?: WorklineFileChange[]
  usage?: WorklineUsage
  workdir?: string
  /** Git branch of a code project's workline. */
  branch?: string
  startedAt?: string
  endedAt?: string
  updatedAt: string
}

/** What `.oma/runs/state.json` holds. */
export interface RunStateFile {
  readonly schemaVersion: 1
  readonly startedAt: string
  paused: boolean
  /** Commit the code project's worktrees branch from, fixed at the first start. */
  baseCommit?: string
  /** Set once the person has seen that every deliverable is in. */
  doneSeenAt?: string
  /** Set when every workline is completed or closed. */
  doneAt?: string
  worklines: Record<string, WorklineRecord>
}

/** A workline as the UI shows it. */
export interface WorklineView {
  readonly id: string
  readonly title: string
  /** Agent that runs it: the plan's assignee, else the default agent at start. */
  readonly agent: AgentId | null
  readonly dependsOn: readonly string[]
  /** Dependencies not yet completed or closed. */
  readonly waitingOn: readonly string[]
  readonly state: WorklineState
  readonly attention?: Attention
  readonly questions: readonly PendingQuestion[]
  /** Attempts so far; 0 before the first start. */
  readonly attempts: number
  readonly currentStep?: string
  readonly planProgress?: { readonly done: number; readonly total: number }
  readonly toolCalls: number
  readonly conclusion?: string
  readonly review?: ReviewRecord
  readonly retryAt?: string
  readonly filesChanged?: readonly WorklineFileChange[]
  readonly usage?: WorklineUsage
  /** Where the agent works: `outputs/<id>/` or the code project's worktree. */
  readonly workdir?: string
  /** Where deliverables go: `outputs/<id>/`. */
  readonly outputDir: string
  readonly branch?: string
  readonly maxMinutes?: number
  readonly startedAt?: string
  readonly endedAt?: string
  readonly updatedAt?: string
}

/** One workline in full: its view, the brief the agent got, and every attempt. */
export interface WorklineDetail extends WorklineView {
  /** The coordinator's brief, exactly as in `briefs/<id>.md` (or the plan when there is no brief file). */
  readonly brief: string
  readonly attemptLog: readonly AttemptRecord[]
}

export type WorklineCounts = Readonly<Record<WorklineState, number>>

/** A project's run as the UI shows it. */
export interface ProjectRunView {
  readonly projectId: string
  /** False until the person starts the plan. */
  readonly started: boolean
  readonly paused: boolean
  /** Every workline is completed or closed. */
  readonly done: boolean
  readonly settings: RunSettings
  readonly worklines: readonly WorklineView[]
  readonly counts: WorklineCounts
  readonly startedAt?: string
  readonly doneAt?: string
}

/** Where a code project's worklines work. */
export type WorkspaceSettings =
  /** Each workline works in `outputs/<id>/`. */
  | { readonly kind: 'folder' }
  /** Each workline works in its own git worktree and branch of `repo`; the person's checkout is never touched. */
  | { readonly kind: 'git'; readonly repo: string }

/** Project run settings, kept in `.oma/run-settings.json`. */
export interface RunSettings {
  /** Worklines that may run at once; the rest queue. 1 to 16, default 3. */
  readonly maxParallel: number
  readonly workspace: WorkspaceSettings
  /** Absolute paths of project materials. Worklines read them in place and never get a copy. */
  readonly materials: readonly string[]
  /** Template the plan came from, by id; supplies skills and per-workline limits. */
  readonly templateId?: string
}

/** Kinds of entries in a project's activity log, the coordinator conversation's event lines. */
export type ActivityEntry =
  | { readonly type: 'run_started'; readonly at: string; readonly worklines: number }
  | { readonly type: 'workline_done'; readonly at: string; readonly worklineId: string; readonly title: string; readonly conclusion: string }
  | { readonly type: 'workline_needs_you'; readonly at: string; readonly worklineId: string; readonly title: string; readonly attention: Attention }
  | { readonly type: 'answered'; readonly at: string; readonly worklineId: string; readonly title: string; readonly question: string; readonly answer: string; readonly via: AnswerSource }
  | { readonly type: 'project_paused' | 'project_resumed'; readonly at: string }
  | { readonly type: 'project_done'; readonly at: string }
  | { readonly type: 'coordinator_message'; readonly at: string; readonly text: string }
  | { readonly type: 'coordinator_restarted'; readonly at: string }

/** An activity entry with its line number in the log, so a reader can ask for what came after. */
export type ActivityRecord = ActivityEntry & { readonly seq: number }

/** Where the person answered from. Both count the same; the UI drops the item from the other place. */
export type AnswerSource = 'inbox' | 'board'

/** Kinds of inbox items, across projects. */
export type InboxKind = 'question' | 'plan_ready' | 'error' | 'quota_exhausted' | 'review_failed' | 'deliverables_ready'

export interface InboxItem {
  /** Stable while the item stands: `<projectId>:<kind>[:<worklineId>[:<questionId>]]`. */
  readonly id: string
  readonly kind: InboxKind
  readonly projectId: string
  readonly projectName: string
  readonly worklineId?: string
  readonly worklineTitle?: string
  readonly agent?: AgentId | null
  readonly question?: PendingQuestion
  readonly attention?: Attention
  /** `plan_ready`: worklines in the plan. `deliverables_ready`: worklines completed. */
  readonly count?: number
  readonly at: string
}

/** Per project: does anything wait on the person, and how its worklines stand. */
export interface InboxProject {
  readonly projectId: string
  readonly name: string
  /** Inbox items in this project; the sidebar dot shows when this is above 0. */
  readonly waiting: number
  readonly started: boolean
  readonly paused: boolean
  readonly done: boolean
  readonly counts: WorklineCounts
}

export interface InboxOverview {
  /** Newest first. */
  readonly items: readonly InboxItem[]
  /** `items.length`, for the sidebar. */
  readonly total: number
  /** Every project with a plan or a run; `running` lists the ones started and not done. */
  readonly projects: readonly InboxProject[]
}

/** Something worth a system notification. */
export interface RunNotification {
  readonly kind: 'coordinator_message' | 'workline_error' | 'needs_you'
  readonly projectId: string
  readonly worklineId?: string
  readonly attention?: Attention
  readonly text?: string
  readonly at: string
}

/** What the live stream (`GET /api/events`) carries. */
export type RunUpdate =
  | { readonly type: 'workline'; readonly projectId: string; readonly workline: WorklineView }
  | { readonly type: 'workline_event'; readonly projectId: string; readonly worklineId: string; readonly attempt: number; readonly event: WorklineEventRecord }
  | { readonly type: 'run'; readonly projectId: string; readonly started: boolean; readonly paused: boolean; readonly done: boolean; readonly counts: WorklineCounts }
  | { readonly type: 'activity'; readonly projectId: string; readonly entry: ActivityRecord }
  /** Something in the inbox changed; read `GET /api/inbox` again. */
  | { readonly type: 'inbox_changed' }
  | { readonly type: 'notification'; readonly notification: RunNotification }
