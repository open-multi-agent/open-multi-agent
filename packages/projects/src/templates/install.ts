import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveTemplateSkill } from './loader.js'
import { TemplatePlanError, type ProjectTemplate } from './types.js'

/**
 * Skill folders inside a workline's working directory. Claude Code reads
 * `.claude/skills/`; Codex and other agents that follow the shared skills
 * layout read `.agents/skills/`.
 */
export const CLAUDE_SKILLS_DIR = join('.claude', 'skills')
export const AGENT_SKILLS_DIR = join('.agents', 'skills')
/** Claude-format plugins are copied here whole; a Claude Code run loads them with `--plugin-dir`. */
export const PLUGINS_DIR = join('.oma', 'plugins')

export interface InstalledSkill {
  readonly name: string
  /** Folder under the template's `skills/` it came from. */
  readonly from: string
  /** Where it was copied, absolute. */
  readonly dirs: readonly string[]
}

export interface InstalledSkills {
  readonly skills: readonly InstalledSkill[]
  /** Plugin folders to pass to Claude Code as `--plugin-dir`, absolute. */
  readonly pluginDirs: readonly string[]
}

/**
 * Copy the skills a workline lists into its working directory, replacing any
 * earlier copy with the same name. A skill goes to both skill folders. A plugin
 * is copied whole to `.oma/plugins/<name>/` for Claude Code, and its skills go
 * to `.agents/skills/` for the other agents; they are not also put in
 * `.claude/skills/`, so Claude Code does not see them twice.
 */
export async function installWorklineSkills(template: ProjectTemplate, worklineId: string, workdir: string): Promise<InstalledSkills> {
  const workline = template.worklines.find((candidate) => candidate.id === worklineId)
  if (!workline) throw new TemplatePlanError(`template "${template.id}" has no workline "${worklineId}"`)
  const skills: InstalledSkill[] = []
  const pluginDirs: string[] = []

  const copy = async (from: string, to: string): Promise<string> => {
    await rm(to, { recursive: true, force: true })
    await mkdir(join(to, '..'), { recursive: true })
    await cp(from, to, { recursive: true })
    return to
  }

  for (const name of workline.skills) {
    const { source, problems } = await resolveTemplateSkill(template.dir, name)
    if (!source) throw new TemplatePlanError(`skill "${name}" of template "${template.id}" cannot be installed: ${problems.map((problem) => `${problem.file} ${problem.message}`).join('; ')}`)
    if (source.kind === 'skill') {
      skills.push({
        name,
        from: name,
        dirs: [await copy(source.dir, join(workdir, CLAUDE_SKILLS_DIR, name)), await copy(source.dir, join(workdir, AGENT_SKILLS_DIR, name))],
      })
      continue
    }
    pluginDirs.push(await copy(source.dir, join(workdir, PLUGINS_DIR, name)))
    for (const skill of source.skills) {
      skills.push({ name: skill.name, from: name, dirs: [await copy(skill.dir, join(workdir, AGENT_SKILLS_DIR, skill.name))] })
    }
  }
  return { skills, pluginDirs }
}
