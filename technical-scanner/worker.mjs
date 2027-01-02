import { loadEnvFile } from 'node:process';
import { aggregate15m, candleWindows, frames, normalizeCandles, reconcileSeries, signal, transition } from './indicator.mjs';
import { discovery, jupiter, normalizePool, products, provider, sourceStatus, windows } from './providers.mjs';
import { catalog, walletPools } from './universe.mjs';
import { centerRefresh } from './lp-catalog.mjs';
import { encode, openStore, parse, seconds, settings, writeFrame } from './store.mjs';

if (process.env.SCANNER_ENV_FILE) loadEnvFile(process.env.SCANNER_ENV_FILE);
const config = settings();
const db = openStore(config.dbPath);
const get = provider({ key: config.jupiterKey });
const catalogGet = provider({ dexKey: config.dexKey });
const center = centerRefresh(db, (base, ...args) => (base === jupiter ? get : catalogGet)(base, ...args), config);
const jobs = new Map();
const watch = new Map(config.watched.map(pool => [pool.address, pool.product]));
const failures = {};
const sources = {};
const discoveryLanes = new Map();
const prioritized = new Set(watch.keys());
let targetProducts = new Map(watch);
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
const readAlertProfiles = db.prepare("SELECT id,payload FROM cache WHERE kind='center_limit-order'");
const writeAlert = db.prepare('INSERT INTO events (pool,type,frame,detected_at,payload) VALUES (?,?,?,?,?)');
const alertStates = new Map();
let alertProfiles = [];

function failed(context, error) {
  health.requestsFailed++;
  failures[context] = { at: seconds(), error: sourceStatus(error), httpStatus: error.status ?? null };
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

function report(context, status, error) {
  sources[context] = { status, checkedAt: seconds() };
  if (error) failed(context, error);
  else delete failures[context];
}

async function discover() {
  const profiles = db.prepare("SELECT id,payload FROM cache WHERE kind='profile'").all();
  const targets = new Map(watch);
  const walletCache = new Map();
  for (const { id, payload } of profiles) {
    const profile = parse(payload);
    for (const entry of profile.watchlist) targets.set(entry.address, entry.product);
    let result = profile.wallet ? walletCache.get(profile.wallet) : null;
    if (profile.wallet && !result) {
      const statuses = {};
      const lanes = await walletPools(get, profile.wallet, (lane, status) => {
        statuses[lane] = { status, checkedAt: seconds() };
      });
      result = { lanes, statuses };
      walletCache.set(profile.wallet, result);
    }
    const old = parse(getCache.get('profile_pools', id)?.payload);
    const lanes = profile.wallet && old?.wallet === profile.wallet ? { ...old.lanes, ...result.lanes } : result?.lanes ?? {};
    const groups = Object.values(lanes);
    const ordered = Array.from({ length: Math.max(0, ...groups.map(group => group.length)) }, (_, index) =>
      groups.flatMap(group => group[index] ? [group[index]] : [])).flat();
    const memberships = [...new Map(ordered.map(entry => [entry.kind + entry.address, entry])).values()];
    for (const entry of memberships) {
      targets.set(entry.address, entry.product);
    }
    setCache.run('profile_pools', id, encode({ wallet: profile.wallet, lanes,
      statuses: result?.statuses ?? {}, truncated: Object.values(result?.statuses ?? {}).some(lane => lane.status === 'truncated'),
      memberships }), seconds());
  }
  prioritized.clear();
  for (const address of targets.keys()) prioritized.add(address);
  targetProducts = targets;
  const seen = new Set();
  for (const product of Object.keys(products)) {
    const lanes = await catalog(get, product, config, seconds, (lane, status, error) =>
      report(product + '_' + lane, status, error));
    for (const [lane, pools] of lanes) discoveryLanes.set(product + ':' + lane, pools);
    const merged = new Map();
    for (const lane of ['low-cap', 'early', 'high-volume']) {
      for (const [address, pool] of discoveryLanes.get(product + ':' + lane) ?? []) {
        const prior = merged.get(address);
        merged.set(address, { ...pool,
          fdvUsd: pool.fdvUsd ?? prior?.fdvUsd ?? null,
          tokenCreatedAt: pool.tokenCreatedAt ?? prior?.tokenCreatedAt ?? null,
          categories: [...(prior?.categories ?? []), lane] });
      }
    }
    for (const pool of merged.values()) {
      add(pool);
      seen.add(pool.address);
    }
    if (!['low-cap', 'early', 'high-volume'].every(lane => discoveryLanes.has(product + ':' + lane))) {
      for (const job of jobs.values()) if (job.pool.product === product) seen.add(job.pool.address);
    }
  }
  for (const [address, job] of jobs) {
    if (!seen.has(address) && targets.has(address) && job.pool.categories?.length) {
      add({ ...job.pool, categories: [] });
    }
    if (seen.has(address) || targets.has(address) || job.running) continue;
    jobs.delete(address);
    db.prepare('UPDATE pools SET active=0 WHERE address=?').run(address);
  }
  health.lastDiscoveryAt = seconds();
}

async function refreshTargets(targets) {
  const detailsDue = [...targets].filter(([address]) =>
    seconds() - Math.max(jobs.get(address)?.pool.observedAt ?? 0,
      getCache.get('watch_detail', address)?.updated_at ?? 0) >= 180);
  await Promise.all(Object.keys(products).map(async product => {
    const addresses = detailsDue.filter(([, type]) => type === product).map(([address]) => address);
    for (let start = 0; start < addresses.length; start += 30) {
      const batch = addresses.slice(start, start + 30);
      try {
        const response = await get(products[product], '/pools', {
          page: 1, page_size: batch.length, filter_by: `pool_address=[${batch.join(',')}]`,
        });
        if (!Array.isArray(response.data)) throw new Error('invalid_pool_list');
        const returned = new Set();
        for (const row of response.data) {
          const pool = normalizePool(row, product, seconds());
          if (!pool || !batch.includes(pool.address) || targetProducts.get(pool.address) !== product) continue;
          add({ ...pool, categories: jobs.get(pool.address)?.pool.categories ?? [] });
          returned.add(pool.address);
        }
        for (const address of batch) setCache.run('watch_detail', address,
          encode({ status: returned.has(address) ? 'ok' : 'empty' }), seconds());
        report(product + '_watch', returned.size ? 'ok' : 'empty');
      } catch (error) {
        report(product + '_watch', sourceStatus(error), error);
        break;
      }
    }
  }));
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
      for (const mint of batch) setCache.run('token', mint, encode(byMint.get(mint) ?? { status: 'empty' }), seconds());
      report('jupiter', tokens.length ? 'ok' : 'empty');
    } catch (error) {
      report('jupiter', sourceStatus(error), error);
      break;
    }
  }
  const addresses = [...jobs.keys()];
  for (const window of windows.filter(window => window !== '6h')) {
    const due = addresses.filter(address => seconds() - (getCache.get('activity_' + window, address)?.updated_at ?? 0) >= 120);
    for (let start = 0; start < due.length; start += 30) {
      const batch = due.slice(start, start + 30);
      try {
        const response = await get(discovery, '/pools', {
          page_size: batch.length, category: 'all', timeframe: window, filter_by: `pool_address=[${batch.join(',')}]`,
        });
        if (!Array.isArray(response.data)) throw new Error('invalid_discovery_list');
        const observed = new Set();
        for (const row of response.data) {
          if (!batch.includes(row.pool_address)) continue;
          const pool = jobs.get(row.pool_address)?.pool;
          if (!pool) continue;
          observed.add(pool.address);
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
        for (const address of batch) {
          if (!observed.has(address)) setCache.run('activity_' + window, address, encode({ status: 'empty' }), seconds());
        }
        report('meteora_activity_' + window, observed.size ? 'ok' : 'empty');
      } catch (error) {
        report('meteora_activity_' + window, sourceStatus(error), error);
        break;
      }
    }
  }
}

async function candles(job, timeframe, earliest) {
  const interval = frames[timeframe];
  const now = seconds();
  const rows = [];
  for (const { keepFrom, start, end } of candleWindows(earliest, now, interval)) {
    const response = await get(products[job.pool.product], '/pools/' + job.pool.address + '/ohlcv',
      { timeframe, start_time: start, end_time: end });
    if (!Array.isArray(response.data) || response.timeframe !== timeframe) throw new Error('invalid_candles');
    rows.push(...response.data.filter(row => row.timestamp >= keepFrom && row.timestamp <= end));
  }
  return { bars: normalizeCandles(rows, interval, job.pool.inverted), asOf: now };
}

function update(job, frame, feed, now) {
  const row = readFrame.get(job.pool.address, frame, config.key);
  let history;
  let point = parse(row?.point);
  if (feed) {
    const { bars: incoming, asOf } = feed;
    const cutoff = asOf - 10;
    const live = incoming.find(bar => bar.time === Math.floor(asOf / frames[frame]) * frames[frame]);
    const lastClosed = incoming.findLast(bar => bar.time + frames[frame] <= cutoff);
    const segment = frame + ':' + job.pool.address;
    setCache.run('candles', segment, encode({
      status: lastClosed || live ? 'ok' : 'empty', checkedAt: now, current: live ?? null,
      currentObservedAt: live ? asOf : null,
    }), now);
    if (lastClosed) {
      const stored = parse(readHistory.get(job.pool.address, frame, config.key)?.history) ?? [];
      const repaired = reconcileSeries(stored, incoming, frames[frame], config.length, config.multiplier, cutoff);
      if (repaired !== stored) {
        history = repaired.slice(-1200);
        point = history.at(-1);
        if (frame === '5m') {
          const closed = history.slice(-72);
          const endAt = point.time + 300;
          if (closed.length === 72 && endAt - closed[0].time === 21600) {
            setCache.run('activity_6h', job.pool.address, encode({
              volume: closed.reduce((sum, bar) => sum + bar.volume, 0), windowEndAt: endAt,
              observedAt: now, source: 'meteora_5m_closed_candles',
            }), now);
          }
        }
      }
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
  if (eligible && current.fresh) updateAlertThresholds(job.pool, frame, current, now);
  return eligible && current.validSupport && -current.distancePct <= config.nearPct + 1;
}

function updateAlertThresholds(pool, frame, current, now) {
  for (const { id, screen } of alertProfiles) {
    if (screen.timeframe !== frame || screen.nearPct === config.nearPct) continue;
    const key = [id, frame, screen.nearPct, pool.address].join(':');
    const previous = alertStates.get(key) ?? parse(getCache.get('center_alert_state', key)?.payload);
    const { events, state } = transition(previous, current, { nearPct: screen.nearPct }, now);
    if (!state || (previous && previous.near === state.near)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      setCache.run('center_alert_state', key, encode(state), now);
      for (const type of events.filter(type => ['near_support', 'proximity_exit'].includes(type))) {
        writeAlert.run(pool.address, type, frame, now, encode({ ...current, baseMint: pool.baseMint,
          quoteMint: pool.quoteMint, product: pool.product, alertUser: id, alertNearPct: screen.nearPct }));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    alertStates.set(key, state);
  }
}

async function scan(job) {
  const began = Date.now();
  const now = seconds();
  let near = false;
  const startFor = frame => {
    const interval = frames[frame];
    const last = parse(readFrame.get(job.pool.address, frame, config.key)?.point)?.time;
    const floor = Math.max(job.pool.createdAt ?? 0, now - (config.historyBars + 1) * interval);
    return last ? Math.max(floor, last - 2 * interval) : floor;
  };
  const failFrame = (frame, error) => {
    const id = frame + ':' + job.pool.address;
    const saved = parse(getCache.get('candles', id)?.payload);
    setCache.run('candles', id, encode({ ...saved, status: sourceStatus(error), checkedAt: seconds() }), seconds());
    failed(job.pool.product + '_' + frame, error);
  };
  const feeds = {};
  try {
    const start = Math.min(startFor('5m'), startFor('15m'));
    const bootstrap = now - start > 35 * frames['5m'];
    const recent = await candles(job, '5m', bootstrap ? now - 900 : start);
    const lastTrade = recent.bars.findLast(bar => bar.volume > 0);
    if (lastTrade && (!job.price || lastTrade.time >= job.price.time)) {
      job.price = { value: lastTrade.close, time: lastTrade.time, observedAt: recent.asOf };
      writePrice.run(encode(job.price), job.pool.address);
    }
    feeds['5m'] = bootstrap ? await candles(job, '5m', start) : recent;
    const { bars, asOf } = feeds['5m'];
    feeds['15m'] = { bars: aggregate15m(bars.filter(bar => bar.time + frames['5m'] <= asOf - 10)), asOf };
  } catch (error) {
    failFrame('5m', error);
    failFrame('15m', error);
  }
  for (const frame of ['1h', '4h']) {
    if ((job.frameDue[frame] ?? 0) > now) continue;
    try {
      const feed = await candles(job, frame, startFor(frame));
      feeds[frame] = feed;
      const expectedClose = Math.floor(now / frames[frame]) * frames[frame];
      const closed = feed.asOf >= expectedClose + 10 &&
        feed.bars.some(bar => bar.time + frames[frame] === expectedClose);
      const refresh = prioritized.has(job.pool.address) ? 90 : 240;
      job.frameDue[frame] = closed
        ? Math.min((Math.floor(now / frames[frame]) + 1) * frames[frame] + 15, now + refresh) : now + 45;
    } catch (error) {
      failFrame(frame, error);
      job.frameDue[frame] = Math.max(now + 30, Math.ceil((error.retryAt ?? 0) / 1000));
    }
  }
  for (const frame of Object.keys(frames)) near = update(job, frame, feeds[frame], seconds()) || near;
  job.near = near;
  const priority = prioritized.has(job.pool.address) || near;
  job.due = seconds() + (priority ? 20 : 120);
  health.lastScanAt = seconds();
  health.lastScanDurationMs = Date.now() - began;
}

const running = new Set();
let discovering = false, enriching = false, refreshing = false;
let discoveryDue = 0, enrichmentDue = 0, refreshDue = 0, stopping = false;
let catalogDue = 0, trendingDue = 0, centerEnrichmentDue = 0;
let alertProfilesDue = 0;
function tick() {
  const now = seconds();
  if (now >= alertProfilesDue) {
    alertProfiles = readAlertProfiles.all().map(({ id, payload }) => ({ id, screen: parse(payload)?.config }))
      .filter(profile => profile.screen);
    alertStates.clear();
    db.prepare("DELETE FROM cache WHERE kind='center_alert_state' AND updated_at<?").run(now - 86400);
    alertProfilesDue = now + 30;
  }
  if (!refreshing && targetProducts.size && now >= refreshDue) {
    refreshing = true;
    refreshTargets(targetProducts).catch(error => failed('watch', error))
      .finally(() => { refreshing = false; refreshDue = seconds() + 30; });
  }
  if (!discovering && now >= discoveryDue) {
    discovering = true;
    discover().catch(error => failed('discovery', error))
      .finally(() => { discovering = false; discoveryDue = seconds() + 180; });
  }
  if (!enriching && jobs.size && now >= enrichmentDue) {
    enriching = true;
    enrich().finally(() => { enriching = false; enrichmentDue = seconds() + 120; });
  }
  const due = [...jobs.values()].filter(job => !job.running && job.due <= now);
  const priority = job => prioritized.has(job.pool.address) ? 2 : Number(job.near);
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
  if (now >= catalogDue) {
    catalogDue = Infinity;
    center.refreshCatalog().catch(error => failed('center_catalog', error))
      .finally(() => { catalogDue = seconds() + 180; });
  }
  if (now >= centerEnrichmentDue) {
    centerEnrichmentDue = Infinity;
    center.enrich().catch(error => failed('center_enrichment', error))
      .finally(() => { centerEnrichmentDue = seconds() + 60; });
  }
  if (now >= trendingDue) {
    trendingDue = Infinity;
    center.refreshTrending().catch(error => failed('center_trending', error))
      .finally(() => { trendingDue = seconds() + 120; });
  }
  setCache.run('health', 'worker', encode({
    ...health, heartbeatAt: now, activePools: jobs.size, backlog: due.filter(job => !job.running).length,
    freshPricePools: freshCount, inFlight: running.size, failures, sources, priorityPools: prioritized.size,
  }), now);
}

let stream;
let reconnectAt = 0;
let subscribed = new Set();
function syncStream() {
  if (!config.rpcWs || stopping || seconds() < reconnectAt) return;
  const wanted = [...new Set([...prioritized, ...[...jobs.values()].filter(job => job.near)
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
      if (job && !job.running && (prioritized.has(job.pool.address) || job.near)) {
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
