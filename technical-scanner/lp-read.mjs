import { setTimeout as sleep } from 'node:timers/promises';
import { catalogPools } from './lp-catalog.mjs';
import { radarSnapshot, whalesAt } from './lp-whales.mjs';
import { builtins, eventTypes, feePeriods, feesFor, flags, invalid, isPoolAddress, pageScreen,
  presetId, ranges, screenConfig, screenReasons, sorts, trendingWindows, unavailable } from './lp-center.mjs';
import { activities, poolDetails, products, quoteSymbols, windows } from './providers.mjs';
import { aggregate15m, candleWindows, chartSupertrend, extendSeries, frames, normalizeCandles } from './indicator.mjs';
import { encode, openStore, parse } from './store.mjs';

const controllers = new WeakMap();
const missing = () => Object.assign(new Error('not_found'), { status: 404 });
const conflict = message => Object.assign(new Error(message), { status: 409 });
const pageNum = (query, key, fallback, max, min = 0) => {
  const raw = query.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw invalid(key);
  return value;
};
const timestamp = value => Date.parse(value) / 1000;
const age = (value, now) => Number.isFinite(value) && value > 0 && value <= now ? now - value : null;
const fresh = (value, now, ttl) => Number.isFinite(value) && value <= now && now - value <= ttl;
const urlPresent = value => {
  if (typeof value !== 'string') return false;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
};

export function centerReader(db, config, services) {
  if (!controllers.has(db)) controllers.set(db, createReader(db, config, services));
  return controllers.get(db);
}

function createReader(db, config, { cache, poolRow, trend, poolActivity, storedChart }) {
  const record = db.prepare('SELECT payload,updated_at FROM cache WHERE kind=? AND id=?');
  const latestEvent = db.prepare(`SELECT type,detected_at FROM events WHERE pool=? AND frame=? AND detected_at>=?
    AND (? IS NULL OR type=?) AND json_extract(payload,'$.alertUser') IS NULL ORDER BY id DESC LIMIT 1`);
  let radar;
  let radarAt = 0;
  let catalog;
  let catalogAt = -1;
  const trending = new Map();
  let chartBusy = false;
  let chartNext = 0;
  const chartPages = new Map();

  function getRadar(now) {
    if (!radar || now - radarAt >= 15) {
      radar = radarSnapshot(config.radarPath, now);
      radarAt = now;
    }
    return radar;
  }

  function getCatalog(now) {
    if (catalogAt !== now) {
      catalog = catalogPools(key => cache('center_catalog', key));
      trending.clear();
      catalogAt = now;
    }
    return catalog;
  }

  function getTrending(window, now) {
    const base = getCatalog(now);
    if (!trending.has(window)) {
      const rows = catalogPools(key => cache('center_catalog', key), ['trending:' + window]);
      for (const [address, ranked] of rows) {
        const pool = base.get(address);
        if (pool?.product === ranked.product) rows.set(address, { ...ranked, ...pool,
          categories: [...new Set([...pool.categories, 'trending'])] });
      }
      trending.set(window, rows);
    }
    return trending.get(window);
  }

  function catalogMetadata(address, now) {
    return getCatalog(now).get(address) ?? trendingWindows
      .map(window => getTrending(window, now).get(address)).find(Boolean);
  }

  function trendingCoverage(window, product, now) {
    const supported = trendingWindows.includes(window);
    const productsToCheck = product === 'all' ? Object.keys(products) : [product];
    const sources = Object.fromEntries(productsToCheck.map(key => {
      const id = key + ':trending:' + window;
      const last = supported ? cache('center_catalog', id) : null;
      const upstream = supported ? cache('center_health', id) : null;
      const current = fresh(last?.observedAt, now, window === '5m' ? 300 : 900);
      return [key, { status: !supported ? 'unsupported' : !last ? upstream?.status ?? 'pending' :
        !current ? 'stale' : last.pools.length ? 'ok' : 'empty',
      upstreamStatus: upstream?.status ?? null, observedAt: last?.observedAt ?? null,
      count: last?.pools.length ?? 0, capped: last?.capped ?? null }];
    }));
    return { window, supported, source: 'meteora_pool_discovery', sort: 'volume_desc', products: sources };
  }

  function stored(mode, user) {
    return user ? cache('center_' + mode, user) ?? { config: null, presets: {} } : { config: null, presets: {} };
  }

  function effective(mode, state, name) {
    if (!name) return screenConfig(mode, state.config ?? {}, config.nearPct);
    const preset = Object.hasOwn(builtins[mode], name) ? builtins[mode][name] : state.presets[name];
    if (!preset) throw missing();
    return screenConfig(mode, preset, config.nearPct);
  }

  function mutate(mode, user, resource, name, body, method, now) {
    if (!user) throw invalid('user_context');
    if (resource === 'presets' && (!presetId.test(name ?? '') || Object.hasOwn(builtins[mode], name))) {
      throw invalid('preset_id');
    }
    const value = method === 'PUT' ? screenConfig(mode, body, config.nearPct) : null;
    const writer = openStore(config.dbPath);
    try {
      writer.exec('BEGIN IMMEDIATE');
      const kind = 'center_' + mode;
      const existing = writer.prepare('SELECT payload FROM cache WHERE kind=? AND id=?').get(kind, user);
      if (!existing && method === 'PUT' && writer.prepare('SELECT count(*) AS n FROM cache WHERE kind=?').get(kind).n >= config.profileLimit) {
        throw conflict('profile_limit');
      }
      const state = parse(existing?.payload) ?? { config: null, presets: {} };
      if (resource === 'config') state.config = value;
      else if (value) {
        if (!Object.hasOwn(state.presets, name) && Object.keys(state.presets).length >= 20) throw conflict('preset_limit');
        state.presets[name] = value;
      } else {
        if (!Object.hasOwn(state.presets, name)) throw missing();
        delete state.presets[name];
      }
      if (!state.config && !Object.keys(state.presets).length) writer.prepare('DELETE FROM cache WHERE kind=? AND id=?').run(kind, user);
      else writer.prepare(`INSERT INTO cache VALUES (?,?,?,?) ON CONFLICT(kind,id)
        DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`).run(kind, user, encode(state), now);
      writer.exec('COMMIT');
      return resource === 'config' ? { mode, config: effective(mode, state), saved: value !== null }
        : { mode, id: name, config: value };
    } catch (error) {
      writer.exec('ROLLBACK');
      throw error;
    } finally { writer.close(); }
  }

  function describe(metadata, now, period) {
    const tokenRow = record.get('token', metadata.baseMint);
    const rawToken = parse(tokenRow?.payload);
    const token = rawToken?.id === metadata.baseMint && fresh(tokenRow.updated_at, now, 900) &&
      fresh(timestamp(rawToken.updatedAt), now, 900) ? rawToken : null;
    const discovery = cache('discovery', metadata.address);
    const index = fresh(discovery?.observedAt, now, 900) ? discovery : null;
    const pool = poolDetails(metadata, token, index);
    const cached = metadata.productMetrics !== true || !fresh(metadata.observedAt, now, 900)
      ? parse(poolRow(metadata.address)?.metadata) : null;
    const samePool = cached?.address === metadata.address && cached.product === metadata.product &&
      cached.baseMint === metadata.baseMint && cached.quoteMint === metadata.quoteMint;
    const feeMetadata = samePool && cached.productMetrics === true &&
      (metadata.productMetrics !== true || cached.observedAt > metadata.observedAt) ? cached : metadata;
    const freshFee = fresh(feeMetadata.observedAt, now, 900);
    pool.binStepBps = pool.product === 'dlmm' ? feeMetadata.binStepBps ?? null : null;
    pool.tickSpacing = pool.product === 'dlmm-pro' ? feeMetadata.tickSpacing ?? null : null;
    pool.baseFeePct = freshFee ? feeMetadata.baseFeePct ?? null : null;
    pool.dynamicFeePct = freshFee && feeMetadata.productMetrics === true ? feeMetadata.dynamicFeePct ?? null : null;
    pool.totalFeePct = pool.product === 'dlmm-pro' && Number.isFinite(pool.baseFeePct) && Number.isFinite(pool.dynamicFeePct)
      ? pool.baseFeePct + pool.dynamicFeePct : null;
    pool.feeRates = { observedAt: freshFee ? feeMetadata.observedAt : null,
      source: !freshFee ? null : feeMetadata.productMetrics ? 'meteora_product_pools' : 'meteora_pool_discovery',
      dynamicBasis: pool.dynamicFeePct === null ? null : pool.product === 'dlmm-pro' ? 'variable_at_last_swap' : 'provider_reported' };
    const programRow = record.get('center_program', metadata.address);
    const program = fresh(programRow?.updated_at, now, 3600) ? parse(programRow.payload) : null;
    pool.supportsLimitOrders = program ? (program.product === pool.product ? program.supportsLimitOrders : null)
      : pool.product === 'dlmm-pro' && pool.productMetrics === true ? true : null;
    pool.limitOrderSource = program?.product === pool.product ? 'solana_account'
      : pool.supportsLimitOrders ? 'meteora_dlmm_pro_product' : null;
    if (program?.product === pool.product && typeof program.swapsEnabled === 'boolean') {
      pool.swapsEnabled = program.swapsEnabled;
    }
    const dex = cache('center_dex', pool.address);
    const dexFresh = fresh(dex?.observedAt, now, 900) && dex.product === pool.product;
    const fees = feesFor(pool, period, cache('center_sol', quoteSymbols.SOL), now);
    const metrics = Object.fromEntries([...ranges, ...flags].map(key => [key, null]));
    const poolFresh = fresh(pool.observedAt, now, 900);
    Object.assign(metrics, {
      marketCapUsd: token?.mcap ?? (poolFresh ? pool.marketCapUsd : null),
      fdvUsd: token?.fdv ?? (poolFresh ? pool.fdvUsd : null) ?? (dexFresh ? dex.fdvUsd : null),
      poolAgeSec: age(pool.createdAt, now), tokenAgeSec: age(pool.tokenCreatedAt, now) ?? age(timestamp(token?.createdAt), now),
      tvlUsd: (poolFresh ? pool.tvlUsd : null) ?? (dexFresh ? dex.liquidityUsd : null),
      activeLiquidityUsd: pool.activeLiquidityUsd,
      tokenLiquidityUsd: pool.tokenLiquidityUsd, organicScore: pool.organicScore,
      holderCount: token?.holderCount ?? (poolFresh ? pool.holderCount : null),
      poolFeesUsd: fees.pool.usd.status === 'ok' ? fees.pool.usd.value : null, poolFeesSol: fees.pool.sol.value,
      tokenTotalFeesSol: fees.token.value,
      feeTvl24hPct: poolFresh ? pool.feeTvl24hPct : null, binStepBps: pool.binStepBps, tickSpacing: pool.tickSpacing,
      baseFeePct: pool.baseFeePct, dynamicFeePct: pool.dynamicFeePct, totalFeePct: pool.totalFeePct,
      launchpad: pool.launchpad ?? null,
      mintAuthorityDisabled: pool.security.mintAuthorityDisabled,
      freezeAuthorityDisabled: pool.security.freezeAuthorityDisabled,
      devBalancePct: pool.security.devBalancePct,
      hasSocial: token && [token.twitter, token.website, token.telegram].some(urlPresent) ? true : null,
      hasAvatar: token && urlPresent(token.icon) ? true : null,
    });
    const activity = poolActivity(pool, now);
    const tokenActivity = activities(pool, null, token).token;
    const tokenObservedAt = timestamp(rawToken?.updatedAt);
    const rank = metadata.rankingActivity;
    for (const w of windows) {
      const ttl = w === '5m' ? 300 : 900;
      if (rank?.window === w && fresh(rank.observedAt, now, ttl) &&
          (activity[w].status !== 'ok' || rank.observedAt >= activity[w].observedAt)) {
        activity[w] = { ...activity[w], ...rank, source: 'meteora_pool_discovery', status: 'ok' };
      }
      const measured = activity[w];
      const backup = dexFresh ? dex.activity[w] : null;
      const native = measured.status === 'ok';
      metrics['poolVolumeUsd_' + w] = metrics['volumeUsd_' + w] =
        (native ? measured.volumeUsd : null) ?? backup?.volumeUsd ?? null;
      metrics['poolSwapCount_' + w] = metrics['swapCount_' + w] =
        (native ? measured.swapCount : null) ?? backup?.swapCount ?? null;
      metrics['uniqueTraders_' + w] = native ? measured.uniqueTraders : null;
      metrics['buyCount_' + w] = backup?.buyCount ?? null;
      metrics['sellCount_' + w] = backup?.sellCount ?? null;
      metrics['organicVolumeUsd_' + w] = tokenActivity[w].organicVolumeUsd;
      const currentTokenStats = token && fresh(tokenObservedAt, now, ttl) && fresh(tokenRow.updated_at, now, ttl);
      const stats = currentTokenStats ? tokenActivity[w] : null;
      const tokenWindow = {
        tokenVolumeUsd: stats?.volumeUsd ?? null,
        tokenSwapCount: stats?.swapCount ?? null,
        tokenPriceChangePct: stats?.priceChangePct ?? null,
      };
      for (const [field, value] of Object.entries(tokenWindow)) metrics[field + '_' + w] = value;
      tokenActivity[w] = { ...tokenWindow,
        source: 'jupiter_tokens_v2',
        observedAt: rawToken?.id === pool.baseMint && Number.isFinite(tokenObservedAt) ? tokenObservedAt : null,
        status: Object.values(tokenWindow).some(Number.isFinite) ? 'ok' :
          rawToken?.id === pool.baseMint && !currentTokenStats && Number.isFinite(tokenObservedAt) ? 'stale' : 'unavailable' };
    }
    return { pool, metrics, fees, activity, tokenActivity,
      token: { mint: pool.baseMint, avatar: urlPresent(token?.icon) ? token.icon : null,
        socials: Object.fromEntries(['twitter', 'website', 'telegram'].filter(key => urlPresent(token?.[key]))
          .map(key => [key, token[key]])), observedAt: token ? timestamp(token.updatedAt) : null },
      coverage: { pool: { source: pool.productMetrics ? 'meteora_product_pools' : 'meteora_pool_discovery',
        status: poolFresh ? 'ok' : 'stale', observedAt: pool.observedAt },
      dexPaprika: dex ? { ...dex, status: dexFresh ? 'ok' : 'stale' } : {
        status: config.dexEnabled ? 'unavailable' : 'disabled' } } };
  }

  function search(mode, query, now, screen, radar, profile, portfolio, resource) {
    const offset = pageNum(query, 'offset', 0, 10000);
    const limit = pageNum(query, 'limit', 25, 100, 1);
    const mint = query.get('mint');
    if (mint !== null && !isPoolAddress(mint)) throw invalid('mint');
    const event = query.get('event');
    if (event !== null && (mode !== 'limit-order' || !eventTypes.includes(event))) throw invalid('event');
    const whaleOnly = resource === 'whales';
    const watchOnly = resource === 'watchlist';
    const applyFilters = query.get('applyFilters') ?? 'false';
    if (watchOnly && !['true', 'false'].includes(applyFilters)) throw invalid('applyFilters');
    const watched = new Map([...(config.watched ?? []), ...(profile?.watchlist ?? [])].map(item => [item.address, item.product]));
    const monitored = new Map([...(portfolio?.memberships ?? []).map(item => [item.address, item.product]), ...watched]);
    const positions = new Set(portfolio?.memberships?.filter(item => item.kind === 'positions').map(item => item.address));
    const window = screen.lane === 'trending' ? screen.activityWindow : null;
    const universe = mode === 'dlmm' ? (window ? getTrending(window, now) : getCatalog(now))
      : new Map(db.prepare('SELECT address,metadata FROM pools WHERE active=1')
      .all().map(row => [row.address, parse(row.metadata)]));
    const addresses = [...(whaleOnly ? radar.pools : watchOnly ? monitored : universe).keys()];
    const records = [];
    for (const address of addresses) {
      const whales = whalesAt(radar, address, now, whaleOnly || watchOnly);
      if (whaleOnly && !whales.total) continue;
      const row = mode === 'limit-order' || watchOnly ? poolRow(address) : null;
      const metadata = universe.get(address) ?? parse(row?.metadata) ??
        ((whaleOnly || watchOnly) ? catalogMetadata(address, now) ?? parse(poolRow(address)?.metadata) : null);
      const outsideCatalog = !universe.has(address);
      const membership = { watchlisted: watched.has(address), hasPosition: positions.has(address) };
      if (!metadata && watchOnly) {
        if (applyFilters === 'false') records.push({ pool: { address, product: monitored.get(address) ?? null },
          metrics: {}, scanner: null, whales, ...membership, matches: false, outsideCatalog, reasons: [],
          excludedBy: ['pool_metadata_unavailable', 'outside_catalog'] });
        continue;
      }
      if (!metadata && whaleOnly && !mint) {
        records.push({ pool: { address }, metrics: {}, whales, matches: false, excludedBy: ['outside_catalog'], reasons: [] });
        continue;
      }
      if (!metadata || (!watchOnly && mint !== null && metadata.baseMint !== mint)) continue;
      const item = describe(metadata, now, screen.feePeriod);
      const scanner = row && mode === 'limit-order' ? trend(row, screen.timeframe, config, now, item.pool) : null;
      const last = row && scanner ? latestEvent.get(address, screen.timeframe, now - frames[screen.timeframe], event, event) : null;
      const lastEvent = last ? { type: last.type, detectedAt: last.detected_at } : null;
      item.metrics.distancePct = scanner?.fresh && Number.isFinite(scanner.levelDistancePct)
        ? Math.abs(scanner.levelDistancePct) : null;
      item.metrics.whaleCount = whales.total;
      const excludedBy = screenReasons(item.pool, item.metrics, scanner, whales, screen, event && lastEvent);
      if (event && !lastEvent) excludedBy.push('event');
      if (watchOnly && mint !== null && metadata.baseMint !== mint) excludedBy.push('mint');
      const matches = !excludedBy.length;
      if (outsideCatalog) excludedBy.unshift('outside_catalog');
      if (whaleOnly || (watchOnly && (applyFilters === 'false' || matches))) {
        records.push({ ...item, scanner, lastEvent, whales, ...membership,
          matches: matches && (watchOnly || !outsideCatalog), outsideCatalog, excludedBy, reasons: [] });
      } else if (!excludedBy.length) {
        records.push({ ...item, scanner, lastEvent, whales, reasons: [],
          ...membership });
      }
    }
    const result = pageScreen(records, whaleOnly || watchOnly || window ? { ...screen, dedup: 'pool' } : screen, offset, limit);
    return { ...result, data: result.data.map(({ reasons, ...item }) => item), mode, config: screen,
      scope: whaleOnly ? 'whale_radar_active_positions' : watchOnly ? 'monitored_pools' :
        window ? 'meteora_window_volume' : mode === 'dlmm' ? 'bounded_meteora_catalog' : 'technical_scanner',
      considered: addresses.length, ...(window ? { trending: trendingCoverage(window, screen.product, now) } : {}) };
  }

  function alerts(query, now, user, profile, portfolio, screen, radar) {
    const after = pageNum(query, 'after', 0, Number.MAX_SAFE_INTEGER);
    const limit = pageNum(query, 'limit', 50, 200, 1);
    const scope = query.get('scope') ?? 'all';
    if (!['all', 'tracked', 'screen'].includes(scope)) throw invalid('scope');
    const direct = new Set([...(profile?.watchlist ?? []).map(item => item.address),
      ...(portfolio?.memberships ?? []).map(item => item.address)]);
    const data = [];
    if (scope === 'tracked' && !direct.size) return { scope, data, nextAfter: after, hasMore: false };
    const membership = scope === 'all' ? '' :
      scope === 'tracked' ? 'AND pool IN (SELECT value FROM json_each(?))' : 'AND pool NOT IN (SELECT value FROM json_each(?))';
    const ids = scope === 'all' ? [] : [encode([...direct])];
    const batch = db.prepare(`SELECT id,pool,type,frame,detected_at,payload FROM events
      WHERE id>? ${membership}
      AND (json_extract(payload,'$.alertUser') IS NULL OR json_extract(payload,'$.alertUser')=?)
      ORDER BY id LIMIT 501`).all(after, ...ids, user ?? null);
    let cursor = after;
    for (const event of batch.slice(0, 500)) {
      if (data.length >= limit) break;
      cursor = event.id;
      const scanner = parse(event.payload);
      const priority = direct.has(event.pool);
      if (scanner.alertUser && (priority || scanner.alertNearPct !== screen.nearPct)) continue;
      if (!priority) {
        if (event.frame !== screen.timeframe || !screen.events.includes(event.type)) continue;
        if (!scanner.alertUser && ['near_support', 'proximity_exit'].includes(event.type) && screen.nearPct !== config.nearPct) continue;
        const row = poolRow(event.pool);
        if (!row) continue;
        const item = describe(parse(row.metadata), now, screen.feePeriod);
        if (screenReasons(item.pool, item.metrics, scanner, whalesAt(radar, event.pool, now, false), screen, event).length) continue;
      }
      const { alertUser, alertNearPct, ...safe } = scanner;
      data.push({ ...safe, id: event.id, poolAddress: event.pool, type: event.type,
        detectedAt: event.detected_at, priority });
    }
    return { scope, data, nextAfter: cursor, hasMore: (batch.at(-1)?.id ?? cursor) > cursor };
  }

  async function chart(metadata, query, now, withSupertrend) {
    const timeframe = query.get('timeframe') ?? '1h';
    if (!Object.hasOwn(frames, timeframe)) throw invalid('timeframe');
    const before = pageNum(query, 'before', now + 1, now + 1, 1);
    const limit = pageNum(query, 'limit', 100, 200, 1);
    const duration = frames[timeframe];
    const native = timeframe === '15m' ? '5m' : timeframe;
    const end = Math.min(Math.ceil(before / duration) * duration, Math.floor((now - 10) / duration) * duration);
    const key = [metadata.address, timeframe, end, limit, withSupertrend].join(':');
    const base = { address: metadata.address, baseMint: metadata.baseMint, quoteMint: metadata.quoteMint,
      timeframe, priceUnit: 'quote_per_base', source: 'meteora_product_ohlcv', scanner: null };
    const saved = chartPages.get(key);
    if (saved && now - saved.asOf <= 60) return saved;
    if (chartBusy || Date.now() < chartNext) return { ...base, status: 'retry', data: [], nextBefore: null };
    chartBusy = true;
    const abort = new AbortController();
    try {
      const initial = Math.max(0, end - duration * (limit + 1 + (withSupertrend ? config.warmup : 0)));
      const start = Math.max(initial, Math.floor((metadata.createdAt ?? 0) / duration) * duration);
      const requests = [...candleWindows(start, end - 1, frames[native])];
      const rows = (await Promise.all(requests.map(async (segment, i) => {
        if (i) await sleep(i * 100, undefined, { signal: abort.signal });
        const url = new URL(products[metadata.product] + '/pools/' + metadata.address + '/ohlcv');
        for (const [name, value] of Object.entries({ timeframe: native, start_time: segment.start, end_time: segment.end })) {
          url.searchParams.set(name, value);
        }
        const res = await fetch(url, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(1800)]), redirect: 'error' });
        if (!res.ok) {
          if ([429, 503].includes(res.status)) {
            const retry = res.headers.get('retry-after');
            const retryAt = /^\d+$/.test(retry ?? '') ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
            chartNext = Math.max(Date.now() + 10000, retryAt || 0);
          }
          throw new Error('ohlcv_unavailable');
        }
        const result = await res.json();
        if (!Array.isArray(result.data) || result.timeframe !== native) throw new Error('invalid_ohlcv');
        return result.data.filter(bar => bar.timestamp >= segment.keepFrom && bar.timestamp <= segment.end);
      }))).flat();
      const closed = normalizeCandles(rows, frames[native], metadata.inverted)
        .filter(bar => bar.time + frames[native] <= end);
      const bars = timeframe === '15m' ? aggregate15m(closed) : closed;
      const series = withSupertrend ? extendSeries([], bars, duration, config.length, config.multiplier, end) : bars;
      const data = series.slice(-limit).map(bar => ({
        time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volumeUsd: bar.volume,
        ...(withSupertrend ? { supertrend: chartSupertrend(bar, duration, config.warmup) } : {}),
      }));
      const page = { ...base, status: data.length ? 'ok' : 'empty', data,
        ...(withSupertrend ? { supertrend: { source: 'on_demand_closed_candles',
          status: data.at(-1)?.supertrend.warmedUp ? 'ok' : 'insufficient_data',
          atrLength: config.length, multiplier: config.multiplier, warmupCandles: config.warmup } } : {}),
        nextBefore: bars.length > limit ? data[0].time : null, asOf: now };
      chartPages.set(key, page);
      if (chartPages.size > 64) chartPages.delete(chartPages.keys().next().value);
      return page;
    } catch {
      return saved ? { ...saved, status: 'stale' } : { ...base, status: 'unavailable', data: [], nextBefore: null };
    } finally {
      abort.abort();
      chartBusy = false;
      chartNext = Math.max(chartNext, Date.now() + 350);
    }
  }

  return function handle(path, query, now, user, body, method, profile, portfolio) {
    const match = /^\/lp-center(?:\/(dlmm|limit-order))?\/(capabilities|health|config|presets|results|alerts|whales|watchlist|pools)(?:\/([^/]+))?(?:\/(chart|whales))?$/.exec(path);
    if (!match) throw missing();
    const [, mode, resource, id, child] = match;
    if (!mode && !['capabilities', 'health'].includes(resource)) throw missing();
    if (!mode && (id || child)) throw missing();
    if (mode && (['capabilities', 'health'].includes(resource) ||
        (id && !['presets', 'pools'].includes(resource)) || (child && resource !== 'pools'))) throw missing();
    if (resource === 'capabilities') return { ranges, flags, sorts, feePeriods, unavailable,
      activityWindows: windows, trendingWindows,
      presets: Object.fromEntries(Object.entries(builtins).map(([key, presets]) => [key, Object.keys(presets)])),
      quote: Object.keys(quoteSymbols), product: Object.keys(products), timeframe: Object.keys(frames), eventTypes,
      conditional: { poolFeesSol: 'fresh_quote_conversion', poolFeesUsd: 'verified_rolling_periods_only',
        dexPaprika: config.dexEnabled ? 'enabled_sampled' : 'disabled',
        candleValidation: 'incompatible_quote', unknown: null } };
    if (resource === 'health') {
      const coverage = Object.fromEntries(db.prepare("SELECT id,payload FROM cache WHERE kind='center_health'").all()
        .map(row => [row.id, parse(row.payload)]));
      const engine = cache('health', 'worker');
      const { status, observedAt, heartbeatAt, reason } = getRadar(now);
      return { healthy: fresh(engine?.heartbeatAt, now, 15), catalogPools: getCatalog(now).size,
        atrLength: config.length, atrMultiplier: config.multiplier,
        coverage, whaleRadar: { status, observedAt, heartbeatAt, reason } };
    }
    const state = stored(mode, user);
    if (method !== 'GET') return mutate(mode, user, resource, id, body, method, now);
    if (resource === 'config') return { mode, config: effective(mode, state), saved: state.config !== null };
    if (resource === 'presets') {
      if (id) return { mode, id, config: effective(mode, state, id) };
      return { mode, builtins: builtins[mode], custom: state.presets };
    }
    if (resource === 'alerts' && query.has('preset')) throw invalid('preset');
    let screen = effective(mode, state, query.get('preset'));
    if (query.has('activityWindow')) {
      if (mode !== 'dlmm') throw invalid('activityWindow');
      screen = screenConfig(mode, { ...screen, activityWindow: query.get('activityWindow') }, config.nearPct);
    }
    const radar = getRadar(now);
    if (['results', 'whales', 'watchlist'].includes(resource)) return search(mode, query, now, screen, radar, profile, portfolio, resource);
    if (resource === 'alerts' && mode === 'limit-order') return alerts(query, now, user, profile, portfolio, screen, radar);
    if (resource !== 'pools' || !isPoolAddress(id)) throw missing();
    if (child === 'whales') return { address: id, whales: whalesAt(radar, id, now) };
    const row = poolRow(id);
    const metadata = (mode === 'dlmm' ? catalogMetadata(id, now) : null) ?? parse(row?.metadata);
    if (!metadata) throw missing();
    if (child === 'chart') {
      const frame = query.get('timeframe') ?? screen.timeframe ?? '1h';
      if (!Object.hasOwn(frames, frame)) throw invalid('timeframe');
      query.set('timeframe', frame);
      return row && mode === 'limit-order' ? storedChart(id, query) : chart(metadata, query, now, mode === 'dlmm');
    }
    const item = describe(metadata, now, screen.feePeriod);
    return { ...item, whales: whalesAt(radar, id, now),
      scanner: mode === 'limit-order' && row ? trend(row, screen.timeframe, config, now, item.pool) : null };
  };
}
