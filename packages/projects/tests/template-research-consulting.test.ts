import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bundledTemplatesDir, installWorklineSkills, listTemplates, loadTemplate, templateToPlan, type ProjectTemplate } from '../src/index.js'

const TEMPLATE_DIR = fileURLToPath(new URL('../templates/research-consulting/', import.meta.url))
const EVIDENCE = new URL('../templates/research-consulting/skills/research-evidence/scripts/evidence.mjs', import.meta.url).href
const RULES = new URL('../templates/research-consulting/skills/research-evidence/scripts/rules.mjs', import.meta.url).href
const run = promisify(execFile)

interface EvidenceModule {
  COLUMNS: string[]
  countWords(text: string): number
  linksIn(text: string): string[]
  parseCsv(text: string): string[][]
  readTable(text: string, options?: { file?: string; prefixes?: string[] }): { rows: Record<string, string>[]; problems: string[] }
  checkCitations(markdown: string, rowsById: Map<string, Record<string, string>>, options?: { file?: string }): { ids: string[]; problems: string[] }
  checkLinks(urls: string[], options?: { timeoutMs?: number }): Promise<{ dead: { url: string; reason: string }[]; unknown: { url: string; reason: string }[]; ok: number }>
}
interface RulesModule {
  RESEARCH_LINES: Record<string, { minRows: number; minCitations: number; minWords: number; maxWords: number; minDomains: number }>
  checkResearchLine(dir: string, line: string): string[]
  checkReport(dir: string): string[]
}

let evidence: EvidenceModule
let rules: RulesModule
let template: ProjectTemplate
let tmp: string

beforeAll(async () => {
  evidence = (await import(EVIDENCE)) as EvidenceModule
  rules = (await import(RULES)) as RulesModule
  template = await loadTemplate(TEMPLATE_DIR)
})

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'oma-research-template-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

const HEADER = 'id,metric,value,unit,geography,period,source,url,kind,note'
const filler = (words: number): string => Array.from({ length: words }, (_, i) => `word${i}`).join(' ')

/** A research line's two files that pass every rule; tests break one thing at a time. */
function researchFiles(line: string, prefix: string, rows: number): { csv: string; md: string } {
  const hosts = ['a.example.org', 'b.example.org', 'c.example.org', 'd.example.org', 'e.example.org']
  const lines = [HEADER]
  const cites: string[] = []
  for (let i = 1; i <= rows; i++) {
    lines.push(`${prefix}${i},"Metric ${i}, residential",${i * 10}.5,million units,Germany,2025,Publisher ${i},https://${hosts[i % hosts.length]}/p${i},reported,`)
    cites.push(`Figure ${i} was ${i * 10}.5 million units [${prefix}${i}].`)
  }
  const md = [`# ${line}`, '', '## Findings', '', ...cites, '', '## Detail', '', filler(450), '', '## Sources', '', '- https://a.example.org/p1'].join('\n')
  return { csv: `${lines.join('\n')}\n`, md }
}

async function writeResearchLine(root: string, line: string, prefix: string, rows: number): Promise<void> {
  const { csv, md } = researchFiles(line, prefix, rows)
  await mkdir(join(root, line), { recursive: true })
  await writeFile(join(root, line, `${line}-data.csv`), csv)
  await writeFile(join(root, line, `${line}.md`), md)
}

async function writeProject(root: string): Promise<void> {
  await writeResearchLine(root, 'market', 'M', 8)
  await writeResearchLine(root, 'competitors', 'C', 10)
  await writeResearchLine(root, 'regulation', 'R', 5)
  const upstream = ['market-data.csv', 'competitors-data.csv', 'regulation-data.csv']
  const [m, c, r] = await Promise.all(['market', 'competitors', 'regulation'].map((line, i) => readFile(join(root, line, upstream[i]!), 'utf8')))
  const rowsOf = (csv: string): string[] => csv.trim().split('\n').slice(1)
  const merged = [HEADER, ...rowsOf(m!), ...rowsOf(c!), ...rowsOf(r!), 'D1,Ratio of C1 to M1,1,ratio,Germany,2025,Calculation,,derived,C1 / M1']
  await mkdir(join(root, 'report'), { recursive: true })
  await writeFile(join(root, 'report', 'data.csv'), `${merged.join('\n')}\n`)
  const report = [
    '# Report', '', '## Go if the installer channel signs', '',
    'Sales were 10.5 million units [M1] and 20.5 million units [M2]. Competitor volume 10.5 million units [C1], 20.5 million units [C2], 30.5 million units [C3].',
    'Rules: 10.5 million units [R1], 20.5 million units [R2]. Ratio 1 [D1].', '', filler(1100),
  ].join('\n')
  await writeFile(join(root, 'report', 'report.md'), report)
  await writeFile(join(root, 'report', 'one-pager.md'), '# Decision\n\nGo. Sales 10.5 million units [M1], rivals 10.5 million units [C1], rules 10.5 million units [R1].\n')
}

describe('research-consulting template', () => {
  it('loads, ships with OMA Projects, and fixes three parallel research lines feeding the report', async () => {
    expect(template.id).toBe('research-consulting')
    expect(template.category).toBe('research-consulting')
    expect(template.language).toBe('auto')
    const { templates, problems } = await listTemplates([bundledTemplatesDir()])
    expect(problems).toEqual([])
    expect(templates.map((t) => t.id)).toContain('research-consulting')

    const plan = templateToPlan(template, { goal: 'Should we enter the German heat pump market in 2027?', inputs: { client: 'A 40-person installer' } })
    expect(plan.tasks.map((t) => [t.id, t.dependsOn ?? []])).toEqual([
      ['market', []],
      ['competitors', []],
      ['regulation', []],
      ['report', ['market', 'competitors', 'regulation']],
    ])
    const report = plan.tasks[3]!.description
    for (const file of ['outputs/market/market-data.csv', 'outputs/competitors/competitors.md', 'outputs/regulation/regulation-data.csv']) expect(report).toContain(file)
    expect(report).toContain('A 40-person installer')
    expect(report).toContain('Keep each file under 2500 words.')
    expect(plan.tasks[0]!.description).toContain('Keep each file under 1500 words.')
    expect(plan.tasks[0]!.description).toContain('Scope the person gave: not specified.')
    for (const task of plan.tasks) expect(task.description).toContain('Finish within 15 minutes.')
  })

  it('makes the one-pager, report, and data table the required deliverables', () => {
    const required = template.deliverables.filter((d) => d.required).map((d) => `${d.workline}/${d.path}:${d.format}`)
    expect(required).toEqual(['report/one-pager.md:markdown', 'report/report.md:markdown', 'report/data.csv:csv'])
    for (const workline of template.worklines) {
      const rules = template.acceptance.worklines[workline.id]!
      expect(rules.script.length, workline.id).toBeGreaterThan(0)
      expect(rules.rubric.length, workline.id).toBeGreaterThan(0)
      expect(rules.script.some((check) => check.run === `checks/${workline.id}.mjs`), workline.id).toBe(true)
    }
    expect(template.acceptance.project.manual.length).toBeGreaterThan(0)
  })

  it('installs each workline skill with its scripts, and keeps the license of skills taken from elsewhere', async () => {
    const workdir = join(tmp, 'outputs', 'report')
    const installed = await installWorklineSkills(template, 'report', workdir)
    expect(installed.skills.map((s) => s.name)).toEqual(['research-evidence', 'decision-report', 'validate-data', 'risk-assessment'])
    for (const dir of ['.agents/skills', '.claude/skills']) {
      expect((await stat(join(workdir, dir, 'research-evidence', 'scripts', 'check.mjs'))).isFile()).toBe(true)
      expect((await readFile(join(workdir, dir, 'validate-data', 'LICENSE'), 'utf8'))).toContain('Apache License')
    }
    for (const name of ['competitive-brief', 'validate-data', 'risk-assessment']) {
      const files = await readdir(join(TEMPLATE_DIR, 'skills', name))
      expect(files.sort(), name).toEqual(['LICENSE', 'SKILL.md', 'SOURCE.md'])
      expect(await readFile(join(TEMPLATE_DIR, 'skills', name, 'SOURCE.md'), 'utf8')).toMatch(/anthropics\/knowledge-work-plugins.*commit `[0-9a-f]{40}`/s)
    }
  })
})

describe('evidence rules', () => {
  it('counts Latin words one each and two CJK characters as one word, ignoring URLs', () => {
    expect(evidence.countWords('Sales grew 7.9% in 2025, see https://example.org/a-long/path')).toBe(6)
    expect(evidence.countWords('住宅热泵销量')).toBe(3)
    expect(evidence.countWords('销量 260 万台')).toBe(3)
  })

  it('parses quoted CSV fields with commas, doubled quotes, and CRLF', () => {
    expect(evidence.parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n')).toEqual([['a', 'b'], ['x, y', 'say "hi"']])
  })

  it('reports every broken rule of a data table row', () => {
    const csv = [
      HEADER,
      'M1,Sales,"2,640",,EU,,EHPA,https://ehpa.org,guess,',
      'M1,Share,12.5,%,EU,2025,Calc,,derived,',
      'C2,Price,10,EUR,EU,2025,Site,www.example.org/p,reported,',
      'M3,Value,5,EUR billion,EU,2025,Calc,,derived,M1 * M9 for Q3',
      'M4,Plan,3,units,EU,2025,client-plan.xlsx,,internal,',
    ].join('\n')
    const { rows, problems } = evidence.readTable(csv, { file: 't.csv', prefixes: ['M'] })
    expect(rows).toHaveLength(5)
    const text = problems.join('\n')
    expect(text).toContain('value "2,640" must be a plain number')
    expect(text).toContain('(M1): unit is empty')
    expect(text).toContain('(M1): period is empty')
    expect(text).toContain('kind "guess" must be one of')
    expect(text).toContain('(M1): id is used twice')
    expect(text).toContain('(M1): a derived row needs its formula')
    expect(text).toContain('(C2): id must start with M')
    expect(text).toContain('(C2): url must be the http(s) address')
    expect(text).toContain('row M3: formula refers to M9')
    expect(text).not.toContain('(M4)')
    expect(evidence.readTable('id,value\nM1,1\n').problems[0]).toContain('must have the header')
  })

  it('accepts a citation only when its clause holds the row value', () => {
    const rows = new Map([
      ['M1', { value: '2.64', unit: 'million units' }],
      ['M2', { value: '260', unit: '万台' }],
      ['M3', { value: '7.9', unit: '%' }],
      ['M4', { value: '-3.2', unit: '%' }],
      ['M5', { value: '12000', unit: 'EUR' }],
    ] as [string, Record<string, string>][])
    const ok = evidence.checkCitations(
      [
        'Sales reached 2.64 million units [M1] in 2025, and grew 7.9% [M3][M3].',
        '住宅热泵销量达到 260 万台 [M2]。',
        '| Price | EUR 12,000 [M5] |',
        'Demand fell 3.2% [M4]. See [M1](https://example.org) for the source.',
      ].join('\n'),
      rows,
    )
    expect(ok.problems).toEqual([])
    expect(ok.ids).toEqual(['M1', 'M3', 'M3', 'M2', 'M5', 'M4'])

    const bad = evidence.checkCitations('Sales reached 2.6 million units [M1]. Growth was strong [M3]. New [M9] row.', rows, { file: 'm.md' })
    expect(bad.problems).toHaveLength(3)
    expect(bad.problems[0]).toContain("[M1] follows \"Sales reached 2.6 million units\", whose last figure is not the row's value 2.64")
    expect(bad.problems[1]).toContain('[M3] follows "Growth was strong"')
    expect(bad.problems[2]).toBe('m.md: [M9] is not a row of the data table')
  })

  it('asks for a unit or separators on a cited figure of six or more digits', () => {
    const rows = new Map([['D1', { value: '20000000', unit: 'CNY' }]] as [string, Record<string, string>][])
    expect(evidence.checkCitations('Budget 20,000,000 CNY [D1].', rows).problems).toEqual([])
    expect(evidence.checkCitations('Budget 20000000 CNY [D1].', rows, { file: 'r.md' }).problems).toEqual([
      'r.md: [D1] quotes 20000000; write a figure this long with a larger unit (such as million or 万) or with thousands separators',
    ])
  })

  it('takes the last number before the id as the figure, skipping a year after it', () => {
    const rows = new Map([['M1', { value: '2.6', unit: 'million units' }], ['M2', { value: '3', unit: '%' }], ['M3', { value: '7', unit: '%' }]] as [string, Record<string, string>][])
    const problems = (text: string): number => evidence.checkCitations(text, rows).problems.length
    expect(problems('Sales grew 3% to 2.6 million units [M2].')).toBe(1)
    expect(problems('Sales reached 2.6 million units in 2025 [M1].')).toBe(0)
    expect(problems('销量 2.6 百万台（2025 年）[M1]。')).toBe(0)
    expect(problems('It grows 7% p.a. [M3] and 7 percent in the U.S. [M3]')).toBe(0)
  })

  it('does not let one citation borrow the number of the citation before it', () => {
    const rows = new Map([['M1', { value: '5', unit: 'x' }], ['M2', { value: '5', unit: 'x' }]] as [string, Record<string, string>][])
    expect(evidence.checkCitations('A is 5 [M1] and B is large [M2].', rows).problems).toHaveLength(1)
  })

  describe('links', () => {
    let server: Server
    let base: string
    beforeAll(async () => {
      server = createServer((req, res) => {
        res.statusCode = req.url === '/gone' ? 410 : req.url === '/missing' ? 404 : req.url === '/blocked' ? 403 : 200
        res.end('ok')
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })
    afterAll(() => new Promise<void>((done) => server.close(() => done())))

    it('counts 404 and 410 as dead and a refusal as unknown', async () => {
      const result = await evidence.checkLinks([`${base}/page`, `${base}/page`, `${base}/missing`, `${base}/gone`, `${base}/blocked`])
      expect(result.ok).toBe(1)
      expect(result.dead.map((d) => d.reason).sort()).toEqual(['HTTP 404', 'HTTP 410'])
      expect(result.unknown).toEqual([{ url: `${base}/blocked`, reason: 'HTTP 403' }])
    })

    it('finds links in Markdown without the punctuation around them', () => {
      expect(evidence.linksIn('See https://a.org/x. And (https://b.org/y), | https://a.org/x |')).toEqual(['https://a.org/x', 'https://b.org/y'])
      expect(evidence.linksIn('来源：https://www.gov.cn/a.html，另见https://b.cn/x。 **https://c.org/d** [w](https://e.org/Heat_pump_(device))')).toEqual([
        'https://www.gov.cn/a.html',
        'https://b.cn/x',
        'https://c.org/d',
        'https://e.org/Heat_pump_(device)',
      ])
    })

    it('reads only the url column of a data table', () => {
      const csv = `${HEADER}\nM1,Sales,1,u,EU,2025,EHPA,https://ehpa.org/report,reported,a note without spaces\nD1,Ratio,1,x,EU,2025,Calc,,derived,M1 / M1\n`
      expect(evidence.linksIn(csv)).not.toEqual(['https://ehpa.org/report'])
      expect((evidence as EvidenceModule & { linksInFile(name: string, text: string): string[] }).linksInFile('m-data.csv', csv)).toEqual(['https://ehpa.org/report'])
    })

    it('treats every host failing to resolve as offline, not as dead links', async () => {
      const result = await evidence.checkLinks(['http://no-such-host-for-oma-tests.invalid/a', 'http://no-such-host-for-oma-tests.invalid/b'], { timeoutMs: 5000 })
      expect(result.dead).toEqual([])
      expect(result.ok).toBe(0)
      expect(result.unknown).toHaveLength(2)
    })
  })
})

describe('acceptance scripts', () => {
  it('pass a complete project', async () => {
    await writeProject(tmp)
    for (const line of ['market', 'competitors', 'regulation']) expect(rules.checkResearchLine(join(tmp, line), line), line).toEqual([])
    expect(rules.checkReport(join(tmp, 'report'))).toEqual([])
    for (const line of ['market', 'competitors', 'regulation', 'report']) {
      await expect(run(process.execPath, [join(TEMPLATE_DIR, 'checks', `${line}.mjs`)], { cwd: join(tmp, line) }), line).resolves.toBeDefined()
    }
  })

  it('fail a research line that is too long, too thin, or relies on too few websites, and say why', async () => {
    await writeResearchLine(tmp, 'market', 'M', 8)
    const md = join(tmp, 'market', 'market.md')
    await writeFile(md, `${await readFile(md, 'utf8')}\n${filler(1200)}`)
    const csv = join(tmp, 'market', 'market-data.csv')
    const rows = (await readFile(csv, 'utf8')).trim().split('\n')
    await writeFile(csv, `${rows.slice(0, 5).join('\n').replace(/https:\/\/[a-e]\.example\.org/g, 'https://a.example.org')}\n`)
    const error = await run(process.execPath, [join(TEMPLATE_DIR, 'checks', 'market.mjs')], { cwd: join(tmp, 'market') }).catch((e: { code: number; stdout: string }) => e)
    expect((error as { code: number }).code).toBe(1)
    const out = (error as { stdout: string }).stdout
    expect(out).toMatch(/market\.md has \d+ words; the limit is 1500/)
    expect(out).toContain('market-data.csv has 4 rows; it needs at least 8')
    expect(out).toContain('draws on 1 websites (a.example.org); it needs at least 3')
    expect(out).toContain('[M5] is not a row of the data table')
  })

  it('fail a report that changes an upstream figure or cites a row the table does not have', async () => {
    await writeProject(tmp)
    const data = join(tmp, 'report', 'data.csv')
    await writeFile(data, (await readFile(data, 'utf8')).replace('M2,"Metric 2, residential",20.5', 'M2,"Metric 2, residential",21.5'))
    await writeFile(join(tmp, 'report', 'one-pager.md'), '# Decision\n\nGo. Sales 10.5 million units [M1] and 4 sites [X1].\n')
    const problems = rules.checkReport(join(tmp, 'report'))
    expect(problems).toContain('data.csv row M2: value "21.5" differs from upstream "20.5"')
    expect(problems).toContain("one-pager.md: [X1] is not a row of the data table")
    expect(problems).toContain('one-pager.md cites 2 data table rows; it needs at least 3')
    expect(problems.some((p) => p.startsWith('report.md: [M2] follows'))).toBe(true)
  })

  it('give agents the same verdict through the self-check script', async () => {
    await writeProject(tmp)
    const script = join(TEMPLATE_DIR, 'skills', 'research-evidence', 'scripts', 'check.mjs')
    const ok = await run(process.execPath, [script], { cwd: join(tmp, 'competitors') })
    expect(ok.stdout.trim()).toBe('All competitors checks pass.')
    await rm(join(tmp, 'report', 'one-pager.md'))
    const failed = await run(process.execPath, [script, 'report'], { cwd: join(tmp, 'report') }).catch((e: { code: number; stdout: string }) => e)
    expect(failed).toMatchObject({ code: 1, stdout: '- one-pager.md was not written\n' })
  })
})

describe('examples', () => {
  const languages = readdirSync(join(TEMPLATE_DIR, 'examples'))
  it('include an English run', () => expect(languages).toContain('en'))
  for (const language of languages) {
    it(`${language} passes every offline acceptance script`, async () => {
      const root = join(tmp, language)
      await cp(join(TEMPLATE_DIR, 'examples', language), root, { recursive: true })
      for (const line of ['market', 'competitors', 'regulation']) expect(rules.checkResearchLine(join(root, line), line), line).toEqual([])
      expect(rules.checkReport(join(root, 'report'))).toEqual([])
      const files = (await readdir(root, { recursive: true })).filter((f) => /\.(md|csv)$/.test(f))
      expect(files.length).toBeGreaterThanOrEqual(10)
      for (const file of files) {
        const text = await readFile(join(root, file), 'utf8')
        expect(text, file).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\/|\/tmp\/|[A-Z]:\\/)
      }
    })
  }
})
