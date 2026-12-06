---
name: research-evidence
description: How this project records figures and sources. Use for every file you write in this project; it defines the data table, how to cite a figure, which sources count, and the self-check to run before you finish.
---

# Research evidence

Every figure in this project can be traced to a row of a data table, and every row to a page someone can open. Acceptance checks these rules by script, so follow them exactly.

## You work unattended

Nobody will answer a question while you work. Do not stop to ask. When the brief leaves something open, make the most reasonable assumption and write it down under **Assumptions and gaps** in your Markdown file.

## The data table

Each research workline writes `<workline>-data.csv` next to its Markdown file; the report workline writes the merged `data.csv`. UTF-8, comma-separated, this header exactly:

```
id,metric,value,unit,geography,period,source,url,kind,note
```

| Column | Rule |
|---|---|
| `id` | Your workline's letter and a number, unique in the table: `M1`, `M2`... for market, `C1`... for competitors, `R1`... for regulation, `D1`... for the report's own rows (calculations, and figures the decision-maker gave). |
| `metric` | What the figure measures, specific enough to stand alone: "Heat pump sales, residential, units". |
| `value` | A plain number: digits, an optional minus sign, a decimal point. No thousands separators, no units, no `%`, no ranges. For a range, write two rows (low and high). |
| `unit` | The unit, written the way you write it in your text: `million units`, `EUR billion`, `%`, `EUR per unit`, `year`. Use the output language. |
| `geography` | Country, region, or `global`. |
| `period` | The year or date range the figure describes (`2025`, `2024-2030`, `2026-03`), not the day you read it. |
| `source` | Publisher and title: "European Heat Pump Association, Market Report 2025". |
| `url` | The page that shows the figure, not a home page. Required unless `kind` is `derived` or `internal`. |
| `kind` | `reported` (the source states it), `estimate` (the source's forecast or estimate), `derived` (you calculated it), or `internal` (from the decision-maker: their own materials or the project inputs; `source` names the file or says "Project inputs"). |
| `note` | For `derived`, the formula over row ids, such as `(M3 / M1) ^ (1 / 5) - 1`. Otherwise an optional caveat, such as a definition that differs from other sources. |

Quote any field that contains a comma with double quotes, and double any quote inside it (standard CSV). Keep the header, the ids, and the `kind` values in English whatever language you write in; write `metric`, `unit`, `geography`, `source`, and `note` in the output language.

## Citing a figure

Put the row id in square brackets right after the figure, and write the figure exactly as the `value` column records it, in the same unit:

> Residential heat pump sales reached 2.6 million units [M1] in 2025.
>
> 住宅热泵销量 2025 年达到 260 万台 [M1]。

- The number right before the id must equal `value`. If the table says `2.64`, write `2.64`, not `2.6`; if you want to write `2.6`, put `2.6` in the table.
- Write numbers the way a report reads, not the way a spreadsheet stores them. Choose the unit so the value is short: `2.6` with unit `million units`, `1.5` with unit `EUR million`, `2000` with unit `万元`, never `20000000` with unit `CNY`. Round in the table to the precision you would write (`6.7`, not `6666666.67`). Thousands separators in the text are fine (`12,000 EUR` matches a value of `12000`). A cited figure with six or more digits in a row fails the check. Write numbers with a decimal point and comma thousands separators (`2.6`, `12,000`) in every language.
- Several rows can back one figure: `2.6 million units [M1][M4]`; each must hold that value.
- Ids are only for figures. For a qualitative claim, link the source in the text instead: `([European Commission](https://...))`.
- A figure the decision-maker gave you (budget, revenue, payback target) is a row too, with kind `internal` and `source` naming where it came from, such as "Project inputs".
- End every Markdown file with a sources section listing each source once, with its link. Write its heading in the output language ("Sources", "来源").

## Which sources count

1. **Primary:** statistics offices, regulators and official journals, company filings, official price pages and product sheets, industry associations' own data.
2. **Reputable secondary:** research firms' published summaries and press releases, established business press.
3. **Anything else** (blogs, vendor marketing, aggregators) only when nothing better exists, and say so in `note`.

- Every `url` must be a page you opened in this session. Never build a URL from memory or guess one; a dead link fails acceptance.
- A paywalled report's figure counts only through a public page that quotes it, such as the publisher's press release. Cite that page.
- When credible sources disagree by more than about 20 %, record both, say which one you rely on and why, and keep the other in the table.
- Prefer the newest figure that has a stated method. Say when a figure is older than three years.
- If you cannot find a figure, say so and say where you looked. That is a finding; an invented number is a failure.

## Self-check before you finish

From your output folder, run the check script in this skill's `scripts/` folder (it is at `.agents/skills/research-evidence/scripts/check.mjs` or `.claude/skills/research-evidence/scripts/check.mjs`, depending on your agent):

```
node .agents/skills/research-evidence/scripts/check.mjs <workline> --links
```

`<workline>` is `market`, `competitors`, `regulation`, or `report`. It prints every problem the acceptance script would find. Fix them all and run it again until it prints that all checks pass.
