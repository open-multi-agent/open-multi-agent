/**
 * The prompt a workline agent starts with: the coordinator's brief first,
 * then the project instructions, where to work, the project memory, the
 * materials (by path, never pasted), what earlier worklines produced, and,
 * on a later attempt, what happened since the last one.
 */
import { join } from 'node:path'
import { MEMORY_DIR, MEMORY_INDEX_FILE } from '../projects.js'
import type { AttemptReason } from './types.js'

const MAX_DEPENDENCY_OUTPUT = 4_000
const MAX_PREVIOUS_OUTPUT = 4_000

export interface DependencyResult {
  readonly id: string
  readonly title: string
  readonly conclusion?: string
  /** The dependency's final answer. */
  readonly output?: string
  readonly outputDir: string
  readonly branch?: string
}

export interface WorklinePromptInput {
  readonly title: string
  /** The coordinator's brief, as in `briefs/<id>.md`. */
  readonly brief: string
  readonly instructions: string
  readonly projectDir: string
  readonly workdir: string
  readonly outputDir: string
  /** Set for a code project's worktree. */
  readonly branch?: string
  readonly materials: readonly string[]
  readonly dependencies: readonly DependencyResult[]
  readonly maxMinutes?: number
  readonly reason: AttemptReason
  /** Answers and messages from the person that arrived while no agent was running. */
  readonly carryOver: readonly string[]
  /** The final answer of the previous attempt, if it had one. */
  readonly previousOutput?: string
  /** Why the previous attempt's deliverables failed review, for `review_redo`. */
  readonly reviewFeedback?: string
}

export function worklinePrompt(input: WorklinePromptInput): string {
  const lines: string[] = [`# ${input.title}`, '', input.brief.trim()]

  if (input.instructions.trim()) lines.push('', '## Project instructions', input.instructions.trim())

  lines.push('', '## Where to work', `- Working folder: ${input.workdir}`)
  if (input.branch) {
    lines.push(`- It is a git worktree on branch \`${input.branch}\`, separate from the person's own checkout. Work only here; what you leave is committed to this branch when you finish.`)
  }
  if (input.outputDir !== input.workdir) lines.push(`- Put your deliverables in ${input.outputDir}`)
  else lines.push('- Put your deliverables in the working folder.')
  if (input.maxMinutes !== undefined) lines.push(`- Finish within ${input.maxMinutes} minutes; the run is stopped after that.`)

  lines.push(
    '',
    '## Project memory',
    `Notes shared by the whole project are in ${join(input.projectDir, MEMORY_DIR)}. Read ${join(input.projectDir, MEMORY_DIR, MEMORY_INDEX_FILE)} first when it is not empty.`,
    'To keep a fact the other worklines should know, add one short Markdown file in that folder; the index is updated for you. Never write secrets there.',
  )

  if (input.materials.length > 0) {
    lines.push(
      '',
      '## Project materials',
      'Open these yourself with your read-only tools when they matter. Never modify, move, or delete them.',
      ...input.materials.map((m) => `- ${m}`),
    )
  }

  if (input.dependencies.length > 0) {
    lines.push('', '## Results from earlier worklines')
    for (const dep of input.dependencies) {
      lines.push('', `### ${dep.title}`)
      if (dep.conclusion) lines.push(dep.conclusion)
      lines.push(`Deliverables: ${dep.outputDir}`)
      if (dep.branch) lines.push(`Code changes: branch \`${dep.branch}\` (merge it when you need its changes).`)
      if (dep.output?.trim()) lines.push('', 'Its final answer:', '', clip(dep.output.trim(), MAX_DEPENDENCY_OUTPUT))
    }
  }

  lines.push(
    '',
    '## When you need the person',
    'If a decision only the person can make blocks you, ask it with your tool for asking the user and wait for the answer. Do not guess an answer and do not treat silence as agreement.',
  )

  const since = continuation(input)
  if (since.length > 0) lines.push('', ...since)
  return `${lines.join('\n')}\n`
}

function continuation(input: WorklinePromptInput): string[] {
  const out: string[] = []
  switch (input.reason) {
    case 'start':
      break
    case 'rerun':
      out.push('## This is a rerun', 'You worked on this before. Your earlier work is still in the working folder; check it and redo the task.')
      break
    case 'continue':
      out.push('## Continue', 'You worked on this before and your work is in the working folder. Continue it with the messages below.')
      break
    case 'resume':
      out.push('## Resume', 'Your earlier session was interrupted. Your work so far is in the working folder; pick up where it stands.')
      break
    case 'retry':
      out.push('## Retry', 'Your earlier session ended on a temporary error. Your work so far is in the working folder; pick up where it stands.')
      break
    case 'review_redo':
      out.push('## Redo after review', 'Your deliverables did not pass review. Fix them in place.')
      if (input.reviewFeedback) out.push('', 'What failed:', '', input.reviewFeedback.trim())
      break
  }
  if (input.previousOutput?.trim() && input.reason !== 'start') {
    out.push('', 'Your previous final answer:', '', clip(input.previousOutput.trim(), MAX_PREVIOUS_OUTPUT))
  }
  if (input.carryOver.length > 0) {
    out.push('', '## Messages from the person', ...input.carryOver.map((m) => `- ${m}`))
  }
  return out
}

/** Text for an interjection that answers one of the agent's questions. */
export function answerText(question: string, answer: string): string {
  return `Answer to your question "${question.trim()}": ${answer.trim()}`
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…(cut)` : text
}
