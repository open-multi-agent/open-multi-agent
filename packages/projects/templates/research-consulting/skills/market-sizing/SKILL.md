---
name: market-sizing
description: Size a market for a business decision. Use when estimating market size, growth, segments, or the largest geographies, and when cross-checking published market figures.
---

# Market sizing

A decision-maker needs one number they can defend, the range around it, and what drives it. Published market sizes often disagree by a factor of two because they define the market differently. Your job is to pick the definition that fits the decision, find the figures that use it, and show how far they agree.

## 1. Define the market first

Write the definition at the top of `market.md` in one or two sentences:

- **Product and customer:** what is sold, to whom. "Air-to-water heat pumps for existing single-family homes", not "HVAC".
- **Geography:** the countries the decision is about.
- **Measure:** revenue (at which price level: manufacturer, retail, installed) or volume (units sold in a year, or the installed base).
- **Year:** the latest full year with data.

When a source's definition differs from yours, say how in the row's `note`.

## 2. Size it two ways

- **Top-down:** at least two independent published figures (statistics office, industry association, research firm's public summary). Record each as a row.
- **Bottom-up or triangulation:** rebuild the number from parts, such as units sold × average price, or households × adoption rate × replacement cycle. Record each input as a row and the result as a `derived` row with its formula.
- State the range and which figure you use, and why. A gap above about 20 % needs an explanation, usually a definition difference.

## 3. Growth

- **History:** a compound annual growth rate from two reported points, as a `derived` row: `(end / start) ^ (1 / years) - 1`, written as a percentage.
- **Forecast:** who forecasts it, the horizon, the rate, and the scenario if the source gives several. Record it as `estimate`. If the forecaster publishes volumes rather than a rate, state the implied annual rate from the latest actual year to the forecast year as a `derived` row, with the same formula. A forecast without a rate is incomplete.
- Note recent breaks in the trend (a subsidy cut, a price shock) rather than smoothing over them.

## 4. Where the volume is

The three largest geographies or segments, each with a figure and its share of the total. Say whether each is growing or shrinking.

## 5. Drivers and headwinds

Three to five of each, each tied to evidence in the table or a linked source. Skip generic drivers that apply to every market.

## Structure of market.md

1. Market definition
2. Size today (the number, the range, the cross-check)
3. Growth (history and forecast)
4. Largest geographies or segments (a table)
5. Drivers and headwinds
6. What this means for the decision (three to five sentences, the so-what)
7. Assumptions and gaps
8. Sources
