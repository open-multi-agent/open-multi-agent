// Acceptance: the report, the one-pager, and the merged data table cite only
// rows that exist, quote each figure as the table records it, and copy
// upstream rows unchanged. Runs in outputs/report/.
import { checkReport } from '../skills/research-evidence/scripts/rules.mjs'

const problems = checkReport('.')
if (problems.length > 0) {
  console.log(problems.join('\n'))
  process.exit(1)
}
