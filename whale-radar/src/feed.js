import settings from '../../src/state/radarAlertFilters.store.js';
import { SOL, PUBLIC_OPENING_MIN_USD } from './config.js';
import { historicalStatus, smartLpStatus } from './discovery/smart-lp.js';
import { earlyPools } from './early-watch.js';
import { getMeta, latestPools } from './db.js';
import { relativePriceRange } from './strategy/distribution.js';

const liveAgeMs = 10 * 60000;
const maxAgeMs = 60 * 60000;

export function feedEvents(db, query = {}, now = Date.now()) {
  const args = [];
  const where = ['w.is_blacklisted=0'];
  for (const [key, expression] of Object.entries({
    wallet: 'w.address', pool: "json_extract(e.detail,'$.pool')",
    tier: "coalesce(json_extract(e.detail,'$.alertMarket.tier'),'UNKNOWN')",
  })) {
    if (typeof query[key] === 'string' && query[key]) {
      where.push(expression + '=?');
      args.push(query[key]);
    }
  }
  if (typeof query.mint === 'string' && query.mint) {
    where.push(`(json_extract(e.detail,'$.alertMarket.mint')=? OR EXISTS
      (SELECT 1 FROM json_each(e.detail,'$.mints') WHERE value=?))`);
    args.push(query.mint, query.mint);
  }
  if (query.openings) where.push("coalesce(json_extract(e.detail,'$.kind'),'opened')='opened'");
  if (query.delivery) {
    where.push('e.happened_at>=? AND d.sent_at IS NULL AND coalesce(d.retry_at,0)<=?');
    args.push(now - maxAgeMs, now);
  }
  const from = `FROM public_activity_events e JOIN wallets w ON w.address=json_extract(e.detail,'$.wallet')
    LEFT JOIN public_telegram_delivery d USING(signature,position) WHERE ${where.join(' AND ')}`;
  const count = db.prepare('SELECT count(*) ' + from).pluck().get(...args);
  const size = 24;
  const page = Math.min(Math.max(1, Number.isSafeInteger(Number(query.page)) ? Number(query.page) : 1),
    Math.max(1, Math.ceil(count / size)));
  const rows = db.prepare('SELECT e.detail,w.is_favorite,d.sent_at,d.attempts,d.last_error ' + from +
    ' ORDER BY e.happened_at ' + (query.delivery ? 'ASC' : 'DESC') + ',e.signature,e.position' +
    (query.delivery ? '' : ' LIMIT ? OFFSET ?')).all(...args, ...(query.delivery ? [] : [size, (page - 1) * size]));
  const { alert, watch, filters, wallet } = settings.loadConfig();
  const watchedWallets = new Set(watch.wallet);
  const watchedTokens = new Set(watch.token);
  const markets = new Map(latestPools(db).map(pool => [pool.address, pool]));
  const tokenAges = new Map(JSON.parse(getMeta(db, 'early_watch') ?? '[]').map(pool => [pool.mint, pool]));
  const early = new Map(earlyPools(db, now).map(pool => [pool.address, pool]));
  const enabled = getMeta(db, 'public_telegram_state') === 'enabled';
  const since = Number(getMeta(db, 'public_telegram_since')) || now;
  const events = rows.map(row => {
    const event = JSON.parse(row.detail);
    const market = markets.get(event.pool);
    const tokenMint = event.alertMarket?.mint ?? market?.tokenMint;
    const cachedAge = tokenAges.get(tokenMint);
    const tokenCreatedAt = (market?.tokenX === tokenMint ? market?.tokenXCreatedAt : market?.tokenYCreatedAt) ??
      (cachedAge?.tokenAgeHours != null ? cachedAge.observedAt - cachedAge.tokenAgeHours * 3600000 : null);
    const signal = early.get(event.pool);
    const assessment = smartLpStatus(db, event.wallet, now);
    const historical = historicalStatus(db, event.wallet, wallet, now).qualified;
    const candidate = assessment.cohort === 'candidate' && assessment.status === 'pending';
    const quality = assessment.status === 'verified' ? 'verified' :
      historical ? 'historical' : candidate ? 'candidate' : 'observed';
    const confluence = quality === 'verified' && signal?.confluenceReady === true && event.alertMarket?.mint === signal.mint &&
      Math.abs(signal.observedAt - event.timestamp) <= 360000;
    const tier = event.alertMarket?.tier ?? "UNKNOWN";
    const watched = watchedWallets.has(event.wallet) ||
      [tokenMint, ...event.mints ?? []].some(mint => watchedTokens.has(mint));
    const favorite = Boolean(row.is_favorite) || watched;
    const matches = alert.qualities.filter(value => value === quality ||
      (value === 'historical' && historical) || (value === 'candidate' && candidate) || (value === 'favorite' && favorite));
    const security = market?.security ?? "UNKNOWN";
    const rules = new Set(matches.map(match => match === 'favorite' && filters.FAVORITE?.enabled ? filters.FAVORITE : filters[tier]));
    const activeRules = [...rules].filter(rule => rule?.enabled && event.timestamp >= rule.enabledAt);
    const minimum = activeRules.length ? Math.min(...activeRules.map(rule => rule.minDepositUsd ?? PUBLIC_OPENING_MIN_USD)) :
      filters[tier]?.minDepositUsd ?? PUBLIC_OPENING_MIN_USD;
    const kind = event.kind ?? 'opened';
    const deposit = ['added', 'opened'].includes(kind);
    const value = deposit ? event.openingDepositUsd : event.removedUsd;
    const exit = event.closed || kind === 'closed' || kind === 'removed';
    const delayed = now - event.timestamp > liveAgeMs;
    let status = 'pending';
    let reason = row.last_error ?? 'Awaiting Telegram';
    if (row.sent_at) { status = 'sent'; reason = 'Telegram confirmed'; }
    else if (!enabled || !alert.enabled || event.timestamp < Math.max(since, alert.enabledAt)) {
      status = 'skipped';
      reason = !enabled ? 'Telegram disabled or unavailable' : !alert.enabled ? 'Whale alerts paused' : 'Outside live delivery window';
    } else if (kind !== 'opened' && !alert.includeUpdates) {
      status = 'skipped'; reason = 'Opening alerts only';
    } else if (!alert.qualities.length || !matches.length) {
      status = 'skipped';
      reason = alert.qualities.length ? 'No selected whale quality matched' : 'Alerts paused because no whale quality is selected';
    } else if (alert.requireSecurity && security !== 'VALID') {
      if (security === 'REJECT') status = 'skipped';
      reason = security === 'REJECT' ? 'Fails optional security checks' : 'Security evidence pending';
    } else if (exit && !deposit && !favorite && quality !== 'verified') {
      status = 'skipped'; reason = 'Exit alerts require a favorite or verified wallet';
    } else if (!activeRules.length) {
      status = 'skipped'; reason = 'Alert category disabled at event time';
    } else if (deposit && value == null) reason = 'Transaction amount pending';
    else if (deposit && value < minimum) {
      status = 'skipped'; reason = 'Below current minimum ($' + minimum + ')';
    }
    if (status === 'pending' && delayed) {
      status = 'delayed';
      reason = now - event.timestamp > maxAgeMs ? 'Outside delayed delivery window' : 'Delayed · ' + reason;
    }
    const tokens = ['X', 'Y'].flatMap(side => market?.['token' + side] ?
      [{ mint: market['token' + side], symbol: market['token' + side + 'Symbol'], side }] : []);
    const bins = event.openingBins;
    const openingRangePct = bins && tokens.length === 2 ? relativePriceRange(bins.lower, bins.upper, bins.active,
      market.binStep, market.tokenX === SOL) : null;
    const mints = new Set((event.transfers ?? []).map(transfer => transfer.mint));
    const protocol = event.protocol === 'dlmm_pro' ? 'DLMM Pro' : 'DLMM';
    return { ...event, id: event.signature + ':' + event.position, poolAddress: event.pool,
      at: new Date(event.timestamp).toISOString(), kind, quality, smartLpStatus: quality, favorite, confluence, watched, tier, security, tokenCreatedAt, protocol,
      value, minimum, openingRangePct, strategy: event.label,
      depositSide: mints.size > 1 ? 'double' : mints.has(SOL) ? 'sol' : mints.size ? 'token' : null,
      status, reason, delayed, matchedQualities: matches, sentAt: row.sent_at, attempts: row.attempts ?? 0,
      ready: (status === 'pending' || status === 'delayed' && now - event.timestamp <= maxAgeMs) &&
        (!alert.requireSecurity || security === 'VALID') && (!deposit || value != null),
      transactionUrl: 'https://solscan.io/tx/' + encodeURIComponent(event.signature),
      pool: { createdAt: market?.createdAt, holders: market?.holders ?? signal?.holders, pair: market?.name || event.poolName || event.pool, tokens, tvlUsd: market?.tvl, volume24hUsd: market?.volume24,
        baseFeePct: market?.baseFeePct, dynamicFeePct: market?.dynamicFeePct, binStep: market?.binStep,
        feeTvlPct: market?.feeTvl == null ? null : market.feeTvl * 100,
        poolUrl: 'https://app.meteora.ag/dlmm/' + encodeURIComponent(event.pool) } };
  });
  return { events, count, page, size };
}
