import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import formbody from '@fastify/formbody';
import { safeNext, webSessions } from './session.js';
import radarAlertFilters from '../../../src/state/radarAlertFilters.store.js';
import constants from '../../../src/lib/constants.js';
import { badge, button, dataTable, icon, input } from './components.js';
import { walletPortfolio } from '../wallet-links.js';
import { feedEvents } from '../feed.js';
import { earlyPools } from '../early-watch.js';
import { DAY, SOL } from '../config.js';
import { getMeta, latestPools, publicActivity, publicOpening, scheduleWallet, touchWallet } from '../db.js';
import { trending, whalePools } from '../intel/pools.js';
import { isAddress, isSignature } from '../strategy/instructions.js';
import { smartLpStatus } from '../discovery/smart-lp.js';
import { publicSmartLpReport, resetSmartLpFavorite, screenedWalletGroups } from '../discovery/public-leaderboard.js';
import { closedPerformance, performancePeriods } from '../discovery/performance.js';
import { agentDormSnapshot, publicHealth, radarReport } from '../radar-report.js';
import { classifyOpeningMarket } from '../opening-market.js';
import { relativePriceRange } from '../strategy/distribution.js';
import { enqueue, webhookSignatures } from '../realtime/worker.js';

const css = readFileSync(new URL('./radar.css', import.meta.url), 'utf8');
const js = readFileSync(new URL('./radar.js', import.meta.url), 'utf8');
const assetTypes = { 'manifest.webmanifest': 'application/manifest+json', 'radar.svg': 'image/svg+xml',
  'radar-180.png': 'image/png', 'radar-192.png': 'image/png', 'radar-512.png': 'image/png' };
const pwaHead = '<link rel="manifest" href="/web/manifest.webmanifest"><link rel="icon" href="/web/radar.svg" type="image/svg+xml">' +
  '<link rel="apple-touch-icon" sizes="180x180" href="/web/radar-180.png"><meta name="theme-color" content="#171817">' +
  '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default">';
const animations = new URL('../../dist/web/animations.js', import.meta.url);
const escape = input => String(input ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const num = (n, digits = 2) => Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: digits }) : '–';
const pct = (value, digits = 2) => value == null ? '–' : num(value, digits) + '%';
const usd = n => n == null ? '–' : '$' + num(n);
const wita = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Makassar' });
const when = time => time ? wita.format(new Date(time)) + ' WITA' : '–';
const age = value => value ? num((Date.now() - value) / DAY, 1) + ' d' : '–';
const metric = (text, source) => '<span title="' + escape(source) + '">' + text + '</span>';
const raw = value => escape(value ?? '–');
const displayUnit = value => value === 'USDC' || value === 'USD' ? 'USDC' : 'SOL';
const labels = ['SPOT', 'CURVE', 'BIDASK', 'MIXED'];
const tabs = [['Overview', ''], ['Wallets', '/wallets'], ['Smart LP', '/leaderboard'],
  ['Pools', '/pools'], ['Trending', '/trending'], ['Alerts', '/alerts']];
const mobileNavigation = { '': 'Live feed', '/early': 'Early', '/leaderboard': 'Wallets' };
const navigationIcons = { '': 'feed', '/early': 'early', '/leaderboard': 'wallets', '/wallets': 'wallets',
  '/favorites': 'favorites', '/pools': 'pools', '/trending': 'early', '/alerts': 'history', '/settings': 'settings', '/health': 'health' };
const exportTables = ['wallets', 'positions', 'alerts', 'position_bins', 'wallet_strategy_profile', 'pool_snapshots',
  'pool_rank_observations', 'smart_lp_evaluations'];
const metricSources = {
  Rank: 'Whale Radar ranking', Score: 'Whale Radar scoring', PnL: 'Position provider realized or unrealized PnL',
  ROI: 'Whale Radar from SOL PnL and deposits', 'Win rate': 'Whale Radar from available closed positions',
  Closed: 'Closed positions in the available history', 'Avg size': 'SOL-equivalent deposits', 'Avg width': 'Meteora DLMM bin bounds',
  Strategy: 'Meteora DLMM instruction or bin distribution', Distribution: 'Meteora DLMM on-chain position bins',
  'Strategy / range': 'Meteora DLMM instructions and active bin', 'Strategy mix': 'Whale Radar from tracked position strategies',
  'Current size': 'Current SOL-equivalent position values', Deposits: 'Position deposits',
  Withdrawals: 'Position withdrawals', 'Claimed / unclaimed': 'Position fees',
  Size: 'Solana SPL transfers and Jupiter Price V3', FDV: 'Indexed token price multiplied by total supply',
  TVL: 'Meteora DLMM Data API', 'Volume 5m': 'Meteora last completed 5-minute volume candle',
  'Volume 1h': 'Meteora DLMM Data API', 'Volume 24h': 'Meteora DLMM Data API', 'Fees 24h': 'Meteora DLMM Data API',
  'Fee/TVL': 'Meteora 24-hour fees divided by current TVL', 'Fee APR est.': 'Whale Radar annualized 24-hour fee/TVL',
  'Bin Step': 'Meteora DLMM bin step. A value of 25 means 0.25% between adjacent bins.', 'Base / dynamic fee': 'Meteora DLMM Data API',
  'Base fee': 'Meteora DLMM base trading fee',
  'Dynamic fee': 'Meteora DLMM reported fee at the time of the snapshot, including base and variable fees',
  'Risk flags': 'Available token audit and pool flags', 'Tracked wallets': 'Whale Radar SQLite activity',
  'Deposit USD': 'USD deposits recorded by the position data provider',
  'Opening deposit': 'USD deposited into this position in its opening transaction, as indexed by Meteora',
};

function equal(a, b) {
  const one = Buffer.from(a);
  const two = Buffer.from(b);
  return one.length === two.length && timingSafeEqual(one, two);
}

const table = (headings, rows, positionTable = false) => dataTable(headings, rows, {
  metrics: metricSources, className: positionTable ? 'position-table' : '',
});

const descriptions = {
  Overview: 'Meteora DLMM liquidity and wallet activity at a glance.',
  Wallets: 'Explore LP performance and open positions by wallet.',
  'Wallet profile': 'Position history, ranges, and liquidity strategy.',
  'Pools with tracked wallets': 'Open liquidity positions grouped by pool.',
  'Trending pools': 'Pools ranked by fees, volume momentum, liquidity, and wallet activity.',
  'Live Whale Feed': 'New liquidity positions on Meteora DLMM',
  'Early Watch': 'Recent pools and trading activity',
  History: 'Opening, addition, removal and closing events',
  Favorites: 'Follow wallets and token mints across DLMM pools',
  Settings: 'Manage alerts and watchlists for Telegram and web',
  Alerts: 'Position openings and liquidity additions recorded by Whale Radar',
  'Smart Wallets': 'Wallet rankings and follow-up evidence from closed LP positions',
};

function main(req, title, contents) {
  const current = new URL(req.url, 'http://localhost');
  const path = current.pathname;
  const tape = req.publicMode && ['/web', '/web/alerts'].includes(path);
  const unit = tape && !req.query.unit ? 'USDC' : displayUnit(req.query.unit);
  const units = req.publicMode && ['/web', '/web/alerts', '/web/early', '/web/pools'].includes(path) ? ['SOL', 'USD'] : ['SOL', 'USDC'];
  const unitLinks = units.map(option => {
    current.searchParams.set('unit', option);
    return '<a href="' + escape(path + current.search) + '"' + (displayUnit(option) === unit ? ' aria-current="true"' : '') +
      (option === 'USDC' ? ' title="USDC equivalent at the latest available USDC/USD quote"' : '') + '>' + option + '</a>';
  }).join('');
  const health = req.publicHealth;
  const mode = health ? ({ live: 'Live', syncing: 'Syncing', degraded: 'Partial data', offline: 'Worker offline' })[health.status] :
    req.radarMock ? 'MOCK DATA' : 'RADAR';
  const dashboardTabs = req.publicMode ? [['Live Whale Feed', ''], ['Early Watch', '/early'], ['Smart Wallets', '/leaderboard'],
    ['Favorites', '/favorites'], ['History', '/alerts'], ['Pools', '/pools'], ['Settings', '/settings'], ['Health', '/health']] : tabs;
  const mobileRoutes = [['Live Feed', ''], ['Early Watch', '/early'], ['Wallets', '/leaderboard'], ['Favorites', '/favorites']];
  const active = route => path === '/web' + route || (['/leaderboard', '/wallets'].includes(route) && path.startsWith('/web/wallets/'));
  const mobileLink = ([label, route]) => '<a href="/web' + route + '?unit=' + unit + '"' +
    (active(route) ? ' aria-current="page"' : '') + '>' + icon(navigationIcons[route]) + '<span>' + label + '</span></a>';
  const mobileNav = req.publicMode ? '<nav class="mobile-nav" aria-label="Dashboard">' + mobileRoutes.map(mobileLink).join('') +
    '<button type="button" data-more-open' + (mobileRoutes.some(([, route]) => active(route)) ? '' : ' class="current"') + '>' +
    icon('more') + '<span>More</span></button></nav><dialog class="mobile-more" aria-label="More">' +
    '<form method="dialog"><button aria-label="Close menu">Close</button></form>' +
    dashboardTabs.slice(4).map(mobileLink).join('') + '</dialog>' : '';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    pwaHead + '<title>' + escape(title) + ' · Smart Whale Radar</title><link rel="stylesheet" href="/web/radar.css"><script defer src="/web/radar.js"></script></head>' +
    '<body' + (health ? ' data-radar-revision="' + escape(health.revision) + '"' : '') +
    '><a class="skip-link" href="#content">Skip to content</a><aside class="rail' + (req.publicMode ? ' public-rail' : '') + '"><a class="brand" href="/web">' +
    '<span class="brand-mark">' + icon('feed') + '</span><span>Smart Whale<br> Radar</span></a><nav aria-label="Dashboard">' +
    dashboardTabs.map(([label, route]) => '<a aria-label="' + label + '" href="/web' + route + '?unit=' + unit + '"' +
      (path === '/web' + route || (route === '/wallets' && path.startsWith('/web/wallets/')) ? ' aria-current="page"' : '') +
      '><span class="nav-symbol">' + icon(navigationIcons[route]) + '</span><span class="nav-label">' + label +
      '</span><span class="nav-short-label">' + (mobileNavigation[route] ?? label) + '</span></a>').join('') +
    '</nav><div class="rail-foot"><span class="network-dot"></span> Solana mainnet</div></aside>' +
    '<div class="workspace"><header class="topbar"><span class="scope"' +
    (health ? ' data-radar-state="' + health.status + '"' : '') + '><span class="network-dot"></span><span class="radar-state">' + mode +
    '</span>' + (health ? '<time title="Latest confirmed data update">' + when(health.latestDataAt) + '</time>' : '') + '</span>' +
    '<div class="topbar-actions"><nav class="unit-switch" aria-label="' + (tape ? 'Display currency' : 'PnL currency') + '">' + unitLinks + '</nav>' +
    (req.logoutToken ? '<form method="post" action="/web/logout">' +
      input({ type: 'hidden', name: 'csrf', defaultValue: req.logoutToken }) + button('Sign out', {}, 'outline') + '</form>' : '') + '</div></header>' +
    '<main id="content"><div class="page-heading"><h1>' + escape(title) + '</h1>' +
    (descriptions[title] ? '<p>' + escape(descriptions[title].replace(/\.$/, '')) + '</p>' : '') + '</div>' +
    contents + '</main></div>' + mobileNav + '</body></html>';
}

function walletAddress(wallet, full = false) {
  const address = escape(full ? wallet : wallet.slice(0, 6) + '…' + wallet.slice(-5));
  const portfolio = walletPortfolio(wallet);
  if (!portfolio) return address;
  return '<span class="wallet-actions"><a class="mono" href="' + escape(portfolio) +
    '" target="_blank" rel="noopener noreferrer" title="Open wallet on LP Agent">' + address + '</a>' +
    '<button type="button" class="copy" data-copy="' + escape(wallet) + '" aria-label="Copy wallet address">' +
    icon('copy') + '</button></span>';
}

function linkWallet(wallet, req, tab, opening) {
  const target = opening ? '&amp;opening=' + encodeURIComponent(opening.signature) +
    '&amp;position=' + encodeURIComponent(opening.position) + '#opening-details' : '';
  return walletAddress(wallet) + ' <a class="icon-action" aria-label="Radar wallet profile" title="Radar wallet profile" ' +
    'href="/web/wallets/' + encodeURIComponent(wallet) + '?unit=' +
    displayUnit(req.query.unit) + (tab ? '&amp;tab=' + tab : '') + target + '">' + icon('wallets') + '</a>';
}
const poolLink = (address, name) => '<a href="https://app.meteora.ag/dlmm/' + encodeURIComponent(address) +
  '" rel="noreferrer">' + escape(name || address.slice(0, 10)) + '</a>';

function poolIdentity(address, name) {
  const short = address.slice(0, 4) + '…' + address.slice(-4);
  return poolLink(address, name) + '<br><small class="mono" title="' + escape(address) + '">' + escape(short) + '</small>';
}

function moneyValue(unit, db, sol, dollars) {
  if (unit === 'SOL') return sol;
  const solUsd = Number(getMeta(db, 'sol_usd'));
  const usdcUsd = Number(getMeta(db, 'usdc_usd'));
  const valueUsd = dollars ?? (sol != null && solUsd > 0 ? sol * solUsd : null);
  return valueUsd != null && usdcUsd > 0 ? valueUsd / usdcUsd : null;
}

function money(req, db, sol, dollars, tint = false) {
  const unit = displayUnit(req.query.unit);
  const value = moneyValue(unit, db, sol, dollars);
  const content = Number.isFinite(value) ? num(value) + ' ' + unit : '–';
  return tint ? signed(value, content) : content;
}

const source = req => req.publicMode ? 'Meteora DLMM Data API' : 'LP Agent';
const compactUsd = value => Number.isFinite(value) ? '$' +
  new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(value) : '–';
const signed = (value, content) => value > 0 ? '<span class="gain">' + content + '</span>' :
  value < 0 ? '<span class="loss">' + content + '</span>' : content;

function publicActivityTable(req, rows, pools) {
  return table(['Wallet', 'Pool', 'LP coin', 'Opening deposit', 'Strategy', 'Time', 'Transaction'], rows.map(row => [
    linkWallet(row.wallet, req, null, row), poolLink(row.pool, pools.get(row.pool)?.name),
    row.alertMarket ? raw(row.alertMarket.symbol || row.alertMarket.mint) + ' <span class="badge">' + raw(row.alertMarket.tier) + '</span>' +
      (row.alertMarket.marketCapUsd == null ? '' : ' ' + compactUsd(row.alertMarket.marketCapUsd)) : '–',
    '<span class="gain">' + usd(row.openingDepositUsd) + '</span>',
    row.label ? '<span class="badge">' + raw(row.label) + '</span>' : '–', when(row.timestamp),
    '<a class="external" href="https://solscan.io/tx/' + encodeURIComponent(row.signature) + '" rel="noreferrer">Solscan ↗</a>',
  ]));
}

function publicWhaleList(db, req) {
  const pools = new Map(latestPools(db).map(pool => [pool.address, pool]));
  const wallets = new Map();
  for (const row of db.prepare('SELECT * FROM whale_deposits ORDER BY deposit_usd DESC,pool').all()) {
    if (!wallets.has(row.wallet)) wallets.set(row.wallet, { depositUsd: 0, positions: 0, pools: [] });
    const wallet = wallets.get(row.wallet);
    wallet.depositUsd += row.deposit_usd;
    wallet.positions += row.active_positions;
    wallet.pools.push(row);
  }
  const rows = [...wallets].sort(([a, left], [b, right]) => right.depositUsd - left.depositUsd || a.localeCompare(b));
  const note = '<p class="source-note">Expand each wallet’s pool list to see its deposits by pool. Totals include pools with more than US$2,000 in open-position deposits.</p>';
  return note + table(['Wallet', 'Qualifying pools', 'Total deposit USD', 'Active positions', 'Verification'], rows.map(([wallet, group]) => {
    const list = group.pools.map(row => '<li>' + poolIdentity(row.pool, pools.get(row.pool)?.name) +
      ' <span class="gain">' + usd(row.deposit_usd) + '</span></li>').join('');
    return [linkWallet(wallet, req), '<details class="wallet-pools"><summary>' + group.pools.length +
      (group.pools.length === 1 ? ' pool' : ' pools') + '</summary><ul>' + list + '</ul></details>',
      '<strong class="gain">' + usd(group.depositUsd) + '</strong>', num(group.positions), 'Observed whale'];
  }));
}

function poolRankRows(db, address) {
  return db.prepare(`SELECT r.* FROM pool_rank_observations r JOIN (
    SELECT pool,max(observed_at) AS latest FROM pool_rank_observations WHERE wallet=? GROUP BY pool
    ) t ON r.pool=t.pool AND r.observed_at=t.latest WHERE wallet=? ORDER BY rank,pool`).all(address, address);
}

function verificationLabel(evaluation) {
  if (evaluation.cohort === 'comparison') return 'Comparison cohort';
  if (evaluation.status === 'observed') return 'Observed';
  if (evaluation.status === 'verified') return '<span class="badge">Verified Smart LP</span>';
  return ({ candidate: 'Candidate', pending: 'Candidate · in evaluation', insufficient: 'Insufficient evidence',
    inconclusive: 'Inconclusive', not_qualified: 'Did not qualify', stale: 'Verification expired' })[evaluation.status] ?? 'Unverified';
}

function evidencePanels(db, req, address) {
  const ranks = poolRankRows(db, address);
  const pools = new Map(latestPools(db).map(pool => [pool.address, pool.name]));
  const evaluation = smartLpStatus(db, address);
  const measurements = JSON.parse(evaluation.evidence ?? '{}');
  const history = db.prepare('SELECT * FROM smart_lp_evaluations WHERE wallet=? ORDER BY starts_at DESC').all(address);
  const result = '<p class="source-note">' + verificationLabel(evaluation) +
    (measurements.reason ? ' · ' + raw(measurements.reason.replaceAll('_', ' ')) : '') + '</p>';
  const periods = table(['Cohort','Start','End','Result','Net P/L','Net ROI','Win rate','Open loss','Realized drawdown','Excess vs hold','Positive weeks','Profit concentration','Audited positions'], history.map(row => {
    const details = JSON.parse(row.evidence ?? '{}');
    return [raw(row.cohort), when(row.starts_at), when(row.ends_at), raw(row.status.replaceAll('_', ' ')),
      money(req, db, details.netPnl, null, true), pct(details.roi == null ? null : details.roi * 100),
      pct(details.winRate == null ? null : details.winRate * 100), money(req, db, details.openLoss, null, true),
      money(req, db, details.realizedDrawdownSol), money(req, db, details.netExcess, null, true), num(details.positiveWeeks),
      pct(details.largestShare == null ? null : details.largestShare * 100), num(details.benchmarked)];
  }));
  return result + '<div class="overview-grid">' + panel('Pool ranks', '', table(['Pool','Rank','Metric','Source','Observed'],
    ranks.map(rank => [poolLink(rank.pool, pools.get(rank.pool)), '#' + num(rank.rank), 'Total native PnL',
      raw(rank.provider), when(rank.observed_at)]))) + panel('Follow-up performance', '', periods) + '</div>';
}

function smartLeaderboard(db, req) {
  if (req.publicMode) {
    const continuous = getMeta(db, 'public_screening_enabled') === '1';
    const { health, leaderboardAt, wallets, favorites } = continuous ?
      { health: JSON.parse(getMeta(db, 'public_smart_lp_health') ?? 'null'), wallets: [], favorites: [] } :
      publicSmartLpReport(db, Date.now(), true);
    const coverage = continuous && health ? num(health.measured, 0) + ' / ' + num(health.candidates, 0) +
      ' checked this WITA month · ' + num(health.backlog, 0) + ' due · ' + num(health.incomplete, 0) + ' awaiting retry · ETA ' +
      (health.etaSeconds == null ? 'N/A' : num(Math.ceil(health.etaSeconds / 60), 0) + ' min') :
      health ? num(health.measured) + ' / ' + num(health.candidates) + ' wallets measured · ' +
      num(health.incomplete) + ' incomplete' + (Number.isFinite(health.eligible) ? ' · ' + num(health.eligible) + ' eligible' : '') +
      ' · scan ' + raw(health.state) + ' · ' + num(health.windowDays) + ' days · minimum ' + num(health.minClosed) + ' closes' : '';
    const empty = { running: 'Smart LP scan in progress. Rankings appear when the scan finishes.',
      complete: 'No wallets met the Smart LP ranking criteria.', partial: 'No wallets could be ranked from the available history.',
      retained: 'Smart LP rankings are unavailable because wallet history is incomplete.' };
    const favoriteStatus = { queued: 'Queued for evaluation', history_unavailable: 'History unavailable · will retry',
      did_not_qualify: 'Ranking criteria not met', eligible: 'Eligible · unranked' };
    const minimumSample = radarAlertFilters.loadConfig().wallet.minClosedPositions;
    const now = Date.now();
    const period = performancePeriods(now).month;
    const screened = continuous ? screenedWalletGroups(db, now, req.query) : null;
    const groups = [
      ['verified', 'Forward Verified', wallets.filter(row => row.status === 'verified')],
      ['historical', 'Historically Qualified', wallets.filter(row => row.historical && row.status !== 'verified')],
      ['discovery', 'Discovery', [...wallets.filter(row => !row.historical && row.status !== 'verified'), ...favorites]],
    ];
    const rankings = groups.map(([key, title, rows]) => {
      const total = screened?.[key].total ?? rows.length;
      const pageNumber = screened?.[key].page ?? Math.max(1, Math.min(Math.ceil(total / 24), Number.parseInt(req.query[key], 10) || 1));
      const entries = (screened?.[key].rows ?? rows.slice((pageNumber - 1) * 24, pageNumber * 24)).map(row => {
        const stats = row.indexed ?? walletPerformance(db, row.wallet, period);
        return [linkWallet(row.wallet, req, 'closed') + (row.favorite ? ' <span title="Favorite">★</span>' : ''),
          performanceMoney(req, db, stats), ...(continuous ? [row.net ? performanceMoney(req, db, row.net) : 'N/A'] : []),
          pct((row.net ?? stats).roi == null ? null : (row.net ?? stats).roi * 100),
          pct((row.net ?? stats).winRate == null ? null : (row.net ?? stats).winRate * 100), coverageText(stats),
          row.status === 'historical' ? 'Historically Qualified' : favoriteStatus[row.status] ?? verificationLabel(row),
          escape(row.reasons?.join(' · ') || (stats.priced < minimumSample ? 'Monthly sample still small' : '–')) +
          (row.previous === 'historical' ? '<small class="cell-secondary">Previous WITA month · Historically Qualified</small>' : '')];
      });
      const link = (offset, label) => {
        const url = new URL(req.url, 'http://localhost');
        url.searchParams.set(key, pageNumber + offset);
        return '<a href="' + escape(url.pathname + url.search) + '">' + label + '</a>';
      };
      return '<details class="panel wallet-group" data-wallet-group="' + key + '" open><summary><span>' + title +
        '</span><span>' + num(total, 0) + '</span></summary>' +
        table(['Wallet','Indexed PnL this month', ...(continuous ? ['Net after gas'] : []),'ROI','Win rate','Closes priced','Smart LP status','Evidence'], entries) +
        (total > 24 ? '<nav class="tabs" aria-label="' + title + ' pages">' + (pageNumber > 1 ? link(-1, 'Previous') : '') +
          (pageNumber * 24 < total ? link(1, 'Next') : '') + '</nav>' : '') + '</details>';
    }).join('');
    return '<p class="source-note">Radar ranks Solana wallets using closed-position PnL from Meteora. ' +
      'Each ranked candidate is evaluated on a separate follow-up period.</p>' +
      (coverage ? '<p class="source-note">' + coverage + (leaderboardAt ? ' · ranked ' + when(leaderboardAt) : '') + '</p>' : '') +
      '<div class="leaderboard-results">' +
      (!continuous && !wallets.some(row => row.historical || row.status === 'verified') ?
        '<p>' + (empty[health?.state] ?? 'Waiting for the first Smart LP scan.') + '</p>' : '') +
      '<div class="tabs"><button type="button" data-wallet-groups="open">Expand All</button>' +
      '<button type="button" data-wallet-groups="closed">Collapse All</button></div>' + rankings + '</div>';
  }
  const rows = db.prepare(`SELECT * FROM wallets WHERE is_blacklisted=0 AND (current_rank IS NOT NULL OR
    EXISTS(SELECT 1 FROM smart_lp_evaluations WHERE wallet=wallets.address AND cohort='candidate'))
    ORDER BY current_rank IS NULL,current_rank,address LIMIT 200`).all();
  const names = new Map(latestPools(db).map(pool => [pool.address, pool.name]));
  const comparative = db.prepare(`SELECT cohort,
    sum(status='verified') AS passed, sum(status IN ('verified','not_qualified')) AS conclusive,
    sum(status IN ('insufficient','inconclusive')) AS incomplete, sum(status='pending') AS pending
    FROM smart_lp_evaluations GROUP BY cohort ORDER BY cohort`).all();
  return table(['Wallet','Radar rank','Radar score','LP Agent pool rank','Rank observed','PnL cross-check','Smart LP status'], rows.map(row => {
    const best = poolRankRows(db, row.address)[0];
    return [linkWallet(row.address, req), num(row.current_rank), num(row.current_rank == null ? null : row.score),
      best ? '#' + num(best.rank) + ' · ' + poolLink(best.pool, names.get(best.pool)) : '–',
      when(best?.observed_at), raw(row.validation?.replaceAll('_', ' ')), verificationLabel(smartLpStatus(db, row.address))];
  })) + '<div class="overview-grid">' + panel('Follow-up outcomes by group', '',
    table(['Group','Passed','Conclusive','Incomplete','Pending'], comparative.map(group =>
      [raw(group.cohort), num(group.passed), num(group.conclusive), num(group.incomplete), num(group.pending)]))) + '</div>';
}

function walletPerformance(db, wallet, [start, end]) {
  const positions = db.prepare(`SELECT position_pubkey,status,closed_at,pnl_sol,pnl_usd,deposit_sol,token_mint
    FROM positions WHERE wallet=? AND status='closed' AND closed_at>=? AND closed_at<?`).all(wallet, start, end);
  return closedPerformance(positions, start, end);
}

function coverageText(stats) {
  return stats.priced + '/' + stats.count + ' · ' + stats.wins + ' W / ' + stats.losses + ' L / ' + stats.breakeven + ' BE' +
    (stats.unpriced ? ' · ' + stats.unpriced + ' unpriced in SOL' : '') +
    (stats.usdUnpriced ? ' · ' + stats.usdUnpriced + ' missing USD valuation' : '');
}

function performanceMoney(req, db, stats) {
  return displayUnit(req.query.unit) === 'SOL' ? money(req, db, stats.netSol, null, true) :
    stats.netUsd == null ? 'N/A' : signed(stats.netUsd, usd(stats.netUsd));
}

function panel(title, link, html) {
  return '<section class="panel"><div class="panel-heading"><h2>' + title + '</h2>' + link + '</div>' + html + '</section>';
}

function marketTable(pools) {
  const maximum = Math.max(1, ...pools.map(pool => pool.volume24 ?? 0));
  return table(['Pool', 'Volume 24h', 'TVL', 'Fee/TVL'], pools.map(pool => [
    '<div class="pool-name"><span class="pool-token" aria-hidden="true">' +
      raw((pool.tokenSymbol || pool.name || '?').slice(0, 2).toUpperCase()) + '</span> ' + poolLink(pool.address, pool.name) + '</div>',
    '<div class="bar-value">' + compactUsd(pool.volume24) + '<meter min="0" max="100" value="' +
      Math.round((pool.volume24 ?? 0) * 100 / maximum) + '"></meter></div>',
    compactUsd(pool.tvl), '<span class="gain">' + pct(pool.feeTvl == null ? null : pool.feeTvl * 100) + '</span>',
  ]));
}

function rangeMarketCaps(db) {
  const cache = JSON.parse(getMeta(db, 'public_range_market_caps') ?? 'null');
  return cache?.at >= Date.now() - 10 * 60000 ? cache.byPool : {};
}

function rangeMarket(pool, cached) {
  const indexed = pool?.takenAt >= Date.now() - 10 * 60000 ? classifyOpeningMarket(pool) : null;
  return indexed?.marketCapUsd > 0 ? { ...indexed, inverted: indexed.mint === pool.tokenY } : cached;
}

function binRange(position, market, lastObserved = false) {
  const lo = position.lower_bin_id;
  const hi = position.upper_bin_id;
  const active = position.status !== 'closed' && Number.isInteger(position.active_bin_id) ? position.active_bin_id : null;
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi) return '<div class="bin-range"><small>Range unavailable</small></div>';
  const min = Math.min(lo, active ?? lo) - 0.5;
  const max = Math.max(hi, active ?? hi) + 0.5;
  const inverted = Boolean(market?.inverted);
  const offset = id => (100 * (inverted ? max - id : id - min) / (max - min)).toFixed(3) + '%';
  const [left, right] = inverted ? [hi, lo] : [lo, hi];
  const step = position.bin_step;
  const logPriceRatio = id => (id - active) * (inverted ? -1 : 1) * Math.log1p(step / 10000);
  const priceOffset = (id, digits = 2) => {
    if (active == null || !(step > 0)) return '';
    const delta = Math.expm1(logPriceRatio(id)) * 100;
    return Number.isFinite(delta) ? (delta > 0 ? '+' : '') + pct(delta || 0, digits) : '';
  };
  const binLabel = id => 'Bin ' + num(id, 0);
  const displayPrice = id => {
    const stored = id === lo ? position.min_price : position.max_price;
    const oriented = inverted && stored > 0 ? 1 / stored : stored;
    return oriented > 0 ? oriented.toLocaleString('en-US', { maximumSignificantDigits: 7 }) : 'N/A';
  };
  const single = lo === hi;
  const leftOffset = priceOffset(left);
  const rightOffset = priceOffset(right);
  let bounds = [leftOffset || binLabel(left), rightOffset || binLabel(right)];
  if (single) bounds = [binLabel(left) + (leftOffset ? ' · ' + leftOffset : '')];
  else if (bounds[0] === bounds[1]) {
    const precise = [priceOffset(left, 4), priceOffset(right, 4)];
    bounds = !precise[0] || precise[0] === precise[1] ? [binLabel(left), binLabel(right)] : precise;
  }
  const capAtBin = id => {
    if (lastObserved || active == null || !(step > 0) || !(market?.marketCapUsd > 0)) return '';
    const cap = market.marketCapUsd * Math.exp(logPriceRatio(id));
    if (!Number.isFinite(cap) || cap <= 0) return '';
    return '<span class="range-market-cap" title="' + escape('Estimated ' + (market.symbol || 'token') +
      ' market cap at this bin · ' + (market.marketCapSource || 'DEX Screener') + ' reference') + '">' + compactUsd(cap) + '</span>';
  };
  const outOfRange = active != null && (active < lo || active > hi);
  const state = position.status === 'closed' ? 'Closed' : active == null ? 'Active bin unavailable' :
    outOfRange ? 'Out of range' : 'In range';
  return '<div class="bin-range' + (outOfRange ? ' is-out-of-range' : '') +
    '">' + (!lastObserved && active != null && step > 0 && !(market?.marketCapUsd > 0) ? '<small>Market cap unavailable</small>' : '') +
    '<div class="range-bounds' + (single ? ' single-bin' : '') + '">' + bounds.map((label, i) => {
      const id = i === 0 ? left : right;
      const cap = capAtBin(id);
      return '<span class="range-endpoint">' + cap + '<span data-range-bound data-pct="' + escape(label) +
        '" data-reference="' + (active != null && step > 0 ? '1' : '0') + '" data-price="' + escape(displayPrice(id)) +
        '" data-bin="' + escape(binLabel(id)) + '">' + label + '</span></span>';
    }).join('') + '</div>' +
    '<div class="range-track" role="img" aria-label="' + escape((single ? 'Bin ' + lo : 'Bins ' + lo + ' to ' + hi) +
      (active == null ? '' : ', active bin ' + active) + ', ' + (lastObserved ? 'Last observation · ' : '') + state) + '">' +
    '<i class="range-fill" style="--lo:' + offset(left + (inverted ? 0.5 : -0.5)) +
    ';--hi:' + offset(right + (inverted ? -0.5 : 0.5)) + '"></i>' +
    '<i class="range-end" title="' + binLabel(left) + '" style="--x:' + offset(left) + '"></i>' +
    (single ? '' : '<i class="range-end" title="' + binLabel(right) + '" style="--x:' + offset(right) + '"></i>') +
    (active == null ? '' : '<i class="range-marker" title="Active bin ' + active + '" style="--x:' + offset(active) + '"></i>') +
    '</div><small><span class="range-status">' + (lastObserved ? 'Last observation · ' : '') + state + '</span>' +
    (active == null ? '' : ' · Active bin ' + num(active, 0)) + '</small></div>';
}

function liquidityChart(position, bins, observedAt, metric = 'Relative position liquidity') {
  const { lower_bin_id: lo, upper_bin_id: hi } = position;
  const active = position.status !== 'closed' && Number.isInteger(position.active_bin_id) ? position.active_bin_id : null;
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo) return '<small>Bin distribution unavailable</small>';
  const stride = Math.ceil((hi - lo + 1) / 110);
  const groups = Array.from({ length: Math.ceil((hi - lo + 1) / stride) }, (_, index) => ({
    lo: lo + index * stride, hi: Math.min(hi, lo + (index + 1) * stride - 1), liquidity: 0,
  }));
  for (const bin of bins) {
    const value = Number(bin.liquidity);
    if (Number.isInteger(bin.id) && bin.id >= lo && bin.id <= hi && Number.isFinite(value) && value > 0) {
      groups[Math.floor((bin.id - lo) / stride)].liquidity += value;
    }
  }
  const max = Math.max(...groups.map(group => group.liquidity));
  if (!max) return '<small>No liquidity currently funded in bins ' + num(lo, 0) + ' to ' + num(hi, 0) + '</small>';
  const outside = active != null && (active < lo || active > hi);
  const edge = active < lo ? 'left' : 'right';
  const marker = outside ? '<i class="bin-chart-marker ' + edge + '" title="Active bin ' + active +
    ' · ' + (edge === 'left' ? 'below' : 'above') + ' range"></i>' : '';
  const summary = metric + ' by ' + (stride === 1 ? 'bin' : 'bin group') +
    (outside ? ', active bin ' + active + (edge === 'left' ? ' below' : ' above') + ' range' : '');
  return '<div class="bin-chart" role="img" aria-label="' + escape(summary) + '">' + groups.map(group => {
    const relation = !Number.isInteger(active) ? '' : active > group.hi ? ' below' : active < group.lo ? ' above' : ' active';
    const title = 'Bin ' + group.lo + (group.hi === group.lo ? '' : ' to ' + group.hi) + ' · ' +
      pct(group.liquidity / max * 100, 1) + ' of peak';
    return '<i class="liquidity-bar' + relation + '" style="--weight:' + (group.hi - group.lo + 1) +
      ';--height:' + (group.liquidity / max * 100).toFixed(3) + '%" title="' + escape(title) + '"></i>';
  }).join('') + marker + '</div><small>Bins ' + num(lo, 0) + ' to ' + num(hi, 0) +
    (stride > 1 ? ' · grouped up to ' + stride + ' per bar' : '') + ' · ' + when(observedAt) + '</small>';
}

function positionStrategy(position) {
  const label = position.strategy_label?.replaceAll('BIDASK', 'BID-ASK');
  return label ? '<span class="badge">' + escape(label) + '</span>' +
    (position.strategy_source === 'instruction' ? (isSignature(position.openingSignature) ?
      ' <small><a href="https://solscan.io/tx/' + escape(position.openingSignature) +
      '" rel="noreferrer">Opening deposit</a></small>' : ' <small>Instruction</small>') :
      position.strategy_source === 'distribution' ? ' <small>Estimated from bins</small>' : '') :
    '<small>Strategy unknown</small>';
}

function positionRange(position, savedBins, { canRead, market, lastObserved, refresh }) {
  const actionable = position.status === 'open' && canRead;
  const lastSeen = savedBins[0]?.snapshot_at;
  return '<div class="position-range"><div class="range-strategy">' + positionStrategy(position) + '</div>' +
    binRange(position, market, lastObserved) +
    (actionable || savedBins.length ? '<details class="bin-details"' + (actionable ? ' data-position-bins="' +
      escape(position.position_pubkey) + '"' + (refresh ? ' data-refresh-range' : '') : '') +
      '><summary>' + (actionable ? 'On-chain bins' : 'Saved bin snapshot') +
      '</summary><div class="bin-detail-content" aria-live="polite">' +
      (savedBins.length ? liquidityChart(position, savedBins, lastSeen) : '') + '</div></details>' :
      '<small class="bin-unavailable">Bin snapshot unavailable</small>') + '</div>';
}

function alertsTable(db, req, rows) {
  return table(['Time', 'Wallet', 'Pool', 'Activity', 'Size', 'Strategy', 'Transaction'], rows.map(row => {
    const detail = JSON.parse(row.detail);
    return [when(row.sent_at ?? row.ready_at), linkWallet(row.wallet, req) + (detail.smartLp ? ' <span class="badge">Smart LP</span>' : ''), poolLink(row.pool, detail.name),
      raw(detail.kind), metric((detail.fullyPriced ? '' : '≥') + money(req, db, row.size_sol), 'Solana RPC · Jupiter Price'),
      raw(detail.label), '<a href="https://solscan.io/tx/' + encodeURIComponent(row.signature) + '" rel="noreferrer">Solscan</a>'];
  }));
}

function walletList(db, req) {
  const q = req.query;
  const sortKeys = { rank: 'coalesce(w.current_rank,999999)', score: 'w.score DESC',
    pnl: 'w.realized_pnl_sol DESC', roi: 'w.roi DESC', win: 'w.win_rate DESC', size: 'w.avg_position_sol DESC', seen: 'w.last_seen_at DESC' };
  const predicates = [];
  const args = [];
  if (q.q?.length) {
    predicates.push('(instr(w.address,?)>0 OR instr(lower(w.tags),lower(?))>0)');
    args.push(String(q.q).slice(0, 128), String(q.q).slice(0, 128));
  }
  const strategy = labels.indexOf(q.strategy);
  if (strategy >= 0) {
    const field = 's.pct_' + labels[strategy].toLowerCase();
    predicates.push(field + '>0 AND ' + field + '>=max(s.pct_spot,s.pct_curve,s.pct_bidask,s.pct_mixed)');
  }
  if (q.favorites === '1') predicates.push('w.is_favorite=1');
  if (q.hide === '1') predicates.push('w.is_blacklisted=0');
  if (q.inRange === '1') predicates.push("EXISTS(SELECT 1 FROM positions p WHERE p.wallet=w.address AND p.status='open' AND p.in_range=1)");
  for (const [key, column] of [['score', 'w.score'], ['size', 'w.avg_position_sol']]) {
    if (q[key] !== '' && Number.isFinite(Number(q[key]))) {
      predicates.push(column + '>=?');
      args.push(Number(q[key]));
    }
  }
  const page = Math.min(100000, Math.max(1, Math.trunc(Number(q.page) || 1)));
  const where = predicates.length ? 'WHERE ' + predicates.join(' AND ') : '';
  const sort = Object.hasOwn(sortKeys, q.sort) ? sortKeys[q.sort] : sortKeys.rank;
  const rows = db.prepare(`SELECT w.*,s.pct_spot,s.pct_curve,s.pct_bidask,s.pct_mixed,s.avg_width_pct FROM wallets w
     LEFT JOIN wallet_strategy_profile s ON s.wallet=w.address ${where} ORDER BY ${sort},w.address LIMIT 51 OFFSET ?`)
    .all(...args, (page - 1) * 50);
  const option = (value, text, selected) => '<option value="' + escape(value) + '"' + (selected ? ' selected' : '') + '>' + escape(text) + '</option>';
  const check = (key, label) => '<label class="check"><input type="checkbox" name="' + key + '" value="1"' +
    (q[key] === '1' ? ' checked' : '') + '>' + label + '</label>';
  const filters = '<form class="filters" method="get"><input type="hidden" name="unit" value="' + displayUnit(q.unit) + '">' +
    '<label>Search<input name="q" value="' + escape(q.q) + '" placeholder="Address or tag"></label>' +
    '<label>Strategy<select name="strategy">' + option('', 'All', !q.strategy) + labels.map(label => option(label, label, q.strategy === label)).join('') + '</select></label>' +
    '<label>Sort<select name="sort">' + Object.keys(sortKeys).map(key => option(key, key, q.sort === key)).join('') + '</select></label>' +
    '<label>Min score<input name="score" type="number" min="0" max="100" step="any" value="' + escape(q.score) + '"></label>' +
    '<label>Min size (SOL)<input name="size" type="number" min="0" step="any" value="' + escape(q.size) + '"></label>' +
    check('favorites', 'Favorites') + check('hide', 'Hide blacklisted') + check('inRange', 'In range') + '<button>Apply</button></form>';
  const paging = number => {
    const target = new URL(req.url, 'http://localhost');
    target.searchParams.set('page', number);
    return '<a href="' + escape(target.pathname + target.search) + '">' + (number < page ? 'Previous' : 'Next') + '</a>';
  };
  const content = rows.slice(0, 50).map(row => {
    const dominant = labels.map(label => [label, row['pct_' + label.toLowerCase()]]).sort((a, b) => b[1] - a[1])[0];
    return [linkWallet(row.address, req), num(row.current_rank), metric(num(row.score), 'Whale Radar · closed positions'),
      metric(money(req, db, row.realized_pnl_sol, null, true), source(req) + ' · SOL PnL'),
      signed(row.roi, pct(row.roi == null ? null : row.roi * 100)), pct(row.win_rate == null ? null : row.win_rate * 100), num(row.n_closed),
      dominant[1] == null ? '–' : '<span class="badge">' + dominant[0] + ' ' + pct(dominant[1]) + '</span>',
      money(req, db, row.avg_position_sol), pct(row.avg_width_pct), when(row.last_seen_at), row.is_favorite ? '★' : '–',
      row.is_blacklisted ? 'Yes' : '–', raw(row.tags)];
  });
  const columns = ['Wallet','Rank','Score','PnL','ROI','Win rate','Closed','Strategy','Avg size','Avg width','Last seen','Favorite','Blacklist','Tags'];
  return filters + table(columns, content) +
    '<div class="pages">' + (page > 1 ? paging(page - 1) : '') + (rows.length > 50 ? paging(page + 1) : '') + '</div>';
}

function openingDetails(opening, position, info) {
  const bins = opening.openingBins;
  const range = bins && relativePriceRange(bins.lower, bins.upper, bins.active, info?.binStep ?? position?.bin_step,
    info?.tokenX === SOL);
  const endpoints = range ? [...new Set([range.min, range.max])].map(value => (value > 0 ? '+' : '') + pct(value || 0)).join(' to ') :
    Number.isInteger(bins?.lower) && Number.isInteger(bins?.upper) ? `Bins ${num(bins.lower, 0)} to ${num(bins.upper, 0)}` : '–';
  const status = opening.closed || position?.status === 'closed' ? 'Closed' : position?.current_observation ? 'Open' :
    position ? 'Last observed open · ' + when(position.last_checked_at) : 'Outside the latest position sample';
  const pro = opening.protocol === 'dlmm_pro';
  const deltas = pro ? opening.proLiquidity ?? [] : [];
  const maxLiquidity = Math.max(0, ...deltas.flatMap(row => row.slots.map(item => Number(item.liquidity))));
  const proRanges = deltas.flatMap(row => row.slots.map(({ slot, liquidity }) => {
    const ticks = opening.proRanges?.[slot];
    return [row.action === 'added' ? 'Add' : 'Remove', num(slot + 1, 0),
      ticks ? raw(ticks.lower + ' to ' + ticks.upper) : 'N/A', escape(liquidity) + (maxLiquidity > 0 ?
        '<meter min="0" max="100" value="' + (100 * Number(liquidity) / maxLiquidity) +
        '" aria-label="Liquidity relative to largest change in transaction"></meter>' : '')];
  }));
  return '<div id="opening-details">' + panel(opening.kind === 'added' ? 'Liquidity added' : opening.kind === 'removed' ? 'Liquidity removed' :
    opening.kind === 'closed' ? 'Position closed' : 'Position opening', '',
    table(['Pool', 'Position', 'Opening deposit', 'Strategy', 'Opening range', 'Opened', 'Current status'], [[
      poolLink(opening.pool, info?.name ?? position?.pool_name), raw(opening.position),
      '<strong>' + usd(opening.openingDepositUsd ?? opening.removedUsd) + '</strong>', raw(opening.label), raw(endpoints),
      '<a class="external" href="https://solscan.io/tx/' + encodeURIComponent(opening.signature) + '" rel="noreferrer">' +
        when(opening.timestamp) + ' ↗</a>', status,
    ]], true)) + (pro ? panel('DLMM Pro transaction liquidity', 'Historic USD valuation unavailable', proRanges.length ?
      table(['Action', 'Position slot', 'Ticks recorded at opening', 'Liquidity units'], proRanges) :
      '<p class="openings-empty">Slot data unavailable for this transaction.</p>') : '') + '</div>';
}

function walletDetail(db, req, w, csrf, canReadBins) {
  const opening = req.publicMode && isSignature(req.query.opening) && isAddress(req.query.position) ?
    publicOpening(db, w.address, req.query.opening, req.query.position) : null;
  const selected = opening && db.prepare(`SELECT p.*,status='open' AND last_checked_at>=? AS current_observation
    FROM positions p WHERE position_pubkey=? AND wallet=? AND pool=?`)
    .get(Date.now() - 15 * 60000, opening.position, w.address, opening.pool);
  const tab = ['open', 'closed', 'alerts'].includes(req.query.tab) ? req.query.tab : selected?.status === 'closed' ? 'closed' : 'open';
  const unit = displayUnit(req.query.unit);
  const profile = db.prepare('SELECT * FROM wallet_strategy_profile WHERE wallet=?').get(w.address);
  const averages = db.prepare(`SELECT avg(CASE WHEN status='closed' THEN (closed_at-opened_at)/60000.0 END) AS hold,
    avg(deposit_sol) AS size FROM positions WHERE wallet=?`).get(w.address);
  const editor = '<form class="filters" method="post"><input type="hidden" name="csrf" value="' + csrf +
    '"><label>Note<input name="note" maxlength="1000" value="' + escape(w.note) + '"></label>' +
    '<label>Tags<input name="tags" maxlength="240" value="' + escape(w.tags) + '"></label>' +
    '<label class="check"><input type="checkbox" name="favorite" value="1"' + (w.is_favorite ? ' checked' : '') + '>Favorite</label>' +
    '<label class="check"><input type="checkbox" name="blacklist" value="1"' + (w.is_blacklisted ? ' checked' : '') +
    '>Blacklist</label><button>Save</button></form>';
  const strategies = { SPOT: 'Spot', CURVE: 'Curve', BIDASK: 'Bid–Ask', WAVE: 'Wave', MIXED: 'Mixed',
    CUSTOM: 'Custom', UNKNOWN: 'Unknown' };
  const distribution = db.prepare(`SELECT CASE UPPER(strategy_label) WHEN 'SPOT' THEN 'SPOT' WHEN 'CURVE' THEN 'CURVE'
    WHEN 'BIDASK' THEN 'BIDASK' WHEN 'BID-ASK' THEN 'BIDASK' WHEN 'WAVE' THEN 'WAVE' WHEN 'MIXED' THEN 'MIXED'
    WHEN 'CUSTOM' THEN 'CUSTOM' WHEN 'CUSTOM REBALANCE' THEN 'CUSTOM' ELSE 'UNKNOWN' END AS strategy,count(*) AS total
    FROM positions WHERE wallet=? GROUP BY 1`).all(w.address);
  const counts = new Map(distribution.map(row => [row.strategy,row.total]));
  const sample = distribution.reduce((total, row) => total + row.total, 0);
  const breakdown = Object.entries(strategies).map(([key, label]) => {
    const value = sample ? 100 * (counts.get(key) ?? 0) / sample : null;
    return '<label>' + label + ' ' + pct(value) + '<progress max="100" value="' + (value ?? 0) + '"></progress></label>';
  }).join('');
  const stats = '<div class="profile"><section>' + breakdown + '</section><section>' +
    '<div>Strategy coverage ' + (sample - (counts.get('UNKNOWN') ?? 0)) + '/' + sample + '</div>' +
    '<div>Average width ' + pct(profile?.avg_width_pct) + '</div><div>One-sided ' + pct(profile?.pct_one_sided) +
    '</div><div>Observed in range ' + pct(profile?.pct_time_in_range) + '</div><div>Average hold ' +
    (averages.hold == null ? 'N/A' : Math.floor(averages.hold / 1440) + ' d ' + Math.floor(averages.hold % 1440 / 60) + ' h') +
    '</div><div>Average deposit ' + money(req, db, averages.size) + '</div></section></div>';
  const links = '<nav class="tabs">' + [['open','Active'],['closed','Closed'],['alerts','Alerts']].map(([v, label]) =>
    '<a ' + (v === tab ? 'aria-current="page" ' : '') + 'href="?tab=' + v + '&amp;unit=' + unit + '">' + label + '</a>').join('') + '</nav>';
  const pool = new Map(latestPools(db).map(p => [p.address, p]));
  let rows;
  if (tab === 'alerts') {
    rows = req.publicMode ? publicActivityTable(req, publicActivity(db, { wallet: w.address, limit: 200 }), pool) :
      alertsTable(db, req, db.prepare('SELECT * FROM alerts WHERE wallet=? AND sent_at IS NOT NULL ORDER BY id DESC LIMIT 200').all(w.address));
  } else {
    const total = db.prepare('SELECT count(*) FROM positions WHERE wallet=? AND status=?').pluck().get(w.address, tab);
    const pageNumber = Math.max(1, Math.min(Math.ceil(total / 50), Number.parseInt(req.query.page, 10) || 1));
    const positions = db.prepare('SELECT * FROM positions WHERE wallet=?' +
      ' AND status=? ORDER BY (position_pubkey=?) DESC,coalesce(closed_at,opened_at) DESC,position_pubkey LIMIT 50 OFFSET ?')
      .all(w.address, tab, selected?.position_pubkey ?? null, (pageNumber - 1) * 50);
    const caps = rangeMarketCaps(db);
    const binsFor = db.prepare('SELECT bin_id AS id, liquidity, snapshot_at FROM position_bins WHERE position_pubkey=? ORDER BY bin_id');
    const rendered = positions.map(p => {
      const info = pool.get(p.pool);
      const flags = info?.risks?.join(', ');
      const isSelected = p.position_pubkey === selected?.position_pubkey;
      const lastObserved = p.status === 'open' && Date.now() - p.last_checked_at > 15 * 60000;
      return [poolLink(p.pool, p.pool_name) + (flags ? '<br><small>' + raw(flags) + '</small>' : ''),
        metric(usd(info?.fdv) + ' / ' + usd(info?.tvl), (info?.fdvSource || 'Jupiter') + ' price × supply · Meteora TVL'),
        positionRange(p, binsFor.all(p.position_pubkey), { canRead: canReadBins, market: rangeMarket(info, caps[p.pool]),
          lastObserved, refresh: isSelected }),
        metric(money(req, db, p.pnl_sol, p.pnl_usd, true), source(req) + (p.status === 'closed' ? ' · Realized PnL' : ' · Unrealized PnL')) +
        (p.status === 'open' ? '<small class="cell-secondary">' + (lastObserved ? 'Stale · ' : 'Observed · ') + when(p.last_checked_at) + '</small>' : ''),
        when(p.opened_at) + '<br><small>' +
        (p.closed_at && p.opened_at ? num((p.closed_at - p.opened_at) / DAY, 1) + ' d' : age(p.opened_at)) + '</small>',
        money(req, db, p.deposit_sol, p.deposit_usd), money(req, db, p.withdraw_sol),
        p.deposit_sol == null || p.withdraw_sol == null ? 'N/A' : num(p.deposit_sol - p.withdraw_sol) + ' SOL',
        money(req, db, p.current_sol),
        money(req, db, p.fees_sol) + ' / ' + money(req, db, p.unclaimed_sol)];
    });
    if (positions.length) {
      const totals = db.prepare(`SELECT sum(pnl_sol) AS pnl_sol,sum(pnl_usd) AS pnl_usd,sum(deposit_sol) AS deposit_sol,
        sum(deposit_usd) AS deposit_usd,sum(withdraw_sol) AS withdraw_sol,sum(fees_sol) AS fees_sol,
        sum(unclaimed_sol) AS unclaimed_sol,sum(current_sol) AS current_sol,
        CASE WHEN count(deposit_sol)=count(*) AND count(withdraw_sol)=count(*) THEN sum(deposit_sol-withdraw_sol) END AS net_sol
        FROM positions WHERE wallet=? AND status=?`).get(w.address, tab);
      rendered.push(['<strong>Total</strong>', '', '', money(req, db, totals.pnl_sol, totals.pnl_usd), '',
        money(req, db, totals.deposit_sol, totals.deposit_usd), money(req, db, totals.withdraw_sol),
        totals.net_sol == null ? 'N/A' : num(totals.net_sol) + ' SOL', money(req, db, totals.current_sol),
        money(req, db, totals.fees_sol) + ' / ' + money(req, db, totals.unclaimed_sol)]);
    }
    const relative = tab === 'open' && positions.some(p => p.active_bin_id != null && p.bin_step > 0);
    rows = '<section data-position-table>' + (positions.length ? '<label class="range-unit">Range unit <select data-range-unit>' +
      (relative ? '<option value="pct">%</option>' : '') + '<option value="price">Price</option>' +
      '<option value="bin"' + (relative ? '' : ' selected') + '>Bin</option></select></label>' : '') +
      table(['Pool','FDV / TVL','Strategy / range','PnL','Opened / age','Deposits','Withdrawals','Net deposit','Current LP','Claimed / unclaimed'], rendered, true) + '</section>';
    const pagination = (offset, label) => '<a href="?tab=' + tab + '&amp;unit=' + unit + '&amp;page=' + (pageNumber + offset) + '">' + label + '</a>';
    if (total > 50) rows += '<nav class="tabs" aria-label="Position pages">' + (pageNumber > 1 ? pagination(-1, 'Previous') : '') +
      (pageNumber * 50 < total ? pagination(1, 'Next') : '') + '</nav>';
  }
  const periods = performancePeriods(Date.now());
  const names = { month: 'This month (WITA)', previous: 'Previous month (WITA)', '7d': '7 days', '30d': '30 days', '90d': '90 days' };
  const performance = table(['Period', 'Indexed realized PnL', 'ROI', 'Win rate', 'Coverage'], Object.entries(periods).map(([key, period]) => {
    const row = walletPerformance(db, w.address, period);
    return [names[key], performanceMoney(req, db, row), pct(row.roi == null ? null : row.roi * 100),
      pct(row.winRate == null ? null : row.winRate * 100), coverageText(row)];
  }));
  const job = req.publicMode && db.prepare('SELECT attempts FROM wallet_jobs WHERE wallet=?').get(w.address);
  const scope = (job ? '<p class="source-note" role="status">' + (job.attempts ? 'Profile data partial · refresh will retry' :
    'Profile refresh queued') + '</p>' : '') + performance + stats + evidencePanels(db, req, w.address);
  return '<p class="mono address">' + walletAddress(w.address, true) + '</p>' + editor +
    (opening ? openingDetails(opening, selected, pool.get(opening.pool)) : '') + scope + links + rows;
}

function isPublicCandidate(db, wallet) {
  return wallet.current_rank != null || Boolean(db.prepare('SELECT 1 FROM smart_lp_evaluations WHERE wallet=? LIMIT 1').get(wallet.address));
}

function csvValue(value) {
  let data = String(value ?? '');
  if (typeof value === 'string' && /^[\s\uFEFF]*[=+@-]/.test(data)) data = "'" + data;
  return '"' + data.replaceAll('"', '""') + '"';
}

function exportStatement(db, table, publicSnapshot) {
  if (!publicSnapshot) return db.prepare('SELECT * FROM ' + table);
  const candidates = "SELECT address FROM wallets WHERE current_rank IS NOT NULL OR address IN (SELECT wallet FROM smart_lp_evaluations WHERE cohort='candidate')";
  const positions = `SELECT p.position_pubkey FROM positions p WHERE (p.status='closed' AND p.wallet IN (${candidates})) OR
    (EXISTS (SELECT 1 FROM whale_deposits q WHERE q.wallet=p.wallet AND q.pool=p.pool)
    AND (p.status='closed' OR p.position_pubkey IN (SELECT position_pubkey FROM current_position_observations)))`;
  if (table === 'wallets') return db.prepare('SELECT * FROM wallets WHERE address IN (SELECT wallet FROM whale_deposits UNION ' + candidates + ')');
  if (table === 'positions' || table === 'position_bins') {
    return db.prepare('SELECT * FROM ' + table + ' WHERE position_pubkey IN (' + positions + ')');
  }
  return db.prepare('SELECT * FROM ' + table);
}

export function createWeb({ db, settings, tools, diagnostics }) {
  const hash = settings.webPassword;
  if (!settings.webUser || !/^\$2[aby]\$(0[4-9]|1[0-4])\$[./A-Za-z0-9]{53}$/.test(hash)) {
    throw new Error('WEB_USER and WEB_PASSWORD (bcrypt hash) are required');
  }
  const sessions = webSessions(db, settings.webUser, hash);
  const csrfSecret = randomBytes(32);
  const token = address => createHmac('sha256', csrfSecret).update(address).digest('hex');
  const binCache = new Map();
  const app = Fastify({ bodyLimit: 16384 });
  if (diagnostics) app.addHook('onResponse', async (req, reply) => {
    diagnostics.record(req.routeOptions.url, reply.elapsedTime);
  });
  app.register(helmet, { contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } } });
  app.register(rateLimit, { max: 90, timeWindow: '1 minute' });
  app.register(formbody);
  app.addHook('preHandler', async (req, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const route = req.routeOptions.url;
    if (route === '/web/login' || route === '/web/logout' || route === '/web/radar.css' ||
        Object.hasOwn(assetTypes, route?.slice(5) ?? '')) return;
    if (route === '/api/agent-dorm/status') {
      const key = settings.dormApiKey;
      if (!key) return reply.code(404).send();
      if (!equal(req.headers.authorization ?? '', 'Bearer ' + key)) {
        return reply.header('www-authenticate', 'Bearer').code(401).send({ error: 'Unauthorized' });
      }
      return;
    }
    req.radarSession = sessions.current(req);
    if (!req.radarSession) {
      const auth = req.headers.authorization?.match(/^Basic ([A-Za-z0-9+/=]+)$/i);
      const decoded = auth && Buffer.from(auth[1], 'base64').toString('utf8');
      const index = decoded?.indexOf(':') ?? -1;
      if (index < 0 || !await sessions.credentials(decoded.slice(0, index), decoded.slice(index + 1))) {
        if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
          return reply.code(303).header('location', '/web/login?next=' + encodeURIComponent(safeNext(req.url))).send();
        }
        return reply.header('www-authenticate', 'Basic realm="Whale Radar", charset="UTF-8"').code(401).send('Authentication required');
      }
    } else req.logoutToken = sessions.logoutToken(req.radarSession);
    req.publicMode = Boolean(getMeta(db, 'public_worker_started_at') || getMeta(db, 'public_snapshot_at'));
    req.radarMock = settings.mock;
  });
  const page = (reply, req, title, html) => {
    if (req.publicMode) req.publicHealth = publicHealth(db);
    return reply.type('text/html; charset=utf-8').send(main(req, title, html));
  };
  function loginPage(reply, next, options = {}) {
    const { status = 200, error, remember = true } = options;
    const nonce = sessions.challenge(reply);
    return reply.code(status).type('text/html; charset=utf-8').send(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
      pwaHead + '<title>Sign in · Smart Whale Radar</title><link rel="stylesheet" href="/web/radar.css"></head><body>' +
      '<main class="sign-in"><section class="panel"><img src="/web/radar.svg" width="56" height="56" alt="">' +
      '<h1>Smart Whale Radar</h1><p>Sign in to monitor Meteora LP activity</p>' +
      (error ? '<p role="alert">' + escape(error) + '</p>' : '') +
      '<form method="post" action="/web/login">' +
      input({ type: 'hidden', name: 'csrf', defaultValue: nonce }) +
      input({ type: 'hidden', name: 'next', defaultValue: next }) +
      '<label>Username' + input({ name: 'username', autoComplete: 'username', required: true, maxLength: 256 }) + '</label>' +
      '<label>Password' + input({ name: 'password', type: 'password', autoComplete: 'current-password', required: true }) + '</label>' +
      '<label class="remember">' + input({ type: 'checkbox', name: 'remember', value: '1', defaultChecked: remember }) +
      'Remember this device</label>' + button('Sign in') + '</form></section></main></body></html>');
  }
  app.get('/web/login', (req, reply) => {
    const next = safeNext(req.query.next);
    if (sessions.current(req)) return reply.code(303).header('location', next).send();
    return loginPage(reply, next);
  });
  app.post('/web/login', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async (req, reply) => {
    const next = safeNext(req.body?.next);
    if (!sessions.allowsLogin(req)) return loginPage(reply, next, { status: 403, error: 'Sign-in form expired. Try again.' });
    const remember = req.body.remember === '1';
    if (!await sessions.credentials(req.body.username, req.body.password)) {
      return loginPage(reply, next, { status: 401, error: 'Invalid username or password.', remember });
    }
    sessions.start(req, reply, remember);
    return reply.code(303).header('location', next).send();
  });
  app.post('/web/logout', (req, reply) => sessions.end(req, reply)
    ? reply.code(303).header('location', '/web/login').send() : reply.code(403).send('Invalid session or logout token'));
  for (const [name, type] of Object.entries(assetTypes)) {
    const contents = readFileSync(new URL('./assets/' + name, import.meta.url));
    app.get('/web/' + name, (_, reply) => reply.header('cache-control', 'public, max-age=86400').type(type).send(contents));
  }
  app.get('/web/radar.css', (_, reply) => reply.type('text/css; charset=utf-8').send(css));
  app.get('/web/radar.js', (_, reply) => reply.type('application/javascript; charset=utf-8').send(js));
  app.get('/web/animations.js', (_, reply) => existsSync(animations)
    ? reply.type('application/javascript; charset=utf-8').send(readFileSync(animations, 'utf8')) : reply.code(404).send());
  app.get('/web', (req, reply) => {
    if (req.publicMode) return page(reply, req, 'Live Whale Feed', publicFeed(db, req));
    const midnight = Math.floor(Date.now() / DAY) * DAY;
    const count = db.prepare(`SELECT (SELECT count(*) FROM wallets) AS wallets,
      (SELECT count(*) FROM positions WHERE status='open') AS positions,
      (SELECT count(*) FROM alerts WHERE sent_at>=?) AS alerts`).get(midnight);
    const whales = whalePools(db);
    const whaleWallets = new Set(whales.flatMap(row => row.wallets.map(wallet => wallet.wallet)));
    const deposits = whales.reduce((sum, row) => sum + row.depositUsd, 0);
    const active = req.publicMode ? db.prepare('SELECT coalesce(sum(active_positions),0) AS n FROM whale_deposits').get().n : count.positions;
    const pools = latestPools(db);
    const byPool = new Map(pools.map(pool => [pool.address, pool]));
    const openings = req.publicMode ? publicActivity(db) : [];
    const stats = [['Whale wallets',num(whaleWallets.size),'◎'],
      [req.publicMode ? 'Whale positions' : 'Tracked open positions',num(active),'◈'],
      ['Whale deposits',usd(deposits),'≋'],
      req.publicMode ? ['Confirmed openings',num(openings.length),'↗'] : ['Alerts today (UTC)',num(count.alerts),'◷']];
    const summary = '<div class="stats">' + stats.map(([label,value,icon]) =>
      '<section><span class="stat-icon" aria-hidden="true">' + icon + '</span><small>' + label + '</small><strong>' + value +
      '</strong></section>').join('') + '</div>';
    const top = pools.filter(pool => pool.volume24 > 0 && pool.tvl >= settings.minTvl)
      .sort((a,b) => b.volume24-a.volume24).slice(0, 8);
    const activity = req.publicMode ? publicActivityTable(req, openings.slice(0, 8), byPool) :
      alertsTable(db, req, db.prepare('SELECT * FROM alerts WHERE sent_at IS NOT NULL ORDER BY id DESC LIMIT 8').all());
    const groups = req.publicMode ? JSON.parse(getMeta(db, 'public_sample_groups') ?? '[]') : [];
    const note = req.publicMode ? '<p class="source-note">Whale threshold: more than US$2,000 deposited per wallet in the same pool across open positions. Public sample from ' +
      raw(getMeta(db, 'public_sample_pool_count')) + ' pools' + (groups.length ? ' across ' + raw(groups.join(', ').toLowerCase()) : '') +
      '. Smart LP rankings cover measured wallets.</p>' : '';
    return page(reply, req, 'Overview', summary + '<div class="overview-grid">' +
      (req.publicMode ? panel('Whale deposits by pool', '<a href="/web/pools">View pools ↗</a>',
        table(['Pool','Whales','Deposit USD'], [...whales].sort((a,b) => b.depositUsd-a.depositUsd).map(row => [
          poolLink(row.address,row.name), num(row.count), '<strong class="gain">' + usd(row.depositUsd) + '</strong>',
        ]))) : panel('Most active pools', '<a href="/web/trending">Trending ↗</a>', marketTable(top))) +
      panel(req.publicMode ? 'Position openings' : 'Recent alerts', '<a href="/web/alerts">View all ↗</a>', activity) +
      '</div>' + note + '<div class="exports"><a href="/web/export.json">Export JSON</a><a href="/web/export.csv?table=wallets">Wallets CSV</a>' +
      '<a href="/web/export.csv?table=positions">Positions CSV</a>' +
      (req.publicMode ? '' : '<a href="/web/export.csv?table=alerts">Alerts CSV</a>') + '</div>');
  });
  app.get('/web/early', (req, reply) => {
    const pools = earlyPools(db, Date.now(), true);
    const matching = req.query.match !== '0';
    const rows = matching ? pools.filter(pool => pool.early && pool.fresh) : pools;
    const status = getMeta(db, 'early_watch_state') ?? 'waiting';
    const summary = '<p class="early-summary">' + pools.length + ' sampled pools · ' +
      pools.filter(pool => pool.early && pool.fresh).length + ' matched · Discovery ' + raw(status) + '</p>';
    const actions = matching ? '<a href="/web/early?match=0">Discovery</a>' : '<a href="/web/early">Early Watch</a>';
    return page(reply, req, 'Early Watch', summary + panel('Pool activity', actions,
      table(['Pool', 'Coverage', 'Active whales', 'Opened 1h', 'Exited 1h', 'TVL', 'Volume 5m', 'Volume 1h', 'Momentum', 'Pool / token age',
        'Fee/TVL 1h', 'Unique traders', 'Organic', 'Security', 'Updated'], rows.map(pool => [
        poolLink(pool.address, pool.name) + ' ' + badge(pool.protocol === 'dlmm_pro' ? 'DLMM Pro' : 'DLMM', 'outline'),
        badge(pool.coverage === 'on_chain_only' ? 'Pool data pending' : !pool.fresh ? 'Stale' :
          pool.early ? 'Verified activity' : status === 'partial' ? 'Partial' :
          pool.poolAgeHours == null || pool.tokenAgeHours == null ? 'Unknown age' : 'Sampled', pool.early && pool.fresh ? 'verified' : 'outline'),
        num(pool.activeWhales, 0), num(pool.recentOpenings, 0), num(pool.exitedWhales, 0),
        usd(pool.tvl), usd(pool.volume5), usd(pool.volume1), pct(pool.volumeChange),
        [pool.poolAgeHours, pool.tokenAgeHours].map(hours => hours == null ? '–' : num(hours, 1) + 'h').join(' / '),
        pct(pool.feeTvlPct), num(pool.uniqueTraders), num(pool.organicScore),
        badge(pool.security, pool.security === 'VALID' ? 'verified' : pool.security === 'REJECT' ? 'negative' : 'outline'), when(pool.observedAt),
      ]))));
  });
  app.get('/web/health', (req, reply) => {
    const health = publicHealth(db);
    return page(reply, req, 'Health', panel('Pipeline', '', table(['Stage', 'State', 'Updated'], [
      ['Subscriptions', raw(health.websocket), raw(health.subscribedPools) + ' addresses'],
      ['Pool enrichment', health.enrichmentPartial ? 'Incomplete' : 'Current', when(health.latestDataAt)],
      ['Discovery', raw(health.scanState), when(health.scanCompletedAt)],
      ['Market', raw(health.marketState), when(health.marketAt)],
      ['Early Watch', raw(health.earlyState), when(health.earlyAt)],
      ['Wallet refresh', raw(health.walletsState), when(health.walletsAt)],
      ['RPC inbox', raw(health.queue.pending) + ' pending · ' + raw(health.queue.unresolved) + ' with errors', when(health.lastTransactionAt)],
      ['Event verification', 'Last verified', when(health.lastVerifiedAt)],
      ['Telegram', raw(health.telegram.state), when(health.telegram.lastDeliveredAt)],
    ])));
  });
  app.get('/web/favorites', (req, reply) => page(reply, req, 'Favorites', favoritesPage(db, req, token('settings'))));
  app.get('/web/settings', (req, reply) => page(reply, req, 'Settings', settingsForm(token('settings'))));
  app.post('/web/settings', (req, reply) => {
    const { csrf, action, key, value, returnTo } = req.body ?? {};
    if (typeof csrf !== 'string' || !equal(csrf, token('settings'))) return reply.code(403).send('Invalid CSRF token');
    try {
      if (action === 'minimum') radarAlertFilters.setMinimum(key, value);
      else if (action === 'toggle' && radarAlertFilters.TIERS.includes(key)) radarAlertFilters.toggle(key);
      else if (action === 'early') radarAlertFilters.setEarly(key, value);
      else if (action === 'wallet') radarAlertFilters.setWallet(key, value);
      else if (action === 'alert') radarAlertFilters.setAlert(key, value);
      else if (action === 'watch-add' || action === 'watch-remove') radarAlertFilters.setWatch(key, value, action === 'watch-add');
      else if (action === 'established-toggle') radarAlertFilters.toggleEstablished();
      else if (action === 'established') radarAlertFilters.setEstablished(key, value);
      else if (action === 'reset') radarAlertFilters.reset(key);
      else if (['favorite', 'unfavorite'].includes(action) && isAddress(value)) {
        db.transaction(() => {
          if (action === 'favorite') touchWallet(db, value, Date.now());
          db.prepare('UPDATE wallets SET is_favorite=? WHERE address=? AND is_blacklisted=0').run(Number(action === 'favorite'), value);
          resetSmartLpFavorite(db, value);
        }).immediate();
      } else throw new Error('Invalid settings action');
      return reply.code(303).header('location', returnTo === 'favorites' ? '/web/favorites' : '/web/settings').send();
    } catch (error) {
      reply.code(400);
      return page(reply, req, 'Settings', '<p role="alert">' + escape(error.message) + '</p>' + settingsForm(token('settings')));
    }
  });
  app.get('/web/wallets', (req, reply) => page(reply, req, 'Wallets', req.publicMode ? publicWhaleList(db, req) : walletList(db, req)));
  app.get('/api/agent-dorm/status', (_req, reply) => {
    if (!getMeta(db, 'public_snapshot_at')) return reply.code(503).send({ error: 'Public Radar not ready' });
    return agentDormSnapshot(radarReport(db));
  });
  app.get('/web/public-status', (req, reply) => {
    if (!req.publicMode) return reply.code(404).send();
    return publicHealth(db);
  });
  if (diagnostics) app.get('/web/diagnostics', () => diagnostics.snapshot());
  app.get('/web/leaderboard', (req, reply) => page(reply, req, 'Smart Wallets', smartLeaderboard(db, req)));
  app.get('/web/positions/:id/bins', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const id = req.params.id;
    if (!tools || !isAddress(id)) return reply.code(404).send();
    const position = db.prepare("SELECT * FROM positions WHERE position_pubkey=? AND status='open'").get(id);
    if (position && req.publicMode && getMeta(db, 'public_screening_enabled') === '1' &&
        db.prepare('SELECT is_blacklisted FROM wallets WHERE address=?').pluck().get(position.wallet)) return reply.code(404).send();
    if (!position || (req.publicMode && getMeta(db, 'public_screening_enabled') !== '1' && !db.prepare(`SELECT 1 WHERE
      (EXISTS (SELECT 1 FROM current_position_observations WHERE position_pubkey=?)
        AND EXISTS (SELECT 1 FROM whale_deposits WHERE wallet=? AND pool=?)) OR
        EXISTS (SELECT 1 FROM public_activity_events e JOIN wallets w ON w.address=? AND w.is_blacklisted=0
          WHERE e.position=? AND json_extract(e.detail,'$.wallet')=w.address
            AND json_extract(e.detail,'$.pool')=?)`)
      .get(id, position.wallet, position.pool, position.wallet, id, position.pool))) {
      return reply.code(404).send();
    }
    let cached = binCache.get(id);
    if (!cached || cached.until <= Date.now()) {
      if (binCache.size >= 100) binCache.delete(binCache.keys().next().value);
      const result = tools.positionBins(position).then(async snapshot => {
        if (!snapshot) return null;
        const indexed = tools.applyBins(position, snapshot);
        let strategy = position.strategy_source === 'instruction' ? position : indexed;
        if (!strategy.strategy_label || strategy.strategy_label === 'Custom rebalance') {
          try {
            const history = await tools.historicalStrategy(indexed);
            if (history?.strategy_label) strategy = history;
          } catch {
            // A historical RPC outage should not hide the current range and balances.
            req.log.debug('Opening deposit lookup unavailable');
          }
        }
        let chart = liquidityChart(indexed, snapshot.bins, Date.now());
        if (!snapshot.bins.some(bin => Number(bin.liquidity) > 0)) {
          const saved = db.prepare(`SELECT bin_id AS id, liquidity, snapshot_at FROM position_bins
            WHERE position_pubkey=? ORDER BY bin_id`).all(id);
          if (saved.some(bin => Number(bin.liquidity) > 0)) {
            const last = saved.at(-1);
            const historical = { status: 'closed', lower_bin_id: saved[0].id, upper_bin_id: last.id };
            chart += '<div class="bin-history"><small>Saved distribution</small>' +
              liquidityChart(historical, saved, last.snapshot_at) + '</div>';
          } else if (strategy.openingAllocation) {
            const { bins, at } = strategy.openingAllocation;
            const ids = bins.map(bin => bin.id);
            const historical = { status: 'closed', lower_bin_id: Math.min(...ids), upper_bin_id: Math.max(...ids) };
            chart += '<div class="bin-history"><small>First deposit · Configured allocation</small>' +
              liquidityChart(historical, bins, at, 'Configured deposit amount') + '</div>';
          }
        }
        const poolDetail = db.prepare('SELECT detail FROM pool_snapshots WHERE pool=? ORDER BY id DESC LIMIT 1').pluck().get(position.pool);
        const market = rangeMarket(poolDetail ? JSON.parse(poolDetail) : null, rangeMarketCaps(db)[position.pool]);
        return { range: binRange(indexed, market), strategy: positionStrategy(strategy), chart };
      });
      cached = { until: Date.now() + 45000, result };
      binCache.set(id, cached);
    }
    try {
      const chart = await cached.result;
      return chart ?? reply.code(404).send();
    } catch {
      if (binCache.get(id) === cached) binCache.delete(id);
      return reply.code(503).send();
    }
  });
  app.get('/web/wallets/:address', (req, reply) => {
    const { address } = req.params;
    if (!isAddress(address)) return reply.code(404).send('Wallet not found');
    let w = db.prepare('SELECT * FROM wallets WHERE address=?').get(address);
    if (req.publicMode && !w) {
      touchWallet(db, address, Date.now());
      w = db.prepare('SELECT * FROM wallets WHERE address=?').get(address);
    }
    if (!w || (req.publicMode && w.is_blacklisted)) return reply.code(404).send('Wallet not found');
    if (req.publicMode && Date.now() - (w.refreshed_at ?? 0) > 5 * 60000) {
      db.prepare('INSERT OR IGNORE INTO wallet_jobs(wallet,due_at) VALUES (?,?)').run(address, Date.now());
    }
    return page(reply, req, 'Wallet profile', walletDetail(db, req, w, token(address), Boolean(tools)));
  });
  app.post('/web/wallets/:address', (req, reply) => {
    const { address } = req.params;
    if (!isAddress(address)) return reply.code(404).send('Wallet not found');
    const body = req.body;
    if (!body || typeof body.csrf !== 'string' || !equal(body.csrf, token(address))) return reply.code(403).send('Invalid CSRF token');
    if (typeof body.note !== 'string' || typeof body.tags !== 'string' || body.note.length > 1000 || body.tags.length > 240) {
      return reply.code(400).send('Invalid note or tags');
    }
    const updated = db.transaction(() => {
      const result = db.prepare('UPDATE wallets SET note=?,tags=?,is_favorite=?,is_blacklisted=? WHERE address=?')
        .run(body.note.trim(), body.tags.trim(), Number(body.favorite === '1'), Number(body.blacklist === '1'), address);
      if (result.changes) {
        if (body.favorite === '1' && body.blacklist !== '1') scheduleWallet(db, address, Date.now());
        else if (req.publicMode) resetSmartLpFavorite(db, address);
      }
      return result.changes;
    }).immediate();
    return updated ? reply.code(303).header('location', '/web/wallets/' + address).send() : reply.code(404).send('Wallet not found');
  });
  app.get('/web/pools', (req, reply) => {
    const details = new Map(latestPools(db).map(pool => [pool.address,pool]));
    const rows = whalePools(db).filter(row => !details.get(row.address)?.quoteOnly);
    if (req.query.sort === 'size' || req.publicMode) rows.sort((a,b) => b.depositUsd-a.depositUsd || b.count-a.count);
    const sortLinks = '<p>Sort by <a href="?sort=count">wallets</a> · <a href="?sort=size">size</a></p>';
    const poolTable = pools =>
      table(['Pool','Bin Step','Base fee','Dynamic fee','Whales','Deposit USD','Current size','Strategy mix','Avg width','FDV','TVL','Age'], pools.map(row => {
        const pool = details.get(row.address);
        return [poolIdentity(row.address, pool?.name || row.name), num(pool?.binStep),
          pct(pool?.baseFeePct, 6), pct(pool?.dynamicFeePct, 6), num(row.count),
          '<strong class="gain">' + usd(row.depositUsd) + '</strong>', money(req,db,row.size),
          raw(Object.entries(row.mix).map(([label,count]) => count + '× ' + label).join(', ') || null),
          pct(row.width), usd(pool?.fdv), usd(pool?.tvl), age(pool?.createdAt)];
      }));
    if (!req.publicMode) return page(reply, req, 'Pools with tracked wallets', sortLinks + poolTable(rows));

    const cachedMarkets = rangeMarketCaps(db);
    const groups = new Map(radarAlertFilters.TIERS.map(tier => [tier, []]));
    const pending = [];
    for (const row of rows) {
      const pool = details.get(row.address);
      const market = (pool && classifyOpeningMarket(pool)) ?? cachedMarkets[row.address];
      (groups.get(market?.tier) ?? pending).push(row);
    }
    const sections = [...groups].map(([tier, pools]) => panel(tier, '', pools.length ? poolTable(pools) :
      '<p class="openings-empty">No active whale pools in this category.</p>'));
    if (pending.length) sections.push(panel('Pending market cap', '', poolTable(pending)));
    return page(reply, req, 'Pools with tracked wallets', sortLinks + '<div class="opening-sections">' + sections.join('') + '</div>');
  });
  app.get('/web/trending', (req, reply) => page(reply, req, 'Trending pools',
    table(['Pool','Score','Tracked wallets','FDV','TVL','Volume 5m','Volume 1h','Volume 24h','Fees 24h','Fee/TVL','Fee APR est.','Bin Step','Base / dynamic fee','Risk flags'],
      trending(db, settings).map(pool => [
        poolLink(pool.address,pool.name), metric(num(pool.score), 'Whale Radar · trending weights'),
        pool.whales?.wallets.some(w => w.rank) ? '<span class="badge">' + pool.whales.count + ' · Top wallet</span>' : num(pool.whales?.count ?? 0),
        metric(usd(pool.fdv), (pool.fdvSource || 'Jupiter') + ' price × supply'), metric(usd(pool.tvl), 'Meteora'),
        usd(pool.volume5), usd(pool.volume1), usd(pool.volume24), usd(pool.fees24),
        pct(pool.feeTvl == null ? null : pool.feeTvl * 100), pct(pool.apr == null ? null : pool.apr * 100),
        num(pool.binStep), pct(pool.baseFeePct) + ' / ' + pct(pool.dynamicFeePct), raw(pool.risks?.join(', ') || null),
      ]))));
  app.get('/web/alerts', (req, reply) => {
    const wallet = req.query.wallet;
    const pool = req.query.pool;
    if (req.publicMode) return page(reply, req, 'History', publicFeed(db, req));
    const clauses = ['sent_at IS NOT NULL'];
    const args = [];
    if (wallet && isAddress(wallet)) { clauses.push('wallet=?'); args.push(wallet); }
    if (pool && isAddress(pool)) { clauses.push('pool=?'); args.push(pool); }
    const rows = db.prepare('SELECT * FROM alerts WHERE ' + clauses.join(' AND ') + ' ORDER BY id DESC LIMIT 200').all(...args);
    return page(reply, req, 'Alerts', '<form class="filters"><label>Wallet<input name="wallet" value="' + escape(wallet) +
      '"></label><label>Pool<input name="pool" value="' + escape(pool) + '"></label><button>Apply</button></form>' + alertsTable(db, req, rows));
  });
  app.get('/web/export.csv', (req, reply) => {
    const table = req.query.table;
    if (!['wallets','positions','alerts'].includes(table)) return reply.code(400).send('Unknown export table');
    const statement = exportStatement(db, table, req.publicMode);
    const keys = statement.columns().map(column => column.name);
    const lines = [keys.map(csvValue).join(',')];
    for (const row of statement.iterate()) lines.push(keys.map(key => csvValue(row[key])).join(','));
    return reply.header('content-disposition', 'attachment; filename="' + table + '.csv"').type('text/csv; charset=utf-8').send(lines.join('\r\n') + '\r\n');
  });
  app.get('/web/export.json', (req, reply) => {
    const exportData = db.transaction(() => Object.fromEntries(exportTables.map(table =>
      [table, exportStatement(db, table, req.publicMode).all()])))();
    if (req.publicMode) {
      exportData.observed_openings = publicActivity(db);
      exportData.whale_deposits = db.prepare('SELECT * FROM whale_deposits ORDER BY deposit_usd DESC').all();
    }
    return reply.header('content-disposition', 'attachment; filename="whale-radar.json"').send(exportData);
  });
  return app;
}

export function createWebhook({ db, settings }) {
  if (!settings.webhookSecret) throw new Error('HELIUS_WEBHOOK_AUTH is required');
  const app = Fastify({ bodyLimit: 4 * 1024 * 1024 });
  app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
  app.post('/hooks/helius', { onRequest: async (req, reply) => {
    if (!equal(req.headers.authorization ?? '', settings.webhookSecret)) return reply.code(401).send({ error: 'Unauthorized' });
  } }, (req, reply) => {
    const signatures = webhookSignatures(req.body);
    if (!signatures) return reply.code(400).send({ error: 'Invalid webhook body' });
    const accepted = enqueue(db, signatures);
    return reply.code(200).send({ accepted });
  });
  return app;
}

function feedPulse(db) {
  const newest = db.prepare(`SELECT happened_at FROM public_activity_events
    JOIN wallets w ON w.address=json_extract(detail,'$.wallet') AND w.is_blacklisted=0
    WHERE coalesce(json_extract(detail,'$.kind'),'opened')='opened' ORDER BY happened_at DESC LIMIT 1`).pluck().get();
  if (!newest) return '';
  const interval = 5 * 60000;
  const now = Date.now();
  const reference = now - newest > 3600000 ? newest : now;
  const end = (Math.floor(reference / interval) + 1) * interval;
  const start = end - 12 * interval;
  const rows = db.prepare(`SELECT CAST(happened_at / ? AS INTEGER) AS bucket,count(*) AS total
    FROM public_activity_events JOIN wallets w ON w.address=json_extract(detail,'$.wallet') AND w.is_blacklisted=0
    WHERE happened_at>=? AND happened_at<?
      AND coalesce(json_extract(detail,'$.kind'),'opened')='opened'
    GROUP BY bucket`).all(interval, start, end);
  const counts = new Map(rows.map(row => [row.bucket, row.total]));
  const maximum = Math.max(1, ...counts.values());
  const total = rows.reduce((sum, row) => sum + row.total, 0);
  const bars = Array.from({ length: 12 }, (_, i) => {
    const time = start + i * interval;
    const count = counts.get(time / interval) ?? 0;
    const level = count ? count / maximum : .035;
    return '<span title="' + escape(when(time) + ' · ' + count + ' openings') + '"><i data-bucket="' + time +
      '" data-level="' + level + '" style="--level:' + level + '"' + (i === 11 ? ' class="latest"' : '') + '></i></span>';
  }).join('');
  return '<aside class="pulse" data-pulse><div><span class="eyebrow">Opening activity</span><strong class="figure">' + num(total, 0) +
    '</strong><small>60 min to ' + when(end) + '</small></div><div class="pulse-chart" aria-hidden="true">' + bars + '</div></aside>';
}

function depositCell(db, req, event) {
  const withdrawalsOnly = event.kind === 'removed';
  const transfers = (withdrawalsOnly ? event.withdrawalTransfers : event.transfers) ?? [];
  const native = transfers.length === 1 && transfers[0].mint === SOL && transfers[0].decimals === 9
    ? Number(transfers[0].amount) / 1e9 : null;
  const quote = Number(getMeta(db, 'sol_usd'));
  const estimate = native == null && Number.isFinite(event.value) && quote > 0 ? event.value / quote : null;
  const sol = Number.isFinite(native ?? estimate) ? (native == null ? '≈ ' : '') + num(native ?? estimate, 4) + ' SOL' : '–';
  const dollars = usd(event.value);
  const exact = native != null ? 'On-chain SOL transfer' : estimate != null ? 'USD equivalent at the latest SOL/USD quote' : 'SOL equivalent unavailable';
  const showSol = req.query.unit === 'SOL' || event.value == null && Number.isFinite(native);
  return '<strong class="figure" title="' + escape(showSol ? exact : 'Indexed transaction value in USD') + '">' +
    (showSol ? sol : dollars) + '</strong><small class="cell-secondary figure" title="' +
    escape(showSol ? 'Indexed transaction value in USD' : exact) + '">' + (showSol ? dollars : sol) + '</small>';
}

function publicFeed(db, req) {
  const current = new URL(req.url, 'http://localhost');
  const openOnly = current.pathname === '/web';
  const { events, count, page, size } = feedEvents(db, { ...req.query, openings: openOnly });
  const form = '<form class="filters tape-filters" data-feed-filters>' +
    (req.query.unit ? input({ type: 'hidden', name: 'unit', defaultValue: req.query.unit }) : '') +
    [['wallet', 'Wallet'], ['mint', 'Token mint'], ['pool', 'Pool']].map(([key, name]) =>
      '<label>' + name + input({ name: key, defaultValue: typeof req.query[key] === 'string' ? req.query[key] : '',
        placeholder: 'Solana address', autoComplete: 'off', spellCheck: false }) + '</label>').join('') +
    '<label>Tier<select data-slot="select" name="tier">' + ['', 'DEGEN', 'SEMI', 'SAVE', 'UNKNOWN'].map(tier =>
      '<option value="' + tier + '"' + (tier === req.query.tier ? ' selected' : '') + '>' + (tier || 'All tiers') + '</option>').join('') +
    '</select></label><div class="filter-actions">' + button('Apply filters') +
    (['wallet', 'mint', 'pool', 'tier'].some(key => req.query[key]) ? '<a href="' + escape(current.pathname +
      (req.query.unit ? '?unit=' + encodeURIComponent(req.query.unit) : '')) + '">Clear</a>' : '') + '</div></form>';
  const paging = current.searchParams;
  function link(number, label) {
    paging.set('page', number);
    return '<a data-slot="button" data-variant="outline" href="' + escape(current.pathname + '?' + paging) + '">' + label + '</a>';
  }
  const pages = Math.max(1, Math.ceil(count / size));
  const pageNav = '<nav class="feed-pagination" aria-label="Feed pages"><span class="figure">Page ' + page + ' / ' + pages + '</span><div>' +
    (page > 1 ? link(page - 1, 'Previous') : '') + (page < pages ? link(page + 1, 'Next') : '') + '</div></nav>';
  const actions = { opened: 'Opened', added: 'Added', removed: 'Removed', closed: 'Closed' };
  const quality = radarAlertFilters.qualityLabels;
  const deliveries = { skipped: 'Skipped', pending: 'Pending', delayed: 'Delayed', sent: 'Sent' };
  const timestamp = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit',
    timeZone: 'Asia/Makassar' });
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar' });
  const rows = [...events].sort((a, b) => Number(b.confluence) - Number(a.confluence) || b.timestamp - a.timestamp).map(event => {
    const cap = event.alertMarket?.marketCapUsd;
    const ageAtEntry = event.tokenCreatedAt > 0 && event.timestamp >= event.tokenCreatedAt ? event.timestamp - event.tokenCreatedAt : null;
    const coinAge = ageAtEntry == null ? '–' : ageAtEntry < 3600000 ? Math.floor(ageAtEntry / 60000) + 'm' :
      ageAtEntry < DAY ? num(ageAtEntry / 3600000, 1) + 'h' : num(ageAtEntry / DAY, 1) + 'd';
    const action = openOnly ? '' : event.actions?.map(kind => actions[kind]).join(' + ') || actions[event.kind] + (event.closed && event.kind !== 'closed' ? ' + closed' : '');
    return { id: event.id, cells: [
      '<strong class="pair">' + poolLink(event.poolAddress, event.pool.pair) + '</strong><div class="pair-meta">' +
        badge(event.protocol, 'outline') + badge(event.tier === 'UNKNOWN' ? 'Unknown' : event.tier, 'outline') +
        '<small class="cell-secondary">' + raw([action, event.label].filter(Boolean).join(' · ')) + '</small></div>',
      depositCell(db, req, event),
      linkWallet(event.wallet, req, null, event) +
        (event.watched || event.favorite ? '<small class="cell-secondary">' + (event.favorite ? 'Favorite' : 'Watchlist') + '</small>' : ''),
      '<span class="figure" title="' + escape(event.alertMarket?.marketCapSource ?? '') + '">' +
        (cap == null ? '–' : usd(cap)) + '</span>',
      '<span class="figure" title="Age at transaction">' + coinAge + '</span>',
      badge(quality[event.quality], event.quality === 'verified' ? 'verified' : 'secondary') +
        (event.confluence ? '<small class="confluence-label">Confluence</small>' : ''),
      '<time class="figure" datetime="' + escape(event.at) + '">' + timestamp.format(event.timestamp) +
        '<small class="cell-secondary">' + date.format(event.timestamp) + ' · WITA</small></time>',
      '<div class="delivery-cell">' + badge(deliveries[event.status], event.status) +
        '<a class="icon-action" href="' + escape(event.transactionUrl) + '" rel="noreferrer" aria-label="View transaction on Solscan">' +
          icon('external') + '</a></div><small class="cell-secondary delivery-reason" title="' + escape(event.reason) + '">' +
        raw(event.reason) + '</small>',
    ] };
  });
  const headings = ['Pair', openOnly ? 'Deposit' : 'Amount', 'Wallet', 'Market cap', 'Coin age', 'Quality', 'Time', 'Telegram'];
  return form + '<section data-live-feed>' + (openOnly ? feedPulse(db) : '') +
    '<section class="panel tape"><div class="panel-heading"><h2>' + (openOnly ? 'Openings' : 'Position history') +
      '</h2><span class="figure tape-count">' + num(count, 0) + ' events</span></div>' +
    (rows.length ? dataTable(headings, rows, { className: 'tape-table', labels: true, title: 'Whale activity' }) :
      '<p class="openings-empty">No verified activity matches these filters.</p>') + pageNav + '</section></section>';
}

function settingsAction(csrf, action, key, fields, back = 'settings') {
  return '<form class="setting-form" method="post" action="/web/settings">' +
    input({ type: 'hidden', name: 'csrf', defaultValue: csrf }) +
    input({ type: 'hidden', name: 'action', defaultValue: action }) +
    input({ type: 'hidden', name: 'key', defaultValue: key }) +
    input({ type: 'hidden', name: 'returnTo', defaultValue: back }) + fields + '</form>';
}

function favoritesPage(db, req, csrf) {
  const { watch } = radarAlertFilters.loadConfig();
  const legacy = db.prepare('SELECT address,note FROM wallets WHERE is_favorite=1 AND is_blacklisted=0 ORDER BY address').all();
  function add(kind, label) {
    return settingsAction(csrf, 'watch-add', kind, '<label>' + label +
      input({ name: 'value', placeholder: 'Solana address', maxLength: 44, required: true }) + '</label>' + button('Add'), 'favorites');
  }
  function remove(action, kind, address) {
    return settingsAction(csrf, action, kind, input({ type: 'hidden', name: 'value', defaultValue: address }) +
      button('Remove', {}, 'outline'), 'favorites');
  }
  const wallets = [...new Set([...legacy.map(row => row.address), ...watch.wallet])];
  return '<div class="settings-layout"><div>' + panel('Wallet watchlist', '', '<div class="setting-group">' + add('wallet', 'Wallet address') +
    (wallets.length ? table(['Wallet', 'Followed via', 'Actions'], wallets.map(address => {
      const previous = legacy.find(row => row.address === address);
      return [previous ? linkWallet(address, req) : walletAddress(address),
      watch.wallet.includes(address) && previous ? 'Watchlist and favorite' : previous ? 'Favorite' : 'Watchlist',
      (watch.wallet.includes(address) ? remove('watch-remove', 'wallet', address) : '') +
        (previous ? remove('unfavorite', 'wallet', address) : '')];
    })) : '<p class="openings-empty">No wallets followed.</p>') + '</div>') + '</div><div>' +
    panel('Token watchlist', '', '<div class="setting-group">' + add('token', 'Token mint') +
    (watch.token.length ? table(['Token mint', 'Actions'], watch.token.map(address => [
      '<a class="mono" href="/web?mint=' + encodeURIComponent(address) + '">' + escape(address.slice(0, 6) + '…' + address.slice(-5)) + '</a>',
      remove('watch-remove', 'token', address),
    ])) : '<p class="openings-empty">No tokens followed.</p>') + '</div>') + '</div></div>';
}

function settingsForm(csrf) {
  const { filters, early, wallet, established, establishedEnabled, alert, watch } = radarAlertFilters.loadConfig();
  const form = (action, key, fields, name, variant) => settingsAction(csrf, action, key, fields + button(name, {}, variant));
  const number = (label, value, ariaLabel = label) => '<label>' + escape(label) +
    input({ type: 'number', name: 'value', min: 0, step: 'any', required: true, defaultValue: value, 'aria-label': ariaLabel }) + '</label>';
  const select = (label, value, choices) => '<label>' + escape(label) + '<select data-slot="select" name="value">' +
    choices.map(choice => '<option' + (String(choice) === String(value) ? ' selected' : '') + '>' + escape(choice) + '</option>').join('') +
    '</select></label>';
  const toggle = (action, key, title, enabled) => '<div class="setting-row"><span>' + title + '</span>' +
    form(action, key, '', enabled ? 'On' : 'Off', enabled ? 'active' : 'outline') + '</div>';
  const tierRows = radarAlertFilters.TIERS.map(tier => {
    const rule = filters[tier];
    return '<div class="setting-row"><strong>' + tier + '</strong>' +
      form('minimum', tier, number('USD', rule.minDepositUsd, tier + ' minimum deposit in USD'), 'Save', 'outline') +
      settingsAction(csrf, 'toggle', tier, button(rule.enabled ? 'On' : 'Off',
        { 'aria-label': (rule.enabled ? 'Disable ' : 'Enable ') + tier }, rule.enabled ? 'active' : 'outline')) + '</div>';
  }).join('');
  return '<div class="settings-layout"><div>' + panel('Minimum deposit', '', '<div class="setting-group"><p>USD per position in one transaction</p>' +
    tierRows + '</div>') + panel('Watchlist', '<a href="/web/favorites">Manage favorites</a>', '<div class="setting-group watch-summary">' +
    num(watch.wallet.length, 0) + ' wallets · ' + num(watch.token.length, 0) + ' tokens</div>') + '</div><div>' +
    panel('Alert delivery', '', '<div class="setting-group">' +
      toggle('alert', 'enabled', 'Telegram notifications', alert.enabled) +
      toggle('alert', 'requireSecurity', 'Require token security checks', alert.requireSecurity) +
      toggle('alert', 'includeUpdates', 'Also send additions, removals and closes', alert.includeUpdates) + '</div>') +
    panel('Whale quality', '', '<div class="setting-group">' +
      (!alert.qualities.length ? '<p role="status">Alerts paused because no whale quality is selected.</p>' : '') +
      form('alert', 'qualities', '<fieldset><legend>Send when any selected quality matches</legend>' +
        radarAlertFilters.qualities.map(quality => '<label class="check"><input type="checkbox" name="value" value="' +
          quality + '"' + (alert.qualities.includes(quality) ? ' checked' : '') + '>' +
          radarAlertFilters.qualityLabels[quality] + '</label>').join('') + '</fieldset>', 'Save') +
      '<details class="setting-details"><summary>Verification thresholds</summary>' +
      Object.entries(wallet).map(([key, value]) => form('wallet', key, number(readableSetting(key), value), 'Save', 'outline')).join('') +
      form('reset', 'wallet', '', 'Reset thresholds', 'outline') + '</details></div>') + '</div></div>' +
    '<details class="panel advanced-settings"><summary>Advanced</summary><div class="advanced-grid">' +
    panel('Established Scanner', '', '<div class="setting-group">' + toggle('established-toggle', '', 'Run Established Scanner', establishedEnabled) +
      Object.entries(constants.MENU).map(([group, options]) => '<details class="setting-details"><summary>' + escape(group) + '</summary>' +
        Object.entries(options).map(([key, meta]) => form('established', key, meta.type === 'number'
          ? number(meta.label, established[key]) : select(meta.label, established[key], meta.options ?? [true, false]), 'Save', 'outline')).join('') +
        form('reset', group, '', 'Reset ' + group, 'outline') + '</details>').join('') + '</div>') +
    panel('Early Watch filters', '', '<div class="setting-group">' +
      Object.entries(early).map(([key, value]) => form('early', key, number(readableSetting(key), value), 'Save', 'outline')).join('') +
      form('reset', 'early', '', 'Reset Early Watch', 'outline') + '</div>') +
    panel('Reset deposit tiers', '', '<div class="setting-group">' + radarAlertFilters.TIERS.map(tier =>
      form('reset', tier, '', 'Reset ' + tier, 'outline')).join('') + '</div>') + '</div></details>';
}

function readableSetting(key) {
  const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\bPct\b/g, '%').replace(/\bUsd\b/g, 'USD');
  return label[0].toUpperCase() + label.slice(1);
}
