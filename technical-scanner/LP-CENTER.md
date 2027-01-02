# FinTrack LP Center backend

LP Center uses the authenticated Technical Scanner v1 service. All paths in this document are relative to its existing v1 base path, `/internal/technical-scanner/v1`. The FinTrack backend sets `Authorization: Bearer <service token>` and, for a signed-in user, `X-FinTrack-User` to the server-derived stable user ID (1–128 ASCII letters, digits, underscores or hyphens). Keep both service routing and credentials on the backend. The response envelope includes `apiVersion: "v1"` and `asOf` in Unix seconds. Error responses contain `apiVersion` and a stable `error` code.

## Routes

Replace `{mode}` with `dlmm` or `limit-order`.

| Method and path | Parameters and response |
|---|---|
| GET `/lp-center/health` | Worker heartbeat, independent lane counts and coverage, ATR settings, Radar snapshot and worker heartbeat. Radar reasons distinguish an unreadable database from an unavailable position snapshot. Lane coverage can be capped or degraded while heartbeat stays healthy. |
| GET `/lp-center/capabilities` | Allowed ranges, flags, sorts, quote/product/timeframe/period choices, event types, built-in IDs and unsupported/conditional metrics. |
| GET `/lp-center/{mode}/results` | `limit` 1–100, default 25, `offset` 0–10000, default 0, optional exact `mint` and `preset` ID. LO also accepts `event` to select pools with that ST event within one configured timeframe. Returns `data,total,nextOffset,offset,limit,considered,scope,mode,config`. Offset pages reflect the latest cached catalog per request. |
| GET / PUT / DELETE `/lp-center/{mode}/config` | Get, replace or reset the current config. PUT takes the config object as JSON. DELETE restores defaults, keeping presets. Returns `mode,config,saved`. |
| GET `/lp-center/{mode}/presets` | Returns `mode,builtins,custom`, keyed by preset ID. |
| GET / PUT / DELETE `/lp-center/{mode}/presets/{id}` | Read, upsert or delete a custom preset. PUT takes the config object as JSON. Built-ins can be read. Custom IDs use 1–40 lowercase ASCII letters, digits and hyphens, starting with a letter or digit. |
| GET `/lp-center/{mode}/pools/{address}` | Exact-address detail with pool, fees, data coverage, token metadata and whale details. Optional `preset` chooses the pool fee period and LO timeframe. |
| GET `/lp-center/{mode}/pools/{address}/chart` | `timeframe`, `limit`, `before` (exclusive open timestamp). Follow `nextBefore`. DLMM returns closed Meteora candles independently of ST, up to 200 per request. LO returns saved ST chart and existing live candle metadata, up to 500. Price unit is `quote_per_base`, volume is USD. |
| GET `/lp-center/{mode}/pools/{address}/whales` | Radar coverage and positions keyed by exact pool address. |
| GET `/lp-center/{mode}/whales` | Same pagination, mint and preset inputs as results. Includes pools with fresh active positions outside the current screen, with `matches` and `excludedBy`. Pool metadata can be absent when a Radar pool is outside both catalog and scanner. |
| GET `/lp-center/{mode}/watchlist` | Lists exact monitored addresses from the scanner watch configuration, the user's watchlist and known wallet positions/orders. Supports list pagination, `preset`, `mint`, and `applyFilters=true\|false` (default false). Returns `matches`, `excludedBy`, `outsideCatalog` and the whale badge for each pool. A pending pool can have address and product only. The toggle filters by the current screen while allowing an otherwise eligible pool outside the catalog. |
| GET `/lp-center/limit-order/alerts` | `after` exclusive event ID, `limit` 1–200, `scope=all|tracked|screen`. Returns `data,nextAfter,hasMore,scope`. Use separate `tracked` and `screen` cursors to poll position alerts independently of discovery backlog. Persist and advance each `nextAfter` even on empty pages when it changes. |

The existing v1 profile, results, events, health and pool resources keep their existing contract. Continue to manage wallet and watchlist through `/profile`. A user's watchlist and portfolio memberships keep monitor priority independently of discovery filters. Its watched pools and open positions/orders bypass the configured discovery-alert filters in the new alerts feed; `priority: true` identifies these events. Portfolio paging remains bounded by the upstream per-product query budget, with lane status and truncation reported by `/profile`.

PUT and DELETE require user context. The existing per-mode profile cap applies, with up to 20 custom presets each. Writes are isolated by mode and user. PUT sends a complete preference set, with omitted keys taking defaults. Applying a preset with `?preset=` is temporary. To make it the default, read its config and PUT it to `/config`. DLMM preset IDs are `top-volume`, `trending`, `early-coins`, `low-cap`, `farming`, `semua` and `custom`. The Low Cap preset uses the Emerging Small Cap lane and an inclusive USD 3M market-cap ceiling.

### Config example

```json
{
  "lane": "all",
  "quote": "SOL",
  "product": "all",
  "sort": "volumeUsd_24h",
  "direction": "desc",
  "dedup": "pool",
  "feePeriod": "24h",
  "whale": "both",
  "minWhales": 1,
  "ranges": {
    "marketCapUsd": { "max": 3000000 },
    "poolAgeSec": { "min": 900, "max": 86400 },
    "poolFeesSol": { "min": 30 },
    "poolVolumeUsd_1h": { "min": 1000 },
    "tokenSwapCount_1h": { "min": 10 }
  },
  "flags": { "mintAuthorityDisabled": true }
}
```

- Range bounds are inclusive. Omit the bound or metric to disable it. An active filter excludes unknown, stale and unsupported measurements. Use seconds for ages and percentage points for fee rates. A flexible age widget can convert minutes, hours and days to seconds.
- Defaults are all supported quotes (SOL, USDC, USDT), both products, `dedup: "pool"`, `feePeriod: "24h"`, `whale: "all"` and `minWhales: 0`. `whale: "both"` matches the union of Favourite and Observed by exact wallet. Null means N/A. Sorts place unknowns last, with exact pool address as a tie-breaker. Mint dedup selects the highest-ranked qualifying pool after filters.
- DLMM lanes are `all`, `high-volume`, `early` and `low-cap`; use `launchpad` for exact matches when available. The worker reads bounded Meteora pages per product each cycle, up to 400 Top Volume, 300 New and 300 Emerging Small Cap. Filters run across that catalog before dedup and the response limit. The health response reports lane caps and failures. Catalog membership has zero candle requirements.
- LO accepts `timeframe` (`5m`, `15m`, `1h`, `4h`), `nearPct` (0–25), `trend` (`bullish`, `bearish`, `all`) and `events` (an array of the capability event types). Defaults are 1h, the service's existing proximity (5% by default), bullish and all event types. Screening requires fresh ST and verified pool capability. Default bullish screening requires valid support. The current production ATR settings are visible in health, and 10/3 is the default. Configured proximity determines new near and exit alerts for the saved LO profile. The new feed applies the current preference when read.
- Default whale scope is all pools. Observed uses Radar's existing `whale_deposits` view and Favourite uses Radar's existing favourite bit. Badge counts use verified wallets by class. The aggregate counts each wallet once.

### Pool identity and Whale Radar

List and detail identify the pool with `pool.address`, `baseMint`, `quoteMint` and `product`. DLMM reports `binStepBps`; DLMM Pro reports `tickSpacing`. `baseFeePct`, `dynamicFeePct` and `totalFeePct` on the pool mirror the screening metrics when available. `feeRates` gives the exact-address cache source, observation time and dynamic fee basis. Pro exposes the indexed variable fee at the last swap and the sum with the indexed base fee. Classic exposes the provider-reported dynamic fee field with an unspecified total when the provider data cannot establish the total. Unknown rates are null. These percentages describe pool swap fees; the separate `fees.pool` fields describe LP and maker earnings.

Whale detail uses the same exact wallet–pool refresh that the Whale Radar monitor already runs. The cache confirms an open position with positive current token balances, including out-of-range positions. Per-position evidence expires after 15 minutes. A historical deposit, an open account with zero balances, or a pending index refresh before a known recent liquidity change does not qualify. The current Watcher PnL source covers DLMM Classic. Pro liquidity events alone do not provide a verified open-position snapshot for this endpoint.

`whales.wallets[]` groups by unique wallet and includes `favourite`, `observed`, `observedAt` and that wallet's `positions[]`. The legacy flat `whales.positions[]` uses the same verified subset. Each position includes `wallet`, `position` (address), `openedAt`, `observedAt`, `inRange`, `currentValueSol` and `currentValueUsd`. `strategy` supplies `label` (`SPOT`, `CURVE`, `BIDASK`), `source` and `status` when indexed. An opening instruction gives `verified`; a bin-distribution classification gives `estimated`. `range` supplies `lowerPrice`, `upperPrice`, `activePrice`, the signed distances from the active price in percentage points, and the exact price-unit mints. Timestamps use Unix seconds. Missing valuations and other unavailable values are null.

`pendingWallets` counts wallet checks awaiting current evidence. `ok` can include verified badges alongside pending wallets. `stale` means pending checks with zero verified wallets, so the counts are null and both position arrays are empty. `empty` means a fresh check confirmed no funded open positions for the monitored wallets. `unknown` means the source has no pool-level evidence. A rollout must load the updated Whale Radar worker so it can populate the new cache fields on its normal refresh cycle.

### Window activity and trending

For each suffix `5m`, `1h`, `6h` and `24h`, filter or sort by `poolVolumeUsd_<window>`, `poolSwapCount_<window>`, `tokenVolumeUsd_<window>`, `tokenSwapCount_<window>` or `tokenPriceChangePct_<window>`. Existing `volumeUsd_<window>` and `swapCount_<window>` keys remain pool aliases. Pool activity uses Meteora and eligible DexPaprika fallback as described in the coverage table.

Token volume is Jupiter's `buyVolume + sellVolume`. Token swaps are `numBuys + numSells`. Both components must exist to return a sum. Price change is Jupiter's signed `priceChange` in percentage points. List and detail include `tokenActivity[window]` with these three unsuffixed fields, `source`, `observedAt` and `status`. The cache must match the exact base mint. Both the cached fetch and Jupiter's update timestamp must be within 300 seconds for 5m, or 900 seconds for the other windows. Token metrics stay distinct from pool metrics even when multiple pools share the same base mint.

Use `GET /lp-center/dlmm/results?preset=trending&activityWindow=5m` or save `lane: "trending"` and `activityWindow` in DLMM config. The default `sort: "windowVolume"` ranks by the selected period's pool volume. The worker reads the Meteora Discovery volume rank independently for each supported window and product, up to two 60-row pages per product per window. Ranked pages are cached and refreshed about every two minutes using the shared Discovery throttling and backoff. The `trending.products` response reports per-product `status`, `upstreamStatus`, `observedAt`, `count` and `capped`. The last cached ranking can be served with stale coverage after a provider error, and freshness is 300 seconds for 5m and 900 seconds for the other ranking windows. Discovery supports ranking at 5m, 1h and 24h in LP Center. Requesting a 6h rank returns empty results with explicit unsupported coverage. Pagination, watchlist and sorting use exact pool addresses. `/capabilities` lists both `activityWindows` and `trendingWindows`.

Set `feePeriod` explicitly with `ranges.poolFeesSol.min: 30` to filter LP plus maker earnings in SOL equivalent for that window. This is inclusive and requires a valid timestamped conversion. The selected period is echoed on `fees.pool.sol.period`. A token Total Fees filter uses `tokenTotalFeesSol`, whose status remains `unsupported`.

### DLMM chart Supertrend

For a DLMM chart, `data[].supertrend` uses the same indicator and point format as the stored scanner chart. The chart route fetches bounded Meteora candle segments plus warmup history, normalizes the native pair orientation, and accepts only closed candles. Gaps restart the contiguous warmup. The top-level `supertrend` gives `source: "on_demand_closed_candles"`, `status`, `atrLength`, `multiplier` and `warmupCandles`. Before sufficient history, `warmedUp` is false and line values are null. Chart reads leave scanner state, events and discovery eligibility independent. Allow up to 6.5 seconds for an uncached chart and retry a response with `status: "retry"`.

### Sanitized result shape

This is an illustrative response excerpt. Real address strings are exact Solana addresses.

```json
{
  "apiVersion": "v1",
  "mode": "dlmm",
  "scope": "bounded_meteora_catalog",
  "limit": 25,
  "offset": 0,
  "nextOffset": null,
  "total": 1,
  "data": [{
    "pool": { "address": "<pool>", "baseMint": "<mint>", "quoteMint": "<quote>", "product": "dlmm-pro" },
    "scanner": null,
    "metrics": { "marketCapUsd": null, "fdvUsd": null, "tokenTotalFeesSol": null },
    "fees": {
      "token": { "value": null, "unit": "SOL", "scope": "token_gmgn_total_fees", "period": null, "source": null, "status": "unsupported", "observedAt": null },
      "pool": {
        "usd": { "value": null, "unit": "USD", "scope": "pool_lp_and_limit_order_makers", "period": "24h", "source": null, "status": "unavailable", "observedAt": null },
        "sol": { "value": null, "unit": "SOL", "equivalent": true, "conversion": null, "status": "unavailable" }
      }
    },
    "whales": { "source": "whale_radar", "status": "unknown", "favourite": null, "observed": null, "total": null }
  }]
}
```

## Coverage and units

| Metric | Availability and source |
|---|---|
| Market cap, FDV, TVL, active liquidity, holder count, pool age | Indexed Meteora and Jupiter fields when present. FDV can fall back to a fresh, exact-mint DexPaprika record. Market cap and FDV use separate fields. |
| Token age, launchpad, avatar, social links | Token age uses the discovery provider's indexed creation timestamp. Launchpad is Meteora metadata. Avatar and social presence use indexed HTTPS links from Jupiter when supplied. |
| Volume, swaps, unique traders | Pool activity uses the 5m, 1h and 24h Meteora windows when indexed. 6h pool volume can come from 72 contiguous closed Meteora 5m candles for a tracked pool. Fresh eligible DexPaprika samples provide remaining volume, buys, sells and transaction counts where present. 6h unique-trader count is unavailable. |
| Organic score and organic volume | Jupiter mint metrics, with Meteora organic score as an available fallback. Organic volume is token-wide, with provider-native 5m, 1h, 6h or 24h scope. |
| Pool fee, fee/TVL, base/dynamic, bin step or tick spacing | Pool measures from Meteora. Fee USD is the LP and maker earnings field, with protocol fees separate upstream. Windows are exposed when present. The SOL equivalent divides USD by a current Jupiter SOL/USD observation with timestamp and freshness constraints. Lifetime stays N/A pending complete history. Classic `dynamicFeePct` is the reported field. Classic total fee rate stays N/A because some live values are below the base fee despite the current API description. Pro total rate is base plus variable fee. |
| Mint and freeze authority, dev balance | Exact-mint Jupiter audit or Meteora discovery metadata. Pool blacklist is surfaced separately from token authority. Top holder percentage in the existing audit is provider-defined and has no verified exact top-10 scope. |
| ATH market cap, exact top-10, migration status, wash trading, token blacklist authority, social/avatar originality, burn or dev sale/holding, insider/sniper/bundler | N/A pending a verified source with the requested definition. |
| GMGN token Total Fees (SOL) | N/A. GMGN market skill describes `min-gas-fee` as a gas-fee filter and `gas_fee` as an average per transaction. The agent API needs authorized credentials. An authorized read-only cumulative field, fee components, time window and multi-mint UI parity remain unverified. An enabled `tokenTotalFeesSol` filter therefore returns zero matches today. The inclusive 30 SOL mode-local threshold can be set or removed through config. |
| DexPaprika DLMM Pro | The public Solana DEX list exposed the Meteora DLMM Classic slug. In the 2027-01-02 WITA audit, three RPC-owner-verified Classic pool addresses returned 200 and the expected factory. Three exact Pro pools owned by the Pro program returned 404. Coverage can change; receive per-pool and health status. |
| DexPaprika OHLCV/ST validation | DexPaprika's pool OHLCV returns USD price candles. Meteora ST uses native quote per base. DexPaprika free access also lacks 5m and 4h intervals and caps registered keys at seven days. LP Center declines a price/ST comparison for incompatible unit, preserves Meteora's timestamp handling and warmup, and surfaces the reason. |

DexPaprika is off by default. To enable public optional enrichment, set `SCANNER_DEXPAPRIKA=1` on the scanner worker. It uses free endpoints, a server-side optional `DEXPAPRIKA_API_KEY`, bounded search pagination and exact address, program-owner and pair checks. Meteora verifies every supplemental catalog entry. The worker keeps a separate request gate, TTL, Retry-After handling and rolling request budget for this integration. Registered free allows 100,000 credits per rolling 30 days and 30 requests/minute, and keyless allows 10,000 credits and 15 requests/minute. The worker caps itself at six calls per five minutes with a key or one without, within those monthly ceilings. Requests made by other processes or services on the same quota also count upstream.

Sources: [Meteora DLMM pool](https://docs.meteora.ag/api-reference/dlmm/pools/pool), [Meteora DLMM Pro pool](https://docs.meteora.ag/api-reference/dlmm-pro/pools/pool), [Meteora Discovery](https://docs.meteora.ag/api-reference/pool-discovery/overview), [Meteora DLMM account layout](https://docs.meteora.ag/developer-guides/dlmm/program/accounts), [DexPaprika rates and credits](https://docs.dexpaprika.com/knowledge-base/rate-limits), [DexPaprika OHLCV](https://docs.dexpaprika.com/api-reference/pools/get-ohlcv-data-for-a-pool-pair), [GMGN market skill](https://github.com/GMGNAI/gmgn-skills/blob/main/skills/gmgn-market/SKILL.md), [GMGN agent API](https://docs.gmgn.ai/index/gmgn-agent-api).
