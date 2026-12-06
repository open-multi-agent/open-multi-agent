/**
 * Template loading and the scripted half of acceptance. A template fixes the
 * workline graph, deliverables and acceptance rules; the coordinator only
 * writes each line's goal-specific brief.
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import type { PlanArtifact } from '../../../packages/core/src/types.js'

export interface ScriptRule {
  minWords?: number
  minHeadings?: number
  minLinks?: number
  requireTable?: boolean
  mustMention?: string[]
}

export interface Template {
  id: string
  name: string
  worklines: Array<{ id: string; name: string; brief: string; deliverable: string; dependsOn?: string[] }>
  deliverables: Array<{ workline: string; path: string; format: string; required: boolean }>
  acceptance: {
    worklines: Record<string, { script?: ScriptRule; rubric?: string[] }>
    project?: { requireAllDeliverables?: boolean }
  }
  coordinator?: { notes?: string }
}

export function loadTemplate(dir: string): Template {
  const t = parse(readFileSync(path.join(dir, 'template.yaml'), 'utf8')) as Template
  const ids = new Set(t.worklines.map((w) => w.id))
  for (const w of t.worklines) {
    for (const d of w.dependsOn ?? []) if (!ids.has(d)) throw new Error(`template ${t.id}: ${w.id} depends on unknown ${d}`)
  }
  return t
}

/** Deterministic checks on a deliverable. Returns the failures, empty when it passes. */
export function scriptCheck(file: string, rule: ScriptRule = {}): string[] {
  if (!existsSync(file)) return [`deliverable ${path.basename(file)} was not written`]
  const text = readFileSync(file, 'utf8')
  const failures: string[] = []
  const words = text.split(/\s+/).filter(Boolean).length
  const headings = (text.match(/^#{1,4}\s+\S/gm) ?? []).length
  const links = new Set(text.match(/https?:\/\/[^\s)\]>"']+/g) ?? []).size
  if (rule.minWords && words < rule.minWords) failures.push(`only ${words} words, need at least ${rule.minWords}`)
  if (rule.minHeadings && headings < rule.minHeadings) failures.push(`only ${headings} headings, need at least ${rule.minHeadings}`)
  if (rule.minLinks && links < rule.minLinks) failures.push(`only ${links} distinct source links, need at least ${rule.minLinks}`)
  if (rule.requireTable && !/^\s*\|.+\|\s*$\n^\s*\|\s*:?-{3,}/m.test(text)) failures.push('no markdown comparison table')
  for (const m of rule.mustMention ?? []) if (!text.includes(m)) failures.push(`does not reference ${m}`)
  return failures
}

/** Template + coordinator briefs -> an OMA PlanArtifact (ids are the workline ids). */
export function toPlan(
  t: Template,
  goal: string,
  briefs: Record<string, string>,
  assign: Record<string, string>,
  projectDir: string,
): PlanArtifact {
  return {
    version: 1,
    goal,
    tasks: t.worklines.map((w) => {
      const own = path.join(projectDir, 'outputs', w.id, w.deliverable)
      const upstream = (w.dependsOn ?? []).map((d) => {
        const dw = t.worklines.find((x) => x.id === d)!
        return `- ${path.join(projectDir, 'outputs', d, dw.deliverable)}`
      })
      const description = [
        `Project goal: ${goal}`,
        '',
        `Your workline: ${w.name}.`,
        briefs[w.id] ?? w.brief,
        '',
        ...(upstream.length ? ['Read these upstream deliverables first and refer to them by file name:', ...upstream, ''] : []),
        `Write your deliverable as Markdown to ${own} (the current directory is ${path.dirname(own)}).`,
        ...(w.dependsOn?.length ? [] : ['Research with web search where you can and cite each source as a full https URL.']),
        'When done, reply with two sentences summarising the deliverable.',
      ].join('\n')
      return {
        id: w.id,
        title: w.name,
        description,
        assignee: assign[w.id],
        ...(w.dependsOn?.length ? { dependsOn: w.dependsOn } : {}),
      }
    }),
  }
}
