/**
 * The part of the DSH SDK client (`@deepseek-ai/dsh-sdk-client`) this module
 * uses, written out here so the service compiles and its tests run without
 * the DSH runtime installed. `runtime.ts` loads the real client from the
 * runtime folder at run time; tests pass a stand-in with the same shape.
 */

/** One server-to-client notification: `session.event`, `session.status`, `subagent.started`, and so on. */
export interface DshNotification {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** A buffered stream of notifications that match a filter. */
export interface DshSubscription {
  next(): Promise<DshNotification>
  close(): void
}

/** A question the runtime asks the host (the `ask_user_question` tool), as the SDK delivers it. */
export interface DshQuestionRequest {
  readonly requestId: string
  readonly sessionId: string
  readonly questions: readonly DshQuestionItem[]
}

export interface DshQuestionItem {
  readonly id: string
  readonly question: string
  readonly options?: readonly { readonly label: string }[]
}

/** The host's answer: one item per question id, or a dismissal. */
export type DshQuestionResult =
  | { readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[] }
  | { readonly cancelled: true }

/** The low-level JSON-RPC client (`HarnessClient`). */
export interface DshClient {
  /** Queue a plain prompt on a session (created on first use); resolves with the message id. */
  prompt(sessionId: string, contentBlocks: readonly { type: 'text'; text: string }[]): Promise<string>
  /** Change a session's working directory, creating the session if needed. */
  setWorkingDirectory(sessionId: string, path: string): Promise<string>
  request(method: string, params?: object, timeoutMs?: number): Promise<unknown>
  subscribe(filter?: (notification: DshNotification) => boolean): DshSubscription
  /** The runtime process, once started. Read for its pid only. */
  readonly child?: { readonly pid?: number } | null
}

/** Options for the high-level `DeepSeekHarness` wrapper, as far as this module sets them. */
export interface DshHarnessOptions {
  readonly dshHome: string
  readonly patches: readonly string[]
  /** Working directory recorded on every session the runtime creates. */
  readonly cwd: string
  /** The runtime's complete environment; it replaces the parent's. */
  readonly env: NodeJS.ProcessEnv
  readonly provider?: string
  readonly model?: string
  readonly initializeTimeoutMs?: number
  readonly onUserQuestion?: (request: DshQuestionRequest, context: { signal: AbortSignal }) => Promise<DshQuestionResult>
}

/** One DSH runtime process (`DeepSeekHarness`). */
export interface DshHarness {
  /** Spawn the runtime and finish the protocol handshake. */
  start(): Promise<void>
  readonly client: DshClient
  /** Shut the runtime down and wait for its process to exit. */
  close(): Promise<void>
}

export type DshHarnessFactory = (options: DshHarnessOptions) => DshHarness
