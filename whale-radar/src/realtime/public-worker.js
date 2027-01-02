import { normalizePool } from '../clients/providers.js';
import { parallel } from '../clients/http.js';
import settings from '../../../src/state/radarAlertFilters.store.js';
import { historicalStatus, smartLpStatus } from '../discovery/smart-lp.js';
import { catchUp } from './catch-up.js';
import { getMeta, latestPools, refreshProfile, savePublicOpening, savePublicPosition, scheduleWallet, setMeta, snapshot, touchWallet } from '../db.js';
import { openingDepositUsd, serializePublicOpening } from '../public-snapshot.js';
import { parseProPositions, PRO_PROGRAM } from '../strategy/dlmm-pro.js';
import { classifyOpeningMarket } from '../opening-market.js';
import { accountOwner, closureEvents, isAddress, parsePositions, PROGRAM } from '../strategy/instructions.js';

export function publicWatchPools(db) {
  const selected = JSON.parse(getMeta(db, 'public_watch_pools') ?? '[]').filter(isAddress);
  const recent = JSON.parse(getMeta(db, 'public_recent_pools') ?? '[]').filter(isAddress);
  const byToken = JSON.parse(getMeta(db, 'public_token_watch_pools') ?? '{}');
  const tokenPools = settings.loadConfig().watch.token.flatMap(mint => byToken[mint] ?? []).filter(isAddress);
  const pro = JSON.parse(getMeta(db, 'early_watch') ?? '[]').filter(row => row.protocol === 'dlmm_pro' && isAddress(row.address))
    .sort((a, b) => (a.poolAgeHours ?? Infinity) - (b.poolAgeHours ?? Infinity)).slice(0, 12).map(row => row.address);
  if (selected.length || recent.length || tokenPools.length || pro.length) {
    return [...new Set([...recent, ...tokenPools, ...selected, ...pro])];
  }
  return latestPools(db).filter(pool => !pool.blacklisted && isAddress(pool.address))
    .sort((a, b) => (b.volume24 ?? 0) - (a.volume24 ?? 0)).slice(0, 12).map(pool => pool.address);
}

export async function refreshRecentPools({ db, providers, signal }) {
  const rows = await providers.recentPools();
  signal?.throwIfAborted();
  setMeta(db, 'public_recent_pools', JSON.stringify(rows.map(row => row.address).filter(isAddress)));
  const tokens = settings.loadConfig().watch.token;
  if (!tokens.length) return;
  const prior = JSON.parse(getMeta(db, 'public_token_watch_pools') ?? '{}');
  const results = await parallel(tokens, 2, mint => providers.recentTokenPools(mint));
  signal?.throwIfAborted();
  const byToken = Object.fromEntries(tokens.map((mint, i) => [
    mint, results[i].value?.map(row => row.address).filter(isAddress) ?? prior[mint] ?? [],
  ]));
  setMeta(db, 'public_token_watch_pools', JSON.stringify(byToken));
}

export function publicWatchAddresses(db) {
  const wallets = db.prepare(`SELECT w.address,w.is_favorite,w.current_rank FROM wallets w WHERE w.is_blacklisted=0 AND
    (w.is_favorite=1 OR w.current_rank IS NOT NULL OR EXISTS (SELECT 1 FROM smart_lp_evaluations e WHERE e.wallet=w.address AND e.status='verified'))
    ORDER BY w.address`).all();
  const { watch, wallet } = settings.loadConfig();
  const observed = db.prepare('SELECT DISTINCT wallet FROM whale_deposits').pluck().all();
  const historical = getMeta(db, 'public_screening_enabled') === '1' ?
    db.prepare("SELECT DISTINCT wallet FROM public_screening WHERE status='historical' AND checked_at>=?").pluck().all(Date.now() - 2 * 86400000)
      .filter(address => historicalStatus(db, address, wallet).qualified) : [];
  const blocked = new Set(db.prepare('SELECT address FROM wallets WHERE is_blacklisted=1').pluck().all());
  return [...new Set([...publicWatchPools(db), ...watch.token, ...watch.wallet.filter(address => !blocked.has(address)),
    ...historical.filter(address => !blocked.has(address)), ...observed.filter(isAddress), ...wallets.filter(row => row.is_favorite ||
    smartLpStatus(db, row.address).status === 'verified' ||
    row.current_rank != null && historicalStatus(db, row.address, wallet).qualified).map(row => row.address).filter(isAddress)])];
}

export function publicLiquidityLogs(logs) {
  return logs.some(line => [PROGRAM, PRO_PROGRAM].some(program => line.startsWith('Program ' + program + ' invoke'))) &&
    logs.some(line => /^Program log: Instruction: (?:OpenPosition|AddLiquidity|RemoveLiquidity|RemoveAllLiquidity|ClosePosition)/.test(line));
}

export async function pollPublicPools(ctx, pools) {
  const results = await parallel(pools, 2, async pool => {
    const key = 'radar-v2-cursor:' + pool;
    await catchUp(ctx, pool, key, { startAt: ctx.startedAt ?? Date.now(), attribute: true });
  });
  const failed = results.filter(row => row.error).length;
  if (failed) ctx.logger.warn({ failed, sampled: pools.length }, 'Some fallback RPC polls failed');
  return pools.length - failed;
}

function savePoolPositionSample(db, wallet, pool, state, observedAt, current) {
  if (current) db.prepare(`INSERT INTO public_pool_refresh VALUES (?,?,?) ON CONFLICT(wallet,pool)
    DO UPDATE SET observed_at=excluded.observed_at`).run(wallet, pool, observedAt);
  const key = 'public_pool_positions:' + wallet + ':' + pool;
  const prior = JSON.parse(getMeta(db, key) ?? 'null');
  if ((prior?.observedAt ?? 0) > observedAt) return;
  const changed = current ? new Map(db.prepare(`SELECT position,max(happened_at) AS at FROM public_activity_events
    WHERE happened_at>=? AND json_extract(detail,'$.pool')=? AND json_extract(detail,'$.wallet')=?
    GROUP BY position`).all(observedAt - 15 * 60000, pool, wallet).map(row => [row.position, row.at])) : null;
  setMeta(db, key, JSON.stringify({
    observedAt, tokenX: state.pool?.tokenX, tokenY: state.pool?.tokenY,
    positions: current ? [...state.positions.values()].map(({ position: p, indexedAt, hasLiquidity, activePrice, currentValueUsd }) => ({
      address: p.position_pubkey, openedAt: p.opened_at, lowerPrice: p.min_price, upperPrice: p.max_price,
      activePrice, inRange: p.in_range, valueSol: p.current_sol, valueUsd: currentValueUsd,
      hasLiquidity: (changed.get(p.position_pubkey) ?? 0) > (indexedAt ?? 0) ? null : hasLiquidity ?? null,
    })) : null,
  }));
}

export async function refreshPublicWallets({ db, providers, logger, signal }, now = Date.now()) {
  const targets = db.prepare(`SELECT candidates.wallet,candidates.pool FROM (
    SELECT wallet,pool FROM whale_deposits
    UNION SELECT p.wallet,p.pool FROM positions p JOIN wallets w ON w.address=p.wallet
      WHERE p.status='open' AND w.is_favorite=1 AND w.is_blacklisted=0
    ) candidates
    LEFT JOIN public_pool_refresh seen ON seen.wallet=candidates.wallet AND seen.pool=candidates.pool
    ORDER BY coalesce(seen.observed_at,0),candidates.wallet,candidates.pool LIMIT 20`).all();
  const results = await parallel(targets, 3, async ({ wallet, pool }) => {
    const state = await providers.openPoolPositions(wallet, pool, now);
    signal?.throwIfAborted();
    db.transaction(() => {
      const previous = db.prepare('SELECT observed_at FROM public_pool_refresh WHERE wallet=? AND pool=?').get(wallet, pool);
      if ((previous?.observed_at ?? 0) > now) return;
      savePoolPositionSample(db, wallet, pool, state, now, true);
      for (const { position } of state.positions.values()) savePublicPosition(db, position);
      refreshProfile(db, wallet, now);
    }).immediate();
  });
  signal?.throwIfAborted();
  const errors = results.filter(result => result.error);
  if (errors.length) logger.warn({ failed: errors.length, sampled: targets.length }, 'Tracked wallet refresh incomplete');
  if (errors.length < targets.length) setMeta(db, 'public_wallets_at', now);
  setMeta(db, 'public_wallets_state', errors.length === 0 ? (targets.length ? 'complete' : 'waiting') :
    errors.length < targets.length ? 'partial' : 'failed');
}

export async function refreshPublicProfiles({ db, providers, referenceOpenPositions, logger, signal }, now = Date.now()) {
  const jobs = db.prepare(`SELECT j.wallet,j.attempts FROM wallet_jobs j JOIN wallets w ON w.address=j.wallet
    WHERE j.due_at<=? AND w.is_blacklisted=0 ORDER BY j.due_at LIMIT 2`).all(now);
  for (const job of jobs) {
    const [open, closed, reference] = await Promise.allSettled([
      providers.openPositions(job.wallet), providers.closedPositions(job.wallet, now - 90 * 86400000),
      referenceOpenPositions?.(job.wallet),
    ]);
    signal?.throwIfAborted();
    const complete = open.status === 'fulfilled' && closed.status === 'fulfilled';
    db.transaction(() => {
      for (const result of [open, closed]) {
        if (result.status === 'fulfilled') {
          for (const row of result.value) savePublicPosition(db, { ...row, last_checked_at: now });
        }
      }
      refreshProfile(db, job.wallet, now);
      if (referenceOpenPositions) {
        const ids = result => result.status === 'fulfilled' ? new Set(result.value.map(row => row.pool + ':' + row.position_pubkey)) : null;
        const indexed = ids(open);
        const comparison = ids(reference);
        setMeta(db, 'public_profile_coverage:' + job.wallet, JSON.stringify({ at: now, meteora: indexed?.size,
          lpAgent: comparison?.size, matched: indexed && comparison ? [...indexed].filter(id => comparison.has(id)).length : null }));
      }
      if (open.status === 'fulfilled') db.prepare('UPDATE wallets SET refreshed_at=? WHERE address=?').run(now, job.wallet);
      if (open.status === 'fulfilled' || closed.status === 'fulfilled') setMeta(db, 'public_profiles_at', now);
      if (complete) db.prepare('DELETE FROM wallet_jobs WHERE wallet=?').run(job.wallet);
      else db.prepare('UPDATE wallet_jobs SET attempts=attempts+1,due_at=? WHERE wallet=?')
        .run(now + Math.min(1800000, 60000 * 2 ** Math.min(job.attempts, 5)), job.wallet);
    }).immediate();
    if (!complete) logger.warn({ wallet: job.wallet, open: open.status, closed: closed.status }, 'Wallet profile refresh incomplete');
  }
}

function persist(ctx, group, state, openings, alertMarket, signature, at, observedAt) {
  const { db, logger } = ctx;
  return db.transaction(() => {
    const previous = db.prepare('SELECT observed_at FROM public_pool_refresh WHERE wallet=? AND pool=?').get(group.wallet, group.pool);
    const existing = db.prepare('SELECT is_blacklisted FROM wallets WHERE address=?').get(group.wallet);
    if (existing?.is_blacklisted) return;
    touchWallet(db, group.wallet, observedAt);
    db.prepare("UPDATE wallets SET validation='public_sample' WHERE address=? AND current_rank IS NULL").run(group.wallet);
    const positions = [...state.positions.values()].map(row => row.position);
    const amount = state.current ? positions.reduce((sum, row) => sum + (row.deposit_usd ?? 0), 0) : null;
    for (const event of openings) {
      savePublicOpening(db, { ...event, depositUsd: amount, alertMarket });
    }
    if (state.pool) snapshot(db, state.pool, observedAt);
    if ((previous?.observed_at ?? 0) > observedAt) return;
    savePoolPositionSample(db, group.wallet, group.pool, state, observedAt, state.current);
    const events = new Map(group.liquidity.map(event => [event.position, event]));
    for (const position of positions) {
      const event = events.get(position.position_pubkey);
      if (event?.kind === 'opened' && event.label) {
        position.strategy_label = event.label;
        position.strategy_source = 'instruction';
        position.confidence = 1;
        position.one_sided = Number(event.amounts.size === 1);
      }
      savePublicPosition(db, position);
    }
    for (const position of group.closures) {
      const prior = db.prepare('SELECT * FROM positions WHERE position_pubkey=?').get(position);
      if (prior?.status === 'open') savePublicPosition(db, {
        position_pubkey: position, status: 'closed', closed_at: at, last_checked_at: observedAt });
    }
    if (group.closures.length) scheduleWallet(db, group.wallet, observedAt);
    refreshProfile(db, group.wallet, observedAt);
    setMeta(db, 'public_last_verified_at', observedAt);
    logger.info({ pool: group.pool, signature, amountUsd: amount, latencyMs: observedAt - at }, 'Public pool deposits verified');
  }).immediate();
}

async function processSignature(ctx, signature, pools) {
  const { db, providers } = ctx;
  const tx = await providers.transaction(signature);
  if (!tx?.blockTime || tx.transaction?.signatures?.[0] !== signature) throw new Error('Confirmed transaction not available');
  if (tx.meta?.err) return false;
  const at = tx.blockTime * 1000;
  const groups = new Map();
  const stored = db.prepare('SELECT wallet,pool FROM positions WHERE position_pubkey=?');
  const addGroup = (wallet, pool) => {
    const key = wallet + ':' + pool;
    if (!groups.has(key)) groups.set(key, { wallet, pool, liquidity: [], closures: [] });
    return groups.get(key);
  };
  const tracked = new Set(publicWatchAddresses(db));
  const tokens = new Set(settings.loadConfig().watch.token);
  const sources = new Set(db.prepare('SELECT address FROM public_inbox_sources WHERE signature=?').pluck().all(signature));
  const watched = (pool, wallet, mints = []) => pools.has(pool) || tracked.has(wallet) || sources.has(pool) ||
    sources.has(wallet) || mints.some(mint => tokens.has(mint) || sources.has(mint));
  const pro = parseProPositions(tx).filter(row => watched(row.pool, row.wallet, row.mints));
  if (pro.length) {
    const market = new Map(JSON.parse(getMeta(db, 'early_watch') ?? '[]').map(row => [row.address, row.name]));
    db.transaction(() => {
      for (const row of pro) {
        if (db.prepare('SELECT is_blacklisted FROM wallets WHERE address=?').get(row.wallet)?.is_blacklisted) continue;
        touchWallet(db, row.wallet, Date.now());
        savePublicOpening(db, { ...row, signature, timestamp: at, poolName: market.get(row.pool) ?? null });
      }
      setMeta(db, 'public_last_verified_at', Date.now());
    }).immediate();
  }
  const parsed = parsePositions(tx, true);
  const closures = closureEvents(tx);
  for (const event of parsed) {
    if (!event.amounts.size) continue;
    const prior = stored.get(event.position);
    const owner = event.owner || (prior?.pool === event.pool ? prior.wallet : null) ||
      closures.find(close => close.position === event.position)?.owner || accountOwner((await providers.account(event.position))?.value);
    if (!owner && watched(event.pool, event.sender, event.mints)) throw new Error('Position owner evidence pending');
    if (isAddress(owner) && watched(event.pool, owner, event.mints)) addGroup(owner, event.pool).liquidity.push(event);
  }
  for (const close of closures) {
    const prior = stored.get(close.position);
    const related = parsed.find(row => row.position === close.position);
    let pool = close.pool || related?.pool || prior?.pool;
    const owner = close.owner || related?.owner || prior?.wallet;
    if (!pool && isAddress(owner) && watched(null, owner)) {
      const adds = await providers.positionAdds(close.position);
      const candidates = new Set((adds ?? []).filter(row => row.userAddress === owner &&
        row.positionAddress === close.position && isAddress(row.poolAddress)).map(row => row.poolAddress));
      if (candidates.size === 1) [pool] = candidates;
      if (!pool) throw new Error('Closed position pool evidence pending');
    }
    if (isAddress(pool) && isAddress(owner) && watched(pool, owner, related?.mints)) {
      addGroup(owner, pool).closures.push(close.position);
    }
  }
  if (!groups.size) return pro.length > 0;
  setMeta(db, 'public_last_liquidity_at', Date.now());
  const rows = await parallel([...groups.values()], 2, async group => {
    const observedAt = Date.now();
    const events = new Map();
    let valuationPending = false;
    for (const event of group.liquidity) {
      const removing = event.kind === 'removed';
      const indexed = await (removing ? providers.positionRemoves(event.position) : providers.positionAdds(event.position))
        .catch(() => null);
      const usd = openingDepositUsd(indexed, signature, event.position, group.pool, group.wallet, removing ? 'remove' : 'add');
      if (usd == null) valuationPending = true;
      const detail = { ...serializePublicOpening(event, group.wallet, signature, at), mints: event.mints };
      const row = events.get(event.position);
      if (row && removing) {
        row.removedUsd = usd;
        row.withdrawalTransfers = detail.transfers;
      }
      else events.set(event.position, { ...detail, removedUsd: removing ? usd : row?.removedUsd ?? null,
        withdrawalTransfers: removing ? detail.transfers : row?.withdrawalTransfers ?? [],
        openingDepositUsd: removing ? null : usd });
    }
    for (const position of group.closures) {
      const row = events.get(position);
      if (row) row.closed = true;
      else events.set(position, { wallet: group.wallet, pool: group.pool, signature, position,
        timestamp: at, kind: 'closed', closed: true });
    }
    const state = { positions: new Map(), pool: null, current: false };
    try {
      const indexed = await providers.openPoolPositions(group.wallet, group.pool, observedAt);
      state.pool = indexed.pool;
      if (!group.liquidity.some(event => indexed.positions.has(event.position) && indexed.positions.get(event.position).indexedAt < at) &&
          !group.closures.some(position => indexed.positions.has(position))) {
        state.positions = indexed.positions;
        state.current = true;
      }
    } catch (error) {
      ctx.logger.warn({ pool: group.pool, reason: error.message }, 'Current position snapshot unavailable');
    }
    const market = state.pool ?? latestPools(db).find(pool => pool.address === group.pool);
    if (!market && providers.marketPool) {
      const raw = await providers.marketPool(group.pool).catch(() => null);
      if (raw?.address === group.pool) state.pool = normalizePool(raw);
    }
    const classification = market ?? state.pool;
    const alertMarket = classification && providers.openingMarkets ? await providers.openingMarkets([classification])
      .then(markets => markets.get(group.pool) ?? null).catch(() => classifyOpeningMarket(classification)) : null;
    persist(ctx, group, state, [...events.values()], alertMarket, signature, at, observedAt);
    if (valuationPending) throw new Error('Meteora has not indexed the transaction amount');
    if (!state.current && group.liquidity.length) throw new Error('Current position snapshot pending');
  });
  if (rows.some(row => row.error)) throw rows.find(row => row.error).error;
  return true;
}

export async function processPublicInbox(ctx, pools = publicWatchPools(ctx.db)) {
  const observedPools = new Set(pools);
  const take = ctx.db.prepare('SELECT * FROM event_inbox WHERE done_at IS NULL AND available_at<=? ORDER BY available_at,received_at LIMIT 12');
  await parallel(take.all(Date.now()), 3, async row => {
    try {
      const matched = await processSignature(ctx, row.signature, observedPools);
      const now = Date.now();
      ctx.db.transaction(() => {
        ctx.db.prepare('UPDATE event_inbox SET done_at=?,last_error=NULL WHERE signature=?').run(now, row.signature);
        setMeta(ctx.db, 'public_last_rpc_processed_at', now);
        if (matched) setMeta(ctx.db, 'public_last_matched_at', now);
      }).immediate();
    } catch (error) {
      const attempts = row.attempts + 1;
      const now = Date.now();
      ctx.db.prepare('UPDATE event_inbox SET attempts=?,available_at=?,last_error=?,done_at=? WHERE signature=?')
        .run(attempts, now + Math.min(300000, 2000 * 2 ** Math.min(attempts, 8)), error.message, null, row.signature);
      if (attempts === 7) ctx.logger.warn({ signature: row.signature, reason: error.message }, 'Public event could not be resolved');
    }
  });
}
