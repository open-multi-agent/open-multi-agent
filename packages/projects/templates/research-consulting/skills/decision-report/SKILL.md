---
name: decision-report
description: Turn research findings into a decision report, a merged data table, and a one-page recommendation. Use when synthesising market, competitor, and regulation research into a recommendation for one business decision.
---

# Decision report

You write for a decision-maker who will read the one-pager, skim the report, and open the data table only to check a number. Answer first, then the reasons, then the evidence. You do no new research: everything comes from the upstream files. If they leave a gap that matters, say so instead of filling it.

## 1. Merge the data table

Build `data.csv` from the three upstream tables (`market-data.csv`, `competitors-data.csv`, `regulation-data.csv`):

- Copy each row you use **unchanged**: same id, value, unit, kind, and url. Acceptance compares them with the upstream rows.
- New calculations (shares, ratios, growth rates, payback) get `D1`, `D2`... ids, kind `derived`, and the formula over row ids in `note`. Every number the recommendation leans on needs a row, including the ones you calculate from the decision-maker's own figures (add the decision-maker's figures as `D` rows of kind `internal`, then calculate from them).
- Before writing, check the figures against each other with the `validate-data` skill: same definitions, years, and currencies; totals that add up; shares under 100 %. Name each conflict and how you resolved it in the report.

## 2. Write report.md

Use action titles: each section heading states the section's conclusion, not its topic ("Germany is the only market large enough to pay back entry by 2029", not "Market").

1. **Executive summary.** First sentence: the recommendation, one of *go*, *no-go*, or *go if* named conditions hold. Then three to five findings that carry it, each with figures and their ids.
2. **Market.** Size, growth, and where the volume is.
3. **Competition.** Who wins today and why, and where the openings are.
4. **Regulation and policy.** What it costs to comply, what moves demand, and the dates that matter.
5. **Options.** Two to four ways to act on the decision (for example which market first, which segment, partner or build), compared in a table: upside, cost and risk, verdict.
6. **Risks.** A register built with the `risk-assessment` skill: risk, likelihood, impact, mitigation, and the early signal to watch. Five to eight risks, the material ones only.
7. **Recommendation and next steps.** The recommendation again with its conditions, then three to five next steps: the action, who would do it (a role, not a name), and what question it settles.
8. **Assumptions and open questions.**
9. **Sources.** The main sources with links; the full list is the data table.

## 3. Write one-pager.md

One page a decision-maker can act on without the report:

- A heading that names the decision.
- **Recommendation:** one or two sentences.
- **Why:** three to five bullets, each with a figure and its id.
- **Conditions and main risks:** two or three bullets.
- **Next steps:** three bullets.

Use only figures that are in `data.csv`. Keep it under 450 words.

## Style

- Short sentences. Numbers with their unit and year.
- No filler ("it is worth noting", "in today's fast-paced market"), no hedging on every sentence: state confidence once, where it matters.
- Say what you do not know and what it would take to find out.
