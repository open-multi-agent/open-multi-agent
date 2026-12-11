/**
 * One workline as one DSH session: send the prompt, turn the session tree's
 * notifications into workline events, answer questions through
 * interjections, and end the sessions through the plugin's control channel.
 *
 * A workline finishes when its root session goes idle, `session/wait` says
 * the subagent tree is quiet, and DSH counts no other work for any session in
 * the tree (a background job keeps it running until the job ends and the
 * model has had its follow-up turn). Every finish, stop, or failure then ends
 * the sessions in DSH (`endSessions`), so nothing the workline started keeps
 * running or wakes up later.
 */
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import type { WorklineEvent } from '../drivers/events.js'
import { WorklineInterjectError, WorklineSession, errorEvent, type StartWorklineOptions, type WorklineResult, type WorklineRun } from '../drivers/session.js'
import { answerText } from '../runs/prompt.js'
import { endSessions, sessionActivity } from './control.js'
import { DshEventMapper } from './events.js'
import type { DshControlEndpoint } from './home.js'
import type { DshClient, DshNotification, DshQuestionItem, DshQuestionRequest, DshQuestionResult } from './types.js'

/** How long a stop waits for the session tree to end before the runtime is closed under it. */
export const STOP_GRACE_MS = 15_000

/** What a workline needs from the runtime it runs in. */
export interface DshWorklineHost {
  readonly client: DshClient
  readonly endpoint: DshControlEndpoint
  /** Close the whole runtime: the last resort when DSH does not end a stopped session. */
  closeRuntime(): Promise<void>
}

interface PendingQuestion {
  readonly request: DshQuestionRequest
  readonly answers: Map<string, string>
  readonly resolve: (result: DshQuestionResult) => void
}

/** The answer for one question: an option label when the text is one, else free text. */
function answerFor(question: DshQuestionItem, text: string): { id: string; selected: string[]; custom?: string } {
  const option = question.options?.find((o) => o.label.trim().toLowerCase() === text.trim().toLowerCase())
  return option ? { id: question.id, selected: [option.label] } : { id: question.id, selected: [], custom: text }
}

export class DshWorkline {
  readonly sessionId = randomUUID()
  readonly session: WorklineSession
  readonly mapper: DshEventMapper
  private host: DshWorklineHost | undefined
  private prompted = false
  /** The root session's last status, and whether it has run at all. */
  private rootStatus: 'running' | 'idle' | undefined
  private rootRan = false
  private waiting = false
  private stopping = false
  /** The outcome is decided; events that still arrive are dropped. */
  private ending = false
  private failure: string | undefined
  private readonly questions = new Map<string, PendingQuestion>()

  constructor(readonly options: StartWorklineOptions) {
    this.session = new WorklineSession(options)
    this.mapper = new DshEventMapper(this.sessionId, options.cwd)
  }

  get finished(): boolean {
    return this.session.isFinished
  }

  /** Whether a session id belongs to this workline's tree. */
  owns(sessionId: string): boolean {
    return this.mapper.owns(sessionId)
  }

  /** The {@link WorklineRun} view handed to run management. */
  run(): WorklineRun {
    return {
      agent: 'dsh',
      events: this.session.queue,
      done: this.session.done,
      interject: (text) => this.interject(text),
      stop: () => this.stop(),
    }
  }

  /** Start on a runtime that has finished its handshake. */
  async begin(host: DshWorklineHost): Promise<void> {
    // A stop before the runtime was ready has finished the workline already.
    if (this.stopping || this.ending) return
    this.host = host
    try {
      this.mapper.realCwd = await realpath(this.options.cwd).catch(() => undefined)
      await host.client.setWorkingDirectory(this.sessionId, this.options.cwd)
      if (this.stopping || this.ending) return
      this.session.startWatchdog()
      this.prompted = true
      await host.client.prompt(this.sessionId, [{ type: 'text', text: this.options.prompt }])
      // A stop that arrived while the prompt was in flight may have ended the session before its turn began.
      if (this.stopping) await this.endTree()
    } catch (error) {
      this.fail(`DSH did not accept the workline: ${(error as Error).message}`)
    }
  }

  /**
   * End the workline as failed: the runtime could not start, or stopped under
   * it, or broke a rule. `category` overrides what the message would classify as.
   */
  fail(message: string, category?: Pick<Extract<WorklineEvent, { type: 'error' }>, 'category' | 'next'>): void {
    if (this.ending) return
    // A workline being stopped ends as stopped, even when the runtime is closed under it.
    if (this.stopping) return void this.finish()
    this.failure ??= message
    this.session.emit({ ...errorEvent(message, false), ...category })
    if (this.prompted) void this.endTree()
    void this.finish()
  }

  /** One notification from the runtime; ignored unless it concerns this workline's tree. */
  onNotification(notification: DshNotification): void {
    if (this.ending) return
    const params = notification.params
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : typeof params.parentSessionId === 'string' ? params.parentSessionId : undefined
    if (sessionId === undefined || !this.owns(sessionId)) {
      // subagent.finished names the child; the mapper drops it from the tree.
      if (notification.method === 'subagent.finished') this.mapper.map(notification)
      return
    }
    this.session.activity()
    this.session.emitAll(this.mapper.map(notification))
    if (this.mapper.forbiddenTool && !this.stopping) {
      this.fail(`DSH offered the model the "${this.mapper.forbiddenTool}" tool, which OMA Projects does not allow; the workline was stopped.`)
      return
    }
    if (notification.method === 'session.status' && params.sessionId === this.sessionId) {
      if (params.status === 'running') {
        this.rootStatus = 'running'
        this.rootRan = true
      }
      if (params.status === 'idle') {
        this.rootStatus = 'idle'
        if (this.rootRan) void this.settle()
      }
    }
  }

  /**
   * The root went idle: wait for the subagent tree, then make sure DSH counts
   * no other work for the tree, such as a background job, whose end would
   * wake the model again. Busy: the next idle settles again.
   */
  private async settle(): Promise<void> {
    if (this.waiting || this.ending || !this.host) return
    this.waiting = true
    try {
      await this.host.client.request('session/wait', { sessionId: this.sessionId })
      if (!this.stopping) {
        if (await this.treeBusy()) return
        // A stop has ended the tree already.
        await this.endTree()
      }
      await this.finish()
    } catch (error) {
      this.fail(`The DSH session ended with an error: ${(error as Error).message}`)
    } finally {
      this.waiting = false
    }
  }

  /** Whether DSH still counts work for any session in the tree. A channel that does not answer counts as idle, so a workline never hangs on it. */
  private async treeBusy(): Promise<boolean> {
    const host = this.host
    if (!host) return false
    const counts = await Promise.all(
      [this.sessionId, ...this.mapper.children].map((id) => sessionActivity(host.endpoint, id).then((activity) => activity.length, () => 0)),
    )
    return counts.some((count) => count > 0)
  }

  /** A question from the `ask_user_question` tool. Resolves when every question in it is answered through interjections. */
  ask(request: DshQuestionRequest, signal: AbortSignal): Promise<DshQuestionResult> {
    if (this.finished || this.stopping) return Promise.resolve({ cancelled: true })
    return new Promise((resolve) => {
      const pending: PendingQuestion = { request, answers: new Map(), resolve }
      this.questions.set(request.requestId, pending)
      signal.addEventListener('abort', () => {
        if (this.questions.delete(request.requestId)) resolve({ cancelled: true })
      }, { once: true })
      for (const question of request.questions) {
        this.session.emit({
          type: 'question',
          id: `${request.requestId}/${question.id}`,
          text: question.question,
          ...(question.options?.length ? { options: question.options.map((o) => o.label) } : {}),
        })
      }
    })
  }

  private async interject(text: string): Promise<void> {
    if (this.finished || this.stopping || !this.host || !this.prompted) {
      throw new WorklineInterjectError('The DSH session is not running.')
    }
    if (this.questions.size > 0) {
      this.answerQuestions(text)
      this.session.emit({ type: 'user_message', text })
      return
    }
    try {
      await this.host.client.prompt(this.sessionId, [{ type: 'text', text }])
    } catch (error) {
      throw new WorklineInterjectError(`DSH did not accept the message: ${(error as Error).message}`)
    }
  }

  /**
   * Run management answers each question with `answerText`, so an answer
   * names its question. Text that names none answers every open question.
   */
  private answerQuestions(text: string): void {
    let matched = false
    for (const pending of this.questions.values()) {
      for (const question of pending.request.questions) {
        const prefix = answerText(question.question, '')
        if (!pending.answers.has(question.id) && text.startsWith(prefix)) {
          pending.answers.set(question.id, text.slice(prefix.length).trim())
          matched = true
        }
      }
    }
    for (const [requestId, pending] of [...this.questions]) {
      if (!matched) for (const question of pending.request.questions) if (!pending.answers.has(question.id)) pending.answers.set(question.id, text)
      if (pending.request.questions.every((q) => pending.answers.has(q.id))) {
        this.questions.delete(requestId)
        pending.resolve({ answers: pending.request.questions.map((q) => answerFor(q, pending.answers.get(q.id) ?? text)) })
      }
    }
  }

  async stop(): Promise<void> {
    if (this.finished) return
    if (this.stopping || this.ending) return void (await this.session.done)
    this.stopping = true
    for (const [requestId, pending] of [...this.questions]) {
      this.questions.delete(requestId)
      pending.resolve({ cancelled: true })
    }
    if (!this.host || !this.prompted) {
      // Nothing runs in DSH yet; `begin` sees the flag and sends nothing.
      await this.finish()
      return
    }
    await this.endTree()
    // A root that was idle (waiting on a background job, say) sends no new status; settle here.
    if (this.rootStatus !== 'running') void this.settle()
    const host = this.host
    let timer: NodeJS.Timeout | undefined
    const ended = await Promise.race([
      this.session.done.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), STOP_GRACE_MS)
      }),
    ])
    clearTimeout(timer)
    if (!ended) {
      // The runtime did not end the turn; closing it stops every session in it.
      await host.closeRuntime().catch(() => undefined)
      await this.finish()
    }
  }

  /** End the root session and the subagents' jobs in DSH. Errors are ignored: a stop's grace timer covers them. */
  private async endTree(): Promise<void> {
    if (!this.host) return
    await endSessions(this.host.endpoint, this.sessionId, [...this.mapper.children]).catch(() => undefined)
  }

  private finish(): Promise<WorklineResult> {
    this.ending = true
    for (const [requestId, pending] of [...this.questions]) {
      this.questions.delete(requestId)
      pending.resolve({ cancelled: true })
    }
    const output = this.mapper.lastText
    if (this.stopping && this.failure === undefined) return this.session.finish({ ok: false, reason: 'stopped', output })
    const error = this.failure ?? this.mapper.turnFailure?.message ?? (this.mapper.aborted ? 'The DSH session was cancelled.' : undefined)
    if (error !== undefined) return this.session.finish({ ok: false, reason: 'failed', output, error })
    return this.session.finish({ ok: true, reason: 'completed', output })
  }
}
