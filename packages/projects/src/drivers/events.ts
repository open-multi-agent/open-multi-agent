/**
 * The events every workline driver emits, whatever protocol the agent speaks.
 * This is the contract between the drivers and their consumers (run
 * management and the UI); keep changes additive.
 */

/** Agents a workline can run on. */
export type WorklineAgentId = 'claude-code' | 'codex'

/** What a tool call does, so a view can pick an icon without knowing every agent's tool names. */
export type WorklineToolKind = 'shell' | 'edit' | 'read' | 'search' | 'web' | 'mcp' | 'other'

export type WorklineFileChangeKind = 'added' | 'modified' | 'deleted'

export interface WorklineFileChange {
  /** Path relative to the workline's working directory, with `/` separators. */
  path: string
  kind: WorklineFileChangeKind
}

export interface WorklinePlanStep {
  title: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface WorklineUsage {
  /** Running totals for the session, not deltas. */
  inputTokens: number
  outputTokens: number
  /** Part of `inputTokens` served from the provider's prompt cache, when reported. */
  cachedInputTokens?: number
  /** Part of `outputTokens` spent on reasoning, when reported. */
  reasoningTokens?: number
  /** Cost the agent reported for the session, when it reports one. */
  costUsd?: number
}

export type WorklineEvent =
  /**
   * Connection state. `connecting` is sent when the
   * process starts and again while the agent retries its connection (Codex
   * retries a rejected sign-in for about 30 s before failing, and reconnects
   * mid-run after a network drop), `running` once the agent's output arrives
   * and again when it resumes after a reconnect.
   */
  | { type: 'status'; status: 'connecting' | 'running'; detail?: string }
  /** The agent's own session or thread id, and the model it resolved. */
  | { type: 'session'; sessionId: string; model?: string }
  /**
   * The agent's plan changed. `title` is the step in progress (or the next
   * pending one); it is what a view shows as the current step.
   */
  | { type: 'step'; title: string; plan: WorklinePlanStep[] }
  /** The model is reasoning; `text` is the summary when the agent exposes one. */
  | { type: 'thinking'; text?: string }
  | { type: 'tool_start'; id: string; tool: string; kind: WorklineToolKind; title: string }
  | { type: 'tool_end'; id: string; ok: boolean; output?: string }
  /**
   * A file changed. `source: 'agent'` comes from the agent's own edit events and
   * can miss edits made through shell commands; `source: 'workspace'` comes from
   * comparing the working directory before and after the run and is the
   * complete list.
   */
  | ({ type: 'file_change'; source: 'agent' | 'workspace' } & WorklineFileChange)
  /**
   * The agent asked the user something. The run does not wait for an answer;
   * reply with an interjection.
   */
  | { type: 'question'; id: string; text: string; options?: string[] }
  /** A complete message from the agent. */
  | { type: 'message'; text: string }
  /** An interjection was delivered to the agent. */
  | { type: 'user_message'; text: string }
  | ({ type: 'usage' } & WorklineUsage)
  /** An error the agent reported. `retrying: true` means the agent keeps going. */
  | { type: 'error'; message: string; retrying: boolean; code?: string }
  /** Always the last event of a run. */
  | {
      type: 'done'
      ok: boolean
      reason: 'completed' | 'failed' | 'stopped'
      /** The agent's final answer (Codex: its last message; Claude Code: the result text). */
      output: string
      error?: string
      durationMs: number
      /** The complete list from comparing the working directory, when tracking is on and the folder has under 50,000 entries. */
      filesChanged?: WorklineFileChange[]
      usage?: WorklineUsage
    }

/** An event as delivered: numbered from 0 within the run and stamped with `Date.now()`. */
export type WorklineEventRecord = WorklineEvent & { seq: number; at: number }

export type WorklineEventType = WorklineEvent['type']
