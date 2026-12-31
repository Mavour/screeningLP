import { pathToFileURL } from 'node:url';
import { telegramEscape, telegramWallet, walletPortfolio } from '../wallet-links.js';
import { feedEvents } from '../feed.js';
import { SOL, PUBLIC_OPENING_MIN_USD, config } from '../config.js';
import alertSettings from '../../../src/state/radarAlertFilters.store.js';
import { http } from '../clients/http.js';
import { getMeta, openDb, setMeta } from '../db.js';
import { publicDatabasePath } from '../public-snapshot.js';
import { poolFacts } from './telegram.js';
import { stableMints } from '../opening-market.js';

const usd = value => Number.isFinite(value) ? 'US$' + value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '–';
const quoteMints = new Set([SOL, ...stableMints]);
const depositSides = { sol: 'SOL side', token: 'Token side', double: 'Double side' };
const signedPct = new Intl.NumberFormat('id-ID', { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 2 });

function openingRange(event) {
  if (!event.openingRangePct) return '–';
  const { min, max } = event.openingRangePct;
  const pct = value => signedPct.format(value / 100);
  if (min === max || !max) return pct(min);
  if (!min) return pct(max);
  return pct(min) + ' s.d. ' + pct(max);
}

export function publicTelegramMessage(event, report, dashboardUrl = '') {
  const clean = value => String(value ?? '–').replace(/\s+/g, ' ').slice(0, 120);
  const time = event.at ? new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'medium',
    timeZone: 'Asia/Makassar' }).format(new Date(event.at)) + ' WITA' : '–';
  const { pool, alertMarket } = event;
  const kind = event.kind ?? 'opened';
  const title = { opened: 'Posisi baru', added: 'Tambah likuiditas', removed: 'Tarik likuiditas', closed: 'Tutup posisi' }[kind];
  const walletLine = 'Wallet  ' + clean(event.wallet);
  const text = [
    '🐋 Whale Radar · ' + title + (event.tier || alertMarket?.tier ? ' · ' + (event.tier ?? alertMarket.tier) : ''), clean(pool.pair) + (event.protocol ? ' · ' + event.protocol : '') + ' · ' + (alertSettings.qualityLabels[event.quality] ?? 'Observed whale'),
    ...(event.matchedQualities?.length ? ['Alert match  ' + event.matchedQualities.map(value => alertSettings.qualityLabels[value]).join(' / ')] : []),
    ...(event.delayed ? ['Delayed confirmation'] : []), '',
    ...(alertMarket ? ['Koin LP  ' + clean(alertMarket.symbol || alertMarket.mint) +
      (alertMarket.isMajor ? ' · Aset mayor' : '')] : []),
    ...(event.watched ? ['Watchlist  Ya'] : []),
    'Market cap  ' + usd(alertMarket?.marketCapUsd),
    ...(event.security ? ['Security  ' + event.security] : []),
    ...(kind === 'opened' || kind === 'added' ? [
      (kind === 'opened' ? 'Deposit pembukaan  ' : 'Deposit tambahan  ') + usd(event.openingDepositUsd),
      'Minimum  ' + usd(event.minimum ?? PUBLIC_OPENING_MIN_USD) + ' per posisi dalam satu transaksi',
    ] : []),
    ...(event.removedUsd != null ? ['Likuiditas ditarik  ' + usd(event.removedUsd)] : []),
    ...(event.closed && kind !== 'closed' ? ['Posisi ditutup dalam transaksi ini'] : []),
    ...(event.confluence ? ['Prioritas  Confluence'] : []),
    walletLine, 'Strategi  ' + clean(event.strategy),
    'Sisi deposit  ' + (depositSides[event.depositSide] ?? '–'), 'Range pembukaan  ' + openingRange(event),
    'Waktu transaksi  ' + time,
    ...(event.smartLpStatus === 'verified' ? ['Status wallet  Verified Smart LP'] : []),
    '', ...poolFacts(pool), '', 'Sumber  ' + report.source +
      (alertMarket?.marketCapUsd > 0 && alertMarket.marketCapSource !== 'Meteora' ? ' + DEX Screener' : ''),
  ].map(line => line === walletLine ? 'Wallet  ' + telegramWallet(event.wallet ?? '–') : telegramEscape(line)).join('\n');
  const buttons = [{ text: 'Pool Meteora', url: pool.poolUrl }, { text: 'Transaksi Solscan', url: event.transactionUrl }];
  if (dashboardUrl) {
    try {
      const target = new URL('/web/wallets/' + event.wallet, dashboardUrl);
      if (target.protocol === 'https:' && !target.username && !target.password) {
        target.searchParams.set('opening', event.signature);
        target.searchParams.set('position', event.position);
        target.hash = 'opening-details';
        buttons.push({ text: 'Profil wallet', url: target.href });
      }
    } catch { /* A missing dashboard URL does not block delivery. */ }
  }
  const tokens = [...new Map((pool.tokens ?? []).map(token => [token.mint, token])).values()];
  const nonQuote = tokens.filter(token => !quoteMints.has(token.mint));
  const copyTokens = nonQuote.length ? nonQuote : tokens.length === 2 ? tokens : [];
  const copyButtons = copyTokens.map(({ mint, symbol, side }) => ({
    text: copyTokens.length === 1 ? 'Copy CA' : 'Copy CA · ' + clean(symbol || 'Token ' + side).slice(0, 20),
    copy_text: { text: mint },
  }));
  const inline_keyboard = copyButtons.length ? [buttons, copyButtons] : [buttons];
  const portfolio = walletPortfolio(event.wallet);
  if (portfolio) inline_keyboard.push([{ text: 'Wallet LP Agent', url: portfolio },
    { text: 'Copy wallet', copy_text: { text: event.wallet } }]);
  return { text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard } };
}

export function publicTelegramDelivery(db, logger, env = process.env, signal) {
  const settings = config(env);
  const key = 'public_telegram_since';
  if (env.RADAR_PUBLIC_TELEGRAM !== '1') {
    setMeta(db, key, 0);
    setMeta(db, 'public_telegram_state', 'disabled');
    return null;
  }
  if (!settings.telegramToken || !/^-?\d+$/.test(settings.chatId)) {
    setMeta(db, 'public_telegram_state', 'missing_config');
    logger.warn('Public Telegram requires its token and a numeric chat ID');
    return null;
  }
  const since = Number(getMeta(db, key)) || Date.now();
  setMeta(db, key, since);
  setMeta(db, 'public_telegram_state', 'enabled');
  const send = http('public telegram', { rpm: 20, timeout: 8000, retries: 0, signal });
  const update = db.prepare(`INSERT INTO public_telegram_delivery(signature,position,sent_at,attempts,retry_at,last_error)
    VALUES (?,?,?,?,?,?) ON CONFLICT(signature,position) DO UPDATE SET sent_at=excluded.sent_at,
      attempts=excluded.attempts,retry_at=excluded.retry_at,last_error=excluded.last_error
    WHERE public_telegram_delivery.sent_at IS NULL`);
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      const report = { source: 'Solana RPC + Meteora DLMM Data API' };
      const rows = feedEvents(db, { delivery: true }).events.filter(event => event.ready)
        .sort((a, b) => Number(a.delayed) - Number(b.delayed) || Number(b.confluence) - Number(a.confluence)).slice(0, 3);
      for (const event of rows) {
        try {
          const response = await send('https://api.telegram.org/bot' + settings.telegramToken + '/sendMessage', {
            method: 'POST', body: { chat_id: settings.chatId, ...publicTelegramMessage(event, report, settings.publicUrl) }, retry: false,
          });
          if (response.ok !== true) throw new Error('Telegram did not confirm delivery');
          update.run(event.signature, event.position, Date.now(), event.attempts, 0, null);
        } catch (error) {
          update.run(event.signature, event.position, null, event.attempts + 1,
            Date.now() + Math.min(300000, 2000 * 2 ** Math.min(event.attempts, 8)), 'Telegram retry scheduled');
          logger.warn({ reason: error.message }, 'Public Telegram delivery deferred');
        }
        setMeta(db, 'public_telegram_revision', Date.now());
      }
    } finally {
      running = false;
    }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const db = openDb(publicDatabasePath());
  try {
    const event = feedEvents(db, { openings: true }).events[0];
    if (!event) throw new Error('No verified public opening available for preview');
    console.log(publicTelegramMessage(event, { source: 'Solana RPC + Meteora DLMM Data API' }).text);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { db.close(); }
}
