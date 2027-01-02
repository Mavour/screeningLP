import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { addressPattern, products } from './providers.mjs';

export function settings(env = process.env) {
  const number = (name, fallback, min, max, integer = true) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw new Error(`Invalid ${name}`);
    }
    return value;
  };
  const length = number('SCANNER_ATR_LENGTH', 10, 2, 50);
  const multiplier = number('SCANNER_ATR_MULTIPLIER', 3, 0.1, 20, false);
  const nearPct = number('SCANNER_NEAR_PCT', 5, 0.15, 25, false);
  const watched = (env.SCANNER_WATCH_POOLS ?? '').split(',').filter(Boolean).map(entry => {
    const [product, address, extra] = entry.trim().split(':');
    if (extra !== undefined || !Object.hasOwn(products, product) || !addressPattern.test(address ?? '')) {
      throw new Error('Invalid SCANNER_WATCH_POOLS entry');
    }
    return { address, product };
  });
  if (watched.length > 40) throw new Error('SCANNER_WATCH_POOLS supports at most 40 entries');
  return {
    dbPath: resolve(env.SCANNER_DB ?? 'data/technical-scanner.sqlite'),
    port: number('SCANNER_PORT', 9012, 1024, 65535),
    length, multiplier, nearPct, warmup: Math.max(100, length * 5),
    maxPriceAge: number('SCANNER_MAX_PRICE_AGE_SEC', 600, 300, 1800),
    pageSize: number('SCANNER_POOL_COUNT_PER_PRODUCT', 25, 1, 60),
    discoveryPages: number('SCANNER_DISCOVERY_PAGES', 3, 2, 5),
    segmentSize: number('SCANNER_SEGMENT_SIZE', 20, 5, 40),
    historyBars: number('SCANNER_HISTORY_BARS', 300, Math.max(100, length * 5) + 25, 600),
    profileLimit: number('SCANNER_PROFILE_LIMIT', 12, 1, 30),
    scanWorkers: number('SCANNER_CONCURRENCY', 3, 2, 6),
    minVolume: number('SCANNER_MIN_DISCOVERY_VOLUME_USD', 50000, 0, 1e12),
    watched, rpcWs: env.SCANNER_RPC_WS_URL, jupiterKey: env.SCANNER_JUPITER_API_KEY,
    radarPath: resolve(env.SCANNER_RADAR_DB ?? 'whale-radar/data/radar.sqlite'),
    dexEnabled: env.SCANNER_DEXPAPRIKA === '1',
    dexKey: env.DEXPAPRIKA_API_KEY?.trim(),
    rpcHttp: env.SCANNER_RPC_HTTP_URL,
    key: `v2/${length}/${multiplier}`,
  };
}

export function openStore(dbPath, readOnly = false) {
  if (!readOnly) mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly });
  db.exec('PRAGMA busy_timeout=1500');
  const applicationId = 0x46545343; // FTSC
  const diskId = db.prepare('PRAGMA application_id').get().application_id;
  if (diskId !== applicationId && (readOnly || diskId !== 0 ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get())) {
    db.close();
    throw new Error('SCANNER_DB must point to a Technical Scanner database or a new file');
  }
  if (!readOnly) db.exec(`
    PRAGMA journal_mode=WAL;
    BEGIN IMMEDIATE;
    PRAGMA application_id=1179931459;
    CREATE TABLE IF NOT EXISTS pools (
      address TEXT PRIMARY KEY, active INTEGER NOT NULL, watched INTEGER NOT NULL,
      metadata TEXT NOT NULL, price TEXT, observed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS frames (
      pool TEXT NOT NULL, frame TEXT NOT NULL, config TEXT NOT NULL,
      history TEXT NOT NULL, state TEXT, point TEXT,
      PRIMARY KEY (pool, frame, config)
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pool TEXT NOT NULL, type TEXT NOT NULL, frame TEXT NOT NULL, detected_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scanner_events_by_pool ON events (pool, id);
    CREATE TABLE IF NOT EXISTS cache (
      kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (kind, id)
    );
    COMMIT;
  `);
  return db;
}

export const parse = value => value == null ? null : JSON.parse(value);
export const encode = value => value == null ? null : JSON.stringify(value);
export const seconds = () => Math.floor(Date.now() / 1000);

export function writeFrame(db, address, frame, key, history, state, point, events, detectedAt, payload, expected) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const saved = db.prepare('SELECT state,point FROM frames WHERE pool=? AND frame=? AND config=?').get(address, frame, key);
    if ((saved?.state ?? null) !== (expected?.state ?? null) ||
        (saved?.point ?? null) !== (expected?.point ?? null)) {
      db.exec('ROLLBACK');
      return false;
    }
    if (history !== undefined) {
      db.prepare(`INSERT INTO frames VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(pool, frame, config) DO UPDATE SET history=excluded.history, state=excluded.state, point=excluded.point`)
        .run(address, frame, key, encode(history), encode(state), encode(point));
    } else {
      db.prepare('UPDATE frames SET state=?, point=? WHERE pool=? AND frame=? AND config=?')
        .run(encode(state), encode(point), address, frame, key);
    }
    const insert = db.prepare('INSERT INTO events (pool,type,frame,detected_at,payload) VALUES (?,?,?,?,?)');
    for (const type of events) insert.run(address, type, frame, detectedAt, encode(payload));
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
