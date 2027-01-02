import { frames } from './indicator.mjs';
import { windows, products, quoteSymbols, addressPattern } from './providers.mjs';

export const eventTypes = ['near_support', 'support_touch', 'support_break', 'support_reclaim', 'trend_flip', 'proximity_exit'];
export const feePeriods = ['5m', '30m', '1h', '2h', '4h', '12h', '24h', 'lifetime'];
export const trendingWindows = ['5m', '1h', '24h'];
export const ranges = ['marketCapUsd', 'fdvUsd', 'athMarketCapUsd', 'tvlUsd', 'activeLiquidityUsd',
  'tokenLiquidityUsd', 'tokenAgeSec', 'poolAgeSec', 'holderCount', 'organicScore', 'feeTvl24hPct',
  'binStepBps', 'tickSpacing', 'baseFeePct', 'dynamicFeePct', 'totalFeePct', 'tokenTotalFeesSol',
  'poolFeesUsd', 'poolFeesSol', 'top10Pct', 'devBalancePct', 'insiderPct', 'sniperPct', 'bundlerPct',
  ...windows.flatMap(w => ['volumeUsd', 'swapCount', 'poolVolumeUsd', 'poolSwapCount', 'tokenVolumeUsd',
    'tokenSwapCount', 'tokenPriceChangePct', 'buyCount', 'sellCount', 'uniqueTraders', 'organicVolumeUsd']
    .map(key => key + '_' + w))];
export const flags = ['mintAuthorityDisabled', 'freezeAuthorityDisabled', 'blacklistAuthorityDisabled', 'migrated',
  'washTrading', 'hasSocial', 'hasAvatar', 'originalSocial', 'originalAvatar', 'burned', 'devBurned', 'devSoldAll', 'devHolding'];
export const unavailable = ['athMarketCapUsd', 'top10Pct', 'insiderPct', 'sniperPct', 'bundlerPct',
  'tokenTotalFeesSol', 'blacklistAuthorityDisabled', 'migrated', 'washTrading', 'originalSocial',
  'originalAvatar', 'burned', 'devBurned', 'devSoldAll', 'devHolding'];
export const sorts = ['volumeUsd_24h', ...ranges.filter(key => key !== 'volumeUsd_24h'), 'distancePct', 'whaleCount', 'windowVolume'];
export const builtins = {
  dlmm: {
    'top-volume': { lane: 'high-volume' },
    trending: { lane: 'trending', sort: 'windowVolume' },
    'early-coins': { lane: 'early', sort: 'poolAgeSec', direction: 'asc' },
    'low-cap': { lane: 'low-cap', ranges: { marketCapUsd: { max: 3000000 } } },
    farming: { sort: 'feeTvl24hPct' },
    semua: {},
    custom: {},
  },
  'limit-order': { semua: {}, custom: {}, 'top-volume': { sort: 'volumeUsd_24h' } },
};

export const invalid = field => Object.assign(new Error('invalid_' + field), { status: 400 });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const choice = (value, list, field) => { if (!list.includes(value)) throw invalid(field); };
const finite = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
export const within = (value, range) => Number.isFinite(value) &&
  (range.min === undefined || value >= range.min) && (range.max === undefined || value <= range.max);

export function screenConfig(mode, input, defaultNear) {
  const lo = mode === 'limit-order';
  const allowed = ['lane', 'quote', 'product', 'sort', 'direction', 'dedup', 'ranges', 'flags', 'launchpad',
    'feePeriod', 'whale', 'minWhales', ...(lo ? ['timeframe', 'nearPct', 'trend', 'events'] : ['activityWindow'])];
  if (!object(input) || Object.keys(input).some(key => !allowed.includes(key))) throw invalid('config');
  const result = {
    lane: 'all', quote: 'all', product: 'all',
    sort: lo ? 'distancePct' : input.lane === 'trending' ? 'windowVolume' : 'volumeUsd_24h',
    direction: lo ? 'asc' : 'desc', dedup: 'pool', ranges: {}, flags: {}, launchpad: null,
    feePeriod: '24h', whale: 'all', minWhales: 0,
    ...(lo ? { timeframe: '1h', nearPct: defaultNear, trend: 'bullish', events: [...eventTypes] } : { activityWindow: '24h' }),
    ...input,
  };
  choice(result.lane, lo ? ['all'] : ['all', 'high-volume', 'early', 'low-cap', 'trending'], 'lane');
  choice(result.quote, ['all', ...Object.keys(quoteSymbols)], 'quote');
  choice(result.product, ['all', ...Object.keys(products)], 'product');
  choice(result.sort, sorts.filter(key => (lo || key !== 'distancePct') &&
    (result.lane === 'trending' || key !== 'windowVolume')), 'sort');
  choice(result.direction, ['asc', 'desc'], 'direction');
  choice(result.dedup, ['pool', 'mint'], 'dedup');
  choice(result.feePeriod, feePeriods, 'feePeriod');
  choice(result.whale, ['all', 'favourite', 'observed', 'both'], 'whale');
  if (!Number.isInteger(result.minWhales) || !finite(result.minWhales, 0, 10000)) throw invalid('minWhales');
  if (result.launchpad !== null && (typeof result.launchpad !== 'string' || !result.launchpad.trim() ||
      result.launchpad.length > 80)) throw invalid('launchpad');
  if (!object(result.ranges)) throw invalid('ranges');
  for (const [key, bound] of Object.entries(result.ranges)) {
    if (!ranges.includes(key) || !object(bound) || Object.keys(bound).length === 0 ||
        Object.entries(bound).some(([op, value]) => !['min', 'max'].includes(op) ||
          !finite(value, key.startsWith('tokenPriceChangePct_') ? -100 : 0, 1e15)) ||
        bound.min > bound.max) throw invalid(key);
  }
  if (!object(result.flags) || Object.entries(result.flags).some(([key, value]) =>
    !flags.includes(key) || typeof value !== 'boolean')) throw invalid('flags');
  if (lo) {
    choice(result.timeframe, Object.keys(frames), 'timeframe');
    choice(result.trend, ['bullish', 'bearish', 'all'], 'trend');
    if (!finite(result.nearPct, 0, 25)) throw invalid('nearPct');
    if (!Array.isArray(result.events) || result.events.length > eventTypes.length ||
        result.events.some(event => !eventTypes.includes(event))) throw invalid('events');
  } else choice(result.activityWindow, windows, 'activityWindow');
  return result;
}

export function screenReasons(pool, metrics, scanner, whales, config, event) {
  const reasons = [];
  if (config.product !== 'all' && pool?.product !== config.product) reasons.push('product');
  if (!Object.values(quoteSymbols).includes(pool?.quoteMint) ||
      (config.quote !== 'all' && quoteSymbols[config.quote] !== pool.quoteMint)) reasons.push('quote');
  if (config.lane !== 'all' && !pool?.categories?.includes(config.lane)) reasons.push('lane');
  if (config.launchpad !== null && metrics.launchpad !== config.launchpad) reasons.push('launchpad');
  for (const [key, range] of Object.entries(config.ranges)) if (!within(metrics[key], range)) reasons.push(key);
  for (const [key, flag] of Object.entries(config.flags)) if (metrics[key] !== flag) reasons.push(key);
  const { whale, minWhales } = config;
  const count = whale === 'favourite' ? whales.favourite : whale === 'observed' ? whales.observed : whales.total;
  if ((whale !== 'all' || minWhales > 0) &&
      (count === null || count < Math.max(whale === 'all' ? 0 : 1, minWhales))) reasons.push('whale');
  if (config.timeframe) {
    if (pool?.supportsLimitOrders !== true || pool.swapsEnabled === false || pool.blacklisted === true ||
        pool.security?.suspicious === true) reasons.push('limit_order_capability');
    if (!scanner?.fresh || !scanner.direction) reasons.push('supertrend_unavailable');
    else {
      if (config.trend !== 'all' && config.trend !== scanner.direction) reasons.push('trend');
      if (!event && (!Number.isFinite(scanner.levelDistancePct) || Math.abs(scanner.levelDistancePct) > config.nearPct ||
          (scanner.direction === 'bullish' && !scanner.validSupport))) reasons.push('proximity');
    }
  }
  return reasons;
}

export function feesFor(pool, period, sol, now) {
  const scope = 'pool_lp_and_limit_order_makers';
  const amount = pool.feesByPeriodUsd?.[period];
  const fresh = Number.isFinite(pool.observedAt) && pool.observedAt <= now && now - pool.observedAt <= 900;
  const value = Number.isFinite(amount) && amount >= 0 ? amount : null;
  const usd = { value, unit: 'USD', scope, period, source: value === null ? null : 'meteora_product_pools',
    observedAt: value === null ? null : pool.observedAt, status: value === null ? 'unavailable' : fresh ? 'ok' : 'stale' };
  const rateAt = Date.parse(sol?.updatedAt) / 1000;
  const validRate = sol?.id === quoteSymbols.SOL && Number.isFinite(sol.usdPrice) && sol.usdPrice > 0 &&
    rateAt <= now && now - rateAt <= 300 && Math.abs(rateAt - pool.observedAt) <= 300;
  const equivalent = fresh && value !== null && validRate;
  return { pool: { usd, sol: { ...usd, unit: 'SOL', value: equivalent ? value / sol.usdPrice : null,
    status: equivalent ? 'ok' : 'unavailable', equivalent: true,
    conversion: equivalent ? { usdPerSol: sol.usdPrice, timestamp: rateAt, source: 'jupiter_tokens_v2' } : null } },
  token: { value: null, unit: 'SOL', scope: 'token_gmgn_total_fees', period: null,
    source: null, observedAt: null, status: 'unsupported' } };
}

export function pageScreen(records, config, offset, limit) {
  const sort = config.sort === 'windowVolume' ? 'poolVolumeUsd_' + config.activityWindow : config.sort;
  const ordered = records.filter(record => !record.reasons.length).sort((a, b) => {
    const x = a.metrics[sort], y = b.metrics[sort];
    return Number(!Number.isFinite(x)) - Number(!Number.isFinite(y)) ||
      (Number.isFinite(x) && Number.isFinite(y) ? (config.direction === 'asc' ? x - y : y - x) : 0) ||
      a.pool.address.localeCompare(b.pool.address, 'en');
  });
  const seen = new Set();
  const data = config.dedup === 'pool' ? ordered : ordered.filter(({ pool }) => {
    if (seen.has(pool.baseMint)) return false;
    seen.add(pool.baseMint);
    return true;
  });
  return { data: data.slice(offset, offset + limit), total: data.length, offset, limit,
    nextOffset: offset + limit < data.length ? offset + limit : null };
}

export const presetId = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const isPoolAddress = value => typeof value === 'string' && addressPattern.test(value);
