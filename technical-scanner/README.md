# FinTrack Technical Entry Scanner

The scanner discovers Meteora DLMM and DLMM Pro pools and publishes technical screening for manual entry. It runs alongside ScreeningLP in two PM2 processes. The worker owns its separate SQLite WAL database. A dedicated read thread handles SQLite queries for the loopback API. Whale Radar, Early Watch, Smart Wallets, Favorites, the existing status API and Telegram keep their existing processes and configuration.

The authenticated LP Center routes provide independent DLMM discovery and Limit Order screening. See the [API contract and data coverage](LP-CENTER.md) and [staged VPS rollout](DEPLOY.md).

## Data and qualification

- Discovery refreshes independently paginated high-volume, early and low-cap lists for each product. Authenticated watchlists and wallets with open positions or orders bypass the public listing floor. The catalog is bounded, and one scan slot is reserved for priority pools.
- Charts and signals use quote units per base unit, keyed by pool address and both mints. Known stablecoins take precedence over SOL as quote. Otherwise, the native quote is token Y. For reversed pools the scanner reciprocates OHLC before calculating Supertrend and swaps high/low.
- The price is the most recent observed Meteora 5-minute candle close with positive volume, including the open candle. `priceAt` is the trade bucket start, a conservative bound. `priceObservedAt` is when the scanner fetched it. WebSocket account updates, when configured, schedule an earlier check. Signal latency still includes Meteora indexing and any provider backoff. Default polling is approximately 20 seconds for watched and near pools and 120 seconds otherwise, subject to queue load.
- Supertrend uses Wilder ATR(10) × 3 and 1h by default. It supports native 5m/1h/4h candles and 15m from three complete 5m bars. Live qualification requires at least `max(100, 5 × ATR length)` consecutive confirmed bars. Missing bars restart warmup. A recent late or corrected bar replays the affected tail from the stored indicator state. The worker bootstraps 300 bars per timeframe in aligned chunks and retains up to 1,200 bars. Pagination and zoom use the stored indicator values. A market above bullish support has negative distance. For example `(0.000029867 / 0.0000319746 - 1) × 100` is −6.59%. Broken support, bearish direction, insufficient warmup and stale data do not qualify.
- Native pool metadata supplies TVL, fees/TVL, market cap and pool parameters. Address-batched Meteora Discovery supplies aggregate pool activity and lock data for supported windows. Six-hour pool volume sums 72 contiguous closed 5m bars when fresh, with `windowEndAt` and `source` on that window. Jupiter Tokens V2 supplies token-wide activity, market data and audit flags. Pool buy/sell splits, pool organic metrics, per-holder wallets and unavailable audit evidence return JSON `null`. Use the token scope for available Jupiter values. Jupiter holder concentration reflects the provider's top-holder grouping. Independent developer sell history, sell simulations and a complete rug risk score are unavailable. Screening results alone do not establish pool safety.
- Backtests are per pool and timeframe over up to 1,200 stored closed bars. A new near signal uses the next traded open if still within the band. A confirmed break, bearish flip, or maximum holding time exits at the next traded open. Gap-interrupted and still-open trades are reported separately. Costs apply on each side. The default swap fee is at least 100 bps or the pool's published base fee, plus 25 bps slippage. Tune both for your intended execution and size. The model has no historical fee scheduler, fill/queue model, network fee estimate or intrabar execution. Hit rate is the fraction of completed trades with positive net PnL. MAE measures the worst observed low during each completed trade, expressed as a positive percentage. These metrics describe the defined simulation.

Sources [DLMM pool and OHLCV API](https://docs.meteora.ag/api-reference/dlmm/pools/ohlcv), [DLMM Pro API](https://docs.meteora.ag/api-reference/dlmm-pro/overview), [Meteora Pool Discovery](https://docs.meteora.ag/api-reference/pool-discovery/overview), [Jupiter Tokens V2](https://developers.jup.ag/docs/tokens), and [TradingView Supertrend reference](https://www.tradingview.com/pine-script-reference/v6/#fun_ta.supertrend).

See the [FinTrack contract and chart audit](AUDIT.md) for timestamp semantics, additive fields, authenticated profiles and current validation results.

## Internal API v1

Base path `http://127.0.0.1:9012/internal/technical-scanner/v1`. Read endpoints accept GET and require `Authorization: Bearer <SCANNER_API_TOKEN>`. Keep the token on the FinTrack backend. Use loopback, an SSH tunnel, or a protected private proxy if FinTrack runs on another host. Successful responses include `apiVersion: "v1"` and `asOf`. Timestamps are Unix seconds UTC except Jupiter's provider-native ISO `tokenUpdatedAt` and `jupiterUpdatedAt`. Errors have `apiVersion` and `error`, with HTTP 400, 401, 404, 405, 414 or 503 as appropriate.

| Endpoint | Query and response |
| --- | --- |
| `/results` | `mode=dlmm\|limit-order`, `filter=near\|support\|new\|all`, `timeframe=5m\|15m\|1h\|4h`, `product=all\|dlmm\|dlmm-pro`, `mint`, `quote`, `nearPct=5`, `newSec=3600`, `limit=25`, `offset=0`. Returns `data:[{pool,scanner}]`, `total`, `offset`, `limit`, `mode`, `filter`, `timeframe`, `nearPct`, `eventNearPct`. DLMM defaults to All. Limit Order defaults to Near. |
| `/pools/{address}` | Optional `timeframe`. Returns `pool`, `scanner`, `trends` keyed by timeframe, `poolChange24hPct` and `poolChangeBaselineAt`. The baseline is the last hourly close at or before 24 hours ago. |
| `/pools/{address}/candles` | `timeframe`, `before` (exclusive open time), `limit` (1–500). Ascending closed `data:[{time,open,high,low,close,volumeUsd}]`, `nextBefore`, pair and timeframe. |
| `/pools/{address}/supertrend` | Same pagination as candles. Each point has `time,confirmedAt,atr,direction,support,resistance,lastFlipAt,warmedUp,segment`. Use chart instructions `step-after`, green support and red resistance. Break the line whenever segment or direction changes, or the value is null. Use `time` to align candle charts and `confirmedAt` for signal timing. |
| `/pools/{address}/activity` | `pool` and `token` maps keyed by 5m/1h/6h/24h. Window fields include `volumeUsd,buyVolumeUsd,sellVolumeUsd,buyCount,sellCount,swapCount,uniqueTraders,organicBuyVolumeUsd,organicSellVolumeUsd,organicVolumeUsd`. Pool windows include `observedAt`. Also returns `tokenMint,tokenUpdatedAt,tokenOrganicScore`. |
| `/pools/{address}/holders` | `address,mint,holderCount,security,enrichment`. Security includes authority, concentration, developer balance, lock and verification fields when available. |
| `/pools/{address}/backtest` | `timeframe,nearPct,feeBps,slippageBps,maxBars`. Returns `rules,candleCount,from,to,sampleSize,wins,hitRatePct,meanPnlPct,meanMaePct,incompleteTrades`. |
| `/events` | `after=0` exclusive integer cursor, `limit=50` up to 200, optional `pool,type,timeframe`. Returns `data,nextAfter,hasMore`. Each event includes `id,poolAddress,type,detectedAt`, pool identity and the observed signal. Persist the last successfully consumed `nextAfter` in FinTrack. |
| `/health` | Returns `healthy,worker,settings`. Worker fields include heartbeat, last scan/discovery/detection, last pool scan duration, fresh price pool count, backlog, in-flight scans, stream state and provider errors. `healthy` is worker liveness. Use freshness and failures to assess data availability. |

Results accept `sort=distance|volume|tvl|feeTvl|marketCap|age|organic|newest` and numeric filters `minMarketCapUsd,maxMarketCapUsd,minLiquidityUsd,minTokenLiquidityUsd,minTvlUsd,minVolumeUsd,minFeeTvlPct,minBinStepBps,maxBinStepBps,minTickSpacing,maxTickSpacing,minAgeSec,maxAgeSec,minOrganicScore`. Unknown values fail an explicitly applied numeric filter. `minLiquidityUsd` uses active pool TVL. `security=authority-and-lock` additionally requires both authorities disabled, reported top-holder concentration at most 40%, 100% permanent lock, no blacklist and no known suspicious or swap-disabled flag. DLMM Pro exposes tick spacing separately from DLMM bin step.

`scanner` includes `timeframe,direction,support,resistance,distancePct,confirmedAt,lastFlipAt,price,priceAt,priceObservedAt,priceSource,candleFresh,priceFresh,fresh,validSupport,qualifiedAt`. Near uses the requested proximity; New additionally requires a recent worker event using the configured proximity. The event feed has `near_support,support_touch,support_break,support_reclaim,trend_flip,proximity_exit`. Touch uses the closer of 0.15% or the configured proximity with a one-minute cooldown. Break requires price below support, reclaim requires 0.10% above the same support, and price-based exit has a 0.25 percentage-point buffer. Prices below support disqualify immediately. Event IDs and transition state commit together so a restart resumes the same sequence. The feed captures observed transitions and cannot reconstruct intrabar movements during polling gaps or outages.

### Observed API responses

These excerpts were captured from the authenticated local API on January 1, 2027, with live Meteora and Jupiter data.

```json
{
  "apiVersion": "v1",
  "asOf": 1798796659,
  "pool": {
    "address": "HTvjzsfX3yU6BUodCjZ5vZkUrAxMDTrBs3CJaq43ashR",
    "product": "dlmm",
    "baseMint": "So11111111111111111111111111111111111111112",
    "quoteMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "binStepBps": 1,
    "tickSpacing": null,
    "tvlUsd": 242673.0847914274,
    "volume24hUsd": 12368367.975187637
  },
  "scanner": {
    "timeframe": "1h",
    "direction": "bearish",
    "support": null,
    "resistance": 61.355911474135404,
    "distancePct": null,
    "confirmedAt": 1798794000,
    "lastFlipAt": 1798732800,
    "price": 60.382276691816166,
    "priceAt": 1798796400,
    "priceObservedAt": 1798796653,
    "priceSource": "meteora_5m_last_traded_close",
    "candleFresh": true,
    "priceFresh": true,
    "fresh": true,
    "validSupport": false,
    "qualifiedAt": null
  }
}
```

The same token pair on Pro was pool `AdmoAEv4VKu2nUwYt8Ps59SoPnF53yFxQgZD6sFwMZF5`, with `binStepBps: null`, `tickSpacing: 4`, `price: 60.386199481858895`, and `resistance: 61.2771962283739`. The DLMM activity response reported 2,018 pool swaps and 733 unique pool traders for 1h. The separate SOL token-wide window reported 403,688 buys and 525,026 sells.

## Deployment

Follow the [scanner-only rollout](DEPLOY.md) in order.
