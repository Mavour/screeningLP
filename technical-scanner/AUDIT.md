# FinTrack scanner audit and v1 compatibility

## HYPE/USDC at 21.21 WITA on 1 January 2027

The screenshots supplied display evidence. Meteora's public pool page matches the pair, 20 bps bin step and 0.20% base fee. The URL in the screenshot has no visible pool suffix, and the FinTrack screenshot has no address field. The API replay also matches the five-decimal FinTrack price and its displayed ST distance.

| Evidence | Value |
|---|---:|
| Candidate pool | `ANCx141SujgVdbKz9NTEH8F38qWsnyyXsVju64aU3qLB` |
| Meteora X / scanner base | HYPE `98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g` |
| Meteora Y / scanner quote | USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| Meteora screenshot pool, token USD and USD chart prices | 72.41 USDC/HYPE, $72.31, $72.34 |
| Meteora native 5m bucket opened 21.20 WITA, queried with historical end time 21.21 | close 72.2680250521 USDC/HYPE, volume $1,629.312444 |
| Meteora native 1h candle closed 21.00 WITA | O 71.40684703, H 71.83614557, L 71.40684703, C 71.54966073, volume $42,370.692084 |
| Scanner 1h ST(10,3), 600 closed candles through 21.00 | bullish support 70.3699381435 USDC/HYPE |
| Signed distance using the 5m price above | −2.626454% (displayed −2.63%) |
| Meteora screenshot USD ST | 69.74 |
| Screen chart prices 72.34 and 72.268025 | difference 0.071975, approximately 0.10%, across different units and series |
| Displayed levels 70.369938 and 69.74 | numerical difference 0.629938 across different units and series |

The reconstructed 1h ST is 70.3699381422 with the previous 124-bar bootstrap and 70.3699381435 with 300 or 600 bars. The 21.00 WITA hourly bucket is still open at the screenshot time. Its historical native final close is 72.41256110, which illustrates why that completed value cannot serve as the screenshot-time closed candle. The provisional open bucket is excluded from the scanner's ST. Compare primary candles in USDC/HYPE and label the 5m number as a separate last-traded bucket close. The Meteora widget's exact USD OHLCV input, timestamp for the value 69.74, indicator parameters and live-bar policy remain unconfirmed. The screenshot itself exposes no widget settings or data export.

GeckoTerminal's token-denominated HYPE/USDC feed for the same address and 20.00–21.00 WITA bucket returns close 71.40582498 and volume $42,340.866968. The independent ST on that provider's own series ends at 69.91257866. The two feeds share 599 hourly timestamps. This comparison shows that the feed can change ST even at the same address and timeframe. It does not identify the Meteora widget's feed.

Sources [Meteora pool](https://www.meteora.ag/dlmm/ANCx141SujgVdbKz9NTEH8F38qWsnyyXsVju64aU3qLB), [DLMM Data API](https://docs.meteora.ag/api-reference/dlmm/overview), [DLMM Pro Data API](https://docs.meteora.ag/api-reference/dlmm-pro/overview), [GeckoTerminal data API](https://www.coingecko.com/learn/dex-data-api), [TradingView Supertrend](https://www.tradingview.com/support/solutions/43000634738-supertrend/).

## Contracts

The existing v1 routes, bearer transport, cursor directions, event IDs and signed support distance remain. Per-candle ST fields now return null until warmup. A new internal dataset key allows correct re-bootstrap while keeping legacy database rows and event IDs. Legacy clients can continue using the independent candles and Supertrend endpoints. A client that needs aligned OHLCV and ST can use the enriched candles response in one call.

| Route | Existing v1 | Additions |
|---|---|---|
| `GET /results` | Mode, near/support/new/all, timeframes, product, mints, thresholds, offset/limit | Discovery categories, static and scoped membership, presets, expanded ranges, quote symbols, sort direction, nextOffset |
| `GET /pools/{address}` | Pool, selected scanner, trends, 24h baseline | FDV, token age, dynamic fee, source-indexed pool and token spot snapshots in pool metadata. Scanner gains `status,level,levelDistancePct`. |
| `GET /pools/{address}/candles` | Ascending closed `data`, exclusive `before`, `nextBefore` | Embedded `supertrend` on each closed bar, current native candle separate, source, upstream status, `checkedAt` and current scanner signal |
| `GET /pools/{address}/supertrend` | Same page geometry, ATR, direction, support/resistance | Explicit `value`, closed-only confirmation, a segment ID based on contiguous history, current candle and source metadata |
| `GET /pools/{address}/activity` | Pool and token windows | Pool window source, freshness and upstream status, token source and upstream status, 6h end timestamp when available |
| `GET /pools/{address}/holders` | Count, mint, security and enrichment | Data freshness status, per-wallet listing capability |
| `GET /events` | Monotonic `after`, `nextAfter`, immutable historical events | New events carry the same signal fields and engine as chart and scanner |
| `GET /health` | Heartbeat and scanner settings | Per-source outcome, request failure reason, priority/backlog counts |
| `GET/PUT /profile` | — | Scoped filter defaults, watchlist and a linked wallet, plus open position/order discovery status via GET |

### Results parameters

Any range can use `min` and `max`, for example `minVolume5mUsd` and `maxVolume5mUsd`. Range suffixes are:

- `Volume5mUsd`, `Volume1hUsd`, `Volume6hUsd`, `Volume24hUsd` and legacy `VolumeUsd` for 24h.
- `MarketCapUsd`, `FdvUsd`, `TvlUsd`, `LiquidityUsd` for active TVL, and `TokenLiquidityUsd`.
- `TokenAgeSec`, `PoolAgeSec`, and legacy `AgeSec` for pool age.
- `Holders`, `Transactions`, `Traders`, `OrganicScore`, `FeeTvlPct`, `BinStepBps`, `TickSpacing`, `BaseFeePct`, `DynamicFeePct`, `StDistancePct`. ST range is the absolute percentage distance to the active line, only when fresh. Transactions and traders use pool scope and the selected `activityWindow`.

`category=all|high-volume|early|low-cap|watchlist|positions|orders`. Presets are `high-volume,early,low-cap,watchlist,positions,orders`; each supplies category defaults and its recommended sort. `filter=new` keeps its existing meaning of recently qualified support. Use `preset=early` for recent pool creation. `quote=SOL|USDC|USDT|<mint>` uses canonical quote mint. `product=all|dlmm|dlmm-pro` and `timeframe=5m|15m|1h|4h`.

`sort=distance|volume|tvl|feeTvl|marketCap|age|organic|newest|fdv|holders|transactions|traders|baseFee|dynamicFee`. `sortDirection=asc|desc`, `limit=1..100`, `offset=0..10000`. Volume sort and activity counts use `activityWindow=5m|1h|6h|24h`. Unknown values do not match explicit ranges. Per-pool volume and counts can be unavailable independently. Use `nextOffset` to advance through the changing catalog. Price and activity updates can move rows between offset pages.

### Authenticated profiles and source budgets

FinTrack's server must verify the user's existing session, strip any client-supplied `X-FinTrack-User`, then set it from the verified account's stable ID. The loopback scanner trusts this header only when its server-side bearer is valid. Do not expose the bearer or proxy the identity header from a browser. User wallet linkage and ownership verification belong to FinTrack's existing session layer. The scanner takes the linked public address from that trusted server. It reads positions and orders via public read-only endpoints. Account-specific memberships are returned only with that account context. Explicit result query values override stored defaults.

With defaults, each product requests up to 75 high-volume, 40 early and 40 low-cap rows per discovery cycle. The static watchlist holds 40 addresses. A stored profile holds up to 15 watch addresses and the worker prioritizes up to 20 distinct wallet pool addresses per profile. A wallet endpoint reads at most three pages of 20 and reports truncation. Default profile cap is 12, configurable to 30. The read/write endpoint accepts up to 8 KiB JSON. Discoveries refresh about every three minutes and deduplicate identical wallet lookups within a cycle. Batch address enrichment in groups of 30 and Jup token requests in groups of 100. Address batching was verified live with comma separators. Product and discovery calls are paced to one start per 250 ms per upstream host. Keyless Jupiter is paced to one start per 2.2 seconds. HTTP requests time out after eight seconds. The pool scan concurrency is three by default and queue depth is visible in health.

### Chart values and freshness

OHLC are pool quote-per-base. If X is the canonical quote, reciprocate open and close and swap reciprocal low/high. Volume stays provider USD swap volume. Native queries request inclusive Unix-second bounds, trim the six-bar lookback overlap, and return ascending open timestamps. No rows are filled locally. Meteora can omit leading empty bars, and provider-published zero-volume bars can carry forward the prior pool close. A remaining gap starts a new warmup segment. 15m requires three adjacent confirmed 5m candles in a UTC-aligned bucket. The 15m `current` is null because the scanner only constructs complete 15m buckets.

`priceAt` is the 5m open timestamp, a conservative bound on the trade time. `priceObservedAt` is when the fetch began. It is not a trade timestamp. `confirmedAt` is the end of a closed candle, and eligibility applies a ten-second ingestion grace. Freshness is measured separately for candles and price. `current` is provisional and has no confirmed ST. Confidence starts after at least 100 contiguous bars for ATR(10). Results expose bullish support and bearish resistance, with `levelDistancePct=(level/price-1)*100`. Legacy `distancePct` remains support-only. Historical USD candle prices are unavailable without a matching historical quote/USD reference and remain null. The metadata `tokenIndexPriceUsd` is a token valuation snapshot, distinct from pool candle OHLC. No stablecoin is hardcoded to $1.

Provider state uses `ok`, `empty`, `pending`, `unsupported`, `not_found`, `timeout`, `auth_error`, `rate_limited`, `http_error` or `request_or_data_error`. A successful request can still return stale stored data, and a failed refresh can coexist with usable cached data. Distinguish data status from `upstreamStatus`. Six-hour pool volume requires 72 contiguous confirmed 5m bars near the current time. Pool 6h transaction and unique trader counts are unsupported by the available windows. Jupiter's 6h token-wide count is a separate scope. Missing holder addresses or security evidence remain null.

### Sanitized example payloads

These excerpts omit repeated fields. Values for the historical HYPE candles illustrate the actual audited pool and timeframe.

```text
PUT /internal/technical-scanner/v1/profile
Authorization: Bearer <server-secret>
X-FinTrack-User: <verified-account-id>
Content-Type: application/json

{"wallet":null,"watchlist":[{"product":"dlmm","address":"ANCx141SujgVdbKz9NTEH8F38qWsnyyXsVju64aU3qLB"}],"filters":{"preset":"watchlist","quote":"USDC","minVolume1hUsd":10000,"timeframe":"1h"}}
```

```json
{
  "results": {"apiVersion":"v1","total":1,"offset":0,"limit":25,"nextOffset":null,"category":"watchlist","timeframe":"1h"},
  "candles": {
    "source":{"provider":"meteora","product":"dlmm","inverted":false,"aggregation":"native","volumeUnit":"USD","usdPriceStatus":"unavailable"},
    "status":"ok","upstreamStatus":"ok",
    "data":[{"time":1798804800,"open":71.4068470346,"high":71.8361455702,"low":71.4068470346,"close":71.5496607287,"volumeUsd":42370.6920835,"priceUsd":null,"supertrend":{"direction":"bullish","value":70.3699381435,"confirmedAt":1798808400,"warmedUp":true}}],
    "current":null,"nextBefore":1798804800
  },
  "activity":{"pool":{"6h":{"status":"pending","volumeUsd":null,"countStatus":"unsupported","uniqueTraders":null}},"tokenStatus":"stale","tokenUpstreamStatus":"timeout"},
  "holders":{"holderCount":null,"status":"unavailable","listedHoldersStatus":"unsupported"},
  "events":{"data":[],"nextAfter":136,"hasMore":false},
  "health":{"healthy":true,"worker":{"activePools":180,"priorityPools":5,"backlog":42,"sources":{"dlmm_early":{"status":"ok","checkedAt":1798809660},"jupiter":{"status":"auth_error","checkedAt":1798809660}}}}
}
```
## Validation results

Run `node technical-scanner/validate.mjs` for the Meteora normalization check, the independent TradingView-formula calculation on identical OHLC and the GeckoTerminal cross-feed comparison. Set `SCANNER_SKIP_GECKO=1` to omit the cross-feed check. Pool rankings and latest hours change by run.

On 2 January 2027 WITA the sample covered 13 pools across the requested categories. Eleven returned 2,823 closed hourly bars; the two freshly created pools had no closed hour. On the identical official input, the OHLCV normalization difference was 0 and the maximum absolute differences were `4.55e-13` for ST and `7.11e-15` for ATR. All compared directions matched. High/low inversion was checked on SOL-HYPE and preserved USD volume. Local tests exercise a repaired gap, zero-volume provider bars, a small-price case in real data, both flip directions, stale candles/prices, auth, user isolation and cursor behavior.

| Pool | Product | Address prefix | Closed 1h | Zero-volume bars | Close | Confirmed ST |
|---|---|---|---:|---:|---:|---|
| HYPE-USDC | DLMM | `ANCx141S` | 600 | 1 | 71.54966073 | 70.36993814 bullish |
| XAUt0-USDT | DLMM | `6QMHKtrN` | 300 | 3 | 3564.51097328 | 3559.29085051 bullish |
| SOL-USDC | DLMM | `HTvjzsfX` | 300 | 0 | 60.44268615 | 61.35591193 bearish |
| SOL-USDC | DLMM | `5rCf1DM8` | 300 | 0 | 60.40769934 | 61.26528550 bearish |
| SOL-USDC | DLMM | `BGm1tav5` | 300 | 0 | 60.34987301 | 61.08058765 bearish |
| SOL-HYPE, inverse | DLMM | `6oQ9wVex` | 300 | 0 | 1.200530389 | 1.177616573 bullish |
| NEMOTRON-SOL, new | DLMM | `DE9VUnLW` | 0 | 0 | N/A | insufficient data |
| FRONTIER-SOL, low cap | DLMM | `2yAWrnLh` | 300 | 7 | 0.0147064309 | 0.0149571347 bearish |
| Max-SOL | DLMM Pro | `HPxgWWN7` | 74 | 0 | 0.0000415061 | insufficient data |
| FRONTIER-USDC | DLMM Pro | `3sHMhyGB` | 300 | 0 | 0.88652254 | 0.90822980 bearish |
| free-SOL | DLMM Pro | `CbDZYBTm` | 19 | 3 | 0.000000525271844 | insufficient data |
| Max-vsol, new | DLMM Pro | `HtzyY1mu` | 0 | 0 | N/A | insufficient data |
| $LEANBOY-SOL, low cap | DLMM Pro | `89GAgE6P` | 30 | 0 | 0.00000831523 | insufficient data |

On Pro pool `3durLeBG1h9nqQ8gK6Zae1P3Gr4NhGX6JUoFYLsmtA4W`, a 42-hour native page returned 38 bars with its first four buckets missing. The same end time with six additional hours of lookback returned 48 bars, including all 42 requested buckets. A second sampled boundary still had missing bars with the overlap. The worker trims the overlap and keeps remaining gaps visible.
The paced GeckoTerminal comparison covered 1,419 overlapping hourly timestamps across all 11 pools with closed Meteora data. The two new pools had no overlap. Examples from each feed's own close and standalone ST calculation follow. Gecko uses its own history and candle construction, so this comparison measures feed disagreement, while the identical-input test above verifies the indicator.

| Pool prefix | Meteora close | Gecko close | Meteora ST | Gecko ST |
|---|---:|---:|---:|---:|
| `ANCx141S` | 71.54966073 | 71.40582498 | 70.36993814 | 69.91257866 |
| `6QMHKtrN` | 3564.51097328 | 3563.54967455 | 3559.29085051 | 3583.70828423 |
| `HTvjzsfX` | 60.44268615 | 60.43428159 | 61.35591193 | 61.77116179 |
| `3sHMhyGB` | 0.88652254 | 0.88652246 | 0.90822980 | 0.90763006 |

For low-cap FRONTIER-SOL, one provider reports extreme price wicks and the range of close differences includes very large outliers. The two providers are therefore kept separate.
