import { DatabaseSync } from 'node:sqlite';
import { addressPattern } from './providers.mjs';

const freshFor = 15 * 60;

export function radarSnapshot(path, now) {
  let db;
  const pools = new Map();
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: 150 });
    const rows = db.prepare(`SELECT p.pool,p.position_pubkey,p.wallet,p.opened_at,p.in_range,p.current_sol,p.last_checked_at,
      w.is_favorite, observed.wallet IS NOT NULL AS observed
      FROM positions p JOIN wallets w ON w.address=p.wallet
      LEFT JOIN whale_deposits observed ON observed.pool=p.pool AND observed.wallet=p.wallet
      WHERE p.status='open' AND w.is_blacklisted=0 AND (w.is_favorite=1 OR observed.wallet IS NOT NULL)`).all();
    const last = db.prepare("SELECT value FROM metadata WHERE key='public_snapshot_at'").get();
    const heartbeat = db.prepare("SELECT value FROM metadata WHERE key='public_worker_heartbeat'").get();
    const observedAt = last && +last.value > 0 ? Math.floor(+last.value / 1000) : null;
    const heartbeatAt = heartbeat && +heartbeat.value > 0 ? Math.floor(+heartbeat.value / 1000) : null;
    for (const row of rows) {
      if (!addressPattern.test(row.pool) || !addressPattern.test(row.wallet) ||
          !addressPattern.test(row.position_pubkey)) continue;
      const positions = pools.get(row.pool) ?? [];
      positions.push({ position: row.position_pubkey, wallet: row.wallet, favourite: row.is_favorite === 1,
        observed: row.observed === 1, openedAt: row.opened_at === null ? null : Math.floor(row.opened_at / 1000),
        observedAt: Math.floor(row.last_checked_at / 1000), currentValueSol: row.current_sol,
        inRange: row.in_range === null ? null : row.in_range === 1 });
      pools.set(row.pool, positions);
    }
    if (observedAt !== null) return { pools, observedAt, heartbeatAt, status: now - observedAt > freshFor ? 'stale' : 'ok' };
    return { pools, observedAt, heartbeatAt, status: 'unknown', reason: 'snapshot_unavailable' };
  } catch {
    return { pools, observedAt: null, heartbeatAt: null, status: 'unknown', reason: 'database_unavailable' };
  } finally {
    db?.close();
  }
}

export function whalesAt(snapshot, address, now) {
  const positions = (snapshot.pools.get(address) ?? []).map(position => ({
    ...position, status: position.observedAt <= now && now - position.observedAt <= freshFor ? 'active' : 'stale',
  }));
  const active = positions.filter(position => position.status === 'active');
  const count = predicate => new Set(active.filter(predicate).map(position => position.wallet)).size;
  const status = active.length ? 'ok' : positions.length ? 'stale' : snapshot.status === 'ok' ? 'empty' : snapshot.status;
  const known = status === 'ok' || status === 'empty';
  return { source: 'whale_radar', status, observedAt: active.length
    ? Math.max(...active.map(position => position.observedAt)) : snapshot.observedAt,
    favourite: known ? count(position => position.favourite) : null,
    observed: known ? count(position => position.observed) : null,
    total: known ? count(() => true) : null, positions };
}
