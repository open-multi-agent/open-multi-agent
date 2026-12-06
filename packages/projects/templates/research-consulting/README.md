# Market assessment

Answers one business decision about a market, such as "should we enter the German heat pump market in 2027?", with research a reviewer can check figure by figure.

## What you get

| File | What it is |
|---|---|
| `report/one-pager.md` | The recommendation (go, no-go, or go if named conditions hold), the reasons with figures, the main risks, and next steps, in under 450 words |
| `report/report.md` | The full report: answer first, then market, competition, regulation, options compared, a risk register, and next steps |
| `report/data.csv` | Every figure used, one row each, with its unit, period, source, and link; the text cites rows by id, such as `[M3]` |
| `market/`, `competitors/`, `regulation/` | The three research files and their own data tables |

Deliverables are written in the language of your goal. See [`examples/en/`](examples/en/) and [`examples/zh-CN/`](examples/zh-CN/) for one complete run in each language.

## What to give it

- **The goal:** the decision, who is deciding, the product, the countries, and the year. One or two sentences is enough.
- Optional: the scope if the goal leaves it open, the decision-maker's situation (size, budget, payback target), competitors that must be covered, and your own material (internal figures, earlier studies, interview notes).

## How it runs

Three worklines research in parallel: **market** size and growth, **competitors**, and **regulation and policy**. When all three are done, **report** merges their data tables and writes the recommendation. Each workline is asked to finish within 15 minutes and keep each file under 1,500 words (2,500 for the report). A full run on Codex took RUNTIME_PLACEHOLDER.

## How it is accepted

The rules below apply to each workline when it finishes; a workline that fails them is redone once with the reasons.

- **Scripts** (`checks/`): each data table has the required columns, plain numeric values, a period, and a source link for every row; every `[id]` in the text exists in the table and the number written before it equals the table's value; each line draws on enough independent websites; no link is dead (host not found, 404, 410); the report's table copies upstream rows unchanged and marks its own calculations as derived with a formula; word limits hold.
- **Reviewer checklist** (`rubric` in `template.yaml`): for example, the market is defined before it is sized, every incentive names its programme and status, and the recommendation follows from the cited figures.
- **You** check two things before using the result: open three links behind the figures the recommendation depends on, and confirm the recommendation fits constraints the research could not know.

Agents run the same scripts on their own work before finishing (`skills/research-evidence/scripts/check.mjs`).

## Skills

`research-evidence`, `market-sizing`, `regulation-scan`, and `decision-report` are this template's own (MIT). `competitive-brief`, `validate-data`, and `risk-assessment` are copied unchanged from [anthropics/knowledge-work-plugins](https://github.com/anthropics/knowledge-work-plugins) under the Apache License 2.0; each folder keeps its `LICENSE` and a `SOURCE.md` naming the upstream commit.
