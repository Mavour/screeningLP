import { loadEnvFile } from 'node:process';
import { aggregate15m, extendSeries, frames, normalizeCandles, signal, transition } from './indicator.mjs';
import { discovery, jupiter, normalizePool, products, provider, windows } from './providers.mjs';
import { encode, openStore, parse, seconds, settings, writeFrame } from './store.mjs';

if (process.env.SCANNER_ENV_FILE) loadEnvFile(process.env.SCANNER_ENV_FILE);
const config = settings();
const db = openStore(config.dbPath);
const get = provider({ key: config.jupiterKey });
const jobs = new Map();
const watch = new Map(config.watched.map(pool => [pool.address, pool.product]));
const failures = {};
const health = { startedAt: seconds(), lastDetectionAt: db.prepare('SELECT detected_at FROM events ORDER BY id DESC LIMIT 1')
  .get()?.detected_at ?? null, lastScanAt: null,
  lastScanDurationMs: null, lastDiscoveryAt: null, requestsFailed: 0, stream: config.rpcWs ? 'connecting' : 'disabled' };
const getCache = db.prepare('SELECT payload, updated_at FROM cache WHERE kind=? AND id=?');
const setCache = db.prepare(`INSERT INTO cache VALUES (?,?,?,?)
  ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`);
const readFrame = db.prepare('SELECT state,point FROM frames WHERE pool=? AND frame=? AND config=?');
const readHistory = db.prepare('SELECT history FROM frames WHERE pool=? AND frame=? AND config=?');
const writePool = db.prepare(`INSERT INTO pools (address,active,watched,metadata,observed_at) VALUES (?,1,?,?,?)
  ON CONFLICT(address) DO UPDATE SET active=1,watched=excluded.watched,metadata=excluded.metadata,observed_at=excluded.observed_at`);
const writePrice = db.prepare('UPDATE pools SET price=? WHERE address=?');

function failed(context, error) {
  health.requestsFailed++;
  failures[context] = { at: seconds(), error: error.status ? `http_${error.status}` : error.message === 'upstream_backoff'
    ? 'upstream_backoff' : 'request_or_data_error' };
}

function add(pool, savedPrice = null) {
  const job = jobs.get(pool.address);
  if (job) job.pool = pool;
  else jobs.set(pool.address, { pool, price: savedPrice, due: 0, near: false, running: false, frameDue: {} });
  writePool.run(pool.address, Number(watch.has(pool.address)), encode(pool), pool.observedAt);
}
db.exec('UPDATE pools SET watched=0');
for (const row of db.prepare('SELECT metadata,price FROM pools WHERE active=1').all()) {
  add(parse(row.metadata), parse(row.price));
}

async function discover(product) {
  const base = products[product];
  const response = await get(base, '/pools', {
    page: 1, page_size: config.pageSize, sort_by: 'volume_24h:desc',
    filter_by: `volume_24h>=${config.minVolume}`,
  });
  if (!Array.isArray(response.data)) throw new Error('invalid_pool_list');
  const seen = new Set();
  for (const row of response.data) {
    const pool = normalizePool(row, product, seconds());
    if (pool) {
      add(pool);
      seen.add(pool.address);
    }
  }
  for (const [address, type] of watch) {
    if (type !== product || seen.has(address)) continue;
    try {
      const pool = normalizePool(await get(base, '/pools/' + address), type, seconds());
      if (pool?.address === address) add(pool);
    } catch (error) {
      failed(product + '_watch', error);
    }
  }
  for (const [address, job] of jobs) {
    if (job.pool.product !== product || seen.has(address) || watch.has(address) || job.running) continue;
    jobs.delete(address);
    db.prepare('UPDATE pools SET active=0 WHERE address=?').run(address);
  }
  health.lastDiscoveryAt = seconds();
}

async function enrich() {
  const mints = [...new Set([...jobs.values()].map(job => job.pool.baseMint))];
  const due = mints.filter(mint => seconds() - (getCache.get('token', mint)?.updated_at ?? 0) >= 300);
  for (let start = 0; start < due.length; start += 100) {
    const batch = due.slice(start, start + 100);
    try {
      const tokens = await get(jupiter, '/search', { query: batch.join(',') });
      if (!Array.isArray(tokens)) throw new Error('invalid_token_list');
      const byMint = new Map(tokens.map(token => [token.id, token]));
      for (const mint of batch) setCache.run('token', mint, encode(byMint.get(mint)), seconds());
    } catch (error) {
      failed('jupiter', error);
      break;
    }
  }
  const addresses = [...jobs.keys()];
  for (const window of windows.filter(window => window !== '6h')) {
    for (let start = 0; start < addresses.length; start += 30) {
      const batch = addresses.slice(start, start + 30);
      try {
        const response = await get(discovery, '/pools', {
          page_size: batch.length, category: 'all', timeframe: window, filter_by: `pool_address=[${batch.join(',')}]`,
        });
        if (!Array.isArray(response.data)) throw new Error('invalid_discovery_list');
        for (const row of response.data) {
          const pool = jobs.get(row.pool_address)?.pool;
          if (!pool) continue;
          const base = [row.token_x, row.token_y].find(token => token?.address === pool.baseMint);
          const observedAt = seconds();
          setCache.run('activity_' + window, pool.address, encode({
            volume: row.volume, swap_count: row.swap_count, unique_traders: row.unique_traders, observedAt,
          }), observedAt);
          if (window === '24h') setCache.run('discovery', pool.address, encode({
            base, activeTvl: row.active_tvl, lockedPct: row.permanent_lock_liquidity_pct,
            vestingPct: row.vesting_lock_liquidity_pct, observedAt,
          }), observedAt);
        }
      } catch (error) {
        failed('meteora_activity_' + window, error);
        break;
      }
    }
  }
}

async function candles(job, timeframe, earliest) {
  const interval = frames[timeframe];
  const now = seconds();
  const start = Math.max(0, Math.floor(earliest / interval) * interval);
  const span = 48 * interval;
  const rows = [];
  // Both product APIs reject long ranges. Use nonoverlapping, time-aligned windows.
  for (let cursor = start; cursor <= now; cursor += span) {
    const response = await get(products[job.pool.product], '/pools/' + job.pool.address + '/ohlcv',
      { timeframe, start_time: cursor, end_time: Math.min(cursor + span - 1, now) });
    if (!Array.isArray(response.data) || response.timeframe !== timeframe) throw new Error('invalid_candles');
    rows.push(...response.data.filter(row => row.timestamp >= cursor && row.timestamp <= now));
  }
  return normalizeCandles(rows, interval, job.pool.inverted);
}

function update(job, frame, incoming) {
  const row = readFrame.get(job.pool.address, frame, config.key);
  const now = seconds();
  let history;
  let point = parse(row?.point);
  const confirmationCutoff = now - 10;
  const lastClosed = incoming?.findLast(candle => candle.time + frames[frame] <= confirmationCutoff);
  if (lastClosed && (!point || lastClosed.time > point.time)) {
    const stored = parse(readHistory.get(job.pool.address, frame, config.key)?.history) ?? [];
    const added = extendSeries(stored, incoming, frames[frame], config.length, config.multiplier, confirmationCutoff);
    if (added.length) {
      history = [...stored, ...added].slice(-1200);
      point = history.at(-1);
    }
  }
  const current = signal(point, job.price, frame, config, now);
  const previous = parse(row?.state);
  const audit = parse(getCache.get('token', job.pool.baseMint)?.payload)?.audit;
  const eligible = job.pool.blacklisted !== true && job.pool.swapsEnabled !== false && audit?.isSus !== true;
  const { events, state } = eligible ? transition(previous, current, config, now) : { state: previous, events: [] };
  if (history || events.length || encode(state) !== encode(previous)) {
    const committed = writeFrame(db, job.pool.address, frame, config.key, history, state, point, events, now,
      { ...current, baseMint: job.pool.baseMint, quoteMint: job.pool.quoteMint, product: job.pool.product }, row);
    if (committed && events.length) health.lastDetectionAt = now;
  }
  return eligible && current.validSupport && -current.distancePct <= config.nearPct + 1;
}

async function scan(job) {
  const began = Date.now();
  const now = seconds();
  let near = false;
  const startFor = (frame, interval = frames[frame]) => {
    const last = parse(readFrame.get(job.pool.address, frame, config.key)?.point)?.time;
    const floor = now - (config.warmup + 24) * interval;
    return last ? Math.max(floor, last + interval) : floor;
  };
  try {
    const recent = await candles(job, '5m', now - 900);
    const lastTrade = recent.findLast(bar => bar.volume > 0);
    if (lastTrade && (!job.price || lastTrade.time >= job.price.time)) {
      job.price = { value: lastTrade.close, time: lastTrade.time, observedAt: seconds() };
      writePrice.run(encode(job.price), job.pool.address);
    }
    for (const frame of Object.keys(frames)) near = update(job, frame) || near;
    const start = Math.min(startFor('5m'), startFor('15m'));
    const feed = start < recent[0]?.time || (!recent.length && start < now - 900)
      ? await candles(job, '5m', start)
      : recent;
    near = update(job, '5m', feed) || near;
    near = update(job, '15m', aggregate15m(feed)) || near;
  } catch (error) {
    failed(job.pool.product + '_5m', error);
  }
  for (const frame of ['1h', '4h']) {
    if ((job.frameDue[frame] ?? 0) > now) continue;
    try {
      const feed = await candles(job, frame, startFor(frame));
      near = update(job, frame, feed) || near;
      const expectedClose = Math.floor(now / frames[frame]) * frames[frame];
      const closed = seconds() >= expectedClose + 10 &&
        feed.some(bar => bar.time + frames[frame] === expectedClose);
      job.frameDue[frame] = closed ? (Math.floor(now / frames[frame]) + 1) * frames[frame] + 15 : now + 45;
    } catch (error) {
      failed(job.pool.product + '_' + frame, error);
      job.frameDue[frame] = Math.max(now + 30, Math.ceil((error.retryAt ?? 0) / 1000));
    }
  }
  job.near = near;
  const priority = watch.has(job.pool.address) || near;
  job.due = seconds() + (priority ? 20 : 120);
  health.lastScanAt = seconds();
  health.lastScanDurationMs = Date.now() - began;
}

const running = new Set();
let discovering = false, enriching = false, discoveryDue = 0, enrichmentDue = 0, stopping = false;
function tick() {
  const now = seconds();
  if (!discovering && now >= discoveryDue) {
    discovering = true;
    Promise.allSettled(Object.keys(products).map(product => discover(product).catch(error => failed(product, error))))
      .finally(() => { discovering = false; discoveryDue = seconds() + 180; });
  }
  if (!enriching && jobs.size && now >= enrichmentDue) {
    enriching = true;
    enrich().finally(() => { enriching = false; enrichmentDue = seconds() + 120; });
  }
  const due = [...jobs.values()].filter(job => !job.running && job.due <= now);
  const priority = job => Number(watch.has(job.pool.address) || job.near);
  due.sort((a, b) => priority(b) - priority(a) || a.due - b.due);
  for (const job of due) {
    const cap = priority(job) ? config.scanWorkers : config.scanWorkers - 1;
    if (running.size >= cap) break;
    job.running = true;
    running.add(job);
    scan(job).catch(error => { failed('scan', error); job.due = seconds() + 30; })
      .finally(() => { job.running = false; running.delete(job); });
  }
  const freshCount = [...jobs.values()].filter(job => job.price && now - job.price.time <= config.maxPriceAge).length;
  setCache.run('health', 'worker', encode({
    ...health, heartbeatAt: now, activePools: jobs.size, backlog: due.filter(job => !job.running).length,
    freshPricePools: freshCount, inFlight: running.size, failures,
  }), now);
}

let stream;
let reconnectAt = 0;
let subscribed = new Set();
function syncStream() {
  if (!config.rpcWs || stopping || seconds() < reconnectAt) return;
  const wanted = [...new Set([...watch.keys(), ...[...jobs.values()].filter(job => job.near)
    .map(job => job.pool.address)])].slice(0, 40);
  if (!stream && wanted.length) {
    stream = new WebSocket(config.rpcWs);
    let sequence = 0;
    const pending = new Map(), subscriptions = new Map();
    stream.onopen = () => { health.stream = 'connected'; };
    stream.onerror = () => { health.stream = 'error'; };
    stream.onclose = () => {
      health.stream = 'reconnecting'; reconnectAt = seconds() + 30;
      stream = undefined; subscribed = new Set();
    };
    stream.onmessage = message => {
      let data;
      try { data = JSON.parse(message.data); } catch { return; }
      if (pending.has(data.id)) {
        const address = pending.get(data.id);
        pending.delete(data.id);
        if (Number.isInteger(data.result)) subscriptions.set(data.result, address);
        else health.stream = 'subscription_error';
      }
      const job = jobs.get(subscriptions.get(data.params?.subscription));
      if (job && !job.running && (watch.has(job.pool.address) || job.near)) {
        job.due = Math.min(job.due, Math.max(seconds(), (job.price?.observedAt ?? 0) + 8));
      }
    };
    stream.subscribePool = address => {
      const id = ++sequence;
      pending.set(id, address);
      stream.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'accountSubscribe',
        params: [address, { commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 0 } }] }));
    };
  }
  if (stream?.readyState !== WebSocket.OPEN) return;
  if ([...subscribed].some(address => !wanted.includes(address))) {
    stream.close();
    return;
  }
  for (const address of wanted) {
    if (subscribed.has(address)) continue;
    subscribed.add(address);
    stream.subscribePool(address);
  }
}

const timer = setInterval(() => { tick(); syncStream(); }, 1000);
function stop() {
  stopping = true;
  clearInterval(timer);
  stream?.close();
  // SQLite commits each frame independently, including its events and deduplication state.
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
tick();
