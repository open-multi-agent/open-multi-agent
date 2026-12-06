// Rules for the data table and figure citations of the research-consulting
// template. The template's acceptance checks (checks/*.mjs) and the agents'
// own self-check (check.mjs next to this file) both use these functions, so an
// agent that passes the self-check passes the same rules at acceptance.
// Plain Node.js, no dependencies.

/** Header of every data table, in this order. */
export const COLUMNS = ['id', 'metric', 'value', 'unit', 'geography', 'period', 'source', 'url', 'kind', 'note']

/**
 * `reported`: the source states the figure. `estimate`: the source's own
 * forecast or estimate. `derived`: calculated in this project; `note` holds the
 * formula over other row ids. `internal`: from the decision-maker (their
 * materials or the project inputs); `source` names where.
 */
export const KINDS = ['reported', 'estimate', 'derived', 'internal']

/** Id prefix of each workline's rows. The report adds derived rows with `D`. */
export const PREFIXES = { market: 'M', competitors: 'C', regulation: 'R', report: 'D' }

const ID = /^[A-Z][1-9]\d{0,2}$/
const NUMBER = /^-?\d+(\.\d+)?$/
// A row id in square brackets, not a Markdown link text such as [M1](...).
const TAG = /\[([A-Z][1-9]\d{0,2})\](?!\()/g
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu

/**
 * Words in a text. Latin-script words count one each; in Chinese, Japanese,
 * and Korean text two characters count as one word. URLs are not counted.
 */
export function countWords(text) {
  const plain = text.replace(/https?:\/\/[^\s)\]>"']+/g, ' ')
  const cjk = (plain.match(CJK) ?? []).length
  const rest = plain.replace(CJK, ' ')
  const latin = (rest.match(/[\p{L}\p{N}][\p{L}\p{N}'’.,-]*/gu) ?? []).length
  return latin + Math.ceil(cjk / 2)
}

/** Trim what a link picked up from the prose around it: end punctuation and unbalanced closing brackets. */
function trimLink(url) {
  let out = url.replace(/[.,;:!?*_]+$/, '')
  while (/[)\]]$/.test(out)) {
    const close = out.at(-1)
    const open = close === ')' ? '(' : '['
    if (out.split(open).length >= out.split(close).length) break
    out = out.slice(0, -1).replace(/[.,;:!?*_]+$/, '')
  }
  return out
}

/** Distinct http(s) links in Markdown or plain text. */
export function linksIn(text) {
  const found = text.match(/https?:\/\/[^\s<>"'`|，。；：、！？（）「」『』【】]+/g) ?? []
  return [...new Set(found.map(trimLink))]
}

/** Distinct http(s) links in a data table's `url` column. */
export function linksInTable(text) {
  const rows = parseCsv(text)
  const at = (rows[0] ?? []).map((h) => h.trim()).indexOf('url')
  if (at === -1) return []
  return [...new Set(rows.slice(1).map((r) => (r[at] ?? '').trim()).filter((u) => /^https?:\/\/\S+$/.test(u)))]
}

/** Links in a project file: the `url` column of a CSV data table, any link in other text. */
export function linksInFile(name, text) {
  return name.endsWith('.csv') ? linksInTable(text) : linksIn(text)
}

/** Parse CSV text (RFC 4180: quoted fields, doubled quotes, CRLF or LF). Returns rows of strings. */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  const source = text.replace(/^﻿/, '')
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += ch
    } else if (ch === '"' && field.trim() === '') {
      quoted = true
      field = ''
    }
    else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += ch
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''))
}

const ROW_LETTERS = Object.values(PREFIXES).join('')
/** Row ids in a formula; other letter-number tokens such as Q3 or H1 are not ids. */
const formulaRefs = (note) => note.match(new RegExp(`\\b[${ROW_LETTERS}][1-9]\\d{0,2}\\b`, 'g')) ?? []

/**
 * Read a data table. Returns `{ rows, problems }`; each row is an object keyed
 * by column. `prefixes` are the id prefixes this table may use.
 */
export function readTable(text, { file = 'data table', prefixes } = {}) {
  const problems = []
  const raw = parseCsv(text)
  if (raw.length === 0) return { rows: [], problems: [`${file} is empty`] }
  const header = raw[0].map((h) => h.trim())
  if (header.join(',') !== COLUMNS.join(',')) {
    return { rows: [], problems: [`${file} must have the header "${COLUMNS.join(',')}", got "${header.join(',')}"`] }
  }
  const rows = []
  const seen = new Set()
  raw.slice(1).forEach((cells, index) => {
    const line = index + 2
    if (cells.length !== COLUMNS.length) {
      problems.push(`${file} line ${line} has ${cells.length} fields, needs ${COLUMNS.length}; quote any field that contains a comma`)
      return
    }
    const row = Object.fromEntries(COLUMNS.map((c, i) => [c, cells[i].trim()]))
    const where = `${file} line ${line} (${row.id || 'no id'})`
    if (!ID.test(row.id)) problems.push(`${where}: id must be a capital letter and a number, such as M1`)
    else if (prefixes && !prefixes.includes(row.id[0])) problems.push(`${where}: id must start with ${prefixes.join(' or ')}`)
    if (seen.has(row.id)) problems.push(`${where}: id is used twice`)
    seen.add(row.id)
    if (!row.metric) problems.push(`${where}: metric is empty`)
    if (!NUMBER.test(row.value)) problems.push(`${where}: value "${row.value}" must be a plain number such as 12.5, with no unit, range, or thousands separator`)
    if (!row.unit) problems.push(`${where}: unit is empty`)
    if (!row.period) problems.push(`${where}: period is empty; give the year or date range the figure refers to`)
    if (!KINDS.includes(row.kind)) problems.push(`${where}: kind "${row.kind}" must be one of ${KINDS.join(', ')}`)
    if (!row.source) problems.push(`${where}: source is empty`)
    if (row.kind === 'derived') {
      const refs = formulaRefs(row.note)
      if (refs.length === 0) problems.push(`${where}: a derived row needs its formula over other row ids in note, such as "M2 / M1"`)
    } else if (row.kind !== 'internal' && !/^https?:\/\/\S+$/.test(row.url)) {
      problems.push(`${where}: url must be the http(s) address of the page that shows the figure`)
    }
    rows.push(row)
  })
  for (const row of rows.filter((r) => r.kind === 'derived')) {
    for (const ref of formulaRefs(row.note)) {
      if (!seen.has(ref)) problems.push(`${file} row ${row.id}: formula refers to ${ref}, which is not in the table`)
    }
  }
  return { rows, problems }
}

const numberValue = (text) => Number(text.replace(/,/g, ''))
const sameNumber = (a, b) => Math.abs(Math.abs(a) - Math.abs(b)) <= 1e-9 * Math.max(1, Math.abs(b))

/**
 * Figure citations in a Markdown text. A citation is a row id in square
 * brackets right after a figure, such as "2.6 million units [M1]". Several ids
 * may follow one figure: "[M1][M4]".
 *
 * Returns `{ ids, problems }`: every id cited, and a problem for each id not in
 * `rowsById` and for each citation whose figure, the last number in its clause
 * (years after it skipped), is not the row's value. Signs are ignored, so
 * "fell 3.2%" matches -3.2. The clause is the text back to the previous
 * sentence end, table cell border, or citation. A cited figure of six or more digits in a
 * row, such as 20000000, is a problem too: readers need a unit or separators.
 */
export function checkCitations(markdown, rowsById, { file = 'file' } = {}) {
  const problems = []
  const ids = []
  const matches = [...markdown.matchAll(TAG)]
  const end = (m) => m.index + m[0].length
  let lastGroupEnd = 0
  for (let i = 0; i < matches.length; ) {
    // Adjacent tags, such as [M1][M4] or [M1], [M4], share one clause.
    let j = i
    while (j + 1 < matches.length && /^[\s,;，、]*$/.test(markdown.slice(end(matches[j]), matches[j + 1].index))) j++
    const groupStart = matches[i].index
    let clause = markdown.slice(Math.max(lastGroupEnd, groupStart - 200), groupStart)
    // A sentence ends at ". " before a capital, a CJK character, or a digit
    // (so "p.a." and "U.S." do not end it), or at a CJK stop, a table border, or a line end.
    const boundary = Math.max(...[/[.!?](?=\s+[\p{Lu}\p{Script=Han}\d])/gu, /[。！？；;|\n]/g].map((re) => {
      let last = -1
      for (const m of clause.matchAll(re)) last = m.index + m[0].length
      return last
    }))
    if (boundary > 0) clause = clause.slice(boundary)
    const written = clause.match(/\d[\d,]*(\.\d+)?/g) ?? []
    const numbers = written.map(numberValue)
    // The figure is the last number before the id; a year after it ("2.6 million in 2025 [M1]") is skipped.
    const figureFor = (value) => {
      for (let k = numbers.length - 1; k >= 0; k--) {
        if (sameNumber(numbers[k], value)) return k
        if (!/^(19|20)\d\d$/.test(written[k])) return -1
      }
      return -1
    }
    for (const match of matches.slice(i, j + 1)) {
      const id = match[1]
      ids.push(id)
      const row = rowsById.get(id)
      if (!row) {
        problems.push(`${file}: [${id}] is not a row of the data table`)
        continue
      }
      const at = figureFor(Number(row.value))
      if (at === -1) {
        const context = clause.trim().slice(-80)
        problems.push(`${file}: [${id}] follows "${context}", whose last figure is not the row's value ${row.value} (${row.unit}); write the figure exactly as in the table, right before its id`)
      } else if (/\d{6}/.test(written[at])) {
        problems.push(`${file}: [${id}] quotes ${written[at]}; write a figure this long with a larger unit (such as million or 万) or with thousands separators`)
      }
    }
    lastGroupEnd = end(matches[j])
    i = j + 1
  }
  return { ids, problems }
}

/** Host name without "www.", for counting distinct sources. */
export function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/**
 * Open each link once. A link is dead when its host does not exist or the page
 * answers 404 or 410; timeouts, other errors, and pages that refuse robots
 * count as unknown, not dead. When no link answers at all and every host
 * lookup fails, the machine is taken to be offline and nothing counts as dead. Returns `{ dead, unknown, ok }`.
 */
export async function checkLinks(urls, { timeoutMs = 20_000, concurrency = 6 } = {}) {
  const dead = []
  const unknown = []
  let ok = 0
  const queue = [...new Set(urls)]
  const headers = {
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8',
  }
  async function one(url) {
    try {
      const response = await fetch(url, { redirect: 'follow', headers, signal: AbortSignal.timeout(timeoutMs) })
      response.body?.cancel().catch(() => {})
      if (response.status === 404 || response.status === 410) dead.push({ url, reason: `HTTP ${response.status}` })
      else if (response.status >= 200 && response.status < 400) ok++
      else unknown.push({ url, reason: `HTTP ${response.status}` })
    } catch (error) {
      const code = error?.cause?.code ?? error?.code ?? error?.name
      if (code === 'ENOTFOUND') dead.push({ url, reason: 'host not found' })
      else unknown.push({ url, reason: String(code ?? error) })
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) await one(queue.shift())
  })
  await Promise.all(workers)
  // No page answered and no host resolved: the machine is offline, not every link dead.
  if (ok === 0 && dead.length > 0 && dead.every((d) => d.reason === 'host not found')) {
    return { dead: [], unknown: [...unknown, ...dead.map((d) => ({ ...d, reason: 'offline?' }))], ok }
  }
  return { dead, unknown, ok }
}
