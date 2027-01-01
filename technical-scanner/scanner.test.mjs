import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scannerApi } from './api.mjs';
import { backtest } from './backtest.mjs';
import { aggregate15m, candleWindows, distancePct, extendSeries, normalizeCandles, reconcileSeries, signal, transition } from './indicator.mjs';
import { normalizePool, provider, products, sourceStatus } from './providers.mjs';
import { catalog, walletPools } from './universe.mjs';
import { encode, openStore, parse, seconds, settings, writeFrame } from './store.mjs';

const sol = 'So11111111111111111111111111111111111111112';
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const dlmm = 'HTvjzsfX3yU6BUodCjZ5vZkUrAxMDTrBs3CJaq43ashR';
const pro = 'AdmoAEv4VKu2nUwYt8Ps59SoPnF53yFxQgZD6sFwMZF5';
const config = settings({});
const key = 'internal-test-key-with-at-least-32-chars';
const bar = (close, i) => ({ time: i * 300, open: close, close, high: close + 1, low: close - 1, volume: 10 });

test('Wilder ATR and reference final bands produce bullish and bearish flips', () => {
  const candles = [10, 10, 10, 18, 19, 5, 40].map(bar);
  const points = extendSeries([], candles, 300, 3, 3, 1800);
  assert.equal(points.length, 6);
  assert.deepEqual(points.map(point => point.direction), [null, null, 'bearish', 'bullish', 'bullish', 'bearish']);
  assert.deepEqual(points.map(point => point.lastFlipAt), [null, null, null, 1200, 1200, 1800]);
  for (const [actual, expected] of [[points[2].atr, 2], [points[2].value, 16], [points[3].atr, 13 / 3],
    [points[3].value, 5], [points[4].value, 25 / 3], [points[5].value, 244 / 9]]) {
    assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} expected ${expected}`);
  }
  assert.deepEqual(extendSeries(points.slice(0, 4), candles, 300, 3, 3, 1800), points.slice(4));
  assert.equal(extendSeries([], Array.from({ length: 10 }, (_, i) => bar(10, i)), 300, 10, 3, 3000).at(-1).atr, 2);
  assert.equal(extendSeries(points, [bar(40, 7)], 300, 3, 3, 2400)[0].count, 1);
});

test('signed distance, quote inversion and complete 15m buckets', () => {
  assert.equal(distancePct(0.000029867, 0.0000319746).toFixed(2), '-6.59');
  const pool = normalizePool({ address: dlmm, token_x: { address: usdc }, token_y: { address: sol } }, 'dlmm', 1);
  assert.equal(pool.inverted, true);
  assert.equal(pool.baseMint, sol);
  assert.equal(pool.quoteMint, usdc);
  const bars = normalizeCandles([bar(4, 0), bar(5, 1), bar(6, 2), bar(4, 4)]
    .map(({ time, ...rest }) => ({ ...rest, timestamp: time })), 300, true);
  assert.deepEqual(aggregate15m(bars), [{ time: 0, open: 1 / 4, close: 1 / 6, high: 1 / 3, low: 1 / 7, volume: 30 }]);
});

test('late real candle repairs a gap without resetting the history checkpoint', () => {
  const candles = [10, 10, 10, 18, 19, 5, 40].map(bar);
  candles[3].volume = 0;
  const gapped = extendSeries([], candles.filter(point => point.time !== 900), 300, 3, 3, 1800);
  assert.equal(gapped[3].count, 1);
  const corrected = reconcileSeries(gapped, candles, 300, 3, 3, 1800);
  assert.deepEqual(corrected, extendSeries([], candles, 300, 3, 3, 1800));
  assert.equal(corrected[3].volume, 0);
  assert.equal(reconcileSeries(corrected, candles, 300, 3, 3, 1800), corrected);
});

test('upstream ranges preserve six lookback bars without duplicating retained windows', () => {
  const windows = [...candleWindows(12000, 27000, 300)];
  assert.deepEqual(windows, [
    { keepFrom: 12000, start: 10200, end: 24599 },
    { keepFrom: 24600, start: 22800, end: 27000 },
  ]);
});

test('discovery and wallet lanes paginate separately and preserve known-empty versus timeout', async () => {
  const pool = address => ({ address, token_x: { address: sol }, token_y: { address: usdc } });
  const seen = [];
  const lanes = await catalog(async (_, __, query) => {
    seen.push(query);
    if (query.category) return query.after_key ? { data: [], has_more: false }
      : { data: [{ ...pool(dlmm), pool_address: dlmm }], after_key: 'later', has_more: true };
    if (query.sort_by === 'pool_created_at:desc') return { data: [pool(pro)], pages: 1 };
    return { data: [pool(query.page === 1 ? dlmm : pro)], pages: 2 };
  }, 'dlmm', { ...config, discoveryPages: 2 }, () => 1, () => {});
  assert.equal(lanes.get('high-volume').size, 2);
  assert.equal(lanes.get('early').get(pro).product, 'dlmm');
  assert.equal(lanes.get('low-cap').size, 1);
  assert.ok(seen.some(query => query.after_key === 'later'));
  const statuses = {};
  const membership = await walletPools(async (base, path, query) => {
    if (path === '/portfolio/open') return query.page === 1
      ? { pools: [{ poolAddress: dlmm }], hasNext: true } : { pools: [], hasNext: false };
    if (base === products.dlmm) throw new DOMException('test', 'TimeoutError');
    return { data: [], pages: 0 };
  }, sol, (lane, status) => { statuses[lane] = status; });
  assert.deepEqual(membership['dlmm:positions'], [{ address: dlmm, kind: 'positions', product: 'dlmm' }]);
  assert.equal(statuses['dlmm:orders'], 'timeout');
  assert.equal(statuses['dlmm-pro:orders'], 'empty');
  assert.equal(sourceStatus({ status: 403 }), 'auth_error');
});

test('stale, under-warmed, bearish and broken support cannot qualify', () => {
  const point = { time: 0, count: 100, direction: 'bullish', lower: 100, value: 100 };
  const price = { time: 3600, value: 102 };
  assert.equal(signal(point, price, '1h', config, 3600).validSupport, true);
  assert.equal(signal(point, price, '1h', config, 4300).priceFresh, false);
  assert.equal(signal(point, { ...price, time: 7300 }, '1h', config, 7300).candleFresh, false);
  assert.equal(signal({ ...point, count: 99 }, price, '1h', config, 3600).validSupport, false);
  assert.equal(signal({ ...point, direction: 'bearish' }, price, '1h', config, 3600).validSupport, false);
  assert.equal(signal(point, { ...price, value: 98 }, '1h', config, 3600).validSupport, false);
});

test('event hysteresis requires exit and confirmed reclaim, and cooldown suppresses repeated touches', () => {
  let state;
  const step = (distance, now, direction = 'bullish') => {
    const result = transition(state, { support: direction === 'bullish' ? 100 : null, direction, fresh: true,
      validSupport: distance !== null && distance <= 0, distancePct: distance }, config, now);
    state = result.state;
    return result.events;
  };
  assert.deepEqual(step(-5, 100), ['near_support']);
  assert.deepEqual(step(-5.2, 101), []);
  assert.deepEqual(step(-5.3, 102), ['proximity_exit']);
  assert.deepEqual(step(-0.1, 103), ['support_touch', 'near_support']);
  assert.deepEqual(step(0.05, 104), ['support_break', 'proximity_exit']);
  assert.deepEqual(step(-0.05, 105), ['near_support']);
  assert.deepEqual(step(-0.2, 106), ['support_reclaim']);
  assert.deepEqual(step(null, 107, 'bearish'), ['trend_flip', 'proximity_exit']);
});

test('429 honors Retry-After without blocking another provider or sending more requests', async () => {
  let now = 0, calls = 0;
  const get = provider({ now: () => now, delay: async ms => { now += ms; },
    fetcher: async () => ++calls === 1
      ? new Response('', { status: 429, headers: { 'retry-after': '12' } })
      : Response.json({ data: [] }),
  });
  await assert.rejects(get(products.dlmm, '/pools'), { status: 429 });
  await assert.rejects(get(products.dlmm, '/pools'), { retryAt: 12000 });
  assert.equal(calls, 1);
  await get(products['dlmm-pro'], '/pools');
  now = 12000;
  assert.deepEqual(await get(products.dlmm, '/pools'), { data: [] });
  assert.equal(calls, 3);
});

test('backtest executes on next traded open, charges both sides and reports completed samples', () => {
  const data = [100, 102, 103, 99, 98].map((price, index) => ({
    ...bar(price, index), count: 100, lower: 100, direction: index >= 3 ? 'bearish' : 'bullish',
  }));
  const result = backtest(data, 300, { warmup: 100, nearPct: 5, maxBars: 12, feeBps: 100, slippageBps: 25 });
  assert.equal(result.sampleSize, 1);
  assert.equal(result.hitRatePct, 0);
  assert.ok(Math.abs(result.meanPnlPct - (98 * 0.9875 / (102 * 1.0125) - 1) * 100) < 1e-12);
  assert.ok(result.meanMaePct > 0);
});

async function apiFor(t, config) {
  const server = scannerApi(config, key).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const closed = once(server, 'close');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await closed;
    await new Promise(resolve => setTimeout(resolve, 150));
    rmSync(config.dir, { recursive: true, force: true });
  });
  const root = `http://127.0.0.1:${server.address().port}/internal/technical-scanner/v1`;
  return (path, init = { headers: { authorization: 'Bearer ' + key } }) => fetch(root + path, init);
}

function temporaryConfig() {
  const dir = mkdtempSync(join(process.cwd(), 'data', 'technical-scanner-'));
  return { ...config, dir, dbPath: join(dir, 'scanner.sqlite'), pageSize: 1, minVolume: 0 };
}

test('atomic state/event survives reopening SQLite, API auth and cursor paging work', async t => {
  const local = temporaryConfig();
  const now = seconds();
  const point = { ...bar(104, Math.floor(now / 3600) * 12 - 12), count: 100, lower: 100,
    value: 100, direction: 'bullish' };
  const price = { time: now, value: 104, observedAt: now };
  const current = signal(point, price, '1h', local, now);
  const metadata = normalizePool({ address: dlmm, token_x: { address: sol }, token_y: { address: usdc },
    tvl: 20000, volume: { '24h': 100000 }, is_blacklisted: false }, 'dlmm', now);
  let db = openStore(local.dbPath);
  db.prepare('INSERT INTO pools VALUES (?,1,0,?,?,?)').run(dlmm, encode(metadata), encode(price), now);
  const initial = transition(undefined, current, local, now);
  assert.equal(writeFrame(db, dlmm, '1h', local.key, [point], initial.state, point, initial.events, now, current), true);
  assert.equal(writeFrame(db, dlmm, '1h', local.key, [point], initial.state, point, initial.events, now + 1, current), false);
  db.close();
  db = openStore(local.dbPath);
  const saved = parse(db.prepare('SELECT state FROM frames').get().state);
  assert.deepEqual(transition(saved, current, local, now + 1).events, []);
  db.close();
  const request = await apiFor(t, local);
  assert.equal((await request('/results', {})).status, 401);
  assert.equal((await request('/results', { method: 'POST', headers: { authorization: 'Bearer ' + key } })).status, 405);
  assert.equal((await request('/results?timeframe=1m')).status, 400);
  const results = await (await request('/results?filter=new')).json();
  assert.equal(results.data[0].pool.address, dlmm);
  const feed = await (await request('/events?limit=1')).json();
  assert.equal(feed.data[0].type, 'near_support');
  assert.equal((await (await request('/events?after=' + feed.nextAfter)).json()).data.length, 0);
  const series = await (await request('/pools/' + dlmm + '/supertrend')).json();
  assert.equal(series.data[0].support, 100);
  assert.equal(series.data[0].resistance, null);
  const chart = await (await request('/pools/' + dlmm + '/candles')).json();
  assert.equal(chart.data[0].supertrend.value, series.data[0].support);
  assert.equal(chart.current, null);
  assert.equal(chart.source.volumeUnit, 'USD');
  assert.equal((await request('/results?mode=dlmm&quote=USDC&minVolume24hUsd=90000')).status, 200);
  assert.equal((await request('/results?minHolders=12&maxHolders=3')).status, 400);
  const headers = { authorization: 'Bearer ' + key, 'x-fintrack-user': 'account-a', 'content-type': 'application/json' };
  assert.equal((await request('/profile', { method: 'PUT', headers, body: JSON.stringify({
    wallet: sol, watchlist: [{ address: dlmm, product: 'dlmm' }], filters: { preset: 'watchlist', minTvlUsd: 20000 },
  }) })).status, 200);
  const own = await (await request('/results', { headers })).json();
  assert.equal(own.data[0].pool.watchlisted, true);
  assert.equal((await (await request('/profile', { headers: { ...headers, 'x-fintrack-user': 'account-b' } })).json()).profile, null);
  assert.equal((await (await request('/results?preset=watchlist')).json()).total, 0);
});

test('live Meteora DLMM/Pro, Jupiter and authenticated scanner API', {
  skip: process.env.SCANNER_LIVE_TEST !== '1', timeout: 120000,
}, async t => {
  const local = temporaryConfig();
  const request = await apiFor(t, local);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./worker.mjs', import.meta.url))], {
    env: { ...process.env, SCANNER_DB: local.dbPath, SCANNER_POOL_COUNT_PER_PRODUCT: '1',
      SCANNER_MIN_DISCOVERY_VOLUME_USD: '0', SCANNER_HISTORY_BARS: '125',
      SCANNER_WATCH_POOLS: `dlmm:${dlmm},dlmm-pro:${pro}` },
    stdio: 'inherit',
  });
  try {
    const deadline = Date.now() + 100000;
    for (;;) {
      const health = await (await request('/health')).json();
      const results = await (await request('/results?preset=watchlist')).json();
      if (health.healthy && results.data?.some(row => row.pool.address === dlmm && row.scanner.price) &&
          results.data?.some(row => row.pool.address === pro && row.scanner.price)) {
        const response = await (await request('/pools/' + dlmm)).json();
        const proDetail = await (await request('/pools/' + pro)).json();
        const series = await (await request('/pools/' + dlmm + '/supertrend?limit=2')).json();
        const activity = await (await request('/pools/' + dlmm + '/activity')).json();
        if (Object.values(response.trends).every(trend => trend.direction) && proDetail.scanner.direction &&
            activity.tokenOrganicScore !== null) {
          assert.equal(response.pool.binStepBps, 1);
          assert.equal(proDetail.pool.binStepBps, null);
          assert.ok(proDetail.pool.tickSpacing > 0);
          assert.equal(series.data.length, 2);
          assert.ok(activity.pool['6h'].volumeUsd > 0);
          if (process.env.SCANNER_SAMPLE_FILE) writeFileSync(process.env.SCANNER_SAMPLE_FILE,
            JSON.stringify({ health, response, proDetail, series, activity }, null, 2));
          break;
        }
      }
      assert.ok(Date.now() < deadline, JSON.stringify({ health, watched: results.data?.map(({ pool, scanner }) =>
        ({ address: pool.address, status: scanner.status, priceAt: scanner.priceAt })) }));
      await sleep(1500);
    }
  } finally {
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  }
});
