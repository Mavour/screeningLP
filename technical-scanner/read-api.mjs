import { parentPort, workerData as config } from 'node:worker_threads';
import { backtest } from './backtest.mjs';
import { frames, signal } from './indicator.mjs';
import { activities, addressPattern, poolDetails, products, windows } from './providers.mjs';
import { openStore, parse, seconds } from './store.mjs';

let db;
const eventTypes = ['near_support', 'support_touch', 'support_break', 'support_reclaim', 'trend_flip', 'proximity_exit'];
const sorts = ['distance', 'volume', 'tvl', 'feeTvl', 'marketCap', 'age', 'organic', 'newest'];
const thresholds = {
  minMarketCapUsd: ['marketCapUsd', 1], maxMarketCapUsd: ['marketCapUsd', -1],
  minLiquidityUsd: ['activeLiquidityUsd', 1], minTokenLiquidityUsd: ['tokenLiquidityUsd', 1],
  minTvlUsd: ['tvlUsd', 1], minVolumeUsd: ['volume24hUsd', 1], minFeeTvlPct: ['feeTvl24hPct', 1],
  minBinStepBps: ['binStepBps', 1], maxBinStepBps: ['binStepBps', -1],
  minTickSpacing: ['tickSpacing', 1], maxTickSpacing: ['tickSpacing', -1],
  minAgeSec: ['ageSec', 1], maxAgeSec: ['ageSec', -1], minOrganicScore: ['organicScore', 1],
};

const bad = name => Object.assign(new Error('invalid_' + name), { status: 400 });
const missing = () => Object.assign(new Error('not_found'), { status: 404 });
function choice(query, key, choices, fallback) {
  const value = query.get(key) ?? fallback;
  if (!choices.includes(value)) throw bad(key);
  return value;
}
function number(query, key, fallback, min, max, integer = false) {
  if (!query.has(key)) return fallback;
  const raw = query.get(key);
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value) || value < min || value > max ||
      (integer && !Number.isInteger(value))) throw bad(key);
  return value;
}

const cache = (kind, id) => parse(db.prepare('SELECT payload FROM cache WHERE kind=? AND id=?').get(kind, id)?.payload);
const poolRow = address => db.prepare('SELECT * FROM pools WHERE address=?').get(address);
const pointRow = (address, frame) => db.prepare('SELECT point,state FROM frames WHERE pool=? AND frame=? AND config=?')
  .get(address, frame, config.key);
const rowsFor = (address, frame) => parse(db.prepare('SELECT history FROM frames WHERE pool=? AND frame=? AND config=?')
  .get(address, frame, config.key)?.history) ?? [];

function describe(row, now) {
  const metadata = parse(row.metadata);
  const token = cache('token', metadata.baseMint);
  const discovery = cache('discovery', row.address);
  const details = poolDetails(metadata, token, discovery);
  return { ...details, watched: Boolean(row.watched), active: Boolean(row.active),
    ageSec: details.createdAt === null ? null : Math.max(0, now - details.createdAt) };
}

function trend(row, frame, config, now, pool) {
  const stored = pointRow(row.address, frame);
  const result = signal(parse(stored?.point), parse(row.price), frame, config, now);
  if (pool.blacklisted === true || pool.swapsEnabled === false || pool.security.suspicious === true) {
    result.validSupport = false;
  }
  return { ...result, qualifiedAt: parse(stored?.state)?.qualifiedAt ?? null };
}

function search(query, now, frame) {
  const mode = choice(query, 'mode', ['dlmm', 'limit-order'], 'limit-order');
  const view = choice(query, 'filter', ['near', 'support', 'new', 'all'], mode === 'dlmm' ? 'all' : 'near');
  const product = choice(query, 'product', ['all', ...Object.keys(products)], 'all');
  const security = choice(query, 'security', ['any', 'authority-and-lock'], 'any');
  const sort = choice(query, 'sort', sorts, mode === 'dlmm' ? 'volume' : 'distance');
  const nearPct = number(query, 'nearPct', config.nearPct, 0, 25);
  const newSec = number(query, 'newSec', 3600, 60, 86400, true);
  const limit = number(query, 'limit', 25, 1, 100, true);
  const offset = number(query, 'offset', 0, 0, 10000, true);
  const conditions = Object.entries(thresholds).filter(([key]) => query.has(key))
    .map(([key, [field, sign]]) => [field, sign, number(query, key, null, 0, key === 'minOrganicScore' ? 100 : 1e15)]);
  const mint = query.get('mint');
  const quote = query.get('quote');
  for (const [key, value] of [['mint', mint], ['quote', quote]]) {
    if (value !== null && !addressPattern.test(value)) throw bad(key);
  }
  const records = [];
  for (const row of db.prepare('SELECT * FROM pools WHERE active=1').all()) {
    const pool = describe(row, now);
    if ((product !== 'all' && product !== pool.product) || (mint && mint !== pool.baseMint) ||
        (quote && quote !== pool.quoteMint)) continue;
    if (conditions.some(([field, sign, value]) => pool[field] === null || pool[field] * sign < value * sign)) continue;
    const flags = pool.security;
    if (security === 'authority-and-lock' && (pool.blacklisted !== false || pool.swapsEnabled === false ||
        flags.mintAuthorityDisabled !== true || flags.freezeAuthorityDisabled !== true ||
        flags.suspicious === true || flags.topHoldersPct === null || flags.topHoldersPct > 40 ||
        flags.permanentlyLockedPct !== 100)) continue;
    const scanner = trend(row, frame, config, now, pool);
    const near = scanner.validSupport && -scanner.distancePct <= nearPct;
    if (view === 'support' && !scanner.validSupport) continue;
    if ((view === 'near' || view === 'new') && !near) continue;
    if (view === 'new' && (scanner.qualifiedAt === null || now - scanner.qualifiedAt > newSec)) continue;
    records.push({ pool, scanner });
  }
  function rank({ pool, scanner }) {
    switch (sort) {
      case 'distance': return scanner.validSupport ? scanner.distancePct : -Infinity;
      case 'volume': return pool.volume24hUsd ?? -Infinity;
      case 'tvl': return pool.tvlUsd ?? -Infinity;
      case 'feeTvl': return pool.feeTvl24hPct ?? -Infinity;
      case 'marketCap': return pool.marketCapUsd ?? -Infinity;
      case 'age': return pool.ageSec === null ? -Infinity : -pool.ageSec;
      case 'organic': return pool.organicScore ?? -Infinity;
      case 'newest': return scanner.qualifiedAt ?? -Infinity;
    }
  }
  records.sort((a, b) => rank(b) - rank(a) || a.pool.address.localeCompare(b.pool.address));
  return { data: records.slice(offset, offset + limit), total: records.length, offset, limit,
    nearPct, eventNearPct: config.nearPct, mode, filter: view, timeframe: frame };
}

function events(query) {
  const after = number(query, 'after', 0, 0, Number.MAX_SAFE_INTEGER, true);
  const limit = number(query, 'limit', 50, 1, 200, true);
  const pool = query.get('pool');
  if (pool !== null && !addressPattern.test(pool)) throw bad('pool');
  const type = choice(query, 'type', [null, ...eventTypes], null);
  const frame = choice(query, 'timeframe', [null, ...Object.keys(frames)], null);
  const rows = db.prepare(`SELECT id,pool,type,frame,detected_at,payload FROM events WHERE id > ?
    AND (? IS NULL OR pool=?) AND (? IS NULL OR type=?) AND (? IS NULL OR frame=?) ORDER BY id LIMIT ?`)
    .all(after, pool, pool, type, type, frame, frame, limit + 1);
  const data = rows.slice(0, limit).map(row => ({
    id: row.id, poolAddress: row.pool, type: row.type, detectedAt: row.detected_at, ...parse(row.payload),
  }));
  return { data, nextAfter: data.at(-1)?.id ?? after, hasMore: rows.length > limit };
}

function read(path, query, now) {
  db ??= openStore(config.dbPath, true);
  if (path === '/health') {
    const worker = cache('health', 'worker');
    const healthy = worker !== null && now - worker.heartbeatAt < 15;
    return { healthy, worker, settings: { atrLength: config.length, atrMultiplier: config.multiplier,
      warmupCandles: config.warmup, maxPriceAgeSec: config.maxPriceAge, eventNearPct: config.nearPct } };
  }
  if (path === '/events') return events(query);
  const frame = choice(query, 'timeframe', Object.keys(frames), '1h');
  if (path === '/results') return search(query, now, frame);
  const match = /^\/pools\/([^/]+)(?:\/(candles|supertrend|activity|holders|backtest))?$/.exec(path);
  if (!match) throw missing();
  const [, address, resource] = match;
  if (!addressPattern.test(address)) throw bad('address');
  const row = poolRow(address);
  if (!row) throw missing();
  const pool = describe(row, now);
  if (resource === 'holders') return { address, mint: pool.baseMint, holderCount: pool.holderCount,
    security: pool.security, enrichment: pool.enrichment };
  if (resource === 'activity') {
    const cached = Object.fromEntries(windows.map(window => [window, cache('activity_' + window, address)]));
    const activity = activities(pool, cached, cache('token', pool.baseMint));
    const closed = rowsFor(address, '5m').slice(-72);
    const endAt = closed.length ? closed.at(-1).time + frames['5m'] : null;
    if (closed.length === 72 && endAt - closed[0].time === 21600 && now - endAt <= frames['5m'] + 45) {
      Object.assign(activity.pool['6h'], {
        volumeUsd: closed.reduce((sum, bar) => sum + bar.volume, 0),
        windowEndAt: endAt, source: 'meteora_5m_closed_candles',
      });
    }
    return { address, ...activity };
  }
  if (!resource) {
    const trends = Object.fromEntries(Object.keys(frames).map(key => [key, trend(row, key, config, now, pool)]));
    const target = now - 86400;
    const prior = rowsFor(address, '1h').findLast(bar => {
      const close = bar.time + frames['1h'];
      return close <= target && close > target - frames['1h'];
    });
    const current = trends[frame];
    return { pool, scanner: current, trends,
      poolChange24hPct: current.priceFresh && prior ? (current.price / prior.close - 1) * 100 : null,
      poolChangeBaselineAt: prior ? prior.time + frames['1h'] : null };
  }
  const history = rowsFor(address, frame);
  if (resource === 'backtest') {
    const feeFloor = Math.max(0, (pool.baseFeePct ?? 0) * 100);
    return { address, timeframe: frame, ...backtest(history, frames[frame], {
      warmup: config.warmup, nearPct: number(query, 'nearPct', config.nearPct, 0, 25),
      feeBps: number(query, 'feeBps', Math.max(100, feeFloor), feeFloor, 5000),
      slippageBps: number(query, 'slippageBps', 25, 0, 2500),
      maxBars: number(query, 'maxBars', 12, 1, 100, true),
    }) };
  }
  const before = number(query, 'before', now + 1, 0, Number.MAX_SAFE_INTEGER, true);
  const limit = number(query, 'limit', 250, 1, 500, true);
  const page = history.filter(bar => bar.time < before).slice(-(limit + 1));
  const data = page.slice(-limit).map(bar => resource === 'candles'
    ? { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volumeUsd: bar.volume }
    : { time: bar.time, confirmedAt: bar.time + frames[frame], atr: bar.atr, direction: bar.direction,
      support: bar.direction === 'bullish' ? bar.value : null,
      resistance: bar.direction === 'bearish' ? bar.value : null,
      lastFlipAt: bar.lastFlipAt, warmedUp: bar.count >= config.warmup,
      segment: bar.lastFlipAt ?? bar.time - (bar.count - 1) * frames[frame] });
  return { address, timeframe: frame, priceUnit: 'quote_per_base', baseMint: pool.baseMint, quoteMint: pool.quoteMint,
    ...(resource === 'supertrend' ? { chart: { interpolation: 'step-after', support: 'green', resistance: 'red',
      breakOn: ['segment', 'direction', 'null'] }, atrLength: config.length, multiplier: config.multiplier } : {}),
    data, nextBefore: page.length > limit ? data[0].time : null };
}

parentPort.on('message', ({ id, path, search: params }) => {
  try {
    const now = seconds();
    const result = read(path, new URLSearchParams(params), now);
    parentPort.postMessage({ id, body: { apiVersion: 'v1', asOf: now, ...result } });
  } catch (error) {
    parentPort.postMessage({ id, status: error.status ?? 503,
      body: { apiVersion: 'v1', error: error.status ? error.message : 'scanner_store_unavailable' } });
  }
});
