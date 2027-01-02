import { setTimeout as sleep } from 'node:timers/promises';
import constants from '../src/lib/constants.js';

export const products = {
  dlmm: 'https://dlmm.datapi.meteora.ag',
  'dlmm-pro': 'https://dlmm-pro.datapi.meteora.ag',
};
export const discovery = 'https://pool-discovery-api.datapi.meteora.ag';
export const jupiter = 'https://api.jup.ag/tokens/v2';
export const dexPaprika = 'https://api.dexpaprika.com';
export const windows = ['5m', '1h', '6h', '24h'];
export const quoteSymbols = Object.fromEntries(['SOL', 'USDC', 'USDT'].map((symbol, i) =>
  [symbol, [...constants.QUOTE_MINTS][i]]));
export const addressPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const quotes = [...constants.QUOTE_MINTS];
// Stablecoins take precedence over SOL when both sides are recognized quotes.
quotes.push(quotes.shift());

export function provider({ fetcher = fetch, now = Date.now, delay = sleep, key, dexKey } = {}) {
  const gates = new Map();
  return async function get(base, path, query = {}) {
    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const interval = base === jupiter ? (key ? 1100 : 2200)
      : base === dexPaprika ? (dexKey ? 2100 : 4100) : 250;
    let gate = gates.get(base);
    if (!gate) gates.set(base, gate = { next: 0, blocked: 0, failures: 0 });
    const backoffError = () => Object.assign(new Error('upstream_backoff'),
      { retryAt: gate.blocked, upstreamStatus: gate.status });
    if (gate.blocked > now()) throw backoffError();
    while (gate.next > now()) await delay(gate.next - now());
    if (gate.blocked > now()) throw backoffError();
    gate.next = now() + interval;
    try {
      const res = await fetcher(url, {
        signal: AbortSignal.timeout(8000), redirect: 'error',
        headers: base === jupiter && key ? { 'x-api-key': key }
          : base === dexPaprika && dexKey ? { Authorization: dexKey } : {},
      });
      if (!res.ok) {
        const retry = res.headers.get('retry-after');
        const headerMs = retry === null ? 0
          : /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now();
        throw Object.assign(new Error(`upstream_http_${res.status}`), { status: res.status, headerMs });
      }
      const data = await res.json();
      const remaining = res.headers.get('x-ratelimit-remaining');
      if (remaining !== null && Number(remaining) <= 2) gate.next = Math.max(gate.next, now() + 10000);
      if (gate.blocked <= now()) gate.failures = 0;
      return data;
    } catch (error) {
      if (!error.status || [401, 402, 403, 429].includes(error.status) || error.status >= 500) {
        gate.failures++;
        const backoff = Math.min(60000, 1000 * 2 ** Math.min(6, gate.failures));
        gate.blocked = Math.max(gate.blocked, now() + Math.max(backoff, error.headerMs || 0));
        gate.status = sourceStatus(error);
      }
      throw error;
    }
  };
}

const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const bool = value => typeof value === 'boolean' ? value : null;
const unix = value => numeric(value) === null ? null : Math.floor(value > 1e12 ? value / 1000 : value);

export function sourceStatus(error) {
  if (error.upstreamStatus) return error.upstreamStatus;
  if ([401, 403].includes(error.status)) return 'auth_error';
  if (error.status === 429) return 'rate_limited';
  if (error.status === 402) return 'quota_exhausted';
  if (error.status === 404) return 'not_found';
  if ([405, 501].includes(error.status)) return 'unsupported';
  if (['TimeoutError', 'AbortError'].includes(error.name)) return 'timeout';
  return error.status ? 'http_error' : 'request_or_data_error';
}

export function normalizePool(row, product, now) {
  const x = row.token_x;
  const y = row.token_y;
  if (![row.address, x?.address, y?.address].every(value => addressPattern.test(value ?? '')) ||
      x.address === y.address || !Object.hasOwn(products, product)) return null;
  const xRank = quotes.indexOf(x.address);
  const yRank = quotes.indexOf(y.address);
  const inverted = xRank >= 0 && (yRank < 0 || xRank < yRank);
  const base = inverted ? y : x;
  const quote = inverted ? x : y;
  const poolPrice = numeric(row.current_price);
  return {
    address: row.address, name: row.name ?? null, product, tokenX: x.address, tokenY: y.address,
    baseMint: base.address, quoteMint: quote.address, inverted, priceUnit: 'quote_per_base',
    poolIndexPrice: poolPrice > 0 ? (inverted ? 1 / poolPrice : poolPrice) : null,
    tokenIndexPriceUsd: numeric(base.price),
    marketCapUsd: numeric(base.market_cap), holderCount: numeric(base.holders),
    fdvUsd: numeric(base.fdv), tokenCreatedAt: unix(base.created_at),
    tvlUsd: numeric(row.tvl), volume24hUsd: numeric(row.volume?.['24h']),
    fees24hUsd: numeric(row.fees?.['24h']), feeTvl24hPct: numeric(row.fee_tvl_ratio?.['24h']),
    baseFeePct: numeric(row.pool_config?.base_fee_pct),
    dynamicFeePct: numeric(row.dynamic_fee_pct),
    launchpad: typeof row.launchpad === 'string' && row.launchpad ? row.launchpad : null,
    productMetrics: !row.lookup_only,
    feesByPeriodUsd: row.lookup_only ? null : Object.fromEntries(['5m', '30m', '1h', '2h', '4h', '12h', '24h']
      .map(period => [period, numeric(row.fees?.[period])])),
    binStepBps: numeric(row.pool_config?.bin_step), tickSpacing: numeric(row.pool_config?.tick_spacing),
    createdAt: unix(row.created_at), observedAt: now,
    blacklisted: bool(row.is_blacklisted), swapsEnabled: bool(row.swap_enabled),
    freezeAuthorityDisabled: bool(base.freeze_authority_disabled),
    volume: Object.fromEntries(windows.map(window => [window, numeric(row.volume?.[window])])),
  };
}

export function activities(pool, windowsByPool, token) {
  const makeWindow = (item, poolVolume = null, poolUnique = null, poolCount = null) => ({
    volumeUsd: poolVolume ?? (Number.isFinite(item?.buyVolume) && Number.isFinite(item?.sellVolume)
      ? item.buyVolume + item.sellVolume : null),
    buyVolumeUsd: numeric(item?.buyVolume), sellVolumeUsd: numeric(item?.sellVolume),
    buyCount: numeric(item?.numBuys), sellCount: numeric(item?.numSells),
    swapCount: poolCount ?? (Number.isFinite(item?.numBuys) && Number.isFinite(item?.numSells)
      ? item.numBuys + item.numSells : null),
    uniqueTraders: numeric(item?.numTraders) ?? poolUnique,
    organicBuyVolumeUsd: numeric(item?.buyOrganicVolume), organicSellVolumeUsd: numeric(item?.sellOrganicVolume),
    organicVolumeUsd: Number.isFinite(item?.buyOrganicVolume) && Number.isFinite(item?.sellOrganicVolume)
      ? item.buyOrganicVolume + item.sellOrganicVolume : null,
  });
  return {
    pool: Object.fromEntries(windows.map(window => {
      const data = windowsByPool?.[window];
      return [window, {
        ...makeWindow(null, numeric(data?.volume) ?? pool.volume[window],
          numeric(data?.unique_traders), numeric(data?.swap_count)),
        observedAt: data?.observedAt ?? (pool.volume[window] !== null ? pool.observedAt : null),
      }];
    })),
    token: Object.fromEntries(windows.map(window => {
      const stats = token?.['stats' + window];
      return [window, { ...makeWindow(stats), priceChangePct: numeric(stats?.priceChange) }];
    })),
    tokenMint: pool.baseMint, tokenUpdatedAt: token?.updatedAt ?? null,
    tokenOrganicScore: numeric(token?.organicScore),
  };
}

export function poolDetails(pool, token, discoveryRow) {
  const row = discoveryRow?.base;
  const audit = token?.audit;
  const authority = value => typeof value === 'boolean' ? !value : null;
  return {
    ...pool,
    marketCapUsd: numeric(token?.mcap) ?? pool.marketCapUsd,
    fdvUsd: numeric(token?.fdv) ?? numeric(row?.fdv) ?? pool.fdvUsd ?? null,
    tokenCreatedAt: unix(row?.created_at) ?? pool.tokenCreatedAt ?? null,
    tokenLiquidityUsd: numeric(token?.liquidity),
    activeLiquidityUsd: numeric(discoveryRow?.activeTvl),
    holderCount: numeric(token?.holderCount) ?? pool.holderCount,
    organicScore: numeric(token?.organicScore) ?? numeric(row?.organic_score),
    tokenChange24hPct: numeric(token?.stats24h?.priceChange),
    security: {
      mintAuthorityDisabled: bool(audit?.mintAuthorityDisabled) ?? authority(row?.has_mint_authority),
      freezeAuthorityDisabled: bool(audit?.freezeAuthorityDisabled) ?? pool.freezeAuthorityDisabled ??
        authority(row?.has_freeze_authority),
      topHoldersPct: numeric(audit?.topHoldersPercentage) ?? numeric(row?.top_holders_pct),
      devBalancePct: numeric(audit?.devBalancePercentage) ?? numeric(row?.dev_balance_pct),
      suspicious: audit?.isSus === true ? true : null, verified: bool(token?.isVerified),
      permanentlyLockedPct: numeric(discoveryRow?.lockedPct),
      vestingLockedPct: numeric(discoveryRow?.vestingPct),
      listedHolders: null, sellSimulation: null, deployerDumped: null, rugRiskScore: null,
    },
    enrichment: { jupiterUpdatedAt: token?.updatedAt ?? null, meteoraDiscoveryObservedAt: discoveryRow?.observedAt ?? null },
  };
}
