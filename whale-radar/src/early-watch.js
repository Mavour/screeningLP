import filters from '../../src/state/radarAlertFilters.store.js';
import { fetchDiscoveryPage, normalizePool } from '../../src/services/meteora.service.js';
import constants from '../../src/lib/constants.js';
import format from '../../src/lib/format.js';
import { getMeta, setMeta } from './db.js';

export function earlyAssessment(row, options, now = Date.now()) {
  const poolAge = row.poolAgeHours == null ? null : row.poolAgeHours + (now - row.observedAt) / 3600000;
  const tokenAge = row.tokenAgeHours == null ? null : row.tokenAgeHours + (now - row.observedAt) / 3600000;
  const volume = (options.minVolume5mUsd <= 0 && options.minVolume1hUsd <= 0) ||
    (options.minVolume5mUsd > 0 && row.volume5 >= options.minVolume5mUsd) ||
    (options.minVolume1hUsd > 0 && row.volume1 >= options.minVolume1hUsd);
  const baseline = (options.minTvlUsd <= 0 || row.tvl >= options.minTvlUsd) &&
    (options.minHolders <= 0 || row.holders >= options.minHolders) &&
    (options.minFeeTvlPct <= 0 || row.feeTvlPct >= options.minFeeTvlPct) && volume;
  const early = baseline && (options.maxPoolAgeHours <= 0 || poolAge != null && poolAge <= options.maxPoolAgeHours) &&
    (options.maxTokenAgeHours <= 0 || tokenAge != null && tokenAge <= options.maxTokenAgeHours);
  const momentum = row.volumeChange != null && row.volumeChange > options.minVolumeChangePct;
  const organic = row.organicScore != null && row.organicScore >= options.minOrganicScore &&
    row.uniqueTraders != null && row.uniqueTraders >= options.minUniqueTraders;
  const fee = row.feeTvlPct != null && row.feeTvlPct >= options.minFeeTvlPct;
  const fresh = now - row.observedAt <= 360000;
  return { ...row, baseline, early, momentum, organic, fresh,
    confluenceReady: early && momentum && organic && fee && row.security === 'VALID' && fresh };
}

export function earlyPools(db, now = Date.now(), includeAll = false) {
  const options = filters.loadConfig().early;
  const complete = getMeta(db, 'early_watch_state') === 'complete';
  return JSON.parse(getMeta(db, 'early_watch') ?? '[]').map(row => earlyAssessment(row, options, now))
    .map(row => complete ? row : { ...row, confluenceReady: false })
    .filter(row => includeAll || row.baseline && (row.early || row.poolAgeHours == null || row.tokenAgeHours == null))
    .sort((a, b) => Number(b.confluenceReady) - Number(a.confluenceReady) || Number(b.early) - Number(a.early) ||
      (b.volumeChange ?? -Infinity) - (a.volumeChange ?? -Infinity));
}


export async function refreshEarlyWatch({ db, signal }, now = Date.now(), discover = fetchDiscoveryPage) {
  const queries = ['dlmm', 'dlmm_pro'].flatMap(protocol => ['5m', '1h'].map(timeframe => ({ protocol, timeframe })));
  const results = await Promise.allSettled(queries.map(async ({ protocol, timeframe }) => {
    signal?.throwIfAborted();
    // shortcut: a bounded sample of recent pools per protocol and timeframe, increase with pagination if broader coverage is needed.
    const response = await discover({ category: 'new', timeframe, pageSize: 24,
      filterBy: 'pool_type=' + protocol + ' && is_blacklisted=false' });
    if (!Array.isArray(response?.data)) throw new Error('Invalid Meteora Discovery response');
    return response.data.filter(row => row.pool_type === protocol);
  }));
  signal?.throwIfAborted();
  const complete = results.filter(result => result.status === 'fulfilled').length;
  setMeta(db, 'early_watch_state', complete === queries.length ? 'complete' : complete ? 'partial' : 'failed');
  setMeta(db, 'early_watch_sources', JSON.stringify(queries.map((query, i) => ({
    ...query, status: results[i].status, pools: results[i].value?.length ?? null,
  }))));
  if (!complete) throw results[0].reason;
  const previous = new Map(JSON.parse(getMeta(db, 'early_watch') ?? '[]').map(row => [row.address, row]));
  const pools = new Map();
  const hours = value => {
    const minutes = format.ageMinutes(value) ?? format.parseIsoAgeMinutes(value);
    return minutes == null ? null : minutes / 60;
  };
  for (const [i, result] of results.entries()) {
    if (result.status !== 'fulfilled') continue;
    const { protocol, timeframe } = queries[i];
    for (const raw of result.value) {
      const pool = normalizePool({ ...raw, discoveryTimeframe: timeframe });
      const base = format.pickBaseToken(pool.tokenX, pool.tokenY);
      if (!pool.poolAddress || !base?.address || constants.QUOTE_MINTS.has(base.address)) continue;
      const security = pool.isBlacklisted || base.has_mint_authority === true || base.has_freeze_authority === true ||
        pool.top10HolderPct > 40 ? 'REJECT' :
        raw.is_blacklisted === false && base.has_mint_authority === false && base.has_freeze_authority === false &&
        pool.top10HolderPct != null && pool.devBalancePct === 0 && pool.permanentLockPct >= 100 ? 'VALID' : 'UNKNOWN';
      const prior = pools.get(pool.poolAddress);
      const volume = raw.volume == null || raw.volume === '' ? null : Number(raw.volume);
      const fee = raw.fee == null || raw.fee === '' ? null : Number(raw.fee);
      pools.set(pool.poolAddress, {
        ...prior, address: pool.poolAddress, name: pool.name, mint: base.address, protocol, tvl: pool.tvl,
        poolAgeHours: hours(pool.poolCreatedAt), tokenAgeHours: hours(base.created_at),
        organicScore: pool.organicScore, holders: pool.holders, security, observedAt: now,
        volumeChange: pool.volumeChangePct, uniqueTraders: pool.uniqueTraders,
        feeTvlPct: pool.tvl > 0 && Number.isFinite(fee) ? fee / pool.tvl * 100 : null,
        [timeframe === '5m' ? 'volume5' : 'volume1']: Number.isFinite(volume) ? volume : null,
      });
    }
  }
  if (complete < queries.length) {
    for (const row of previous.values()) {
      if (pools.has(row.address) || now - row.observedAt > 3600000) continue;
      const source = row.protocol ?? 'dlmm';
      if (queries.some((query, i) => query.protocol === source && results[i].status === 'rejected')) pools.set(row.address, row);
    }
  }
  db.transaction(() => {
    setMeta(db, 'early_watch', JSON.stringify([...pools.values()]));
    setMeta(db, 'early_watch_at', now);
  }).immediate();
}
