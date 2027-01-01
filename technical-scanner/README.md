# FinTrack Technical Entry Scanner

The scanner discovers Meteora DLMM and DLMM Pro pools and publishes technical screening for manual entry. It runs alongside ScreeningLP in two PM2 processes. The worker owns its separate SQLite WAL database. A dedicated read thread handles SQLite queries for the loopback API. Whale Radar, Early Watch, Smart Wallets, Favorites, the existing status API and Telegram keep their existing processes and configuration.

## Data and qualification

- Discovery refreshes the top 25 pools per product by 24-hour volume every three minutes, with a $50,000 minimum by default. Explicitly watched addresses bypass that minimum. One scan slot is reserved for watched or near-support work.
- Charts and signals use quote units per base unit, keyed by pool address and both mints. Known stablecoins take precedence over SOL as quote. Otherwise, the native quote is token Y. For reversed pools the scanner reciprocates OHLC before calculating Supertrend and swaps high/low.
- The price is the most recent observed Meteora 5-minute candle close with positive volume, including the open candle. `priceAt` is the trade bucket start, a conservative bound. `priceObservedAt` is when the scanner fetched it. WebSocket account updates, when configured, schedule an earlier check. Signal latency still includes Meteora indexing and any provider backoff. Default polling is approximately 20 seconds for watched and near pools and 120 seconds otherwise, subject to queue load.
- Supertrend uses Wilder ATR(10) × 3 and 1h by default. It supports native 5m/1h/4h candles and 15m from three complete 5m bars. Live qualification requires at least `max(100, 5 × ATR length)` consecutive confirmed bars. Missing bars restart warmup. A market above bullish support has negative distance. For example `(0.000029867 / 0.0000319746 - 1) × 100` is −6.59%. Broken support, bearish direction, insufficient warmup and stale data do not qualify.
- Native pool metadata supplies TVL, fees/TVL, market cap and pool parameters. Address-batched Meteora Discovery supplies aggregate pool activity and lock data for supported windows. Six-hour pool volume sums 72 contiguous closed 5m bars when fresh, with `windowEndAt` and `source` on that window. Jupiter Tokens V2 supplies token-wide activity, market data and audit flags. Pool buy/sell splits, pool organic metrics, per-holder wallets and unavailable audit evidence return JSON `null`. Use the token scope for available Jupiter values. Jupiter holder concentration reflects the provider's top-holder grouping. Independent developer sell history, sell simulations and a complete rug risk score are unavailable. Screening results alone do not establish pool safety.
- Backtests are per pool and timeframe over up to 1,200 stored closed bars. A new near signal uses the next traded open if still within the band. A confirmed break, bearish flip, or maximum holding time exits at the next traded open. Gap-interrupted and still-open trades are reported separately. Costs apply on each side. The default swap fee is at least 100 bps or the pool's published base fee, plus 25 bps slippage. Tune both for your intended execution and size. The model has no historical fee scheduler, fill/queue model, network fee estimate or intrabar execution. Hit rate is the fraction of completed trades with positive net PnL. MAE measures the worst observed low during each completed trade, expressed as a positive percentage. These metrics describe the defined simulation.

Sources [DLMM pool and OHLCV API](https://docs.meteora.ag/api-reference/dlmm/pools/ohlcv), [DLMM Pro API](https://docs.meteora.ag/api-reference/dlmm-pro/overview), [Meteora Pool Discovery](https://docs.meteora.ag/api-reference/pool-discovery/overview), [Jupiter Tokens V2](https://developers.jup.ag/docs/tokens), and [TradingView Supertrend reference](https://www.tradingview.com/pine-script-reference/v6/#fun_ta.supertrend).

## Internal API v1

Base path `http://127.0.0.1:9012/internal/technical-scanner/v1`. Every endpoint accepts GET and requires `Authorization: Bearer <SCANNER_API_TOKEN>`. Keep the token on the FinTrack backend. Use loopback, an SSH tunnel, or a protected private proxy if FinTrack runs on another host. Successful responses include `apiVersion: "v1"` and `asOf`. Timestamps are Unix seconds UTC except Jupiter's provider-native ISO `tokenUpdatedAt` and `jupiterUpdatedAt`. Errors have `apiVersion` and `error`, with HTTP 400, 401, 404, 405, 414 or 503 as appropriate.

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

## VPS preflight, backup and install

Use the existing authorized VPS terminal as `ubuntu`. Verify the hostname and the two live PM2 working directories before running the backup. The commands below assume a Linux VPS, a PM2 checkout on `main`, and Node 22.13+ with SQLite and WebSocket support. Run the blocks in order in the same Bash session.

```bash
set -euo pipefail
umask 077
hostname
test "$(id -un)" = ubuntu
pm2 status
free -m
df -h "$HOME"
ss -ltn | grep -E ':(9011|9012|9443) ' || true
radar_worker="$(pm2 pid whale-radar)"
radar_web="$(pm2 pid whale-radar-web)"
test "$radar_worker" -gt 1
test "$radar_web" -gt 1
radar_cwd="$(readlink -f "/proc/$radar_worker/cwd")"
test "$radar_cwd" = "$(readlink -f "/proc/$radar_web/cwd")"
cd "$radar_cwd/.."
test "$(git branch --show-current)" = main
test -z "$(git status --porcelain --untracked-files=no)"
git log -1 --oneline

backup_dir="$PWD/data/backup-technical-scanner-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -m 700 "$backup_dir"
node - "$radar_worker" "$radar_web" "$backup_dir" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const Database = require('./whale-radar/node_modules/better-sqlite3');
const dotenv = require('./whale-radar/node_modules/dotenv');
const [worker, web, dir] = process.argv.slice(2);
function radarDb(pid) {
  const cwd = fs.readlinkSync('/proc/' + pid + '/cwd');
  const env = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0');
  const explicit = env.find(line => line.startsWith('RADAR_DB='))?.slice('RADAR_DB='.length);
  const fileConfig = file => fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file)).RADAR_DB : undefined;
  const configured = explicit ?? fileConfig('whale-radar/.env') ?? fileConfig('.env');
  return fs.realpathSync(path.resolve(cwd, configured || 'data/public-preview.sqlite'));
}
async function main() {
  const active = radarDb(worker);
  if (active !== radarDb(web)) throw new Error('Radar worker and web point to different databases');
  const live = new Database(active, { readonly: true, fileMustExist: true });
  const savedPath = path.join(dir, 'radar.sqlite');
  try { await live.backup(savedPath); } finally { live.close(); }
  const saved = new Database(savedPath, { readonly: true, fileMustExist: true });
  try {
    if (saved.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('Radar backup failed SQLite quick_check');
  } finally { saved.close(); }
  for (const name of ['smart-whale-config.json', 'user-config.json', 'radar-alert-filters.json', 'kol-wallets.json']) {
    const source = path.join('data', name);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, name));
  }
  console.log('Verified Radar backup at ' + savedPath);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
NODE
test -s "$backup_dir/radar.sqlite"
```

Proceed only after the verified backup succeeds. For an existing scanner deployment, also take an online SQLite backup of its configured `SCANNER_DB` before updating.

```bash
git pull --ff-only origin main
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<22||(major===22&&minor<13))process.exit(1);require("node:sqlite")'
node --test technical-scanner/scanner.test.mjs
npm test
npm --prefix whale-radar test
npm --prefix whale-radar run build:web

if [ ! -e technical-scanner/.env ]; then
  scanner_token="$(openssl rand -hex 32)"
  test "${#scanner_token}" = 64
  (set -C; printf 'SCANNER_API_TOKEN=%s\n' "$scanner_token" > technical-scanner/.env)
  unset scanner_token
fi
chmod 600 technical-scanner/.env
pm2 startOrRestart technical-scanner/ecosystem.config.cjs --only technical-scanner-worker --update-env
pm2 startOrRestart technical-scanner/ecosystem.config.cjs --only technical-scanner-api --update-env
node --env-file=technical-scanner/.env --input-type=module <<'NODE'
import { setTimeout } from 'node:timers/promises';
const base = 'http://127.0.0.1:' + (process.env.SCANNER_PORT ?? 9012) + '/internal/technical-scanner/v1';
const headers = { authorization: 'Bearer ' + process.env.SCANNER_API_TOKEN };
const denied = await fetch(base + '/results');
if (denied.status !== 401) throw new Error('Anonymous scanner request was not denied');
for (let n = 0; n < 60; n++) {
  const options = { headers, signal: AbortSignal.timeout(4000) };
  const [health, results] = await Promise.all([fetch(base + '/health', options), fetch(base + '/results?mode=dlmm&limit=2', options)])
    .then(responses => Promise.all(responses.map(response => response.json())))
    .catch(() => []);
  if (health?.healthy && health.worker.freshPricePools > 0 && results?.total > 0) {
    console.log(JSON.stringify({ health, sampledAddresses: results.data.map(row => row.pool.address) }, null, 2));
    break;
  }
  if (n === 59) throw new Error('Scanner did not return live pools with fresh prices');
  await setTimeout(2000);
}
NODE
test "$(pm2 pid whale-radar)" = "$radar_worker"
test "$(pm2 pid whale-radar-web)" = "$radar_web"
pm2 save
```

Set optional watch addresses, ATR parameters, event proximity, provider keys, DB path and port in [the environment template](.env.example). `SCANNER_RPC_WS_URL` accepts the authorized Solana RPC WebSocket URL for wake-up notifications. Keyless Jupiter requests are paced below 0.5/s. The startup dataset usually needs several scans before all timeframes warm up.

Rollback stops and removes only the two scanner PM2 entries. The scanner database and its event IDs can be kept for redeployment.

```bash
pm2 delete technical-scanner-api technical-scanner-worker
pm2 save
```
