import filters from '../../src/state/radarAlertFilters.store.js';
import { fetchDiscoveryPage, normalizePool } from '../../src/services/meteora.service.js';
import constants from '../../src/lib/constants.js';
import format from '../../src/lib/format.js';
import { getMeta, setMeta } from './db.js';
import { feeTvlRatio } from './config.js';
import { historicalStatus, smartLpStatus } from './discovery/smart-lp.js';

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
  const { early: options, wallet } = filters.loadConfig();
  const complete = getMeta(db, 'early_watch_state') === 'complete';
  const observations = db.prepare(`SELECT p.pool,w.address AS wallet,'active' AS activity FROM positions p JOIN wallets w ON w.address=p.wallet
    WHERE p.status='open' AND p.last_checked_at>=? AND w.is_blacklisted=0
    UNION SELECT json_extract(e.detail,'$.pool'),w.address,
      CASE WHEN coalesce(json_extract(e.detail,'$.closed'),0)=1 OR json_extract(e.detail,'$.kind')='closed'
        THEN 'exited' ELSE 'opening' END FROM public_activity_events e
    JOIN wallets w ON w.address=json_extract(e.detail,'$.wallet') WHERE w.is_blacklisted=0 AND e.happened_at>=?
      AND (coalesce(json_extract(e.detail,'$.kind'),'opened') IN ('opened','closed')
        OR json_extract(e.detail,'$.closed')=1)`).all(now - 15 * 60000, now - 3600000);
  const assessed = new Map();
  const byPool = new Map();
  for (const observation of observations) {
    if (!assessed.has(observation.wallet)) assessed.set(observation.wallet, smartLpStatus(db, observation.wallet, now).status === 'verified' ||
      historicalStatus(db, observation.wallet, wallet, now).qualified);
    if (!assessed.get(observation.wallet)) continue;
    if (!byPool.has(observation.pool)) byPool.set(observation.pool, { active: new Set(), opening: new Set(), exited: new Set() });
    byPool.get(observation.pool)[observation.activity].add(observation.wallet);
  }
  const sampled = JSON.parse(getMeta(db, 'early_watch') ?? '[]');
  const known = new Set(sampled.map(row => row.address));
  for (const { detail } of db.prepare(`SELECT detail FROM public_activity_events WHERE happened_at>=?
    AND coalesce(json_extract(detail,'$.kind'),'opened')='opened' ORDER BY happened_at DESC`).all(now - 3600000)) {
    const event = JSON.parse(detail);
    if (known.has(event.pool)) continue;
    known.add(event.pool);
    sampled.push({ address: event.pool, name: event.poolName, mint: event.alertMarket?.mint, protocol: event.protocol,
      observedAt: event.timestamp, security: 'UNKNOWN', coverage: 'on_chain_only' });
  }
  return sampled.map(row => earlyAssessment(row, options, now))
    .map(row => {
      const activity = byPool.get(row.address);
      const smartWhales = new Set([...activity?.active ?? [], ...activity?.opening ?? []]).size;
      return { ...row, smartWhales, activeWhales: activity?.active.size ?? 0, recentOpenings: activity?.opening.size ?? 0,
        exitedWhales: [...activity?.exited ?? []].filter(wallet => !activity.active.has(wallet)).length,
        early: row.early && smartWhales > 0,
        confluenceReady: complete && row.confluenceReady && smartWhales > 0 };
    })
    .filter(row => includeAll || row.early)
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
      const ratio = feeTvlRatio(fee, pool.tvl);
      const feePct = ratio == null ? null : ratio * 100;
      pools.set(pool.poolAddress, {
        ...prior, address: pool.poolAddress, name: pool.name, mint: base.address, protocol, tvl: pool.tvl,
        poolAgeHours: hours(pool.poolCreatedAt), tokenAgeHours: hours(base.created_at),
        organicScore: pool.organicScore, holders: pool.holders, security, observedAt: now,
        volumeChange: pool.volumeChangePct, uniqueTraders: pool.uniqueTraders,
        ['feeTvlPct' + timeframe]: feePct,
        feeTvlPct: timeframe === '1h' ? feePct : prior?.feeTvlPct ?? null,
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
