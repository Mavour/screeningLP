import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { candleWindows, extendSeries, normalizeCandles } from './indicator.mjs';
import { discovery, normalizePool, products, provider } from './providers.mjs';

const get = provider();
const hour = 3600;
const now = Math.floor(Date.now() / 1000);
const screenshotAt = Date.parse('2027-01-01T13:21:00Z') / 1000;
const hype = 'ANCx141SujgVdbKz9NTEH8F38qWsnyyXsVju64aU3qLB';
const gold = '6QMHKtrN8f6aqDphoFFcbYWAm7m2KwXyfFFRDUiA9bum';

// Reference recurrence transcribed from TradingView's published Supertrend
// and Pine ta.rma definitions. Run it against the same canonical price series.
function reference(bars) {
  let start = 0;
  let atr, upper, lower, bearish;
  return bars.map((bar, i) => {
    const prev = bars[i - 1];
    const adjacent = prev?.time + hour === bar.time;
    if (!adjacent) start = i;
    const count = i - start + 1;
    if (count < 10) return null;
    if (count === 10) {
      const seed = bars.slice(start, i + 1).map((row, n) => tr(row, n ? bars[start + n - 1].close : row.close));
      atr = seed.reduce((sum, value) => sum + value, 0) / 10;
    } else atr = 0.1 * tr(bar, prev.close) + 0.9 * atr;
    const midpoint = (bar.high + bar.low) / 2;
    const ceiling = midpoint + 3 * atr;
    const floor = midpoint - 3 * atr;
    const wasUpperBand = bearish || upper === lower;
    upper = count === 10 || ceiling < upper || prev.close > upper ? ceiling : upper;
    lower = count === 10 || floor > lower || prev.close < lower ? floor : lower;
    bearish = count === 10 || (wasUpperBand ? bar.close <= upper : bar.close < lower);
    return { atr, value: bearish ? upper : lower, direction: bearish ? 'bearish' : 'bullish' };
  });
}

function tr(bar, previousClose) {
  return Math.max(bar.high, previousClose) - Math.min(bar.low, previousClose);
}

const picks = new Map([[hype, ['dlmm', 'HYPE/USDC']], [gold, ['dlmm', 'XAUt0/USDT']]]);
for (const [product, base] of Object.entries(products)) {
  const top = await get(base, '/pools', { page: 1, page_size: 5 });
  for (const row of top.data.slice(0, 3)) picks.set(row.address, [product, 'high-volume']);
  const inverseQuote = await get(base, '/pools', { page: 1, page_size: 30,
    filter_by: 'token_x=So11111111111111111111111111111111111111112' });
  const inverse = inverseQuote.data.find(row => normalizePool(row, product, now)?.inverted);
  if (inverse) picks.set(inverse.address, [product, 'inverse']);
  const fresh = await get(base, '/pools', { page: 1, page_size: 1, sort_by: 'pool_created_at:desc' });
  for (const row of fresh.data) picks.set(row.address, [product, 'new']);
  const low = await get(discovery, '/pools', { page_size: 5, category: 'all',
    filter_by: `pool_type=${product.replace('-', '_')} && base_token_market_cap<=1000000` });
  const extra = low.data.find(row => !picks.has(row.pool_address));
  if (extra) picks.set(extra.pool_address, [product, 'low-cap']);
}
assert.ok(picks.size >= 10);

async function audit(address, [product, group]) {
  const pool = normalizePool(await get(products[product], '/pools/' + address), product, now);
  assert.ok(pool);
  const end = address === hype ? screenshotAt : now;
  const boundary = Math.floor(end / hour) * hour;
  const start = Math.max(Math.floor((pool.createdAt ?? 0) / hour) * hour,
    boundary - (address === hype ? 600 : 300) * hour);
  const raw = [];
  for (const window of candleWindows(start, end, hour)) {
    const page = await get(products[product], '/pools/' + address + '/ohlcv',
      { timeframe: '1h', start_time: window.start, end_time: window.end });
    assert.equal(page.timeframe, '1h');
    for (const row of page.data) {
      assert.equal(Date.parse(row.timestamp_str) / 1000, row.timestamp);
      assert.ok(row.timestamp >= window.start && row.timestamp <= window.end);
      if (row.timestamp >= window.keepFrom && row.timestamp < boundary) raw.push(row);
    }
  }
  const bars = normalizeCandles(raw, hour, pool.inverted);
  assert.equal(bars.length, raw.length);
  const rawByTime = new Map(raw.map(row => [row.timestamp, row]));
  let ohlcvAbsError = 0;
  for (const bar of bars) {
    const row = rawByTime.get(bar.time);
    for (const field of ['open', 'high', 'low', 'close', 'volume']) {
      const opposite = { high: 'low', low: 'high' }[field] ?? field;
      const expected = pool.inverted && field !== 'volume' ? 1 / row[opposite] : row[field];
      ohlcvAbsError = Math.max(ohlcvAbsError, Math.abs(expected - bar[field]));
    }
  }
  assert.equal(ohlcvAbsError, 0);
  const points = extendSeries([], bars, hour, 10, 3, boundary);
  const expected = reference(bars);
  let stAbsError = 0, atrAbsError = 0;
  for (const [i, point] of points.entries()) {
    assert.equal(point.direction, expected[i]?.direction ?? null);
    if (!expected[i]) continue;
    stAbsError = Math.max(stAbsError, Math.abs(point.value - expected[i].value));
    atrAbsError = Math.max(atrAbsError, Math.abs(point.atr - expected[i].atr));
    const scale = Math.max(Math.abs(point.value), point.atr, point.close);
    assert.ok(Math.abs(point.value - expected[i].value) <= 1e-12 * scale);
    assert.ok(Math.abs(point.atr - expected[i].atr) <= 1e-12 * scale);
  }
  const latest = points.at(-1);
  const gecko = process.env.SCANNER_SKIP_GECKO === '1' ? { status: 'skipped' } : await geckoCompare(pool, boundary, bars);
  return { address, product, mints: [pool.baseMint, pool.quoteMint], name: pool.name, group, inverted: pool.inverted,
    poolAgeSec: pool.createdAt ? now - pool.createdAt : null, marketCapUsd: pool.marketCapUsd,
    candles: bars.length, gaps: points.slice(1).filter(point => point.count === 1).length,
    zeroVolume: bars.filter(bar => bar.volume === 0).length, flips: points.filter((point, i) => i &&
      point.lastFlipAt && point.lastFlipAt !== points[i - 1].lastFlipAt).length,
    ohlcvAbsError, stAbsError, atrAbsError, close: latest?.close ?? null,
    closeAt: latest ? latest.time + hour : null, lastContiguousCount: latest?.count ?? 0,
    level: latest?.count >= 100 ? latest.value : null, direction: latest?.count >= 100 ? latest.direction : null,
    ...(address === hype ? { warmupSensitivity: [124, 300, 600].map(n => [n,
      extendSeries([], bars.slice(-n), hour, 10, 3, boundary).at(-1)?.value ?? null]) } : {}),
    gecko };
}

async function geckoCompare(pool, boundary, bars) {
  await sleep(13000);
  const query = new URLSearchParams({ currency: 'token', token: pool.baseMint, limit: pool.address === hype ? 600 : 100,
    before_timestamp: boundary - 1 });
  try {
    const response = await fetch('https://api.geckoterminal.com/api/v2/networks/solana/pools/' + pool.address +
      '/ohlcv/hour?' + query, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return { status: 'http_' + response.status };
    const payload = (await response.json()).data?.attributes?.ohlcv_list;
    if (!Array.isArray(payload)) return { status: 'invalid_response' };
    const byTime = new Map(payload.map(row => [row[0], row]));
    const matching = bars.filter(bar => byTime.has(bar.time));
    const last = matching.at(-1);
    const geckoBars = payload.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }))
      .filter(bar => bar.time < boundary).sort((a, b) => a.time - b.time);
    const geckoSt = reference(geckoBars).at(-1);
    return { status: matching.length ? 'ok' : 'no_overlap', overlap: matching.length,
      latest: last ? byTime.get(last.time) : null,
      exactClose: matching.filter(bar => Math.abs(bar.close - byTime.get(bar.time)[4]) < 1e-10).length,
      maxClosePct: matching.length ? Math.max(...matching.map(bar =>
        Math.abs((bar.close / byTime.get(bar.time)[4] - 1) * 100))) : null,
      latestST: geckoSt?.value ?? null };
  } catch (error) {
    return { status: error.name === 'TimeoutError' ? 'timeout' : 'request_error' };
  }
}

let compared = 0;
let inverted = 0;
for (const [address, selection] of picks) {
  const result = await audit(address, selection);
  console.log(JSON.stringify(result));
  if (result.candles) compared++;
  if (result.inverted && result.candles) inverted++;
}
assert.ok(compared >= 10 && inverted > 0, { compared, inverted });
