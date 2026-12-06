// Acceptance: the competitors workline's text and data table follow the template's
// evidence rules (skills/research-evidence). Runs in outputs/competitors/.
import { checkResearchLine } from '../skills/research-evidence/scripts/rules.mjs'

const problems = checkResearchLine('.', 'competitors')
if (problems.length > 0) {
  console.log(problems.join('\n'))
  process.exit(1)
}
