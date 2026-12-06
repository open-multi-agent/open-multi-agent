import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  bundledTemplatesDir,
  installWorklineSkills,
  listTemplates,
  loadTemplate,
  parseTemplateSpec,
  TemplateError,
  TemplatePlanError,
  templateToPlan,
  userTemplatesDir,
  type TemplateIssue,
} from '../src/index.js'

const SAMPLE = fileURLToPath(new URL('../sample-template/', import.meta.url))

let tmp: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'oma-templates-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

const exists = async (path: string): Promise<boolean> => (await stat(path).catch(() => undefined)) !== undefined

/** A valid template.yaml; tests break one part of it at a time. */
const VALID = `id: demo
name: Demo
description: Two worklines.
version: 1.0.0
category: research-consulting
worklines:
  - id: a
    name: A
    brief: Do A.
    outputs: [a.md]
  - id: b
    name: B
    brief: Do B.
    dependsOn: [a]
    outputs: [b.md]
`

function issuesOf(source: string): TemplateIssue[] {
  const parsed = parseTemplateSpec(source)
  expect(parsed.spec).toBeUndefined()
  return [...parsed.issues]
}

async function writeTemplate(dir: string, yaml: string, extra: Record<string, string> = {}): Promise<string> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'template.yaml'), yaml)
  await writeFile(join(dir, 'README.md'), '# Test template\n')
  for (const [path, content] of Object.entries(extra)) {
    await mkdir(join(dir, path, '..'), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  return dir
}

async function loadError(dir: string): Promise<TemplateError> {
  const error = await loadTemplate(dir).then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(TemplateError)
  return error as TemplateError
}

describe('the sample template', () => {
  it('loads with every default filled in', async () => {
    const template = await loadTemplate(SAMPLE)

    expect(template.dir).toBe(resolve(SAMPLE))
    expect(template.id).toBe('sample-explainer')
    expect(template.category).toBe('research-consulting')
    expect(template.language).toBe('auto')
    expect(template.inputs).toEqual([
      { id: 'audience', label: 'Who will read the explainer', kind: 'text', required: false, example: 'Backend engineers new to the topic' },
    ])
    expect(template.worklines.map((w) => [w.id, w.dependsOn, w.agent, w.skills, w.outputs])).toEqual([
      ['sources', [], 'any', [], ['sources.md']],
      ['explainer', ['sources'], 'any', ['plain-language'], ['explainer.md']],
    ])
    // The template-wide limits apply unless a workline sets its own.
    expect(template.worklines[0]!.limits).toEqual({ maxWords: 400, maxMinutes: 15 })
    expect(template.worklines[1]!.limits).toEqual({ maxWords: 800, maxMinutes: 15 })
    expect(template.deliverables).toEqual([
      { workline: 'sources', path: 'sources.md', title: 'Source list', format: 'markdown', required: false },
      { workline: 'explainer', path: 'explainer.md', title: 'Explainer', format: 'markdown', required: true },
    ])
    // A single check written as a mapping becomes a one-entry list aimed at the first output.
    expect(template.acceptance.worklines.sources!.script).toEqual([{ file: 'sources.md', minLinks: 5 }])
    expect(template.acceptance.worklines.explainer!.script).toEqual([
      { file: 'explainer.md', minWords: 300, minHeadings: 2 },
      { run: 'checks/cites-sources.mjs' },
    ])
    expect(template.acceptance.worklines.explainer!.rubric).toHaveLength(2)
    expect(template.acceptance.project).toEqual({
      script: [],
      rubric: [],
      manual: ['Skim the explainer once before sharing it.'],
      requireAllDeliverables: true,
    })
    expect(template.coordinator.notes).toMatch(/one-paragraph answer/)
  })

  it('becomes a plan whose tasks follow the workline dependencies', async () => {
    const template = await loadTemplate(SAMPLE)
    const plan = templateToPlan(template, {
      goal: '解释通行密钥如何替代密码',
      inputs: { audience: 'Backend engineers' },
      assignees: { sources: 'codex', explainer: 'claude' },
      projectDir: join(tmp, 'Passkeys'),
    })

    expect(plan.version).toBe(1)
    expect(plan.goal).toBe('解释通行密钥如何替代密码')
    expect(plan.tasks.map((task) => [task.id, task.title, task.assignee, task.dependsOn])).toEqual([
      ['sources', 'Sources', 'codex', undefined],
      ['explainer', 'Explainer', 'claude', ['sources']],
    ])
    const explainer = plan.tasks[1]!.description
    expect(explainer).toContain('Project goal: 解释通行密钥如何替代密码')
    expect(explainer).toContain('Audience: Backend engineers.')
    expect(explainer).toContain(`- ${join(tmp, 'Passkeys', 'outputs', 'sources', 'sources.md')}`)
    expect(explainer).toContain(`Write these files in ${join(tmp, 'Passkeys', 'outputs', 'explainer')}:\n- explainer.md`)
    expect(explainer).toContain('in the language the project goal is written in')
    expect(explainer).toContain('Keep each file under 800 words.')
    expect(explainer).toContain('Finish within 15 minutes.')
    expect(explainer).toContain('installed in your working directory: plain-language')
    expect(plan.tasks[0]!.description).toContain('Find five to eight reliable sources on the topic of the goal: 解释通行密钥如何替代密码.')
    expect(plan.tasks[0]!.description).not.toContain('upstream')
    // Plain data, so it can be written to plan.json and replayed.
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan)
  })

  it('installs its skill into the working directory of the workline that lists it', async () => {
    const template = await loadTemplate(SAMPLE)
    const workdir = join(tmp, 'outputs', 'explainer')
    const installed = await installWorklineSkills(template, 'explainer', workdir)

    const original = await readFile(join(SAMPLE, 'skills', 'plain-language', 'SKILL.md'), 'utf8')
    expect(installed.pluginDirs).toEqual([])
    expect(installed.skills).toEqual([
      {
        name: 'plain-language',
        from: 'plain-language',
        dirs: [join(workdir, '.claude', 'skills', 'plain-language'), join(workdir, '.agents', 'skills', 'plain-language')],
      },
    ])
    expect(await readFile(join(workdir, '.claude', 'skills', 'plain-language', 'SKILL.md'), 'utf8')).toBe(original)
    expect(await readFile(join(workdir, '.agents', 'skills', 'plain-language', 'SKILL.md'), 'utf8')).toBe(original)

    const sourcesDir = join(tmp, 'outputs', 'sources')
    expect(await installWorklineSkills(template, 'sources', sourcesDir)).toEqual({ skills: [], pluginDirs: [] })
    expect(await exists(join(sourcesDir, '.claude'))).toBe(false)
  })
})

describe('the format page', () => {
  it('has a template.yaml example that loads without issues', async () => {
    const page = await readFile(fileURLToPath(new URL('../../../docs/project-templates.md', import.meta.url)), 'utf8')
    const example = /```yaml\n(formatVersion[\s\S]*?)```/.exec(page)?.[1]
    expect(example).toBeDefined()
    expect(parseTemplateSpec(example!).issues).toEqual([])
  })
})

describe('templateToPlan', () => {
  const spec = (source: string) => {
    const parsed = parseTemplateSpec(source)
    expect(parsed.issues).toEqual([])
    return parsed.spec!
  }

  it('uses coordinator briefs in place of the template brief and paths relative to the project folder', () => {
    const plan = templateToPlan(spec(VALID), { goal: 'Ship it', briefs: { b: 'Coordinator brief for {{goal}}' }, language: 'zh-CN' })
    const b = plan.tasks[1]!.description
    expect(b).toContain('Coordinator brief for {{goal}}')
    expect(b).not.toContain('Do B.')
    expect(b).toContain('- outputs/a/a.md')
    expect(b).toContain('Write these files in outputs/b (paths are relative to the project folder):')
    expect(b).toContain('Write every output in this language: zh-CN.')
  })

  it('fills optional inputs that were not given, lists file inputs, and reads only the caller\'s own keys', () => {
    const source = VALID.replace('Do A.', '"Do A for {{inputs.constructor}} using {{inputs.docs}}."')
      .replace('worklines:', 'inputs:\n  - id: constructor\n    label: Builder\n    required: false\n  - id: docs\n    label: Documents\n    kind: files\nworklines:')
      .replace('  - id: b\n', '  - id: constructor\n')
    const template = spec(source)
    const plan = templateToPlan(template, { goal: 'g', inputs: { docs: ['/a.pdf', '/b.pdf'] }, briefs: {}, assignees: {} })
    expect(plan.tasks[0]!.description).toContain('Do A for not specified using /a.pdf, /b.pdf.')
    expect(plan.tasks[0]!.description).toContain('Project inputs:\n- Documents: /a.pdf, /b.pdf')
    expect(plan.tasks[1]!.assignee).toBeUndefined()
    expect(plan.tasks[1]!.description).toContain('Do B.')
    expect(() => templateToPlan(template, { goal: 'g', inputs: { docs: '/a.pdf' } })).toThrow(/takes a list of file paths/)
  })

  it('rejects a missing required input, unknown ids, and an empty goal', () => {
    const withInput = spec(VALID.replace('worklines:', 'inputs:\n  - id: company\n    label: Company name\nworklines:'))
    expect(() => templateToPlan(withInput, { goal: 'x' })).toThrow(new TemplatePlanError('input "company" (Company name) is required'))
    expect(() => templateToPlan(withInput, { goal: 'x', inputs: { company: 'Acme', other: 'y' } })).toThrow(/inputs names unknown id: other/)
    expect(() => templateToPlan(withInput, { goal: 'x', inputs: { company: 'Acme' }, assignees: { c: 'codex' } })).toThrow(/assignees names unknown id: c; known: a, b/)
    expect(() => templateToPlan(withInput, { goal: '  ', inputs: { company: 'Acme' } })).toThrow(TemplatePlanError)
  })
})

describe('template validation errors', () => {
  it('names a missing field and the line of the workline it belongs to', () => {
    const issues = issuesOf(VALID.replace('    brief: Do B.\n', ''))
    expect(issues).toEqual([{ file: 'template.yaml', field: 'worklines[1].brief', line: 11, column: 5, message: 'is required' }])
  })

  it('names a missing top-level field', () => {
    expect(issuesOf(VALID.replace('version: 1.0.0\n', ''))).toEqual([
      { file: 'template.yaml', field: 'version', line: 1, column: 1, message: 'is required' },
    ])
  })

  it('reports a dependency cycle with its path, on the line of the edge that closes it', () => {
    const source = VALID.replace('    brief: Do A.\n', '    brief: Do A.\n    dependsOn: [b]\n')
    expect(issuesOf(source)).toEqual([
      { file: 'template.yaml', field: 'worklines[1].dependsOn[0]', line: 15, column: 17, message: 'dependency cycle: a -> b -> a' },
    ])
  })

  it('reports a workline that depends on itself', () => {
    const source = VALID.replace('dependsOn: [a]', 'dependsOn: [b]')
    expect(issuesOf(source)).toEqual([
      { file: 'template.yaml', field: 'worklines[1].dependsOn[0]', line: 14, column: 17, message: 'dependency cycle: b -> b' },
    ])
  })

  it('reports a dependency on a workline that does not exist, with a suggestion', () => {
    const source = VALID.replace('dependsOn: [a]', 'dependsOn: [aa]')
    expect(issuesOf(source)).toEqual([
      { file: 'template.yaml', field: 'worklines[1].dependsOn[0]', line: 14, column: 17, message: '"aa" is not a workline id; did you mean "a"?' },
    ])
  })

  it('reports a misspelled field on its key', () => {
    const source = VALID.replace('dependsOn: [a]', 'dependOn: [a]')
    expect(issuesOf(source)).toEqual([
      { file: 'template.yaml', field: 'worklines[1].dependOn', line: 14, column: 5, message: 'unknown field "dependOn"; did you mean "dependsOn"?' },
    ])
  })

  it('reports a YAML syntax error with its line', () => {
    const issues = issuesOf(VALID.replace('    brief: Do B.\n', '    brief: [Do B.\n'))
    expect(issues[0]).toMatchObject({ file: 'template.yaml', field: '', line: 14 })
    expect(issues[0]!.message).toMatch(/^YAML syntax error: /)
  })

  it('collects every problem instead of stopping at the first', () => {
    const source = VALID.replace('category: research-consulting', 'category: research')
      .replace('    outputs: [a.md]\n', '    outputs: [../a.md]\n')
      .replace('    name: B\n', '    name: B\n    brief2: x\n')
    expect(issuesOf(source).map((issue) => `${issue.line} ${issue.field}: ${issue.message}`)).toEqual([
      '5 category: "research" is not one of software-development, marketing-content, research-consulting, financial-research',
      '10 worklines[0].outputs[0]: "../a.md" must be a file path relative to the workline\'s folder, with forward slashes, no "..", and a file name Windows allows',
      '13 worklines[1].brief2: unknown field "brief2"; did you mean "brief"?',
    ])
  })

  it('places issues after a rejected list entry on their own index', () => {
    const issues = issuesOf(VALID.replace('dependsOn: [a]', 'dependsOn: ["", aa]'))
    expect(issues.map((issue) => `${issue.line}:${issue.column} ${issue.field}: ${issue.message}`)).toEqual([
      '14:17 worklines[1].dependsOn[0]: must be non-empty text, got ""',
      '14:21 worklines[1].dependsOn[1]: "aa" is not a workline id; did you mean "a"?',
    ])
  })

  it('rejects ids with surrounding spaces and names Windows reserves', () => {
    expect(issuesOf(VALID.replace('  - id: b\n', '  - id: "b "\n')).map((issue) => issue.field)).toEqual(['worklines[1].id'])
    expect(issuesOf(VALID.replace('  - id: b\n', '  - id: con\n')).map((issue) => issue.message)).toEqual([
      '"con" must be lowercase letters, digits and single hyphens, at most 64 characters, and not a name Windows reserves',
    ])
    expect(issuesOf(VALID.replace('outputs: [b.md]', 'outputs: [aux.md, "x?.md", "dir/a:b.md"]')).map((issue) => issue.field)).toEqual([
      'worklines[1].outputs[0]',
      'worklines[1].outputs[1]',
      'worklines[1].outputs[2]',
    ])
  })

  it('treats an empty optional field as left out', () => {
    const parsed = parseTemplateSpec(
      VALID.replace('    dependsOn: [a]\n', '    dependsOn: [a]\n    agent:\n').replace('worklines:', 'inputs:\n  - id: company\n    label: Company\n    kind: ~\nworklines:'),
    )
    expect(parsed.issues).toEqual([])
    expect(parsed.spec!.worklines.map((workline) => workline.agent)).toEqual(['any', 'any'])
    expect(parsed.spec!.inputs.map((input) => input.kind)).toEqual(['text'])
    // A check whose only rule is empty checks nothing, so it is an error rather than a silent pass.
    expect(issuesOf(`${VALID}acceptance:\n  worklines:\n    a:\n      script: { mustMention: }\n`).map((issue) => issue.field)).toEqual([
      'acceptance.worklines.a.script',
    ])
  })

  it('checks the output language tag', () => {
    expect(issuesOf(VALID.replace('worklines:', 'language: chinese simplified\nworklines:')).map((issue) => issue.message)).toEqual([
      '"chinese simplified" must be "auto" or a language tag such as en or zh-CN',
    ])
  })

  it('checks placeholders, deliverables, and acceptance against the worklines', () => {
    const source = `${VALID.replace('Do A.', 'Do A for {{inputs.company}}.')}deliverables:
  - workline: c
    path: c.md
  - workline: a
    path: other.md
acceptance:
  worklines:
    z:
      rubric: [x]
    a:
      script:
        file: b.md
        minWords: 10
`
    expect(issuesOf(source).map((issue) => `${issue.line} ${issue.field}: ${issue.message}`)).toEqual([
      '9 worklines[0].brief: placeholder "{{inputs.company}}" names no input; declared inputs: none',
      '17 deliverables[0].workline: "c" is not a workline id',
      '20 deliverables[1].path: "other.md" is not one of workline "a" outputs: a.md',
      '23 acceptance.worklines.z: "z" is not a workline id',
      '27 acceptance.worklines.a.script.file: "b.md" is not one of this workline\'s outputs: a.md',
    ])
  })
})

describe('loadTemplate folder checks', () => {
  it('formats each issue as file:line:column field: message', async () => {
    const dir = await writeTemplate(join(tmp, 'demo'), VALID.replace('dependsOn: [a]', 'dependsOn: [c]'))
    const error = await loadError(dir)
    expect(error.message).toBe(`Invalid project template at ${dir}:\n  template.yaml:14:17 worklines[1].dependsOn[0]: "c" is not a workline id`)
  })

  it('reports a template.yaml it cannot read instead of failing the whole listing', async () => {
    const dir = join(tmp, 'parent', 'unreadable')
    await mkdir(join(dir, 'template.yaml'), { recursive: true })
    await writeTemplate(join(tmp, 'parent', 'demo'), VALID)
    expect((await loadError(dir)).issues).toEqual([{ file: 'template.yaml', field: '', message: 'cannot be read (EISDIR)' }])
  })

  it('accepts a SKILL.md that starts with a byte order mark', async () => {
    const source = VALID.replace('    outputs: [a.md]\n', '    skills: [cite]\n    outputs: [a.md]\n')
    const dir = await writeTemplate(join(tmp, 'bom'), source, { 'skills/cite/SKILL.md': '\uFEFF---\nname: cite\ndescription: Cite.\n---\n' })
    expect((await loadTemplate(dir)).worklines[0]!.skills).toEqual(['cite'])
  })

  it('reports a missing template.yaml and README.md', async () => {
    await mkdir(join(tmp, 'empty'))
    expect((await loadError(join(tmp, 'empty'))).issues).toEqual([{ file: 'template.yaml', field: '', message: 'is missing' }])

    const dir = await writeTemplate(join(tmp, 'no-readme'), VALID)
    await rm(join(dir, 'README.md'))
    expect((await loadError(dir)).issues).toEqual([{ file: 'README.md', field: '', message: 'is missing; describe what the template is for' }])
  })

  it('reports a skill that is missing or has bad frontmatter, and a missing check script', async () => {
    const source = VALID.replace('    outputs: [a.md]\n', '    skills: [ghost, sloppy]\n    outputs: [a.md]\n') + 'acceptance:\n  worklines:\n    b:\n      script:\n        run: checks/nope.mjs\n'
    const dir = await writeTemplate(join(tmp, 'skills'), source, { 'skills/sloppy/SKILL.md': '---\nname: other\n---\nBody\n' })
    const issues = (await loadError(dir)).issues.map((issue) => `${issue.file}${issue.line ? `:${issue.line}` : ''} ${issue.field}: ${issue.message}`)
    expect(issues).toEqual([
      'template.yaml:10 worklines[0].skills[0]: skill "ghost" cannot be loaded; see skills/ghost',
      'template.yaml:10 worklines[0].skills[1]: skill "sloppy" cannot be loaded; see skills/sloppy',
      'template.yaml:21 acceptance.worklines.b.script.run: "checks/nope.mjs" does not exist in the template folder',
      'skills/ghost : is missing: a workline lists skill "ghost"',
      'skills/sloppy/SKILL.md : frontmatter name must be "sloppy", the folder name, got "other"',
      'skills/sloppy/SKILL.md : frontmatter needs a description',
    ])
  })

  it('installs a Claude-format plugin whole and its skills for other agents', async () => {
    const source = VALID.replace('    outputs: [a.md]\n', '    skills: [toolkit]\n    outputs: [a.md]\n')
    const dir = await writeTemplate(join(tmp, 'plugin'), source, {
      'skills/toolkit/.claude-plugin/plugin.json': '{ "name": "toolkit" }',
      'skills/toolkit/skills/cite/SKILL.md': '---\nname: cite\ndescription: Cite sources.\n---\nCite.\n',
      'skills/toolkit/commands/review.md': 'Review the draft.\n',
    })
    const template = await loadTemplate(dir)
    const workdir = join(tmp, 'work')
    const installed = await installWorklineSkills(template, 'a', workdir)

    expect(installed).toEqual({
      skills: [{ name: 'cite', from: 'toolkit', dirs: [join(workdir, '.agents', 'skills', 'cite')] }],
      pluginDirs: [join(workdir, '.oma', 'plugins', 'toolkit')],
    })
    expect(await readFile(join(workdir, '.oma', 'plugins', 'toolkit', 'commands', 'review.md'), 'utf8')).toBe('Review the draft.\n')
    expect(await readFile(join(workdir, '.agents', 'skills', 'cite', 'SKILL.md'), 'utf8')).toContain('name: cite')
    // Claude Code loads the plugin, so the skill is not also put where it would see it twice.
    expect(await exists(join(workdir, '.claude'))).toBe(false)
  })

  it('reports two skills of one workline that provide the same skill name', async () => {
    const source = VALID.replace('    outputs: [a.md]\n', '    skills: [cite, toolkit]\n    outputs: [a.md]\n')
    const dir = await writeTemplate(join(tmp, 'clash'), source, {
      'skills/cite/SKILL.md': '---\nname: cite\ndescription: Cite.\n---\n',
      'skills/toolkit/.claude-plugin/plugin.json': '{ "name": "toolkit" }',
      'skills/toolkit/skills/cite/SKILL.md': '---\nname: cite\ndescription: Cite.\n---\n',
    })
    expect((await loadError(dir)).issues).toEqual([
      { file: 'template.yaml', field: 'worklines[0].skills[1]', line: 10, column: 20, message: '"toolkit" provides skill "cite", which "cite" also provides' },
    ])
  })
})

describe('listTemplates', () => {
  it('loads every template folder, skips the rest, and reports broken and duplicate ones', async () => {
    const first = join(tmp, 'first')
    const second = join(tmp, 'second')
    await cp(SAMPLE, join(first, 'explainer'), { recursive: true })
    await writeTemplate(join(first, 'demo'), VALID)
    await writeTemplate(join(first, 'broken'), VALID.replace('version: 1.0.0\n', ''))
    await writeTemplate(join(first, '_draft'), VALID.replace('id: demo', 'id: draft'))
    await mkdir(join(first, 'notes'))
    await writeTemplate(join(second, 'demo-copy'), VALID)

    const { templates, problems } = await listTemplates([first, second, join(tmp, 'does-not-exist')])
    expect(templates.map((template) => template.id)).toEqual(['demo', 'sample-explainer'])
    expect(problems.map((problem) => [problem.dir, problem.error.issues.map((issue) => `${issue.field}: ${issue.message}`)])).toEqual([
      [join(first, 'broken'), ['version: is required']],
      [join(second, 'demo-copy'), [`id: "demo" is already used by the template at ${join(first, 'demo')}`]],
    ])
  })

  it('finds the bundled templates folder from the source tree and keeps user templates in the projects root', async () => {
    expect(bundledTemplatesDir()).toBe(fileURLToPath(new URL('../templates/', import.meta.url)))
    expect(await readdir(bundledTemplatesDir())).toContain('README.md')
    expect(userTemplatesDir('/x/OMA Projects')).toBe(resolve('/x/OMA Projects/.oma/templates'))
  })
})
