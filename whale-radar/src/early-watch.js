import filters from '../../src/state/radarAlertFilters.store.js';
import { fetchDiscoveryPage, normalizePool } from '../../src/services/meteora.service.js';
import constants from '../../src/lib/constants.js';
import format from '../../src/lib/format.js';
import { getMeta, setMeta } from './db.js';

export function earlyAssessment(row, options, now = Date.now()) {
  const poolAge = row.poolAgeHours == null ? null : row.poolAgeHours + (now - row.observedAt) / 3600000;
  const tokenAge = row.tokenAgeHours == null ? null : row.tokenAgeHours + (now - row.observedAt) / 3600000;
  const baseline = row.tvl != null && row.tvl >= options.minTvlUsd &&
    ((row.volume5 != null && row.volume5 >= options.minVolume5mUsd) ||
     (row.volume1 != null && row.volume1 >= options.minVolume1hUsd));
  const early = baseline && poolAge != null && poolAge <= options.maxPoolAgeHours &&
    tokenAge != null && tokenAge <= options.maxTokenAgeHours;
  const momentum = row.volumeChange != null && row.volumeChange > options.minVolumeChangePct;
  const organic = row.organicScore != null && row.organicScore >= options.minOrganicScore &&
    row.uniqueTraders != null && row.uniqueTraders >= options.minUniqueTraders;
  const fee = row.feeTvlPct != null && row.feeTvlPct >= options.minFeeTvlPct;
  const fresh = now - row.observedAt <= 360000;
  return { ...row, baseline, early, momentum, organic, fresh,
    confluenceReady: early && momentum && organic && fee && row.security === 'VALID' && fresh };
}

export function earlyPools(db, now = Date.now()) {
  const options = filters.loadConfig().early;
  const complete = getMeta(db, 'early_watch_state') === 'complete';
  return JSON.parse(getMeta(db, 'early_watch') ?? '[]').map(row => earlyAssessment(row, options, now))
    .map(row => complete ? row : { ...row, confluenceReady: false })
    .filter(row => row.baseline && (row.early || row.poolAgeHours == null || row.tokenAgeHours == null))
    .sort((a, b) => Number(b.confluenceReady) - Number(a.confluenceReady) ||
      (b.volumeChange ?? -Infinity) - (a.volumeChange ?? -Infinity));
}

export async function refreshEarlyWatch({ db, signal }, now = Date.now(), discover = fetchDiscoveryPage) {
  const options = filters.loadConfig().early;
  const pools = new Map();
  const windows = [['5m', options.minVolume5mUsd], ['1h', options.minVolume1hUsd]];
  const results = await Promise.allSettled(windows.map(async ([timeframe, minimum]) => {
    const seen = new Set();
    let afterKey;
    do {
      signal?.throwIfAborted();
      const response = await discover({ category: 'new', timeframe, afterKey,
        filterBy: 'is_blacklisted=false && tvl>=' + options.minTvlUsd + ' && volume>=' + minimum });
      if (!Array.isArray(response?.data)) throw new Error('Invalid Early Watch response');
      for (const raw of response.data) {
        const pool = normalizePool({ ...raw, discoveryTimeframe: timeframe });
        if (pool.poolType !== 'dlmm' || !pool.poolAddress) continue;
        const base = format.pickBaseToken(pool.tokenX, pool.tokenY);
        if (!base?.address || constants.QUOTE_MINTS.has(base.address)) continue;
        const previous = pools.get(pool.poolAddress) ?? {};
        const security = pool.isBlacklisted || base.has_mint_authority === true || base.has_freeze_authority === true ||
          pool.top10HolderPct > 40 ? 'REJECT' :
          raw.is_blacklisted === false && base.has_mint_authority === false && base.has_freeze_authority === false &&
          pool.top10HolderPct != null && pool.devBalancePct === 0 && pool.permanentLockPct >= 100 ? 'VALID' : 'UNKNOWN';
        const hours = value => {
          const minutes = format.ageMinutes(value) ?? format.parseIsoAgeMinutes(value);
          return minutes == null ? null : minutes / 60;
        };
        const metrics = { address: pool.poolAddress, name: pool.name, mint: base.address, tvl: pool.tvl,
          poolAgeHours: hours(pool.poolCreatedAt), tokenAgeHours: hours(base.created_at),
          organicScore: pool.organicScore, security, observedAt: now };
        const volume = raw.volume == null || raw.volume === '' ? null : Number(raw.volume);
        pools.set(pool.poolAddress, { ...metrics, ...previous, ...(timeframe === '1h' || !previous.address ? {
          volumeChange: pool.volumeChangePct, uniqueTraders: pool.uniqueTraders,
          feeTvlPct: pool.tvl > 0 && raw.fee != null ? Number(raw.fee) / pool.tvl * 100 : null,
        } : {}), [timeframe === '5m' ? 'volume5' : 'volume1']: Number.isFinite(volume) ? volume : null });
      }
      afterKey = response.has_more ? response.after_key : null;
      if (response.has_more && (!afterKey || seen.has(afterKey))) throw new Error('Early Watch discovery cursor did not advance');
      if (afterKey) seen.add(afterKey);
    } while (afterKey);
  }));
  signal?.throwIfAborted();
  const completed = results.filter(result => result.status === 'fulfilled').length;
  setMeta(db, 'early_watch_state', completed === 2 ? 'complete' : completed ? 'partial' : 'failed');
  if (completed !== 2) throw results.find(result => result.status === 'rejected').reason;
  setMeta(db, 'early_watch', JSON.stringify([...pools.values()]));
  setMeta(db, 'early_watch_at', now);
}
