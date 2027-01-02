import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { scannerApi } from './api.mjs';
import { catalogPools, centerRefresh, dexMetrics } from './lp-catalog.mjs';
import { centerReader } from './lp-read.mjs';
import { extendSeries, frames } from './indicator.mjs';
import { feesFor, screenConfig, screenReasons, within } from './lp-center.mjs';
import { radarSnapshot, whalesAt } from './lp-whales.mjs';
import { dexPaprika, normalizePool, products, provider, quoteSymbols } from './providers.mjs';
import { encode, openStore, seconds, settings, writeFrame } from './store.mjs';
import { catalog } from './universe.mjs';

const addr = n => 'A'.repeat(37) + String(n).padStart(3, '0').replaceAll('0', 'Z');
const fixtures = (n, now, cap, volume, mint = addr(777)) => normalizePool({
  address: addr(n), created_at: now - 90, tvl: 50000, swap_enabled: true, is_blacklisted: false,
  token_x: { address: mint, market_cap: cap, fdv: 12000000 }, token_y: { address: quoteSymbols.SOL },
  fees: { '24h': 3000 }, volume: { '24h': volume },
}, 'dlmm-pro', now);

test('LP Center routes keep configuration and mode membership independent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ft-lp-center-'));
  const config = settings({ SCANNER_DB: join(dir, 'scanner.sqlite'), SCANNER_RADAR_DB: join(dir, 'radar.sqlite') });
  const now = seconds();
  const rows = Array.from({ length: 61 }, (_, i) => fixtures(111 + i + (i >= 9 ? 10 : 0), now,
    i < 58 ? 5000000 : 3000000 - i, 900000 - i, i === 60 ? addr(888) : addr(777)))
    .filter(Boolean);
  const freshPool = fixtures(222, now, 3000000, 100);
  const supportedPool = fixtures(333, now, 2000000, 200);
  const solUsdc = (n, product, params, dynamic) => normalizePool({
    address: addr(n), name: 'SOL-USDC', token_x: { address: quoteSymbols.SOL }, token_y: { address: quoteSymbols.USDC },
    pool_config: params, dynamic_fee_pct: dynamic, fees: { '24h': 3000 },
  }, product, now);
  const classic = solUsdc(511, 'dlmm', { bin_step: 10, base_fee_pct: 0.25 }, 0.05);
  const pro = solUsdc(512, 'dlmm-pro', { tick_spacing: 64, base_fee_pct: 1 }, 0.02);
  const unknownCap = fixtures(444, now, null, 9999);
  const outside = fixtures(223, now, 6000000, 2);
  const shortTrend = fixtures(221, now, 600000, 0, addr(778));
  const longTrend = fixtures(224, now, 600000, 0, addr(779));
  const db = openStore(config.dbPath);
  const save = db.prepare('INSERT INTO cache VALUES (?,?,?,?)');
  save.run('center_catalog', 'dlmm-pro:high-volume', encode({ pools: [...rows, freshPool, unknownCap] }), now);
  save.run('center_catalog', 'dlmm-pro:early', encode({ pools: [freshPool] }), now);
  save.run('center_catalog', 'dlmm:high-volume', encode({ pools: [classic] }), now);
  save.run('center_catalog', 'dlmm-pro:low-cap', encode({ pools: [pro] }), now);
  for (const [window, pool] of [['5m', shortTrend], ['1h', longTrend]]) {
    save.run('center_catalog', 'dlmm-pro:trending:' + window, encode({ observedAt: now, pools: [{
      ...pool, rankingActivity: { window, observedAt: now, volumeUsd: 850, swapCount: 51, uniqueTraders: 20 },
    }] }), now);
  }
  save.run('token', freshPool.baseMint, encode({ id: freshPool.baseMint, updatedAt: new Date(now * 1000).toISOString(),
    stats5m: { buyVolume: 1, sellVolume: 2, numBuys: 3, numSells: 5, priceChange: -2.5 },
    stats1h: { buyVolume: 1, priceChange: 3 },
    stats6h: { buyVolume: 25, sellVolume: 15, numBuys: 6, numSells: 8 },
    stats24h: { buyVolume: 100, sellVolume: 10, numBuys: 17, numSells: 8, priceChange: 20 },
  }), now);
  save.run('token', shortTrend.baseMint, encode({ id: longTrend.baseMint, updatedAt: new Date(now * 1000).toISOString(),
    stats5m: { buyVolume: 1000, sellVolume: 1000 } }), now);
  save.run('token', longTrend.baseMint, encode({ id: longTrend.baseMint, updatedAt: new Date((now - 301) * 1000).toISOString(),
    stats5m: { buyVolume: 1000, sellVolume: 1000 }, stats1h: { buyVolume: 16, sellVolume: 3 } }), now);
  save.run('activity_5m', freshPool.address, encode({ volume: 140, swap_count: 2, observedAt: now }), now);
  save.run('center_sol', quoteSymbols.SOL, encode({ id: quoteSymbols.SOL, usdPrice: 100,
    updatedAt: new Date(now * 1000).toISOString() }), now);
  save.run('health', 'worker', encode({ heartbeatAt: now }), now);
  save.run('profile', 'alice', encode({ wallet: addr(555), watchlist: [
    { address: outside.address, product: outside.product }, { address: addr(999), product: 'dlmm' },
  ], filters: {} }), now);
  save.run('profile_pools', 'alice', encode({ wallet: addr(555), memberships: [
    { kind: 'positions', address: supportedPool.address },
  ] }), now);
  const close = Math.floor(now / 3600) * 3600;
  db.prepare('INSERT INTO pools VALUES (?,1,0,?,?,?)').run(supportedPool.address, encode(supportedPool),
    encode({ value: 101, time: now, observedAt: now }), now);
  db.prepare('INSERT INTO pools VALUES (?,1,0,?,NULL,?)').run(outside.address, encode(outside), now);
  const point = { time: close - 3600, count: 120, value: 100, lower: 100, upper: 110, direction: 'bullish' };
  writeFrame(db, supportedPool.address, '1h', config.key, [], {}, point, ['support_touch'], now,
    { direction: 'bullish', fresh: true, levelDistancePct: -0.1 }, null);
  db.close();

  const token = 'A fixture service secret'.replaceAll(' ', '').repeat(2);
  const api = scannerApi(config, token).listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(async () => {
    const closed = once(api, 'close');
    api.close();
    api.closeAllConnections();
    await closed;
    await new Promise(resolve => setTimeout(resolve, 100));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 75 });
  });
  const root = 'http://127.0.0.1:' + api.address().port + '/internal/technical-scanner/v1';
  const req = (path, method = 'GET', body, user = 'alice') => fetch(root + path, { method,
    headers: { authorization: 'Bearer ' + token, 'x-fintrack-user': user, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data = async (...args) => {
    const response = await req(...args);
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    return response.json();
  };
  const center = '/lp-center';
  const dlmm = center + '/dlmm';
  const lo = center + '/limit-order';
  assert.equal((await fetch(root + dlmm + '/results')).status, 401);
  assert.equal((await data(center + '/health')).healthy, true);
  const before = await data(dlmm + '/results?limit=1');
  assert.ok(before.considered > 50);
  const solPools = await data(dlmm + '/results?mint=' + quoteSymbols.SOL);
  assert.equal(solPools.total, 2);
  for (const [pool, binStepBps, tickSpacing, baseFeePct, dynamicFeePct, totalFeePct] of [
    [classic, 10, null, 0.25, 0.05, null], [pro, null, 64, 1, 0.02, 1.02],
  ]) {
    const detail = await data(dlmm + '/pools/' + pool.address);
    for (const reply of [detail, solPools.data.find(row => row.pool.address === pool.address)]) {
      const p = reply.pool;
      assert.deepEqual([p.address, p.baseMint, p.quoteMint, p.product],
        [pool.address, quoteSymbols.SOL, quoteSymbols.USDC, pool.product]);
      assert.deepEqual([p.binStepBps, p.tickSpacing, p.baseFeePct, p.dynamicFeePct, p.totalFeePct],
        [binStepBps, tickSpacing, baseFeePct, dynamicFeePct, totalFeePct]);
    }
  }
  await data(dlmm + '/config', 'PUT', { ranges: { marketCapUsd: { max: 3000000 } } });
  const page = await data(dlmm + '/results?limit=1');
  assert.ok(page.data[0].metrics.marketCapUsd <= 3000000);
  assert.ok(page.nextOffset);
  const result = await data(dlmm + '/results?limit=100');
  assert.ok(result.data.some(entry => entry.pool.address === freshPool.address && entry.scanner === null &&
    entry.pool.categories.includes('early')));
  assert.ok(result.data.every(entry => entry.pool.address !== unknownCap.address));
  const fresh = result.data.find(entry => entry.pool.address === freshPool.address);
  assert.equal(fresh.metrics.tokenVolumeUsd_5m, 3);
  assert.equal(fresh.metrics.tokenSwapCount_5m, 8);
  assert.equal(fresh.metrics.tokenPriceChangePct_5m, -2.5);
  assert.equal(fresh.metrics.poolVolumeUsd_5m, 140);
  assert.equal(fresh.metrics.poolSwapCount_5m, 2);
  assert.equal(fresh.metrics.volumeUsd_5m, fresh.metrics.poolVolumeUsd_5m);
  assert.equal(fresh.tokenActivity['1h'].tokenVolumeUsd, null);
  assert.equal(fresh.tokenActivity['6h'].tokenSwapCount, 14);
  assert.equal(fresh.tokenActivity['24h'].tokenPriceChangePct, 20);
  assert.ok(before.total > new Set((await data(dlmm + '/results?limit=100')).data.map(entry => entry.pool.baseMint)).size);
  const short = await data(dlmm + '/results?preset=trending&activityWindow=5m');
  const long = await data(dlmm + '/results?preset=trending&activityWindow=1h');
  assert.deepEqual(short.data.map(entry => entry.pool.address), [shortTrend.address]);
  assert.equal(short.data[0].metrics.poolSwapCount_5m, 51);
  assert.equal(short.data[0].tokenActivity['5m'].status, 'unavailable');
  assert.deepEqual(long.data.map(entry => entry.pool.address), [longTrend.address]);
  assert.equal(long.data[0].tokenActivity['5m'].status, 'stale');
  assert.equal(long.data[0].metrics.tokenVolumeUsd_1h, 19);
  assert.equal((await data(dlmm + '/results?preset=trending&activityWindow=6h')).trending.supported, false);
  const watchlist = await data(dlmm + '/watchlist');
  assert.equal(watchlist.total, 3);
  const out = watchlist.data.find(entry => entry.pool.address === outside.address);
  assert.equal(out.outsideCatalog, true);
  assert.deepEqual(out.excludedBy, ['outside_catalog', 'marketCapUsd']);
  assert.equal((await data(dlmm + '/watchlist?applyFilters=true')).total, 1);
  assert.equal((await data(dlmm + '/watchlist', 'GET', undefined, 'bob')).total, 0);
  await data(dlmm + '/presets/scoped-activity', 'PUT', { ranges: {
    tokenVolumeUsd_5m: { min: 3 }, tokenSwapCount_5m: { min: 8 },
    poolVolumeUsd_5m: { min: 140 }, poolSwapCount_5m: { max: 2 },
  } });
  assert.equal((await data(dlmm + '/results?preset=scoped-activity')).data[0].pool.address, freshPool.address);
  for (const [feePeriod, total] of [['24h', before.total], ['1h', 0]]) {
    await data(dlmm + '/presets/lp-fee', 'PUT', { feePeriod, ranges: { poolFeesSol: { min: 30 } } });
    const fees = await data(dlmm + '/results?preset=lp-fee');
    assert.equal(fees.total, total);
    if (total) {
      assert.equal(fees.data[0].fees.pool.sol.period, '24h');
      assert.equal(fees.data[0].fees.token.status, 'unsupported');
    }
  }
  assert.ok((await data(dlmm + '/results?offset=1&limit=1')).data[0].pool.address !== page.data[0].pool.address);
  const loResult = await data(lo + '/results');
  assert.equal(loResult.data[0].scanner.validSupport, true);
  assert.equal(loResult.data[0].hasPosition, true);
  assert.equal((await data(lo + '/results?event=support_touch')).total, 1);
  assert.equal((await data(lo + '/results?event=trend_flip')).total, 0);
  assert.deepEqual(loResult.config.ranges, {});
  await data(lo + '/config', 'PUT', { timeframe: '4h', events: [] });
  assert.equal((await data(lo + '/results')).total, 0);
  assert.equal((await data(lo + '/alerts')).data[0].priority, true);
  assert.equal((await data(lo + '/alerts?scope=tracked')).data.length, 1);
  assert.equal((await data(lo + '/alerts?scope=screen')).data.length, 0);
  await data(dlmm + '/presets/mcap', 'PUT', { dedup: 'mint', ranges: { marketCapUsd: { max: 3000000 } } });
  assert.equal((await data(dlmm + '/results?preset=mcap')).total <= 2, true);
  assert.equal((await req(lo + '/presets/mcap')).status, 404);
  await data(dlmm + '/config', 'PUT', { ranges: { tokenTotalFeesSol: { min: 30 } } });
  assert.equal((await data(dlmm + '/results')).total, 0);
  await data(dlmm + '/config', 'DELETE');
  assert.equal((await data(dlmm + '/config')).saved, false);
  assert.equal((await data(dlmm + '/config', 'GET', undefined, 'bob')).saved, false);
  assert.equal((await data(lo + '/config')).config.timeframe, '4h');
  await data(dlmm + '/presets/mcap', 'DELETE');
  assert.equal((await req(dlmm + '/presets/mcap')).status, 404);
});

test('30 SOL thresholds are inclusive, require measured data and keep fee scopes separate', () => {
  const range = { min: 30 };
  for (const [value, passes] of [[29.99, false], [30, true], [30.01, true], [null, false]]) {
    assert.equal(within(value, range), passes);
  }
  const now = seconds();
  const pool = { feesByPeriodUsd: { '24h': 3000 }, observedAt: now };
  const rate = { id: quoteSymbols.SOL, usdPrice: 100, updatedAt: new Date(now * 1000).toISOString() };
  const fees = feesFor(pool, '24h', rate, now);
  assert.equal(fees.pool.sol.value, 30);
  assert.equal(fees.pool.sol.equivalent, true);
  assert.equal(fees.token.value, null);
  assert.equal(feesFor(pool, 'lifetime', rate, now).pool.usd.value, null);
  assert.equal(feesFor(pool, '24h', rate, now + 301).pool.sol.value, null);
  const config = screenConfig('dlmm', { ranges: { tokenTotalFeesSol: range } }, 5);
  assert.deepEqual(screenReasons({ quoteMint: quoteSymbols.SOL }, { tokenTotalFeesSol: fees.token.value },
    null, {}, config), ['tokenTotalFeesSol']);
});

test('Radar uses exact pool, active positions only, wallet union, stale and empty separately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ft-lp-radar-'));
  const file = join(dir, 'radar.sqlite');
  const db = new DatabaseSync(file);
  const now = seconds(), time = now * 1000;
  try {
    db.exec(`CREATE TABLE metadata(key,value); CREATE TABLE wallets(address,is_favorite,is_blacklisted);
      CREATE TABLE positions(pool,position_pubkey,wallet,status,strategy_label,strategy_source);
      CREATE TABLE public_pool_refresh(pool,wallet,observed_at);
      CREATE TABLE whale_deposits(pool,wallet);`);
    db.prepare('INSERT INTO metadata VALUES (?,?)').run('public_snapshot_at', String(time));
    db.prepare('INSERT INTO wallets VALUES (?,1,0)').run(addr(111));
    db.prepare('INSERT INTO wallets VALUES (?,1,0)').run(addr(444));
    for (const [pool, pos, wallet, status, label, source] of [[222, 888, 111, 'open', 'BIDASK', 'instruction'],
      [222, 889, 111, 'open', 'CURVE', 'distribution'], [222, 8891, 111, 'closed'],
      [222, 8892, 111, 'open'], [222, 8893, 444, 'open'], [222, 8894, 444, 'open'],
      [333, 999, 444, 'open'], [555, 5551, 444, 'open'], [556, 5561, 444, 'open']]) {
      db.prepare('INSERT INTO positions VALUES (?,?,?,?,?,?)')
        .run(addr(pool), addr(pos), addr(wallet), status, label ?? null, source ?? null);
    }
    db.prepare('INSERT INTO whale_deposits VALUES (?,?)').run(addr(222), addr(111));
    const sample = (pool, wallet, observedAt, positions) => {
      db.prepare('INSERT INTO public_pool_refresh VALUES (?,?,?)').run(addr(pool), addr(wallet), observedAt);
      db.prepare('INSERT INTO metadata VALUES (?,?)').run('public_pool_positions:' + addr(wallet) + ':' + addr(pool), encode({
        observedAt, tokenX: quoteSymbols.USDC, tokenY: quoteSymbols.SOL, positions,
      }));
    };
    const liquid = { hasLiquidity: true, inRange: 0, lowerPrice: 0.01, upperPrice: 0.02,
      activePrice: 0.025, openedAt: time - 86400000 };
    sample(222, 111, time, [{ ...liquid, address: addr(888), valueUsd: 120, valueSol: 2 },
      { ...liquid, address: addr(889), valueSol: 0 }, { ...liquid, address: addr(8891) },
      { address: addr(8892), hasLiquidity: false, valueSol: 12 }]);
    sample(222, 444, time - 901000, [{ ...liquid, address: addr(8893) }]);
    sample(333, 444, time - 901000, [{ ...liquid, address: addr(999) }]);
    sample(555, 444, time, []);
    sample(556, 444, time, [{ address: addr(5561), hasLiquidity: null, valueSol: 12 }]);
    const snapshot = radarSnapshot(file, now);
    const active = whalesAt(snapshot, addr(222), now);
    assert.equal(active.total, 1);
    assert.equal(active.observed, 1);
    assert.equal(active.favourite, 1);
    assert.equal(active.positions.length, 2);
    assert.equal(active.pendingWallets, 1);
    assert.equal(active.wallets.length, 1);
    assert.equal(active.wallets[0].positions.length, 2);
    assert.equal(active.positions[0].inRange, false);
    assert.deepEqual(active.positions[0].strategy, { label: 'BIDASK', status: 'verified', source: 'instruction' });
    assert.equal(active.positions[1].strategy.status, 'estimated');
    assert.equal(active.positions[1].currentValueSol, null);
    assert.equal(active.positions[1].currentValueUsd, null);
    assert.deepEqual([active.positions[0].range.lowerPrice, active.positions[0].range.upperPrice,
      active.positions[0].range.activePrice], [50, 100, 40]);
    assert.equal(whalesAt(snapshot, addr(333), now).status, 'stale');
    assert.equal(whalesAt(snapshot, addr(333), now).total, null);
    assert.deepEqual(whalesAt(snapshot, addr(333), now).positions, []);
    assert.equal(whalesAt(snapshot, addr(555), now).status, 'empty');
    assert.equal(whalesAt(snapshot, addr(556), now).status, 'stale');
    assert.equal(whalesAt(snapshot, addr(556), now).total, null);
    assert.equal(whalesAt(snapshot, addr(777), now).status, 'unknown');
    assert.equal(radarSnapshot(join(dir, 'missing.sqlite'), now).status, 'unknown');
    assert.equal(radarSnapshot(join(dir, 'missing.sqlite'), now).reason, 'database_unavailable');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DexPaprika backoff isolates quota failure and requires exact verified Pro identity', async () => {
  let now = 0;
  const times = [];
  const get = provider({ dexKey: 'test', now: () => now, delay: async wait => { now += wait; },
    fetcher: async (url, options) => {
      if (url.origin !== dexPaprika) return Response.json({ data: [] });
      times.push(now);
      assert.equal(options.headers.Authorization, 'test');
      return times.length === 1 ? Response.json({ id: 'sample' }) :
        new Response('', { status: 429, headers: { 'retry-after': '45' } });
    } });
  await get(dexPaprika, '/probe');
  await assert.rejects(get(dexPaprika, '/probe'), { status: 429 });
  await assert.rejects(get(dexPaprika, '/probe'), { upstreamStatus: 'rate_limited' });
  assert.deepEqual(times, [0, 2100]);
  assert.deepEqual(await get(products.dlmm, '/pools'), { data: [] });
  const pool = fixtures(222, seconds(), 20, 5);
  const dex = { id: pool.address, chain: 'solana', factory_id: 'dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n',
    tokens: [{ id: pool.baseMint, fdv: 100 }, { id: pool.quoteMint }],
    '6h': { buys: 25, sells: 10 } };
  assert.equal(dexMetrics(dex, pool, { product: 'dlmm' }, 10), null);
  assert.equal(dexMetrics(dex, pool, { product: 'dlmm-pro' }, 10).activity['6h'].swapCount, 35);
});

test('catalog paginates per lane and keeps last known addresses across upstream outage', async () => {
  const now = seconds();
  const calls = [];
  const saved = new Map();
  const report = new Map();
  const config = { discoveryPages: 2, lanePages: 2, pageSize: 100, segmentSize: 100, minVolume: 0 };
  const get = async (base, path, query) => {
    calls.push(query);
    if (query.category === 'all') return { data: [], has_more: false };
    if (query.sort_by === 'pool_created_at:desc') throw Object.assign(new Error('offline'), { status: 503 });
    return { pages: 99, data: [{ address: addr(110 + query.page), token_x: { address: addr(777) },
      token_y: { address: quoteSymbols.SOL }, volume: { '24h': query.page * 10 } }] };
  };
  const result = await catalog(get, 'dlmm-pro', config, () => now, (lane, status, _err, extra) =>
    report.set(lane, { status, ...extra }));
  const stale = fixtures(333, now - 1000, 2000000, 100);
  saved.set('dlmm-pro:early', { pools: [stale] });
  for (const [lane, pools] of result) saved.set('dlmm-pro:' + lane, { pools: [...pools.values()] });
  assert.deepEqual(calls.filter(query => query.sort_by === 'volume_24h:desc').map(query => query.page), [1, 2]);
  assert.equal(report.get('high-volume').capped, true);
  assert.equal(report.get('early').status, 'http_error');
  assert.equal(catalogPools(lane => saved.get(lane)).get(stale.address).observedAt, now - 1000);
});

test('catalog enrichment respects the Meteora discovery filter length across all activity windows', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ft-lp-activity-'));
  const config = settings({ SCANNER_DB: join(dir, 'scanner.sqlite') });
  const db = openStore(config.dbPath);
  const now = seconds();
  const pools = Array.from({ length: 61 }, (_, i) => fixtures(111 + i, now, 250000, 100));
  db.prepare('INSERT INTO cache VALUES (?,?,?,?)').run('center_catalog', 'dlmm-pro:early', encode({ pools }), now);
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const [addresses] = JSON.parse(options.body).params;
    return Response.json({ result: { value: addresses.map(() => null) } });
  });
  const visited = new Set();
  try {
    await centerRefresh(db, async (_base, _path, query) => {
      if (!query.filter_by) return [];
      assert.ok(query.filter_by.length <= 2048);
      const addresses = query.filter_by.slice('pool_address=['.length, -1).split(',');
      for (const address of addresses) visited.add(query.timeframe + ':' + address);
      return { data: addresses.map(pool_address => ({ pool_address, volume: 100, swap_count: 2 })) };
    }, config).enrich();
    assert.equal(visited.size, 183);
    const saved = db.prepare("SELECT count(*) AS n FROM cache WHERE kind LIKE 'activity_%'").get();
    assert.equal(saved.n, 183);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Trending crawls each supported pool window and pages exact products independently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ft-lp-trending-'));
  const config = settings({ SCANNER_DB: join(dir, 'scanner.sqlite') });
  const db = openStore(config.dbPath);
  const calls = [];
  try {
    const worker = centerRefresh(db, async (_base, _path, query) => {
      calls.push(query);
      const product = query.filter_by.split('=')[1];
      const id = { '5m': 100, '1h': 200, '24h': 300 }[query.timeframe] +
        Number(Boolean(query.after_key)) + (product === 'dlmm_pro' ? 10 : 0);
      const raw = { pool_address: addr(id), pool_type: product,
        token_x: { address: addr(777) }, token_y: { address: quoteSymbols.SOL }, volume: 123, swap_count: 9 };
      return { data: [raw, { ...raw, pool_address: addr(699), pool_type: 'damm_v2' }],
        has_more: true, after_key: query.after_key ? 'third' : 'second' };
    }, config);
    await worker.refreshTrending();
    assert.equal(calls.length, 12);
    assert.deepEqual([...new Set(calls.map(call => call.timeframe))], ['5m', '1h', '24h']);
    assert.ok(calls.every(call => call.category === 'all' && call.sort_by === 'volume:desc' && call.page_size === 60));
    assert.equal(calls.filter(call => call.after_key === 'second').length, 6);
    const snapshot = db.prepare('SELECT payload FROM cache WHERE kind=? AND id=?');
    const ranks = catalogPools(key => JSON.parse(snapshot.get('center_catalog', key)?.payload ?? 'null'), ['trending:5m']);
    assert.deepEqual([...ranks.keys()], [100, 101, 110, 111].map(addr));
    assert.equal(ranks.get(addr(100)).rankingActivity.swapCount, 9);
    assert.equal(JSON.parse(snapshot.get('center_health', 'dlmm:trending:5m').payload).capped, true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DLMM chart warms up through bounded closed candles without a scanner row and withholds ST after gaps', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ft-lp-chart-'));
  const config = settings({ SCANNER_DB: join(dir, 'scanner.sqlite'), SCANNER_RADAR_DB: join(dir, 'radar.sqlite') });
  const db = openStore(config.dbPath);
  const duration = frames['1h'];
  const end = 500 * duration;
  const now = end + 15;
  const pool = { ...fixtures(222, now, 100000, 60), createdAt: end - 140 * duration };
  const other = { ...pool, address: addr(333) };
  const recorded = db.prepare('SELECT payload FROM cache WHERE kind=? AND id=?');
  db.prepare('INSERT INTO cache VALUES (?,?,?,?)').run('center_catalog', 'dlmm-pro:early',
    encode({ pools: [pool, other] }), now);
  const bars = Array.from({ length: 141 }, (_, i) => {
    const open = 100 + i;
    return { timestamp: end + (i - 140) * duration, open, high: open + 3, low: open - 1, close: open + 2, volume: 45 };
  });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const from = Number(url.searchParams.get('start_time'));
    const to = Number(url.searchParams.get('end_time'));
    assert.ok(to - from < 48 * duration);
    calls++;
    return Response.json({ timeframe: '1h', data: bars.filter(bar => bar.timestamp >= from &&
      (bar.timestamp <= to || bar.timestamp === end) &&
      (!url.pathname.includes(other.address) || bar.timestamp !== end - 4 * duration)) });
  });
  const read = centerReader(db, config, {
    cache: (kind, id) => JSON.parse(recorded.get(kind, id)?.payload ?? 'null'),
    poolRow: () => null,
  });
  try {
    const endpoint = '/lp-center/dlmm/pools/';
    const path = endpoint + pool.address + '/chart';
    const chart = await read(path, new URLSearchParams('limit=5'), now, null, undefined, 'GET');
    assert.ok(calls > 1);
    assert.equal(chart.scanner, null);
    assert.equal(chart.data.at(-1).time, end - duration);
    assert.equal(chart.data[0].supertrend.warmedUp, true);
    assert.equal(chart.supertrend.status, 'ok');
    const expected = extendSeries([], bars.filter(bar => bar.timestamp < end)
      .slice(-(5 + 1 + config.warmup)).map(({ timestamp, ...bar }) => ({ ...bar, time: timestamp })),
    duration, config.length, config.multiplier, end).at(-1);
    assert.equal(chart.data.at(-1).supertrend.value, expected.value);
    const previousCalls = calls;
    await read(path, new URLSearchParams('limit=5'), now, null, undefined, 'GET');
    assert.equal(calls, previousCalls);

    await new Promise(resolve => setTimeout(resolve, 360));
    const earlier = await read(endpoint + other.address + '/chart', new URLSearchParams('limit=5&before=' + (end - duration)),
      now, null, undefined, 'GET');
    assert.ok(earlier.data.every(bar => bar.time < end - duration));
    assert.equal(earlier.supertrend.status, 'insufficient_data');
    assert.equal(earlier.data.at(-1).supertrend.value, null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM frames').get().n, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
