import pino from 'pino';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import userSettings from '../../src/state/radarAlertFilters.store.js';
import { refreshEarlyWatch } from './early-watch.js';
import { config, finite } from './config.js';
import { getMeta, openDb, setMeta } from './db.js';
import { publicHistoryProviders } from './discovery/public-leaderboard.js';
import { screenDueWallets } from './discovery/screening-queue.js';
import { summarize, verification } from './discovery/leaderboard.js';
import { evaluateCohort } from './discovery/smart-lp.js';
import { assertPublicDatabase, publicDatabasePath, publicStreamProviders, refreshPublicMarket, refreshPublicSnapshot } from './public-snapshot.js';
import { pollPublicPools, processPublicInbox, publicLiquidityLogs, publicWatchAddresses, refreshPublicProfiles, refreshPublicWallets, refreshRecentPools } from './realtime/public-worker.js';
import { watchActivity } from './realtime/watch.js';
import { publicTelegramDelivery } from './notify/public-telegram.js';
import { createProviders } from './clients/providers.js';
import { positionTools } from './strategy/positions.js';
import { createWeb } from './web/server.js';

async function start() {
  if (process.env.MOCK === '1') throw new Error('Public Radar requires real public data');
  const minutes = finite(process.env.RADAR_PUBLIC_SNAPSHOT_MINUTES ?? 15);
  if (!(minutes >= 2)) throw new Error('RADAR_PUBLIC_SNAPSHOT_MINUTES must be at least 2');
  userSettings.initialize();
  const db = openDb(publicDatabasePath());
  try { assertPublicDatabase(db); }
  catch (error) { db.close(); throw error; }
  const logger = pino({ level: process.env.RADAR_LOG_LEVEL || 'info' });
  const controller = new AbortController();
  const settings = config();
  const ctx = { db, logger, startedAt: Date.now() - 10 * 60000, signal: controller.signal, providers: publicStreamProviders(controller.signal),
    settings: { mock: false, webhookUrl: '', concurrency: 2 } };
  const webOnly = process.argv.includes('--web-only');
  const smartContext = { db, logger, settings, publicMeteora: true, requireOnChain: true, signal: controller.signal,
    providers: publicHistoryProviders(settings, logger, controller.signal, publicStreamProviders(controller.signal, 60)) };
  let web;
  let eventLoop;
  if (webOnly || (process.argv.includes('--web') && settings.web)) {
    try {
      const providers = createProviders({ ...settings, rpcUrl: settings.rpcUrl ||
        (settings.heliusKey ? '' : process.env.RADAR_PUBLIC_RPC_URL || 'https://solana-rpc.publicnode.com') }, logger, controller.signal);
      const archive = createProviders({ ...settings, rpcUrl: 'https://api.mainnet-beta.solana.com' }, logger, controller.signal);
      eventLoop = monitorEventLoopDelay({ resolution: 20 });
      eventLoop.enable();
      const samples = new Map();
      const diagnostics = {
        record(route, duration) {
          if (!['/web/login', '/web', '/web/wallets/:address', '/web/leaderboard'].includes(route)) return;
          const recent = samples.get(route) ?? [];
          recent.push(duration);
          if (recent.length > 200) recent.shift();
          samples.set(route, recent);
        },
        snapshot() {
          return { memory: process.memoryUsage(), cpu: process.cpuUsage(), eventLoopP95Ms: eventLoop.percentile(95) / 1e6,
            eventLoopUtilization: performance.eventLoopUtilization().utilization,
            latency: Object.fromEntries([...samples].map(([route, recent]) => {
              const sorted = [...recent].sort((a, b) => a - b);
              return [route, { count: sorted.length, p50Ms: sorted[Math.ceil(sorted.length * .5) - 1],
                p95Ms: sorted[Math.ceil(sorted.length * .95) - 1] }];
            })) };
        },
      };
      web = createWeb({ db, settings, tools: positionTools(providers, settings, archive), diagnostics });
      await web.listen({ host: '127.0.0.1', port: settings.webPort });
      logger.info({ port: settings.webPort }, 'Public Radar dashboard listening');
    } catch (error) {
      await web?.close();
      db.close();
      throw error;
    }
  }
  if (webOnly) {
    const closeWeb = async () => {
      controller.abort();
      eventLoop.disable();
      await web.close();
      db.close();
    };
    process.once('SIGINT', closeWeb);
    process.once('SIGTERM', closeWeb);
    return;
  }
  db.prepare("DELETE FROM metadata WHERE key='public_history_cross_check_required'").run();
  setMeta(db, 'public_screening_enabled', '1');
  let stream = 'idle';
  let stopping = false;
  let rotation = 0;
  const heartbeat = () => setMeta(db, 'public_worker_heartbeat', Date.now());
  const watcher = watchActivity(ctx, {
    addresses: () => publicWatchAddresses(db), accepts: publicLiquidityLogs,
    cursorPrefix: 'radar-v2', durable: true,
    state(value, size) {
      if (value !== stream && value === 'connected') logger.info({ pools: size }, 'Public Solana WebSocket connected');
      stream = value;
      setMeta(db, 'public_stream_state', stream);
      setMeta(db, 'public_stream_pools', size);
      heartbeat();
    },
  });

  const jobs = [];
  function schedule(name, delay, action, initial = 0) {
    const entry = {};
    jobs.push(entry);
    const run = () => {
      entry.running = Promise.resolve().then(action).catch(error => {
        if (!stopping) logger.warn({ job: name, reason: error.message }, 'Public Radar task failed');
      }).finally(() => {
        if (!stopping) entry.timer = setTimeout(run, delay);
      });
    };
    entry.timer = setTimeout(run, initial);
  }

  setMeta(db, 'public_worker_started_at', Date.now());
  setMeta(db, 'public_discovery_interval_ms', minutes * 60000);
  setMeta(db, 'public_stream_state', 'starting');
  setMeta(db, 'public_stream_pools', 0);
  heartbeat();
  schedule('stream subscriptions', 12000, async () => {
    heartbeat();
    const { filters } = userSettings.loadConfig();
    setMeta(db, 'public_tracking_min_usd', Math.min(...Object.values(filters).map(rule => rule.minDepositUsd)));
    await watcher.sync();
  });
  schedule('recent DLMM subscriptions', 120000, async () => {
    await refreshRecentPools(ctx);
    await watcher.sync();
  });
  schedule('Early Watch', 120000, () => refreshEarlyWatch(ctx), 0);
  schedule('confirmed transactions', 250, () => processPublicInbox(ctx));
  schedule('tracked wallet refresh', 120000, () => refreshPublicWallets(ctx), 3000);
  schedule('wallet profiles', 15000, () => refreshPublicProfiles(smartContext), 3000);
  schedule('Meteora market refresh', 120000, async () => {
    try { await refreshPublicMarket(ctx); }
    catch (error) {
      if (!stopping) setMeta(db, 'public_market_state', 'failed');
      throw error;
    }
  }, 1000);
  const telegram = publicTelegramDelivery(db, logger, process.env, controller.signal);
  if (telegram) schedule('public Telegram delivery', 5000, telegram);
  schedule('fallback polling', 20000, async () => {
    const pools = publicWatchAddresses(db);
    if (!pools.length) return;
    const sampled = Array.from({ length: Math.min(4, pools.length) }, (_, i) => pools[(rotation + i) % pools.length]);
    rotation = (rotation + sampled.length) % pools.length;
    if (await pollPublicPools(ctx, sampled) === sampled.length) setMeta(db, 'public_last_poll_at', Date.now());
  }, 7000);
  schedule('automatic wallet discovery', minutes * 60000, async () => {
    setMeta(db, 'public_scan_started_at', Date.now());
    setMeta(db, 'public_scan_state', 'running');
    try {
      const result = await refreshPublicSnapshot(db, { signal: controller.signal });
      logger.info(result, 'Public wallet discovery completed');
      setMeta(db, 'public_scan_state', result.incomplete ? 'partial' : 'complete');
      setMeta(db, 'public_scan_completed_at', Date.now());
      if (!stopping) await watcher.sync();
    } catch (error) {
      if (!stopping) setMeta(db, 'public_scan_state', 'failed');
      throw error;
    }
  });
  schedule('Smart LP screening queue', 2000, () => screenDueWallets(smartContext), 5000);
  schedule('Smart LP on-chain proofs', 5000, () => screenDueWallets(smartContext, Date.now(), true), 7000);
  schedule('Smart LP follow-up', 60000, () => evaluateCohort(smartContext, summarize, verification), 10000);
  logger.info({ discoveryMinutes: minutes }, 'Public Radar worker started');

  const close = async () => {
    if (stopping) return;
    stopping = true;
    for (const job of jobs) clearTimeout(job.timer);
    controller.abort();
    eventLoop?.disable();
    setMeta(db, 'public_stream_state', 'stopped');
    setMeta(db, 'public_worker_heartbeat', 0);
    setTimeout(() => process.exit(0), 8000).unref();
    await Promise.allSettled([web?.close(), watcher.close(), ...jobs.map(job => job.running)]);
    db.close();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

start().catch(error => { console.error(error.message); process.exitCode = 1; });
