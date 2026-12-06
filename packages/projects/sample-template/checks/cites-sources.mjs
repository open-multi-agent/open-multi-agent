// Acceptance script: the explainer cites at least three distinct sources that
// also appear in the upstream source list. Run with the workline's output
// folder as the working directory; exit code 0 passes, and what it prints is
// the reason it failed.
import { readFileSync } from 'node:fs'

const links = (text) => new Set(text.match(/https?:\/\/[^\s)\]>"']+/g) ?? [])
const explainer = links(readFileSync('explainer.md', 'utf8'))
const sources = links(readFileSync('../sources/sources.md', 'utf8'))
const cited = [...explainer].filter((url) => sources.has(url))
if (cited.length < 3) {
  console.log(`The explainer cites ${cited.length} of the listed sources; it needs at least 3.`)
  process.exit(1)
}
