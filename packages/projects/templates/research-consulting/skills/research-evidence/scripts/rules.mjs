// What each workline of the research-consulting template must deliver, as
// checks over its output folder. Each workline's folder sits next to the
// others: outputs/market/, outputs/competitors/, outputs/regulation/,
// outputs/report/. Returns a list of problems; an empty list passes.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkCitations, countWords, domainOf, PREFIXES, readTable } from './evidence.mjs'

export const RESEARCH_LINES = {
  market: { minRows: 8, minCitations: 6, minWords: 400, maxWords: 1500, minDomains: 3 },
  competitors: { minRows: 10, minCitations: 6, minWords: 400, maxWords: 1500, minDomains: 5 },
  regulation: { minRows: 5, minCitations: 4, minWords: 400, maxWords: 1500, minDomains: 3 },
}

export const REPORT = {
  report: { minWords: 1000, maxWords: 2500, minCitations: 8 },
  onePager: { maxWords: 450, minCitations: 3 },
}

function read(dir, file, problems) {
  const path = join(dir, file)
  if (!existsSync(path)) {
    problems.push(`${file} was not written`)
    return undefined
  }
  return readFileSync(path, 'utf8')
}

function wordsWithin(text, file, min, max, problems) {
  const words = countWords(text)
  if (min !== undefined && words < min) problems.push(`${file} has ${words} words; it needs at least ${min}`)
  if (max !== undefined && words > max) problems.push(`${file} has ${words} words; the limit is ${max}. Cut it down`)
}

/** Checks one research workline's folder: `<line>.md` and `<line>-data.csv`. */
export function checkResearchLine(dir, line) {
  const rule = RESEARCH_LINES[line]
  if (!rule) throw new Error(`unknown research workline "${line}"`)
  const problems = []
  const tableFile = `${line}-data.csv`
  const textFile = `${line}.md`
  const csv = read(dir, tableFile, problems)
  const markdown = read(dir, textFile, problems)
  if (csv === undefined || markdown === undefined) return problems

  const { rows, problems: tableProblems } = readTable(csv, { file: tableFile, prefixes: [PREFIXES[line]] })
  problems.push(...tableProblems)
  if (rows.length < rule.minRows) problems.push(`${tableFile} has ${rows.length} rows; it needs at least ${rule.minRows}`)
  const domains = new Set(rows.map((r) => domainOf(r.url)).filter(Boolean))
  if (domains.size < rule.minDomains) {
    problems.push(`${tableFile} draws on ${domains.size} websites (${[...domains].join(', ') || 'none'}); it needs at least ${rule.minDomains} independent ones`)
  }

  wordsWithin(markdown, textFile, rule.minWords, rule.maxWords, problems)
  const byId = new Map(rows.map((r) => [r.id, r]))
  const { ids, problems: citationProblems } = checkCitations(markdown, byId, { file: textFile })
  problems.push(...citationProblems)
  const cited = new Set(ids)
  if (cited.size < rule.minCitations) problems.push(`${textFile} cites ${cited.size} data table rows; it needs at least ${rule.minCitations}`)
  return problems
}

/**
 * Checks the report workline's folder: `report.md`, `one-pager.md`, and the
 * merged `data.csv`, whose rows must be unchanged copies of upstream rows
 * (same id, value, unit, kind, and url) or `D` rows: calculations (derived) or
 * figures the decision-maker gave (internal).
 */
export function checkReport(dir) {
  const problems = []
  const csv = read(dir, 'data.csv', problems)
  const report = read(dir, 'report.md', problems)
  const onePager = read(dir, 'one-pager.md', problems)
  if (csv === undefined || report === undefined || onePager === undefined) return problems

  const { rows, problems: tableProblems } = readTable(csv, { file: 'data.csv', prefixes: Object.values(PREFIXES) })
  problems.push(...tableProblems)

  const upstream = new Map()
  for (const line of Object.keys(RESEARCH_LINES)) {
    const path = join(dir, '..', line, `${line}-data.csv`)
    if (!existsSync(path)) {
      problems.push(`upstream table ../${line}/${line}-data.csv is missing`)
      continue
    }
    for (const row of readTable(readFileSync(path, 'utf8')).rows) upstream.set(row.id, row)
  }
  for (const row of rows) {
    if (row.id.startsWith(PREFIXES.report)) {
      if (row.kind !== 'derived' && row.kind !== 'internal') problems.push(`data.csv row ${row.id}: a D row must be kind derived (a calculation, with its formula in note) or internal (a figure from the decision-maker)`)
      continue
    }
    const original = upstream.get(row.id)
    if (!original) {
      problems.push(`data.csv row ${row.id} is not in the upstream tables; copy upstream rows unchanged and give new calculations a D id`)
      continue
    }
    for (const field of ['value', 'unit', 'kind', 'url']) {
      if (row[field] !== original[field]) problems.push(`data.csv row ${row.id}: ${field} "${row[field]}" differs from upstream "${original[field]}"`)
    }
  }

  const byId = new Map(rows.map((r) => [r.id, r]))
  wordsWithin(report, 'report.md', REPORT.report.minWords, REPORT.report.maxWords, problems)
  wordsWithin(onePager, 'one-pager.md', undefined, REPORT.onePager.maxWords, problems)
  const fromReport = checkCitations(report, byId, { file: 'report.md' })
  const fromOnePager = checkCitations(onePager, byId, { file: 'one-pager.md' })
  problems.push(...fromReport.problems, ...fromOnePager.problems)
  const reportIds = new Set(fromReport.ids)
  if (reportIds.size < REPORT.report.minCitations) problems.push(`report.md cites ${reportIds.size} data table rows; it needs at least ${REPORT.report.minCitations}`)
  for (const [line, prefix] of Object.entries(PREFIXES)) {
    if (line === 'report') continue
    if (![...reportIds].some((id) => id.startsWith(prefix))) problems.push(`report.md cites no ${line} figure (no [${prefix}…] id)`)
  }
  const onePagerIds = new Set(fromOnePager.ids)
  if (onePagerIds.size < REPORT.onePager.minCitations) problems.push(`one-pager.md cites ${onePagerIds.size} data table rows; it needs at least ${REPORT.onePager.minCitations}`)
  return problems
}
