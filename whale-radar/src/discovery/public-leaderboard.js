import { earlyPools } from '../early-watch.js';
import userSettings from '../../../src/state/radarAlertFilters.store.js';
import { DAY, SOL, USDC } from '../config.js';
import { http, parallel, url } from '../clients/http.js';
import { createProviders } from '../clients/providers.js';
import { getMeta, leaderboard, replaceLeaderboard, savePublicPosition, setMeta, touchWallet } from '../db.js';
import { normalizePosition } from '../public-snapshot.js';
import { isAddress } from '../strategy/instructions.js';
import { enrollWallets, verification } from './leaderboard.js';
import { historicalStatus, smartLpStatus } from './smart-lp.js';
import { closedPerformance, historicalFailures, performancePeriods } from './performance.js';
import { solUsdcPool } from './onchain-history.js';

const endpoint = 'https://dlmm.datapi.meteora.ag';
const emptyActivity = new Map();
const favoriteCheckPrefix = 'public_smart_lp_favorite:';

function favoriteWallets(db) {
  return db.prepare(`SELECT w.address, m.value AS outcome FROM wallets w
    LEFT JOIN metadata m ON m.key=? || w.address
    WHERE w.is_favorite=1 AND w.is_blacklisted=0 ORDER BY w.address`).all(favoriteCheckPrefix)
    .filter(row => isAddress(row.address));
}

export function hasPendingSmartLpFavorites(db) {
  return favoriteWallets(db).some(row => row.outcome == null);
}

export function resetSmartLpFavorite(db, address) {
  db.prepare('DELETE FROM metadata WHERE key=?').run(favoriteCheckPrefix + address);
}

export function publicHistoryProviders(settings, logger, signal, stream) {
  const { candles, positionEvents } = createProviders(settings, logger, signal);
  const request = http('Meteora Smart LP', { rpm: 180, timeout: 8000, retries: 1, signal });
  let solPool;

  async function solUsdAt(bucket) {
    if (!solPool) {
      for (const [x, y] of [[SOL, USDC], [USDC, SOL]]) {
        const result = await request(url(endpoint, '/pools', {
          page_size: 20, sort_by: 'tvl:desc', filter_by: 'token_x=' + x + ' && token_y=' + y,
        }), { ttl: 120000 });
        solPool = solUsdcPool(result.data ?? []);
        if (solPool) break;
      }
    }
    if (!isAddress(solPool?.address)) return null;
    const rows = await candles(solPool.address, '5m', bucket - 300000, bucket - 1000);
    const price = rows.find(row => row.at === bucket - 300000)?.close;
    return price > 0 ? (solPool.token_x.address === SOL ? price : 1 / price) : null;
  }

  async function pages(path, query, field, maxSize) {
    const rows = [];
    for (let page = 1; page <= settings.historyPages; page++) {
      const result = await request(url(endpoint, path, { ...query, page, page_size: maxSize }), { ttl: 120000 });
      if (!Array.isArray(result[field]) || typeof result.hasNext !== 'boolean') throw new Error('Incomplete Meteora ' + field + ' page');
      rows.push(...result[field]);
      if (!result.hasNext) return rows;
    }
    throw new Error('Meteora ' + field + ' page limit reached');
  }

  async function positions(wallet, status, since) {
    const closed = status === 'closed';
    const now = Date.now();
    const daysBack = closed ? Math.max(1, Math.ceil((now - since) / DAY) + 1) : undefined;
    if (daysBack > 365) throw new Error('Meteora history exceeds the 365-day portfolio window');
    const pools = await pages(closed ? '/portfolio' : '/portfolio/open', { user: wallet, days_back: daysBack }, 'pools', 50);
    if (pools.some(pool => !isAddress(pool.poolAddress))) throw new Error('Incomplete Meteora wallet portfolio');
    const distinct = new Map(pools.map(pool => [pool.poolAddress, pool]));
    const found = await parallel([...distinct.values()], 2, async pool => {
      const rows = await pages('/positions/' + pool.poolAddress + '/pnl', { user: wallet, status }, 'positions', 100);
      return rows.flatMap(indexed => {
        const position = normalizePosition(indexed, pool, wallet, emptyActivity, now);
        if (indexed.isClosed !== closed || !isAddress(position.position_pubkey) || (closed && !position.closed_at)) {
          throw new Error('Incomplete Meteora ' + status + ' position');
        }
        if (closed && position.closed_at < since) return [];
        return [{ ...position, indexed, tokens: { tokenX: pool.tokenXMint, tokenY: pool.tokenYMint } }];
      });
    });
    const failure = found.find(result => result.error);
    if (failure) throw failure.error;
    return [...new Map(found.flatMap(row => row.value).map(row => [row.position_pubkey, row])).values()];
  }

  return { closedPositions: (wallet, since) => positions(wallet, 'closed', since),
    openPositions: wallet => positions(wallet, 'open'), candles, positionEvents, solUsdAt,
    signatures: stream.signatures, transaction: stream.transaction };
}

async function reviewHistory(reference, wallet, positions, stats, rules, tolerance) {
  if (historicalFailures(stats, rules).length) return { status: 'not_qualified' };
  if (!reference) return { status: 'insufficient', reason: 'LP Agent cross-check unavailable' };
  const { start, end } = stats;
  try {
    const other = (await reference(wallet, start)).filter(row => row.closed_at >= start && row.closed_at < end);
    const referenceStats = closedPerformance(other, start, end);
    const key = row => row.pool + ':' + row.position_pubkey + ':' + row.closed_at;
    const indexed = new Map(other.map(row => [key(row), row.pnl_sol]));
    const matches = positions.filter(row => row.closed_at >= start && row.closed_at < end)
      .filter(row => Number.isFinite(indexed.get(key(row)))).map(row => [row.pnl_sol, indexed.get(key(row))]);
    const coverage = { meteora: stats.count, lpAgent: referenceStats.count, matched: matches.length };
    if (referenceStats.netSol < 0 || stats.netSol <= 0) {
      return { status: 'not_qualified', reason: 'Negative PnL in at least one provider', coverage };
    }
    if (matches.length !== stats.count || matches.length !== referenceStats.count ||
        referenceStats.unpriced || referenceStats.usdUnpriced) {
      return { status: 'insufficient', reason: 'Closed-position coverage differs between providers', coverage };
    }
    if (historicalFailures(referenceStats, rules).length || Math.abs(stats.winRate - referenceStats.winRate) > 0.10 ||
        verification(matches, stats.count, tolerance) !== 'matched') {
      return { status: 'not_qualified', reason: 'Historical performance differs between providers', coverage };
    }
    return { status: 'matched', coverage };
  } catch {
    return { status: 'insufficient', reason: 'LP Agent cross-check unavailable' };
  }
}

export async function discoverPublicSmartLp({ db, settings, providers, referenceClosedPositions, logger, signal }, now = Date.now()) {
  const sampled = JSON.parse(getMeta(db, 'public_sample_owners') ?? '[]');
  const favorites = new Set(favoriteWallets(db).map(row => row.address));
  const profileSeeds = db.prepare(`SELECT address FROM wallets WHERE current_rank IS NOT NULL
    UNION SELECT wallet AS address FROM smart_lp_evaluations WHERE status='verified'
    UNION SELECT wallet AS address FROM whale_deposits`).pluck().all();
  const blocked = new Set(db.prepare('SELECT address FROM wallets WHERE is_blacklisted=1').pluck().all());
  const early = new Set(earlyPools(db, now).filter(pool => pool.early && pool.security !== 'REJECT').map(pool => pool.address));
  const signals = db.prepare(`SELECT json_extract(detail,'$.wallet') AS wallet,json_extract(detail,'$.pool') AS pool
    FROM public_activity_events WHERE happened_at>=? AND json_extract(detail,'$.openingDepositUsd')>0
    ORDER BY happened_at DESC`).all(now - DAY).filter(row => early.has(row.pool)).map(row => row.wallet);
  const owners = db.prepare(`SELECT address FROM wallets WHERE is_blacklisted=0`).pluck().all();
  const checked = new Map(db.prepare(`SELECT substr(key,12) AS address, json_extract(value,'$.at') AS at,
    json_type(value,'$.review') AS review FROM metadata WHERE key LIKE 'historical:%'`).all().map(row => [row.address, row]));
  const priority = new Set(profileSeeds.filter(wallet => !checked.get(wallet)?.review));
  const candidates = [...new Set([...favorites, ...signals, ...profileSeeds, ...sampled, ...owners])]
    .filter(address => isAddress(address) && !blocked.has(address))
    .sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)) ||
      (checked.get(a)?.at ?? 0) - (checked.get(b)?.at ?? 0)).slice(0, settings.candidates);
  if (!candidates.length) return;
  const source = 'Meteora DLMM Data API';
  const health = { source, windowDays: settings.windowDays, minClosed: settings.minClosed,
    startedAt: now, candidates: candidates.length, measured: 0, incomplete: 0, eligible: null, state: 'running' };
  setMeta(db, 'public_smart_lp_health', JSON.stringify(health));
  const progress = { ...health };
  const rules = userSettings.loadConfig().wallet;
  const start = now - settings.windowDays * DAY;
  const results = await parallel(candidates, settings.concurrency, async wallet => {
    try {
      const positions = await providers.closedPositions(wallet, Math.min(start, now - 90 * DAY));
      const stats = closedPerformance(positions, start, now + 1);
      const review = referenceClosedPositions === undefined ? undefined :
        await reviewHistory(referenceClosedPositions, wallet, positions, stats, rules, settings.pnlTolerance);
      progress.measured++;
      return { positions, stats, review };
    } catch (error) {
      progress.incomplete++;
      throw error;
    } finally {
      if (!signal?.aborted && (progress.measured + progress.incomplete) % 5 === 0) {
        setMeta(db, 'public_smart_lp_health', JSON.stringify(progress));
      }
    }
  });
  signal?.throwIfAborted();
  const failures = results.filter(result => result.error);
  for (const { error } of failures.slice(0, 5)) logger.warn({ reason: error.message }, 'Public Smart LP history incomplete');
  const report = { ...health, measured: candidates.length - failures.length, incomplete: failures.length, finishedAt: Date.now(),
    state: failures.length === candidates.length ? 'retained' : failures.length ? 'partial' : 'complete' };
  db.transaction(() => {
    const currentFavorites = new Set(favoriteWallets(db).map(row => row.address));
    for (const [index, address] of candidates.entries()) {
      const result = results[index];
      const previous = JSON.parse(getMeta(db, 'historical:' + address) ?? 'null');
      touchWallet(db, address, now);
      setMeta(db, 'historical:' + address, JSON.stringify(result.error ?
        { ...previous, at: now, error: true } : { at: now, stats: result.value.stats, review: result.value.review }));
      if (result.value) for (const position of result.value.positions) savePublicPosition(db, { ...position, last_checked_at: now });
      if (favorites.has(address) && currentFavorites.has(address)) {
        const state = historicalStatus(db, address, rules, now);
        setMeta(db, favoriteCheckPrefix + address, result.error ? 'history_unavailable' : state.qualified ? 'eligible' : 'did_not_qualify');
      }
    }
    if (report.measured) {
      const eligible = db.prepare(`SELECT address FROM wallets WHERE is_blacklisted=0`).pluck().all().flatMap(address => {
        const state = historicalStatus(db, address, rules, now);
        if (!state.qualified) return [];
        const { stats } = state;
        return [{ address, pnl: stats.netSol, roi: stats.roi, winRate: stats.winRate, count: stats.priced,
          consistency: stats.positiveWeeks, drawdown: stats.drawdown }];
      }).sort((a, b) => b.consistency - a.consistency || b.roi - a.roi || a.drawdown - b.drawdown ||
        b.count - a.count || a.address.localeCompare(b.address));
      report.eligible = eligible.length;
      const top = eligible.map((row, index) => ({ ...row, rank: index + 1, score: null, size: null, hold: null,
        validation: 'meteora_reconciled' }));
      replaceLeaderboard(db, top, now);
      enrollWallets(db, top.map(row => row.address), 'candidate', now, settings.windowDays);
    }
    setMeta(db, 'public_smart_lp_health', JSON.stringify(report));
  }).immediate();
  logger.info(report, 'Public Smart LP scan finished');
  return report;
}

export function publicSmartLpReport(db, now = Date.now(), includeDiscovery = false) {
  const health = JSON.parse(getMeta(db, 'public_smart_lp_health') ?? 'null');
  if (getMeta(db, 'public_screening_enabled') === '1') {
    const groups = screenedWalletGroups(db, now, {});
    return { health, leaderboardAt: health?.last_checked ?? null, favorites: [],
      wallets: [...groups.verified.rows, ...groups.historical.rows, ...(includeDiscovery ? groups.discovery.rows : [])] };
  }
  const ranked = leaderboard(db);
  const rankedAddresses = new Set(ranked.map(row => row.address));
  const rules = userSettings.loadConfig().wallet;
  const favorites = favoriteWallets(db);
  const favoriteAddresses = new Set(favorites.map(row => row.address));
  const discovery = includeDiscovery ? db.prepare(`SELECT address FROM wallets WHERE is_blacklisted=0 ORDER BY last_seen_at DESC,address`)
    .pluck().all().filter(address => !rankedAddresses.has(address) && !favoriteAddresses.has(address)) : [];
  const outcome = address => {
    const state = historicalStatus(db, address, rules, now);
    const assessment = smartLpStatus(db, address, now);
    return { wallet: address, historical: state.qualified, reasons: state.reasons,
      status: assessment.status === 'observed' && state.stats && !state.qualified ?
        state.stats.unpriced || state.stats.priced < rules.minClosedPositions ? 'insufficient' : 'not_qualified' : assessment.status };
  };
  return { health, leaderboardAt: Number(getMeta(db, 'leaderboard_at')) || null,
    favorites: favorites.filter(row => !rankedAddresses.has(row.address))
      .map(row => ({ ...outcome(row.address), status: row.outcome ?? 'queued', favorite: true })),
    wallets: [...ranked.map(row => ({
      ...outcome(row.address), rank: row.current_rank, score: row.score, pnlSol: row.realized_pnl_sol, roi: row.roi,
      winRate: row.win_rate, closedPositions: row.n_closed, favorite: Boolean(row.is_favorite),
    })), ...discovery.map(outcome)] };
}

export function screenedWalletGroups(db, now, pages) {
  const { month, previous } = performancePeriods(now);
  const base = `WITH categories AS MATERIALIZED (
    SELECT w.address AS wallet,w.is_favorite AS favorite,w.last_seen_at,s.status,s.net,s.indexed,s.reason,
      old.status AS previous,
      CASE WHEN EXISTS (SELECT 1 FROM smart_lp_evaluations e
        WHERE e.wallet=w.address AND e.cohort='candidate' AND e.status='verified'
          AND json_extract(e.evidence,'$.onChain')=1 AND e.ends_at+(e.ends_at-e.starts_at)>@now
          AND NOT EXISTS (SELECT 1 FROM smart_lp_evaluations recent WHERE recent.wallet=e.wallet
            AND recent.starts_at>e.starts_at AND recent.status NOT IN ('pending','verified'))) THEN 'verified'
        WHEN s.status='historical' AND s.checked_at>=@fresh THEN 'historical' ELSE 'discovery' END AS category
    FROM wallets w LEFT JOIN public_screening s ON s.wallet=w.address AND s.month=@month
    LEFT JOIN public_screening old ON old.wallet=w.address AND old.month=@previous
    WHERE w.is_blacklisted=0
  )`;
  const args = { now, fresh: now - 2 * DAY, month: month[0], previous: previous[0] };
  const totals = Object.fromEntries(db.prepare(base + ' SELECT category,count(*) AS total FROM categories GROUP BY category')
    .all(args).map(({ category, total }) => [category, total]));
  const list = db.prepare(base + ` SELECT * FROM categories WHERE category=@category
    ORDER BY CASE WHEN category='discovery' THEN favorite ELSE json_extract(net,'$.positiveWeeks') END DESC,
      json_extract(net,'$.roi') DESC,json_extract(net,'$.drawdown'),json_extract(net,'$.priced') DESC,last_seen_at DESC,wallet
    LIMIT 24 OFFSET @offset`);
  return Object.fromEntries(['verified', 'historical', 'discovery'].map(category => {
    const total = totals[category] ?? 0;
    const page = Math.max(1, Math.min(Math.ceil(total / 24), Number.parseInt(pages[category], 10) || 1));
    const rows = list.all({ ...args, category, offset: (page - 1) * 24 }).map(row => ({
      ...row, historical: category === 'historical', status: category === 'verified' ? 'verified' : row.status ?? 'observed',
      reasons: [row.reason ?? 'Current WITA month is queued'], net: JSON.parse(row.net ?? 'null'), indexed: JSON.parse(row.indexed ?? 'null'),
    }));
    return [category, { rows, total, page }];
  }));
}
