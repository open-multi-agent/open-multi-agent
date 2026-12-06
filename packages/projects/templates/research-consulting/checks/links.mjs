// Acceptance: no link in this workline's Markdown and CSV files is dead (host
// not found, or HTTP 404 or 410). Pages that time out or refuse automated
// visits are not counted as dead. Needs the network.
import { readdirSync, readFileSync } from 'node:fs'
import { checkLinks, linksInFile } from '../skills/research-evidence/scripts/evidence.mjs'

const files = readdirSync('.').filter((file) => /\.(md|csv)$/.test(file))
const { dead } = await checkLinks(files.flatMap((file) => linksInFile(file, readFileSync(file, 'utf8'))))
if (dead.length > 0) {
  console.log(dead.map(({ url, reason }) => `dead link (${reason}): ${url}`).join('\n'))
  process.exit(1)
}
