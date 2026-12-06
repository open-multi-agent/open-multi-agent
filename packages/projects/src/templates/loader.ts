import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { STATE_DIR } from '../projects.js'
import { parseTemplateSpec, sortIssues } from './parse.js'
import {
  TEMPLATE_FILE,
  TEMPLATE_README_FILE,
  TEMPLATE_SKILLS_DIR,
  TemplateError,
  type ProjectTemplate,
  type TemplateIssue,
} from './types.js'

export const SKILL_FILE = 'SKILL.md'
/** Manifest that marks a folder under `skills/` as a Claude-format plugin. */
export const PLUGIN_MANIFEST = join('.claude-plugin', 'plugin.json')

/**
 * Templates that ship with OMA Projects: `packages/projects/templates/`, found
 * relative to this module so it works from `src/` and from `dist/`.
 */
export function bundledTemplatesDir(): string {
  return fileURLToPath(new URL('../../templates/', import.meta.url))
}

/** Templates the user added: `<projects root>/.oma/templates/`. */
export function userTemplatesDir(projectsRoot: string): string {
  return join(resolve(projectsRoot), STATE_DIR, 'templates')
}

/** Where `listTemplates` looks by default: bundled first, then the user's. */
export function defaultTemplateDirs(projectsRoot: string): string[] {
  return [bundledTemplatesDir(), userTemplatesDir(projectsRoot)]
}

/** One folder under a template's `skills/`, resolved. */
export interface TemplateSkillSource {
  /** Folder name under `skills/`, as the workline lists it. */
  readonly name: string
  readonly kind: 'skill' | 'plugin'
  readonly dir: string
  /** Skills it provides: itself for a skill, the plugin's `skills/*` for a plugin. */
  readonly skills: readonly { readonly name: string; readonly dir: string }[]
}

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isFile() ?? false
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false
}

/** Problems with one `SKILL.md`: it needs frontmatter whose `name` is its folder name, and a `description`. */
async function skillFileProblems(file: string, expectedName: string): Promise<string[]> {
  const raw = await readFile(file, 'utf8').catch(() => undefined)
  if (raw === undefined) return ['is missing']
  const text = raw.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return ['must start with YAML frontmatter between --- lines, holding name and description']
  let front: unknown
  try {
    front = parseYaml(match[1]!)
  } catch (error) {
    return [`has frontmatter that is not valid YAML: ${(error as Error).message.split('\n')[0]}`]
  }
  const fields = typeof front === 'object' && front !== null ? (front as Record<string, unknown>) : {}
  const problems: string[] = []
  if (fields.name !== expectedName) problems.push(`frontmatter name must be "${expectedName}", the folder name, got ${JSON.stringify(fields.name ?? null)}`)
  if (typeof fields.description !== 'string' || fields.description.trim() === '') problems.push('frontmatter needs a description')
  return problems
}

/**
 * Resolve `skills/<name>/` of a template: a skill (`SKILL.md`) or a Claude-format
 * plugin (`.claude-plugin/plugin.json`, with its skills in `skills/*`). Returns the
 * problems instead when it is neither or is malformed; paths in them are relative
 * to the template folder.
 */
export async function resolveTemplateSkill(
  templateDir: string,
  name: string,
): Promise<{ source?: TemplateSkillSource; problems: { file: string; message: string }[] }> {
  const relative = `${TEMPLATE_SKILLS_DIR}/${name}`
  const dir = join(templateDir, TEMPLATE_SKILLS_DIR, name)
  const problems: { file: string; message: string }[] = []

  if (await isFile(join(dir, PLUGIN_MANIFEST))) {
    const manifestFile = `${relative}/.claude-plugin/plugin.json`
    try {
      const manifest: unknown = JSON.parse(await readFile(join(dir, PLUGIN_MANIFEST), 'utf8'))
      if (typeof manifest !== 'object' || manifest === null || typeof (manifest as { name?: unknown }).name !== 'string') {
        problems.push({ file: manifestFile, message: 'must be a JSON object with a "name"' })
      }
    } catch (error) {
      problems.push({ file: manifestFile, message: `is not valid JSON: ${(error as Error).message}` })
    }
    const skills: { name: string; dir: string }[] = []
    const entries = (await readdir(join(dir, 'skills'), { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
    for (const skill of entries) {
      for (const message of await skillFileProblems(join(dir, 'skills', skill, SKILL_FILE), skill)) {
        problems.push({ file: `${relative}/skills/${skill}/${SKILL_FILE}`, message })
      }
      skills.push({ name: skill, dir: join(dir, 'skills', skill) })
    }
    if (skills.length === 0) problems.push({ file: `${relative}/skills`, message: 'a plugin must ship at least one skill in skills/<name>/SKILL.md' })
    return problems.length > 0 ? { problems } : { source: { name, kind: 'plugin', dir, skills }, problems }
  }

  if (!(await isDirectory(dir))) {
    return { problems: [{ file: relative, message: `is missing: a workline lists skill "${name}"` }] }
  }
  for (const message of await skillFileProblems(join(dir, SKILL_FILE), name)) {
    problems.push({ file: `${relative}/${SKILL_FILE}`, message: message === 'is missing' ? `is missing; a folder under ${TEMPLATE_SKILLS_DIR}/ needs a ${SKILL_FILE} or a ${PLUGIN_MANIFEST}` : message })
  }
  return problems.length > 0 ? { problems } : { source: { name, kind: 'skill', dir, skills: [{ name, dir }] }, problems }
}

/**
 * Load and validate one template folder. Throws `TemplateError` listing every
 * problem, each with its file, field, and line.
 */
export async function loadTemplate(dir: string): Promise<ProjectTemplate> {
  const root = resolve(dir)
  const source = await readFile(join(root, TEMPLATE_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
    const message = error.code === 'ENOENT' ? 'is missing' : `cannot be read (${error.code ?? error.message})`
    throw new TemplateError(root, [{ file: TEMPLATE_FILE, field: '', message }])
  })
  const parsed = parseTemplateSpec(source)
  const issues: TemplateIssue[] = [...parsed.issues]

  if (!(await isFile(join(root, TEMPLATE_README_FILE)))) {
    issues.push({ file: TEMPLATE_README_FILE, field: '', message: 'is missing; describe what the template is for' })
  }

  // Skills: each named folder resolves, and no two of a workline's skills share a name.
  const resolved = new Map<string, TemplateSkillSource | undefined>()
  for (const ref of parsed.skillRefs) {
    if (!resolved.has(ref.name)) {
      const { source: skill, problems } = await resolveTemplateSkill(root, ref.name)
      resolved.set(ref.name, skill)
      for (const problem of problems) issues.push({ file: problem.file, field: '', message: problem.message })
      if (!skill) issues.push(parsed.issueAt(ref.field, `skill "${ref.name}" cannot be loaded; see ${TEMPLATE_SKILLS_DIR}/${ref.name}`))
    }
  }
  for (const [index, workline] of (parsed.spec?.worklines ?? []).entries()) {
    const owner = new Map<string, string>()
    workline.skills.forEach((name, at) => {
      for (const skill of resolved.get(name)?.skills ?? []) {
        const other = owner.get(skill.name)
        if (other !== undefined) {
          issues.push(parsed.issueAt(['worklines', index, 'skills', at], `"${name}" provides skill "${skill.name}", which "${other}" also provides`))
        }
        owner.set(skill.name, name)
      }
    })
  }

  for (const ref of parsed.scriptRefs) {
    if (!(await isFile(join(root, ref.run)))) issues.push(parsed.issueAt(ref.field, `"${ref.run}" does not exist in the template folder`))
  }

  if (issues.length > 0 || !parsed.spec) throw new TemplateError(root, sortIssues(issues))
  return { ...parsed.spec, dir: root }
}

/** A template folder that `listTemplates` found but could not use. */
export interface TemplateProblem {
  readonly dir: string
  readonly error: TemplateError
}

export interface TemplateList {
  readonly templates: readonly ProjectTemplate[]
  readonly problems: readonly TemplateProblem[]
}

/**
 * Load every template under the given folders, in order. Each folder holds one
 * subfolder per template; subfolders without a `template.yaml`, and names
 * starting with `.` or `_`, are skipped, and a folder that does not exist is
 * treated as empty. When two templates share an id the first one wins and the
 * other is reported as a problem.
 */
export async function listTemplates(dirs: readonly string[]): Promise<TemplateList> {
  const templates: ProjectTemplate[] = []
  const problems: TemplateProblem[] = []
  const byId = new Map<string, ProjectTemplate>()
  for (const parent of dirs) {
    const entries = await readdir(parent, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
      throw error
    })
    const names = entries.filter((entry) => !/^[._]/.test(entry.name)).map((entry) => entry.name).sort()
    for (const name of names) {
      const dir = resolve(parent, name)
      // stat() follows links, so a template folder linked in is read like any other.
      if (!(await isDirectory(dir)) || !(await isFile(join(dir, TEMPLATE_FILE)))) continue
      try {
        const template = await loadTemplate(dir)
        const first = byId.get(template.id)
        if (first) {
          problems.push({ dir, error: new TemplateError(dir, [{ file: TEMPLATE_FILE, field: 'id', message: `"${template.id}" is already used by the template at ${first.dir}` }]) })
          continue
        }
        byId.set(template.id, template)
        templates.push(template)
      } catch (error) {
        if (!(error instanceof TemplateError)) throw error
        problems.push({ dir, error })
      }
    }
  }
  return { templates, problems }
}
