import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { scannerApi } from './api.mjs';
import { catalogPools, centerRefresh, dexMetrics } from './lp-catalog.mjs';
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
  const unknownCap = fixtures(444, now, null, 9999);
  const db = openStore(config.dbPath);
  const save = db.prepare('INSERT INTO cache VALUES (?,?,?,?)');
  save.run('center_catalog', 'dlmm-pro:high-volume', encode({ pools: [...rows, freshPool, unknownCap] }), now);
  save.run('center_catalog', 'dlmm-pro:early', encode({ pools: [freshPool] }), now);
  save.run('health', 'worker', encode({ heartbeatAt: now }), now);
  save.run('profile', 'alice', encode({ wallet: addr(555), watchlist: [], filters: {} }), now);
  save.run('profile_pools', 'alice', encode({ wallet: addr(555), memberships: [
    { kind: 'positions', address: supportedPool.address },
  ] }), now);
  const close = Math.floor(now / 3600) * 3600;
  db.prepare('INSERT INTO pools VALUES (?,1,0,?,?,?)').run(supportedPool.address, encode(supportedPool),
    encode({ value: 101, time: now, observedAt: now }), now);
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
  await data(dlmm + '/config', 'PUT', { ranges: { marketCapUsd: { max: 3000000 } } });
  const page = await data(dlmm + '/results?limit=1');
  assert.ok(page.data[0].metrics.marketCapUsd <= 3000000);
  assert.ok(page.nextOffset);
  const result = await data(dlmm + '/results?limit=100');
  assert.ok(result.data.some(entry => entry.pool.address === freshPool.address && entry.scanner === null &&
    entry.pool.categories.includes('early')));
  assert.ok(result.data.every(entry => entry.pool.address !== unknownCap.address));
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
      CREATE TABLE positions(pool,position_pubkey,wallet,opened_at,in_range,current_sol,last_checked_at,status);
      CREATE TABLE whale_deposits(pool,wallet);`);
    db.prepare('INSERT INTO metadata VALUES (?,?)').run('public_snapshot_at', String(time));
    db.prepare('INSERT INTO wallets VALUES (?,1,0)').run(addr(111));
    db.prepare('INSERT INTO wallets VALUES (?,1,0)').run(addr(444));
    for (const [pool, pos, wallet, status, at] of [[222, 888, 111, 'open', time], [222, 889, 111, 'open', time],
      [222, 8891, 444, 'closed', time], [333, 999, 444, 'open', time - 901000]]) {
      db.prepare('INSERT INTO positions VALUES (?,?,?,?,?,?,?,?)').run(addr(pool), addr(pos), addr(wallet), at, 1, 4, at, status);
    }
    db.prepare('INSERT INTO whale_deposits VALUES (?,?)').run(addr(222), addr(111));
    const snapshot = radarSnapshot(file, now);
    const active = whalesAt(snapshot, addr(222), now);
    assert.equal(active.total, 1);
    assert.equal(active.observed, 1);
    assert.equal(active.favourite, 1);
    assert.equal(active.positions.length, 2);
    assert.equal(whalesAt(snapshot, addr(333), now).status, 'stale');
    assert.equal(whalesAt(snapshot, addr(555), now).status, 'empty');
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
