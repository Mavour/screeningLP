import { DatabaseSync } from 'node:sqlite';
import { addressPattern, normalizePool } from './providers.mjs';

const freshFor = 15 * 60;
const unix = value => Number.isFinite(value) && value > 0 ? Math.floor(value / 1000) : null;
const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const supportedStrategies = new Set(['SPOT', 'CURVE', 'BIDASK']);

function positionDetails(item, pair, strategy, wallet, flags, observedAt) {
  const price = value => {
    const valid = positive(value);
    return pair && valid !== null ? positive(pair.inverted ? 1 / valid : valid) : null;
  };
  const lower = price(pair?.inverted ? item.upperPrice : item.lowerPrice);
  const upper = price(pair?.inverted ? item.lowerPrice : item.upperPrice);
  const activePrice = price(item.activePrice);
  const validRange = lower !== null && upper !== null && lower <= upper;
  const offset = bound => validRange && activePrice !== null && Number.isFinite(bound / activePrice)
    ? (bound / activePrice - 1) * 100 : null;
  const source = strategy.strategy_source;
  const label = supportedStrategies.has(strategy.strategy_label) ? strategy.strategy_label : null;
  const inRange = item.inRange === 0 ? false : item.inRange === 1 ? true : null;
  return {
    position: item.address, wallet, ...flags, status: 'active', openedAt: unix(item.openedAt), observedAt, inRange,
    currentValueSol: positive(item.valueSol), currentValueUsd: positive(item.valueUsd),
    strategy: label && ['instruction', 'distribution'].includes(source)
      ? { label, status: source === 'instruction' ? 'verified' : 'estimated', source } : null,
    range: { lowerPrice: validRange ? lower : null, upperPrice: validRange ? upper : null, activePrice,
      lowerDistancePct: offset(lower), upperDistancePct: offset(upper),
      priceUnit: pair?.priceUnit ?? null, baseMint: pair?.baseMint ?? null, quoteMint: pair?.quoteMint ?? null },
  };
}

export function radarSnapshot(path, now) {
  let db;
  const pools = new Map();
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: 150 });
    db.exec('BEGIN');
    const groups = db.prepare(`SELECT roster.pool,roster.wallet,w.is_favorite,observed.wallet IS NOT NULL AS observed,
      live.observed_at AS checked_at,m.value AS sample
      FROM (SELECT DISTINCT wallet,pool FROM positions WHERE status='open') roster
      JOIN wallets w ON w.address=roster.wallet
      LEFT JOIN whale_deposits observed ON observed.pool=roster.pool AND observed.wallet=roster.wallet
      LEFT JOIN public_pool_refresh live ON live.pool=roster.pool AND live.wallet=roster.wallet
      LEFT JOIN metadata m ON m.key='public_pool_positions:' || roster.wallet || ':' || roster.pool
      WHERE w.is_blacklisted=0 AND (w.is_favorite=1 OR observed.wallet IS NOT NULL)`).all();
    const position = db.prepare(`SELECT status,strategy_label,strategy_source FROM positions
      WHERE pool=? AND wallet=? AND position_pubkey=?`);
    for (const row of groups) {
      if (!addressPattern.test(row.pool) || !addressPattern.test(row.wallet)) continue;
      const wallets = pools.get(row.pool) ?? [];
      let sample;
      try { sample = JSON.parse(row.sample ?? 'null'); } catch { sample = null; }
      const observedAt = unix(row.checked_at);
      const verified = sample?.observedAt === row.checked_at && Array.isArray(sample?.positions);
      const flags = { favourite: row.is_favorite === 1, observed: row.observed === 1 };
      const positions = [];
      let incomplete = !verified;
      if (verified) {
        const pair = normalizePool({ address: row.pool, token_x: { address: sample.tokenX },
          token_y: { address: sample.tokenY } }, 'dlmm', observedAt);
        for (const item of sample.positions) {
          if (item.hasLiquidity === false || !addressPattern.test(item.address ?? '')) continue;
          const saved = position.get(row.pool, row.wallet, item.address);
          if (saved?.status !== 'open') continue;
          if (item.hasLiquidity === true) positions.push(positionDetails(item, pair, saved, row.wallet, flags, observedAt));
          else incomplete = true;
        }
      }
      wallets.push({ wallet: row.wallet, ...flags, observedAt, incomplete, positions });
      pools.set(row.pool, wallets);
    }
    const meta = db.prepare('SELECT value FROM metadata WHERE key=?');
    const observedAt = unix(Number(meta.get('public_snapshot_at')?.value));
    const heartbeatAt = unix(Number(meta.get('public_worker_heartbeat')?.value));
    if (observedAt !== null) return { pools, observedAt, heartbeatAt, status: now - observedAt > freshFor ? 'stale' : 'ok' };
    return { pools, observedAt, heartbeatAt, status: 'unknown', reason: 'snapshot_unavailable' };
  } catch {
    return { pools: new Map(), observedAt: null, heartbeatAt: null, status: 'unknown', reason: 'database_unavailable' };
  } finally {
    db?.close();
  }
}

export function whalesAt(snapshot, address, now, includePositions = true) {
  const sampled = snapshot.pools.get(address) ?? [];
  const recent = sampled.filter(group => group.observedAt !== null && group.observedAt <= now &&
    now - group.observedAt <= freshFor);
  const active = recent.filter(group => group.positions.length > 0);
  const pendingWallets = sampled.length - recent.length + recent.filter(group => group.incomplete).length;
  const status = active.length ? 'ok' : pendingWallets ? 'stale' : recent.length ? 'empty'
    : snapshot.status === 'ok' ? 'unknown' : snapshot.status;
  const known = status === 'ok' || status === 'empty';
  return { source: 'whale_radar', status, observedAt: recent.length
    ? Math.max(...recent.map(group => group.observedAt)) : null,
    pendingWallets: sampled.length ? pendingWallets : null,
    favourite: known ? active.filter(group => group.favourite).length : null,
    observed: known ? active.filter(group => group.observed).length : null,
    total: known ? active.length : null,
    ...(includePositions ? {
      wallets: active.map(({ incomplete: _incomplete, ...group }) => group),
      positions: active.flatMap(group => group.positions),
    } : {}),
  };
}
