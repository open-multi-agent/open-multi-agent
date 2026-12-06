// Stand-in worker for the coordinator check: reads the task prompt on stdin and
// returns a canned finding with distinctive figures, so the synthesis step can be
// checked for actually using worker output without paying for real worker runs.
let input = ''
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', () => {
  const lower = input.toLowerCase()
  let finding
  if (/compet|player|vendor|landscape/.test(lower)) {
    finding = 'Top competitors: Daikin (share 18.4%), Viessmann (11.2%), NIBE (9.7%). Price band EUR 9,000-14,000 installed.'
  } else if (/regulat|subsid|incentive|policy|grant/.test(lower)) {
    finding = 'Incentives: Germany BEG covers up to 70% of cost; France MaPrimeRenov caps at EUR 5,000; UK BUS grant EUR 8,700 equivalent.'
  } else if (/market|size|growth|demand/.test(lower)) {
    finding = 'Market size: 2.64 million units sold in the EU in 2025, CAGR 7.9% to 2030; Germany, France, Italy are 58% of volume.'
  } else {
    finding = 'Recommendation input received. Key figures from upstream tasks should be cited in the final memo.'
  }
  process.stdout.write(`STUB RESULT\n${finding}\n`)
})
