# Price Candlestick: Interval Gaps and Range Switches

This page describes how the asset candlestick chart
(`frontend/src/components/PriceCandlestick.tsx`) reports missing candles, stale
data, and range switches. Data comes from `usePriceCandlestick`
(`frontend/src/hooks/queries/usePriceCandlestickQuery.ts`), and gap detection lives in
`frontend/src/utils/candleGaps.ts`.

## Missing candles

Candles are plotted on a time axis, so a missing candle appears as empty space.
The chart makes this explicit instead of leaving it to interpretation:

- Under the header, **Latest {interval} candle: …** shows the start time of the
  newest candle. **fetched …** shows when the batch was received.
- When candles are missing between two others, an amber status line reports
  how many are missing, how many gaps there are, and the largest gap. Gaps are
  left blank and are **not interpolated**. The chart's accessible label also
  includes the missing count.
- When the newest candle is more than one interval behind the current UTC
  bucket (hour, day, or ISO week starting Monday), the chart says the price
  source may be delayed and recent movement is not shown.

Expected spacing is 1 hour for **1H**, 1 day for **1D** and 7 days for **1W**, in
UTC buckets, matching `aggregateCandles`.

## Consistent consumer coverage (`summarizeCandleCoverage`)

`usePriceCandlestick` attaches a canonical `coverage` summary and `sourceTimestamp`
(computed by `summarizeCandleCoverage` in `frontend/src/utils/candleGaps.ts`) to
every `PriceChartResponse`. All consumers — both `PriceCandlestick` and
`CorrelationHeatmap` — read the same gap count, staleness flag, and source
timestamp so a missing candle in a short (`1H`) or daily/weekly interval is
surfaced consistently across views instead of being silently interpolated.

## Range switches, late responses, and restarts

The selected interval is kept in `sessionStorage` (`priceCandlestickInterval`)
and restored on reload. A batch is shown only when it belongs to the asset and
interval currently selected:

- **No carry-over:** after a range switch, the previous range's candles are no
  longer kept as placeholder data. The chart shows its loading state until candles
  for the new range arrive, or uses that range's own cached data.
- **Late responses stay in their own range:** each interval has its own query
  cache entry. A delayed response for the old range lands in that entry and
  never replaces what the new range shows.
- **Mislabelled responses are rejected:** if the API labels a response with a
  different interval than requested, for example an older `1d` batch served
  for a `1h` request, the query fails with
  `CandlestickIntervalMismatchError`. The chart then shows its error state with
  **Retry**.
- **Explicit report, never a relabel:** if a batch for another range is somehow
  still present when fetching stops, for example after a restart, the chart says
  it is not shown under the selected interval and offers **Load {interval}
  candles**. It never relabels it.

## Tests

- `frontend/src/utils/candleGaps.test.ts`: gap and staleness detection.
- `frontend/src/hooks/queries/usePriceCandlestickQuery.test.ts`: no carry-over
  after a range switch, a late response for the old range, and rejection of
  mislabelled responses.
- `frontend/src/components/PriceCandlestick.test.tsx`: visible gap, stale,
  range-switch and mismatch states.
- `frontend/src/components/CorrelationHeatmap.test.tsx`: consistent visible gap
  and source timestamp state in the correlation detail modal.
