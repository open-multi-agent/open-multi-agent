import { extname, posix } from 'node:path'
import { isMap, isScalar, LineCounter, parseDocument, type Document, type Node } from 'yaml'
import {
  AUTO_LANGUAGE,
  DELIVERABLE_FORMATS,
  TEMPLATE_CATEGORIES,
  TEMPLATE_CHECKS_DIR,
  TEMPLATE_FILE,
  TEMPLATE_FORMAT_VERSION,
  TEMPLATE_INPUT_KINDS,
  WORKLINE_AGENT_KINDS,
  type AcceptanceRules,
  type DeliverableFormat,
  type ProjectAcceptance,
  type ScriptCheck,
  type TemplateCategory,
  type TemplateDeliverable,
  type TemplateInput,
  type TemplateInputKind,
  type TemplateIssue,
  type TemplateSpec,
  type TemplateWorkline,
  type WorklineAgentKind,
  type WorklineLimits,
} from './types.js'

type Path = readonly (string | number)[]
type Fields = Record<string, unknown>

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** Names Windows reserves for devices, with or without an extension. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i
const WINDOWS_FORBIDDEN = /[<>:"|?*\u0000-\u001f]/
const MAX_ID_LENGTH = 64
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g

const TOP_FIELDS = [
  'formatVersion', 'id', 'name', 'description', 'version', 'author', 'license', 'category', 'language',
  'goalExample', 'limits', 'inputs', 'worklines', 'deliverables', 'acceptance', 'coordinator',
] as const
const INPUT_FIELDS = ['id', 'label', 'kind', 'required', 'example'] as const
const WORKLINE_FIELDS = ['id', 'name', 'brief', 'dependsOn', 'agent', 'skills', 'outputs', 'limits'] as const
const LIMIT_FIELDS = ['maxWords', 'maxMinutes'] as const
const DELIVERABLE_FIELDS = ['workline', 'path', 'title', 'format', 'required'] as const
const ACCEPTANCE_FIELDS = ['worklines', 'project'] as const
const RULE_FIELDS = ['script', 'rubric', 'manual'] as const
const PROJECT_RULE_FIELDS = [...RULE_FIELDS, 'requireAllDeliverables'] as const
const CHECK_FIELDS = ['run', 'file', 'minWords', 'maxWords', 'minHeadings', 'minLinks', 'requireTable', 'mustMention'] as const
const COORDINATOR_FIELDS = ['notes'] as const

export function formatFieldPath(path: Path): string {
  let out = ''
  for (const part of path) out += typeof part === 'number' ? `[${part}]` : out ? `.${part}` : part
  return out
}

/** Collects issues and places each one on a line of the YAML source. */
class Report {
  readonly issues: TemplateIssue[] = []
  constructor(
    readonly file: string,
    private readonly doc?: Document,
    private readonly lines?: LineCounter,
  ) {}

  /** `onKey` points at the key itself, for a field that should not be there. */
  add(path: Path, message: string, onKey = false): void {
    this.issues.push(this.make(path, message, onKey))
  }

  make(path: Path, message: string, onKey = false): TemplateIssue {
    return { file: this.file, field: formatFieldPath(path), ...this.position(path, onKey), message }
  }

  addAt(offset: number, message: string): void {
    this.issues.push({ file: this.file, field: '', ...this.linePos(offset), message })
  }

  private position(path: Path, onKey: boolean): { line?: number; column?: number } {
    if (!this.doc) return {}
    if (onKey && path.length > 0) {
      const parent = this.doc.getIn(path.slice(0, -1), true)
      if (isMap(parent)) {
        const pair = parent.items.find((item) => isScalar(item.key) && item.key.value === path[path.length - 1])
        if (pair && isScalar(pair.key) && pair.key.range) return this.linePos(pair.key.range[0])
      }
    }
    // A missing field has no node: point at the closest enclosing one that exists.
    for (let length = path.length; length >= 0; length--) {
      const node = (length === 0 ? this.doc.contents : this.doc.getIn(path.slice(0, length), true)) as Node | null | undefined
      if (node && typeof node === 'object' && 'range' in node && node.range) return this.linePos(node.range[0])
    }
    return {}
  }

  private linePos(offset: number): { line?: number; column?: number } {
    if (!this.lines) return {}
    const { line, col } = this.lines.linePos(offset)
    return { line, column: col }
  }
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1))
      previous = current
    }
  }
  return row[b.length]!
}

function suggestion(name: string, known: readonly string[]): string {
  let best: string | undefined
  let bestDistance = 3
  for (const candidate of known) {
    const distance = levenshtein(name.toLowerCase(), candidate.toLowerCase())
    // Changing every character of a short name is not a typo.
    if (distance < bestDistance && distance < Math.max(name.length, candidate.length)) {
      best = candidate
      bestDistance = distance
    }
  }
  return best ? `; did you mean "${best}"?` : ''
}

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const describe = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value === 'object' ? 'a mapping' : JSON.stringify(value)

/** Typed field readers. Each reports a problem and returns `undefined` for a value it cannot use. */
class Reader {
  /** Skill folders and check scripts named in the file, with where they were named. */
  readonly skillRefs: { name: string; path: Path }[] = []
  readonly scriptRefs: { run: string; path: Path }[] = []

  constructor(private readonly report: Report) {}

  add(path: Path, message: string, onKey = false): void {
    this.report.add(path, message, onKey)
  }

  map(value: unknown, path: Path, fields: readonly string[]): Fields | undefined {
    if (!isFields(value)) {
      this.add(path, `must be a mapping of fields, got ${describe(value)}`)
      return undefined
    }
    for (const key of Object.keys(value)) {
      if (!fields.includes(key)) {
        this.add([...path, key], `unknown field "${key}"${suggestion(key, fields)}`, true)
      }
    }
    return value
  }

  list(owner: Fields, key: string, path: Path, required = false): unknown[] | undefined {
    const value = owner[key]
    if (value === undefined || value === null) {
      if (required) this.add([...path, key], 'is required')
      return undefined
    }
    if (!Array.isArray(value)) {
      this.add([...path, key], `must be a list, got ${describe(value)}`)
      return undefined
    }
    return value
  }

  string(owner: Fields, key: string, path: Path, required: boolean): string | undefined {
    const value = owner[key]
    const at = [...path, key]
    if (value === undefined || value === null) {
      if (required) this.add(at, 'is required')
      return undefined
    }
    if (typeof value !== 'string') {
      this.add(at, `must be text, got ${describe(value)}`)
      return undefined
    }
    if (value.trim() === '') {
      this.add(at, 'must not be empty')
      return undefined
    }
    return value.trim()
  }

  id(owner: Fields, key: string, path: Path, required = true): string | undefined {
    if (this.string(owner, key, path, required) === undefined) return undefined
    // Ids name folders, so they are checked as written, spaces included.
    const value = owner[key] as string
    if (!isSafeId(value)) {
      this.add([...path, key], `"${value}" must be lowercase letters, digits and single hyphens, at most ${MAX_ID_LENGTH} characters, and not a name Windows reserves`)
      return undefined
    }
    return value
  }

  oneOf<T extends string>(owner: Fields, key: string, path: Path, allowed: readonly T[], fallback?: T): T | undefined {
    const value = this.string(owner, key, path, fallback === undefined)
    if (value === undefined) return owner[key] === undefined || owner[key] === null ? fallback : undefined
    if (!(allowed as readonly string[]).includes(value)) {
      this.add([...path, key], `"${value}" is not one of ${allowed.join(', ')}${suggestion(value, allowed)}`)
      return undefined
    }
    return value as T
  }

  boolean(owner: Fields, key: string, path: Path, fallback: boolean): boolean {
    const value = owner[key]
    if (value === undefined || value === null) return fallback
    if (typeof value !== 'boolean') {
      this.add([...path, key], `must be true or false, got ${describe(value)}`)
      return fallback
    }
    return value
  }

  positiveInt(owner: Fields, key: string, path: Path): number | undefined {
    const value = owner[key]
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      this.add([...path, key], `must be a whole number of at least 1, got ${describe(value)}`)
      return undefined
    }
    return value
  }

  /** The usable entries of a list of text, each with its index in the file. */
  entries(owner: Fields, key: string, path: Path, required = false): { value: string; index: number }[] {
    const items = this.list(owner, key, path, required)
    if (!items) return []
    const out: { value: string; index: number }[] = []
    items.forEach((item, index) => {
      if (typeof item !== 'string' || item.trim() === '') {
        this.add([...path, key, index], `must be non-empty text, got ${describe(item)}`)
      } else {
        out.push({ value: item.trim(), index })
      }
    })
    if (required && items.length === 0) this.add([...path, key], 'must list at least one entry')
    return out
  }

  strings(owner: Fields, key: string, path: Path, required = false): string[] {
    return this.entries(owner, key, path, required).map((entry) => entry.value)
  }
}

function isSafeId(value: string): boolean {
  return ID_PATTERN.test(value) && value.length <= MAX_ID_LENGTH && !WINDOWS_RESERVED.test(value)
}

/** A path inside a folder: relative, forward slashes, no `..`, and a valid file name on Windows too. */
function safeRelativePath(value: string): boolean {
  if (value.includes('\\') || value.startsWith('/')) return false
  const normalized = posix.normalize(value)
  if (normalized !== value || normalized === '.' || normalized === '..' || normalized.startsWith('../') || value.endsWith('/')) return false
  return value.split('/').every((part) => !WINDOWS_FORBIDDEN.test(part) && !WINDOWS_RESERVED.test(part) && !/[. ]$/.test(part))
}

function formatFromExtension(path: string): DeliverableFormat | undefined {
  const extension = extname(path).toLowerCase()
  for (const [format, extensions] of Object.entries(DELIVERABLE_FORMATS) as [DeliverableFormat, readonly string[]][]) {
    if (extensions.includes(extension)) return format
  }
  return undefined
}

function readLimits(read: Reader, value: unknown, path: Path): WorklineLimits {
  if (value === undefined || value === null) return {}
  const fields = read.map(value, path, LIMIT_FIELDS)
  if (!fields) return {}
  const maxWords = read.positiveInt(fields, 'maxWords', path)
  const maxMinutes = read.positiveInt(fields, 'maxMinutes', path)
  return { ...(maxWords !== undefined && { maxWords }), ...(maxMinutes !== undefined && { maxMinutes }) }
}

function readInputs(read: Reader, top: Fields): TemplateInput[] {
  const inputs: TemplateInput[] = []
  const seen = new Set<string>()
  read.list(top, 'inputs', [])?.forEach((value, index) => {
    const path = ['inputs', index]
    const fields = read.map(value, path, INPUT_FIELDS)
    if (!fields) return
    const id = read.id(fields, 'id', path)
    const label = read.string(fields, 'label', path, true)
    const kind = read.oneOf<TemplateInputKind>(fields, 'kind', path, TEMPLATE_INPUT_KINDS, 'text')
    const required = read.boolean(fields, 'required', path, true)
    const example = read.string(fields, 'example', path, false)
    if (id === 'goal') read.add([...path, 'id'], '"goal" is reserved for the project goal; pick another id')
    else if (id !== undefined && seen.has(id)) read.add([...path, 'id'], `duplicate input id "${id}"`)
    if (id === undefined || id === 'goal' || seen.has(id) || label === undefined || kind === undefined) return
    seen.add(id)
    inputs.push({ id, label, kind, required, ...(example !== undefined && { example }) })
  })
  return inputs
}

function checkPlaceholders(read: Reader, text: string, path: Path, inputIds: ReadonlySet<string>): void {
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1]!
    if (name === 'goal') continue
    const input = name.startsWith('inputs.') ? name.slice('inputs.'.length) : undefined
    if (input === undefined) {
      read.add(path, `unknown placeholder "{{${name}}}"; use {{goal}} or {{inputs.<id>}}`)
    } else if (!inputIds.has(input)) {
      read.add(path, `placeholder "{{${name}}}" names no input; declared inputs: ${[...inputIds].join(', ') || 'none'}`)
    }
  }
}

/** Where each loaded workline and its list entries sit in the file, for placing later issues. */
type WorklinePlaces = Map<string, { index: number; dependsOn: number[]; outputs: number[] }>

function readWorklines(read: Reader, top: Fields, inputIds: ReadonlySet<string>, defaults: WorklineLimits): { worklines: TemplateWorkline[]; places: WorklinePlaces } {
  const items = read.list(top, 'worklines', [], true)
  if (items && items.length === 0) read.add(['worklines'], 'must list at least one workline')
  const worklines: TemplateWorkline[] = []
  const places: WorklinePlaces = new Map()
  const seen = new Set<string>()
  items?.forEach((value, index) => {
    const path = ['worklines', index]
    const fields = read.map(value, path, WORKLINE_FIELDS)
    if (!fields) return
    const id = read.id(fields, 'id', path)
    const name = read.string(fields, 'name', path, true)
    const brief = read.string(fields, 'brief', path, true)
    const agent = read.oneOf<WorklineAgentKind>(fields, 'agent', path, WORKLINE_AGENT_KINDS, 'any')
    const limits = { ...defaults, ...readLimits(read, fields.limits, [...path, 'limits']) }
    if (brief !== undefined) checkPlaceholders(read, brief, [...path, 'brief'], inputIds)

    const dependsOn = read.entries(fields, 'dependsOn', path)
    dependsOn.forEach(({ value, index: at }, position) => {
      if (dependsOn.findIndex((entry) => entry.value === value) !== position) read.add([...path, 'dependsOn', at], `"${value}" is listed twice`)
    })

    const skills = read.entries(fields, 'skills', path)
    skills.forEach(({ value, index: at }, position) => {
      if (!isSafeId(value)) read.add([...path, 'skills', at], `"${value}" must be the name of a folder under skills/: lowercase letters, digits and single hyphens`)
      else if (skills.findIndex((entry) => entry.value === value) !== position) read.add([...path, 'skills', at], `"${value}" is listed twice`)
      else read.skillRefs.push({ name: value, path: [...path, 'skills', at] })
    })

    const outputs = read.entries(fields, 'outputs', path, true)
    outputs.forEach(({ value, index: at }, position) => {
      if (!safeRelativePath(value)) read.add([...path, 'outputs', at], `"${value}" must be a file path relative to the workline's folder, with forward slashes, no "..", and a file name Windows allows`)
      else if (outputs.findIndex((entry) => entry.value === value) !== position) read.add([...path, 'outputs', at], `"${value}" is listed twice`)
    })

    if (id !== undefined && seen.has(id)) read.add([...path, 'id'], `duplicate workline id "${id}"`)
    if (id === undefined || seen.has(id) || name === undefined || brief === undefined || agent === undefined) return
    seen.add(id)
    places.set(id, { index, dependsOn: dependsOn.map((entry) => entry.index), outputs: outputs.map((entry) => entry.index) })
    worklines.push({
      id,
      name,
      brief,
      dependsOn: dependsOn.map((entry) => entry.value),
      agent,
      skills: skills.map((entry) => entry.value),
      outputs: outputs.map((entry) => entry.value),
      limits,
    })
  })
  return { worklines, places }
}

/** Each dependency names a workline, and following them never comes back to where it started. */
function checkDependencies(read: Reader, worklines: readonly TemplateWorkline[], places: WorklinePlaces): void {
  const byId = new Map(worklines.map((workline) => [workline.id, workline]))
  const dependencyPath = (id: string, at: number): Path => ['worklines', places.get(id)!.index, 'dependsOn', places.get(id)!.dependsOn[at]!]

  for (const workline of worklines) {
    workline.dependsOn.forEach((dependency, at) => {
      if (!byId.has(dependency)) {
        read.add(dependencyPath(workline.id, at), `"${dependency}" is not a workline id${suggestion(dependency, [...byId.keys()])}`)
      }
    })
  }

  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const reported = new Set<string>()
  const visit = (id: string): void => {
    state.set(id, 'visiting')
    stack.push(id)
    const workline = byId.get(id)!
    workline.dependsOn.forEach((dependency, at) => {
      if (!byId.has(dependency)) return
      if (state.get(dependency) === 'visiting') {
        const cycle = [...stack.slice(stack.indexOf(dependency)), dependency]
        const key = [...new Set(cycle)].sort().join(',')
        if (!reported.has(key)) {
          reported.add(key)
          read.add(dependencyPath(id, at), `dependency cycle: ${cycle.join(' -> ')}`)
        }
      } else if (!state.has(dependency)) {
        visit(dependency)
      }
    })
    stack.pop()
    state.set(id, 'done')
  }
  for (const workline of worklines) if (!state.has(workline.id)) visit(workline.id)
}

function readDeliverables(read: Reader, top: Fields, worklines: readonly TemplateWorkline[], places: WorklinePlaces): TemplateDeliverable[] {
  const byId = new Map(worklines.map((workline) => [workline.id, workline]))
  const items = read.list(top, 'deliverables', [])
  if (items === undefined) {
    // Left out: every output of every workline is a required deliverable.
    const all: TemplateDeliverable[] = []
    for (const workline of worklines) {
      for (const path of workline.outputs) {
        const format = formatFromExtension(path)
        if (format === undefined) continue
        all.push({ workline: workline.id, path, title: posix.basename(path), format, required: true })
      }
    }
    for (const workline of worklines) {
      const place = places.get(workline.id)!
      workline.outputs.forEach((path, at) => {
        if (formatFromExtension(path) === undefined) {
          read.add(['worklines', place.index, 'outputs', place.outputs[at]!], `"${path}" has no known file extension; list it under deliverables with a format`)
        }
      })
    }
    return all
  }
  const deliverables: TemplateDeliverable[] = []
  const seen = new Set<string>()
  items.forEach((value, index) => {
    const path = ['deliverables', index]
    const fields = read.map(value, path, DELIVERABLE_FIELDS)
    if (!fields) return
    const worklineId = read.string(fields, 'workline', path, true)
    const file = read.string(fields, 'path', path, true)
    const title = read.string(fields, 'title', path, false)
    const required = read.boolean(fields, 'required', path, true)
    const workline = worklineId === undefined ? undefined : byId.get(worklineId)
    if (worklineId !== undefined && workline === undefined) {
      read.add([...path, 'workline'], `"${worklineId}" is not a workline id${suggestion(worklineId, [...byId.keys()])}`)
    }
    if (workline && file !== undefined && !workline.outputs.includes(file)) {
      read.add([...path, 'path'], `"${file}" is not one of workline "${workline.id}" outputs: ${workline.outputs.join(', ')}`)
    }
    let format: DeliverableFormat | undefined
    if (fields.format === undefined) {
      format = file === undefined ? undefined : formatFromExtension(file)
      if (file !== undefined && format === undefined) read.add([...path, 'format'], `is required: "${file}" has no known file extension`)
    } else {
      format = read.oneOf(fields, 'format', path, Object.keys(DELIVERABLE_FORMATS) as DeliverableFormat[])
    }
    const key = `${worklineId}/${file}`
    if (seen.has(key)) read.add(path, `"${key}" is listed twice`)
    if (!workline || file === undefined || format === undefined || seen.has(key) || !workline.outputs.includes(file)) return
    seen.add(key)
    deliverables.push({ workline: workline.id, path: file, title: title ?? posix.basename(file), format, required })
  })
  return deliverables
}

function readChecks(read: Reader, owner: Fields, path: Path, outputs: readonly string[] | undefined): ScriptCheck[] {
  const raw = owner.script
  if (raw === undefined || raw === null) return []
  // A single check may be written as a mapping instead of a one-entry list.
  const entries: [unknown, Path][] = Array.isArray(raw) ? raw.map((item, index) => [item, [...path, 'script', index]]) : [[raw, [...path, 'script']]]
  const checks: ScriptCheck[] = []
  for (const [value, at] of entries) {
    const fields = read.map(value, at, CHECK_FIELDS)
    if (!fields) continue
    const run = read.string(fields, 'run', at, false)
    const file = read.string(fields, 'file', at, false)
    const minWords = read.positiveInt(fields, 'minWords', at)
    const maxWords = read.positiveInt(fields, 'maxWords', at)
    const minHeadings = read.positiveInt(fields, 'minHeadings', at)
    const minLinks = read.positiveInt(fields, 'minLinks', at)
    const requireTable = fields.requireTable === undefined || fields.requireTable === null ? undefined : read.boolean(fields, 'requireTable', at, false)
    const mustMention = fields.mustMention === undefined || fields.mustMention === null ? undefined : read.strings(fields, 'mustMention', at)
    const fileRules = [file, minWords, maxWords, minHeadings, minLinks, requireTable, mustMention].some((rule) => rule !== undefined)

    if (run !== undefined) {
      if (!safeRelativePath(run) || !run.startsWith(`${TEMPLATE_CHECKS_DIR}/`)) {
        read.add([...at, 'run'], `"${run}" must be a script path under ${TEMPLATE_CHECKS_DIR}/, such as ${TEMPLATE_CHECKS_DIR}/check.mjs`)
        continue
      }
      if (fileRules) {
        read.add(at, 'a check with "run" takes no other fields; put file rules in a separate check')
        continue
      }
    } else if (!fileRules) {
      read.add(at, 'must set "run" or at least one file rule (minWords, maxWords, minHeadings, minLinks, requireTable, mustMention)')
      continue
    } else if (outputs === undefined) {
      read.add(at, 'project checks can only "run" a script')
      continue
    }
    if (file !== undefined && outputs !== undefined && !outputs.includes(file)) {
      read.add([...at, 'file'], `"${file}" is not one of this workline's outputs: ${outputs.join(', ')}`)
      continue
    }
    if (minWords !== undefined && maxWords !== undefined && minWords > maxWords) {
      read.add([...at, 'minWords'], `is larger than maxWords (${maxWords})`)
      continue
    }
    if (run !== undefined) read.scriptRefs.push({ run, path: [...at, 'run'] })
    checks.push({
      ...(run !== undefined && { run }),
      ...(run === undefined && outputs !== undefined && { file: file ?? outputs[0] }),
      ...(minWords !== undefined && { minWords }),
      ...(maxWords !== undefined && { maxWords }),
      ...(minHeadings !== undefined && { minHeadings }),
      ...(minLinks !== undefined && { minLinks }),
      ...(requireTable !== undefined && { requireTable }),
      ...(mustMention !== undefined && { mustMention }),
    })
  }
  return checks
}

function readRules(read: Reader, owner: Fields, path: Path, outputs: readonly string[] | undefined): AcceptanceRules {
  return {
    script: readChecks(read, owner, path, outputs),
    rubric: read.strings(owner, 'rubric', path),
    manual: read.strings(owner, 'manual', path),
  }
}

const EMPTY_RULES: AcceptanceRules = { script: [], rubric: [], manual: [] }

function readAcceptance(read: Reader, top: Fields, worklines: readonly TemplateWorkline[]): TemplateSpec['acceptance'] {
  const byId = new Map(worklines.map((workline) => [workline.id, workline]))
  const perWorkline: Record<string, AcceptanceRules> = Object.fromEntries(worklines.map((workline) => [workline.id, EMPTY_RULES]))
  let project: ProjectAcceptance = { ...EMPTY_RULES, requireAllDeliverables: true }
  if (top.acceptance === undefined || top.acceptance === null) return { worklines: perWorkline, project }
  const acceptance = read.map(top.acceptance, ['acceptance'], ACCEPTANCE_FIELDS)
  if (!acceptance) return { worklines: perWorkline, project }

  if (acceptance.worklines !== undefined && acceptance.worklines !== null) {
    const entries = isFields(acceptance.worklines) ? acceptance.worklines : undefined
    if (!entries) read.add(['acceptance', 'worklines'], `must be a mapping from workline id to rules, got ${describe(acceptance.worklines)}`)
    for (const [id, value] of Object.entries(entries ?? {})) {
      const path = ['acceptance', 'worklines', id]
      const workline = byId.get(id)
      if (!workline) {
        read.add(path, `"${id}" is not a workline id${suggestion(id, [...byId.keys()])}`, true)
        continue
      }
      const rules = read.map(value, path, RULE_FIELDS)
      if (rules) perWorkline[id] = readRules(read, rules, path, workline.outputs)
    }
  }
  if (acceptance.project !== undefined && acceptance.project !== null) {
    const path = ['acceptance', 'project']
    const rules = read.map(acceptance.project, path, PROJECT_RULE_FIELDS)
    if (rules) {
      project = { ...readRules(read, rules, path, undefined), requireAllDeliverables: read.boolean(rules, 'requireAllDeliverables', path, true) }
    }
  }
  return { worklines: perWorkline, project }
}

export interface ParsedTemplate {
  /** Present when there were no issues. */
  readonly spec?: TemplateSpec
  readonly issues: readonly TemplateIssue[]
  /** Skill folders the worklines name, with the field that names each. */
  readonly skillRefs: readonly { readonly name: string; readonly field: readonly (string | number)[] }[]
  /** Check scripts the acceptance rules name, with the field that names each. */
  readonly scriptRefs: readonly { readonly run: string; readonly field: readonly (string | number)[] }[]
  /** Build an issue placed on the line of a field in this file. */
  issueAt(field: readonly (string | number)[], message: string): TemplateIssue
}

/**
 * Parse and validate the text of a `template.yaml`. Reports every problem it
 * finds, each with the field path and the line it is on, rather than stopping
 * at the first. Checks that need the template folder (skills, check scripts,
 * README) are done by `loadTemplate`.
 */
export function parseTemplateSpec(source: string, file = TEMPLATE_FILE): ParsedTemplate {
  const lines = new LineCounter()
  const doc = parseDocument(source, { lineCounter: lines, prettyErrors: false, uniqueKeys: true })
  const report = new Report(file, doc, lines)
  const read = new Reader(report)
  const result = (spec?: TemplateSpec): ParsedTemplate => ({
    ...(spec && { spec }),
    issues: sortIssues(report.issues),
    skillRefs: read.skillRefs.map(({ name, path }) => ({ name, field: path })),
    scriptRefs: read.scriptRefs.map(({ run, path }) => ({ run, field: path })),
    issueAt: (field, message) => report.make(field, message),
  })
  if (doc.errors.length > 0) {
    for (const error of doc.errors) report.addAt(error.pos[0], `YAML syntax error: ${error.message.split('\n')[0]}`)
    return result()
  }
  const top = read.map(doc.toJS(), [], TOP_FIELDS)
  if (!top) return result()

  if (top.formatVersion !== undefined && top.formatVersion !== TEMPLATE_FORMAT_VERSION) {
    read.add(['formatVersion'], `this version of OMA Projects reads format ${TEMPLATE_FORMAT_VERSION}, got ${describe(top.formatVersion)}`)
  }
  const id = read.id(top, 'id', [])
  const name = read.string(top, 'name', [], true)
  const description = read.string(top, 'description', [], true)
  const version = read.string(top, 'version', [], true)
  if (version !== undefined && !VERSION_PATTERN.test(version)) read.add(['version'], `"${version}" must be a semantic version such as 0.1.0`)
  const author = read.string(top, 'author', [], false)
  const license = read.string(top, 'license', [], false)
  const category = read.oneOf<TemplateCategory>(top, 'category', [], TEMPLATE_CATEGORIES)
  const language = read.string(top, 'language', [], false) ?? AUTO_LANGUAGE
  if (language !== AUTO_LANGUAGE && !LANGUAGE_PATTERN.test(language)) {
    read.add(['language'], `"${language}" must be "${AUTO_LANGUAGE}" or a language tag such as en or zh-CN`)
  }
  const goalExample = read.string(top, 'goalExample', [], false)
  const limits = readLimits(read, top.limits, ['limits'])
  const inputs = readInputs(read, top)
  const inputIds = new Set(inputs.map((input) => input.id))
  const { worklines, places } = readWorklines(read, top, inputIds, limits)
  checkDependencies(read, worklines, places)
  const deliverables = readDeliverables(read, top, worklines, places)
  const acceptance = readAcceptance(read, top, worklines)
  let coordinator: TemplateSpec['coordinator'] = {}
  if (top.coordinator !== undefined && top.coordinator !== null) {
    const fields = read.map(top.coordinator, ['coordinator'], COORDINATOR_FIELDS)
    const notes = fields && read.string(fields, 'notes', ['coordinator'], false)
    if (notes !== undefined) coordinator = { notes }
  }

  if (report.issues.length > 0 || id === undefined || name === undefined || description === undefined || version === undefined || category === undefined) {
    return result()
  }
  return result({
    formatVersion: TEMPLATE_FORMAT_VERSION,
    id,
    name,
    description,
    version,
    ...(author !== undefined && { author }),
    ...(license !== undefined && { license }),
    category,
    language,
    ...(goalExample !== undefined && { goalExample }),
    inputs,
    worklines,
    deliverables,
    acceptance,
    coordinator,
  })
}

export function sortIssues(issues: readonly TemplateIssue[]): TemplateIssue[] {
  return issues
    .map((issue, order) => ({ issue, order }))
    .sort((a, b) =>
      a.issue.file !== b.issue.file
        ? a.issue.file === TEMPLATE_FILE ? -1 : b.issue.file === TEMPLATE_FILE ? 1 : a.issue.file < b.issue.file ? -1 : 1
        : (a.issue.line ?? Infinity) - (b.issue.line ?? Infinity) || a.order - b.order,
    )
    .map(({ issue }) => issue)
}
