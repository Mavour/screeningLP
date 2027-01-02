import { parentPort, workerData as config } from 'node:worker_threads';
import { backtest } from './backtest.mjs';
import { centerReader } from './lp-read.mjs';
import { frames, signal } from './indicator.mjs';
import { activities, addressPattern, poolDetails, products, quoteSymbols, windows } from './providers.mjs';
import { encode, openStore, parse, seconds } from './store.mjs';

let db;
const eventTypes = ['near_support', 'support_touch', 'support_break', 'support_reclaim', 'trend_flip', 'proximity_exit'];
const sorts = ['distance', 'volume', 'tvl', 'feeTvl', 'marketCap', 'age', 'organic', 'newest',
  'fdv', 'holders', 'transactions', 'traders', 'baseFee', 'dynamicFee'];
const presets = {
  'high-volume': { category: 'high-volume', sort: 'volume' },
  early: { category: 'early', sort: 'age' },
  'low-cap': { category: 'low-cap', sort: 'volume' },
  watchlist: { category: 'watchlist' },
  positions: { category: 'positions' },
  orders: { category: 'orders' },
};
const filterFields = {
  MarketCapUsd: 'marketCapUsd', FdvUsd: 'fdvUsd', LiquidityUsd: 'activeLiquidityUsd',
  TokenLiquidityUsd: 'tokenLiquidityUsd', TvlUsd: 'tvlUsd', VolumeUsd: 'volume24hUsd',
  FeeTvlPct: 'feeTvl24hPct', BinStepBps: 'binStepBps', TickSpacing: 'tickSpacing', AgeSec: 'ageSec',
  PoolAgeSec: 'ageSec', TokenAgeSec: 'tokenAgeSec', OrganicScore: 'organicScore', Holders: 'holderCount',
  Transactions: 'swapCount', Traders: 'uniqueTraders', BaseFeePct: 'baseFeePct',
  DynamicFeePct: 'dynamicFeePct', StDistancePct: 'stDistancePct',
  ...Object.fromEntries(windows.map(window => ['Volume' + window + 'Usd', 'volume_' + window])),
};
const thresholdKeys = Object.keys(filterFields).flatMap(key => ['min' + key, 'max' + key]);
const profileKeys = new Set([...thresholdKeys, 'mode', 'filter', 'product', 'security', 'sort',
  'sortDirection', 'nearPct', 'newSec', 'limit', 'timeframe', 'mint', 'quote', 'preset', 'category', 'activityWindow']);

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

function poolActivity(pool, now, upstream = {}) {
  const records = Object.fromEntries(windows.map(window => [window, cache('activity_' + window, pool.address)]));
  const result = activities(pool, records, null).pool;
  for (const [window, item] of Object.entries(result)) {
    const record = records[window];
    item.status = record?.status ?? (item.observedAt == null ? 'pending' :
      now - (record?.windowEndAt ?? item.observedAt) > (window === '6h' ? 345 : window === '5m' ? 300 : 900)
        ? 'stale' : 'ok');
    item.source = record?.source ?? (record?.observedAt ? 'meteora_pool_discovery' :
      item.observedAt ? 'meteora_product_pools' : null);
    if (window !== '6h') item.upstreamStatus = upstream['meteora_activity_' + window]?.status ?? 'pending';
    if (record?.windowEndAt) item.windowEndAt = record.windowEndAt;
    if (window === '6h') item.countStatus = 'unsupported';
  }
  return result;
}

function saveProfile(user, body, now) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('profile');
  const { wallet = null, watchlist = [], filters = {} } = body;
  if (wallet !== null && (typeof wallet !== 'string' || !addressPattern.test(wallet))) throw bad('wallet');
  if (!Array.isArray(watchlist) || watchlist.length > 15 || watchlist.some(entry =>
    !entry || !Object.hasOwn(products, entry.product) || typeof entry.address !== 'string' || !addressPattern.test(entry.address))) {
    throw bad('watchlist');
  }
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) || Object.entries(filters).some(([key, value]) =>
    !profileKeys.has(key) || !['string', 'number'].includes(typeof value))) throw bad('filters');
  searchOptions(new URLSearchParams(filters));
  const profile = { wallet, watchlist: [...new Map(watchlist.map(({ product, address }) =>
    [address, { product, address }])).values()], filters, updatedAt: now };
  const writer = openStore(config.dbPath);
  try {
    const count = writer.prepare("SELECT count(*) AS n FROM cache WHERE kind='profile' AND id<>?").get(user).n;
    if (count >= config.profileLimit) throw Object.assign(new Error('profile_limit'), { status: 409 });
    writer.prepare(`INSERT INTO cache VALUES ('profile',?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`)
      .run(user, encode(profile), now);
  } finally {
    writer.close();
  }
  return profile;
}

function describe(row, now) {
  const metadata = parse(row.metadata);
  const token = cache('token', metadata.baseMint);
  const discovery = cache('discovery', row.address);
  const details = poolDetails(metadata, token, discovery);
  return { ...details, watched: Boolean(row.watched), active: Boolean(row.active),
    ageSec: details.createdAt === null ? null : Math.max(0, now - details.createdAt),
    tokenAgeSec: details.tokenCreatedAt === null ? null : Math.max(0, now - details.tokenCreatedAt) };
}

function trend(row, frame, config, now, pool) {
  const stored = pointRow(row.address, frame);
  const result = signal(parse(stored?.point), parse(row.price), frame, config, now);
  if (pool.blacklisted === true || pool.swapsEnabled === false || pool.security.suspicious === true) {
    result.validSupport = false;
  }
  return { ...result, qualifiedAt: parse(stored?.state)?.qualifiedAt ?? null };
}

function searchOptions(query) {
  const preset = choice(query, 'preset', [null, ...Object.keys(presets)], null);
  const defaults = presets[preset] ?? {};
  const frame = choice(query, 'timeframe', Object.keys(frames), '1h');
  const mode = choice(query, 'mode', ['dlmm', 'limit-order'], 'limit-order');
  const view = choice(query, 'filter', ['near', 'support', 'new', 'all'], mode === 'dlmm' || preset ? 'all' : 'near');
  const product = choice(query, 'product', ['all', ...Object.keys(products)], 'all');
  const security = choice(query, 'security', ['any', 'authority-and-lock'], 'any');
  const sort = choice(query, 'sort', sorts, defaults.sort ?? (mode === 'dlmm' ? 'volume' : 'distance'));
  const category = choice(query, 'category', ['all', 'high-volume', 'early', 'low-cap', 'watchlist', 'positions', 'orders'], defaults.category ?? 'all');
  const activityWindow = choice(query, 'activityWindow', windows, '24h');
  const sortDirection = choice(query, 'sortDirection', ['asc', 'desc'], sort === 'age' ? 'asc' : 'desc');
  const nearPct = number(query, 'nearPct', config.nearPct, 0, 25);
  const newSec = number(query, 'newSec', 3600, 60, 86400, true);
  const limit = number(query, 'limit', 25, 1, 100, true);
  const offset = number(query, 'offset', 0, 0, 10000, true);
  const conditions = Object.entries(filterFields).flatMap(([name, field]) => {
    const range = name === 'OrganicScore' ? 100 : 1e15;
    const min = number(query, 'min' + name, null, 0, range);
    const max = number(query, 'max' + name, null, 0, range);
    if (min !== null && max !== null && min > max) throw bad('range_' + name);
    return min === null && max === null ? [] : [{ field, min, max }];
  });
  const mint = query.get('mint');
  const rawQuote = query.get('quote');
  const quote = Object.hasOwn(quoteSymbols, rawQuote) ? quoteSymbols[rawQuote] : rawQuote;
  for (const [key, value] of [['mint', mint], ['quote', quote]]) {
    if (value !== null && !addressPattern.test(value)) throw bad(key);
  }
  return { mode, view, product, security, sort, sortDirection, category, activityWindow, preset,
    nearPct, newSec, limit, offset, conditions, mint, quote, frame };
}

function search(query, now, profile, portfolio) {
  const { mode, view, product, security, sort, sortDirection, category, activityWindow, preset,
    nearPct, newSec, limit, offset, conditions, mint, quote, frame } = searchOptions(query);
  const watched = new Set(profile?.watchlist?.map(entry => entry.address));
  const positions = new Set(portfolio?.memberships?.filter(entry => entry.kind === 'positions').map(entry => entry.address));
  const orders = new Set(portfolio?.memberships?.filter(entry => entry.kind === 'orders').map(entry => entry.address));
  const records = [];
  for (const row of db.prepare('SELECT * FROM pools WHERE active=1').all()) {
    const pool = describe(row, now);
    if ((product !== 'all' && product !== pool.product) || (mint && mint !== pool.baseMint) ||
        (quote && quote !== pool.quoteMint)) continue;
    const watchlisted = pool.watched || watched.has(row.address);
    const hasPosition = positions.has(row.address);
    const hasOrder = orders.has(row.address);
    if (category !== 'all' && !pool.categories?.includes(category) &&
        !(category === 'watchlist' && watchlisted) && !(category === 'positions' && hasPosition) &&
        !(category === 'orders' && hasOrder)) continue;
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
    const activity = poolActivity(pool, now);
    const window = activity[activityWindow];
    const metrics = { ...pool, stDistancePct: scanner.fresh && scanner.levelDistancePct !== null ? Math.abs(scanner.levelDistancePct) : null,
      swapCount: window.status === 'ok' ? window.swapCount : null, uniqueTraders: window.status === 'ok' ? window.uniqueTraders : null,
      ...Object.fromEntries(windows.map(key => ['volume_' + key, activity[key].status === 'ok' ? activity[key].volumeUsd : null])) };
    if (conditions.some(({ field, min, max }) => !Number.isFinite(metrics[field]) ||
        (min !== null && metrics[field] < min) || (max !== null && metrics[field] > max))) continue;
    const includeMembership = profile !== null || category !== 'all' || preset !== null;
    records.push({ pool: { ...pool, ...(includeMembership ? { watchlisted, hasPosition, hasOrder } : {}) }, scanner, metrics,
      priority: includeMembership ? Number(watchlisted || hasPosition || hasOrder) : 0 });

  }
  function rank({ pool, scanner, metrics }) {
    switch (sort) {
      case 'distance': return scanner.validSupport ? scanner.distancePct : null;
      case 'volume': return metrics['volume_' + activityWindow];
      case 'tvl': return pool.tvlUsd ?? null;
      case 'feeTvl': return pool.feeTvl24hPct ?? null;
      case 'marketCap': return pool.marketCapUsd ?? null;
      case 'age': return pool.ageSec;
      case 'organic': return pool.organicScore ?? null;
      case 'newest': return scanner.qualifiedAt ?? null;
      case 'fdv': return pool.fdvUsd;
      case 'holders': return pool.holderCount;
      case 'transactions': return metrics.swapCount;
      case 'traders': return metrics.uniqueTraders;
      case 'baseFee': return pool.baseFeePct;
      case 'dynamicFee': return pool.dynamicFeePct;
    }
  }
  records.sort((a, b) => {
    const x = rank(a), y = rank(b);
    return b.priority - a.priority || Number(!Number.isFinite(x)) - Number(!Number.isFinite(y)) ||
      (Number.isFinite(x) && Number.isFinite(y) ? (sortDirection === 'asc' ? x - y : y - x) : 0) ||
      a.pool.address.localeCompare(b.pool.address);
  });
  return { data: records.slice(offset, offset + limit).map(({ pool, scanner }) => ({ pool, scanner })),
    total: records.length, offset, limit, nextOffset: offset + limit < records.length ? offset + limit : null,
    nearPct, eventNearPct: config.nearPct, mode, filter: view, timeframe: frame, category, preset,
    activityWindow, sort, sortDirection };

}

function events(query) {
  const after = number(query, 'after', 0, 0, Number.MAX_SAFE_INTEGER, true);
  const limit = number(query, 'limit', 50, 1, 200, true);
  const pool = query.get('pool');
  if (pool !== null && !addressPattern.test(pool)) throw bad('pool');
  const type = choice(query, 'type', [null, ...eventTypes], null);
  const frame = choice(query, 'timeframe', [null, ...Object.keys(frames)], null);
  const rows = db.prepare(`SELECT id,pool,type,frame,detected_at,payload FROM events WHERE id > ?
    AND json_extract(payload,'$.alertUser') IS NULL
    AND (? IS NULL OR pool=?) AND (? IS NULL OR type=?) AND (? IS NULL OR frame=?) ORDER BY id LIMIT ?`)
    .all(after, pool, pool, type, type, frame, frame, limit + 1);
  const data = rows.slice(0, limit).map(row => ({
    id: row.id, poolAddress: row.pool, type: row.type, detectedAt: row.detected_at, ...parse(row.payload),
  }));
  return { data, nextAfter: data.at(-1)?.id ?? after, hasMore: rows.length > limit };
}

function read(path, query, now, user, body, method) {
  db ??= openStore(config.dbPath, true);
  const profile = user ? cache('profile', user) : null;
  const cachedPortfolio = user ? cache('profile_pools', user) : null;
  const portfolio = profile?.wallet && profile.wallet === cachedPortfolio?.wallet ? cachedPortfolio : null;
  if (path.startsWith('/lp-center/')) {
    const storedChart = (address, params) => read('/pools/' + address + '/candles', params, seconds(), null, undefined, 'GET');
    return centerReader(db, config, { cache, poolRow, trend, poolActivity, storedChart })(path, query, now, user, body, method, profile, portfolio);
  }
  if (path === '/profile') {
    if (!user) throw bad('user_context');
    if (body !== undefined) return { profile: saveProfile(user, body, now) };
    return { profile, portfolio: portfolio && { statuses: portfolio.statuses, truncated: portfolio.truncated,
      memberships: portfolio.memberships } };
  }
  if (path === '/health') {
    const worker = cache('health', 'worker');
    const healthy = worker !== null && now - worker.heartbeatAt < 15;
    return { healthy, worker, settings: { atrLength: config.length, atrMultiplier: config.multiplier,
      warmupCandles: config.warmup, maxPriceAgeSec: config.maxPriceAge, eventNearPct: config.nearPct } };
  }
  if (path === '/events') return events(query);
  if (path === '/results') {
    const filters = new URLSearchParams(profile?.filters);
    for (const [key, value] of query) filters.set(key, value);
    return search(filters, now, profile, portfolio);
  }
  const frame = choice(query, 'timeframe', Object.keys(frames), '1h');
  const match = /^\/pools\/([^/]+)(?:\/(candles|supertrend|activity|holders|backtest))?$/.exec(path);
  if (!match) throw missing();
  const [, address, resource] = match;
  if (!addressPattern.test(address)) throw bad('address');
  const row = poolRow(address);
  if (!row) throw missing();
  const pool = describe(row, now);
  if (resource === 'holders') return { address, mint: pool.baseMint, holderCount: pool.holderCount,
    status: pool.holderCount === null ? 'unavailable' : now - pool.observedAt > 900 ? 'stale' : 'ok',
    listedHoldersStatus: 'unsupported', security: pool.security, enrichment: pool.enrichment };
  if (resource === 'activity') {
    const token = cache('token', pool.baseMint);
    const activity = activities(pool, null, token);
    const sources = cache('health', 'worker')?.sources ?? {};
    const checkedAt = sources.jupiter?.checkedAt ?? null;
    const updatedAt = Date.parse(token?.updatedAt) / 1000;
    const tokenStatus = token?.status ?? (!token ? 'pending' :
      !Number.isFinite(updatedAt) ? 'timestamp_unavailable' : now - updatedAt > 900 ? 'stale' : 'ok');
    return { address, ...activity, pool: poolActivity(pool, now, sources), tokenStatus,
      tokenUpstreamStatus: sources.jupiter?.status ?? 'pending', tokenSource: 'jupiter_tokens_v2', checkedAt };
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
  const candle = bar => ({ time: bar.time, open: bar.open, high: bar.high, low: bar.low,
    close: bar.close, volumeUsd: bar.volume, priceUsd: null });
  const data = page.slice(-limit).map(bar => {
    const warmedUp = bar.count >= config.warmup && bar.value > 0;
    const direction = warmedUp ? bar.direction : null;
    const st = { time: bar.time, confirmedAt: bar.time + frames[frame], atr: warmedUp ? bar.atr : null,
      value: warmedUp ? bar.value : null, direction, support: direction === 'bullish' ? bar.value : null,
      resistance: direction === 'bearish' ? bar.value : null, lastFlipAt: warmedUp ? bar.lastFlipAt : null,
      warmedUp, segment: bar.time - (bar.count - 1) * frames[frame] };
    return resource === 'candles' ? { ...candle(bar), supertrend: st } : st;
  });
  const observed = cache('candles', frame + ':' + address);
  const scanner = trend(row, frame, config, now, pool);
  const current = observed?.current?.time === Math.floor(now / frames[frame]) * frames[frame]
    ? { ...candle(observed.current), observedAt: observed.currentObservedAt ?? observed.checkedAt } : null;
  return { address, timeframe: frame, priceUnit: 'quote_per_base', baseMint: pool.baseMint, quoteMint: pool.quoteMint,
    source: { provider: 'meteora', product: pool.product, endpoint: '/pools/{address}/ohlcv',
      inverted: pool.inverted, aggregation: frame === '15m' ? '3_closed_5m' : 'native',
      volumeUnit: 'USD', usdPriceStatus: 'unavailable' },
    status: scanner.status, upstreamStatus: observed?.status ?? 'pending',
    current, scanner, checkedAt: observed?.checkedAt ?? null,
    ...(resource === 'supertrend' ? { chart: { interpolation: 'step-after', support: 'green', resistance: 'red',
      breakOn: ['segment', 'direction', 'null'] }, atrLength: config.length, multiplier: config.multiplier } : {}),
    data, nextBefore: page.length > limit ? data[0].time : null };
}

parentPort.on('message', async ({ id, path, search: params, user, body, method }) => {
  try {
    const now = seconds();
    const result = await read(path, new URLSearchParams(params), now, user, body, method);
    parentPort.postMessage({ id, body: { apiVersion: 'v1', asOf: now, ...result } });
  } catch (error) {
    parentPort.postMessage({ id, status: error.status ?? 503,
      body: { apiVersion: 'v1', error: error.status ? error.message : 'scanner_store_unavailable' } });
  }
});
