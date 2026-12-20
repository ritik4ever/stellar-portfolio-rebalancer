# Candlestick intervals and missing observations

The price chart uses a numeric time axis. If a source candle is missing, the
distance between the surrounding candles reflects the missing time. The chart
does not invent a flat candle or interpolate a price for that interval.

`Latest source candle` shows the timestamp of the last valid candle in the API
batch, normalized to milliseconds before hourly/daily/weekly aggregation. It is
not the request completion time or the rounded interval start. The displayed
date uses the viewer's locale; the `<time>` element retains an ISO timestamp.

Switching intervals loads that interval's query. Until it has data, the chart
shows its loading state rather than retaining candles with the old interval's
label. A response that arrives late for the previous interval stays in that
interval's query cache; it cannot replace the current chart or source timestamp.
Previously cached data for the selected interval can still be shown normally.

## Focused regression tests

From `frontend`, run:

```sh
npm test -- --config vitest.candlestick.config.ts
```

The dedicated configuration uses the normal jsdom test setup and includes the
chart, query, and gap utility tests without loading the unrelated Storybook
browser project.

The integration test uses the real query hook, query client, Recharts time axis,
and candle SVG shapes. It only fixes responsive dimensions for jsdom and mocks
the API, theme, and unrelated rebalance history. Deterministic fixtures omit
02:00 between 01:00 and 03:00; the SVG wick spacing must double. Deferred promises
also deliver an old hourly batch after switching to daily data. Tests assert the
visible loading/plot states and source timestamp without network calls or funds.
