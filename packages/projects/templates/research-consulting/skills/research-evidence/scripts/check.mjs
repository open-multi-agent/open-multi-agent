// Self-check before you finish: the same rules acceptance applies.
//
//   node <this folder>/check.mjs <workline> [--links]
//
// Run it from your output folder. <workline> is market, competitors,
// regulation, or report; it defaults to the name of the current folder.
// --links also opens every link in your files (needs the network).
// Prints each problem; exits 1 when there is any.
import { readdirSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { checkLinks, linksInFile } from './evidence.mjs'
import { checkReport, checkResearchLine, RESEARCH_LINES } from './rules.mjs'

const args = process.argv.slice(2)
const line = args.find((a) => !a.startsWith('--')) ?? basename(process.cwd())
if (line !== 'report' && !RESEARCH_LINES[line]) {
  console.log(`Unknown workline "${line}"; use market, competitors, regulation, or report.`)
  process.exit(2)
}
const problems = line === 'report' ? checkReport('.') : checkResearchLine('.', line)
if (args.includes('--links')) {
  const files = readdirSync('.').filter((f) => /\.(md|csv)$/.test(f))
  const { dead } = await checkLinks(files.flatMap((f) => linksInFile(f, readFileSync(f, 'utf8'))))
  for (const { url, reason } of dead) problems.push(`dead link (${reason}): ${url}`)
}
if (problems.length > 0) {
  console.log(problems.map((p) => `- ${p}`).join('\n'))
  process.exit(1)
}
console.log(`All ${line} checks pass.`)
