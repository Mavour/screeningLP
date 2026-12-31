import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import anchor from '@coral-xyz/anchor';
import bcrypt from 'bcryptjs';
import bs58 from 'bs58';
import { afterEach, expect, it, vi } from 'vitest';
import filters from '../../src/state/radarAlertFilters.store.js';
import { normalizePool } from '../../src/services/meteora.service.js';
import { config, feeTvlRatio, SOL } from '../src/config.js';
import { mockProviders, mockTransaction, mockPool, mockPosition, mockSignature, mockWallet } from '../src/clients/mock.js';
import { openDb, getMeta, setMeta, savePublicOpening, savePublicPosition, scheduleWallet, snapshot, touchWallet } from '../src/db.js';
import { closedPerformance, historicalFailures, performancePeriods } from '../src/discovery/performance.js';
import { earlyAssessment, refreshEarlyWatch } from '../src/early-watch.js';
import { feedEvents } from '../src/feed.js';
import { publicTelegramDelivery } from '../src/notify/public-telegram.js';
import { catchUp } from '../src/realtime/catch-up.js';
import { processPublicInbox, publicWatchAddresses, refreshPublicProfiles, refreshRecentPools } from '../src/realtime/public-worker.js';
import { IDL, PROGRAM } from '../src/strategy/instructions.js';
import { enqueue } from '../src/realtime/worker.js';
import { createWeb } from '../src/web/server.js';

const log = { info() {}, warn() {} };
const signature = n => bs58.encode(Buffer.alloc(64, n));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('delivers Verified OR Favorite once per event and pauses all selection when empty', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  const config = filters.loadConfig();
  const alert = { ...config.alert, qualities: ['verified', 'favorite'] };
  vi.spyOn(filters, 'loadConfig').mockReturnValue({ ...config, alert, watch: { wallet: [], token: [] } });
  const send = vi.fn().mockImplementation(() => Promise.resolve(new Response('{"ok":true}')));
  vi.stubGlobal('fetch', send);
  try {
    touchWallet(db, mockWallet, now);
    db.prepare('UPDATE wallets SET is_favorite=1 WHERE address=?').run(mockWallet);
    db.prepare(`INSERT INTO smart_lp_evaluations(wallet,starts_at,ends_at,cohort,status)
      VALUES (?,?,?,'candidate','verified')`).run(mockWallet, now - 10000, now - 500);
    setMeta(db, 'public_telegram_since', now - 1000);
    const deliver = publicTelegramDelivery(db, log, { RADAR_PUBLIC_TELEGRAM: '1', TELEGRAM_BOT_TOKEN: 'fake', RADAR_CHAT_ID: '42' });
    const save = id => savePublicOpening(db, { position: mockPosition, signature: signature(id),
      timestamp: now, wallet: mockWallet, pool: mockPool, openingDepositUsd: 5000 });
    save(51);
    expect(feedEvents(db).events[0].matchedQualities).toEqual(['verified', 'favorite']);
    await deliver();
    await deliver();
    expect(send).toHaveBeenCalledTimes(1);
    db.exec('DELETE FROM smart_lp_evaluations');
    save(52);
    expect(feedEvents(db).events.find(event => event.signature === signature(52))).toMatchObject({
      quality: 'observed', matchedQualities: ['favorite'], ready: true,
    });
    alert.qualities = [];
    expect(feedEvents(db).events.find(event => event.signature === signature(52))).toMatchObject({
      status: 'skipped', reason: 'Alerts paused because no whale quality is selected',
    });
    await deliver();
    expect(send).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it('keeps the WITA month boundary separate, counts losses and refuses partial historical evidence', () => {
  const now = Date.parse('2026-12-31T16:40:00Z');
  const periods = performancePeriods(now);
  expect(new Date(periods.month[0]).toISOString()).toBe('2026-12-31T16:00:00.000Z');
  const row = (id, at, sol, usd, status = 'closed') => ({
    position_pubkey: id, status, closed_at: Date.parse(at), deposit_sol: 10, pnl_sol: sol, pnl_usd: usd,
  });
  const data = [
    row('previous', '2026-12-31T15:59:59Z', 9, 900),
    row('winner', '2026-12-31T16:00:00Z', 2, 200),
    row('loss', '2026-12-31T16:02:00Z', -3, null),
    row('even', '2026-12-31T16:03:00Z', 0, 0),
    row('unpriced', '2026-12-31T16:04:00Z', null, null),
    row('open', '2026-12-31T16:05:00Z', 100, 10000, 'open'),
  ];
  const month = closedPerformance(data, ...periods.month);
  expect(month).toMatchObject({ count: 4, priced: 3, wins: 1, losses: 1, breakeven: 1, unpriced: 1,
    usdUnpriced: 1, netSol: -1, netUsd: null, winRate: 1 / 3 });
  expect(closedPerformance(data, ...periods.previous)).toMatchObject({ count: 1, netSol: 9 });
  expect(historicalFailures(month, filters.loadConfig().wallet)).toContain('Unpriced or unreconciled closes');
});

it('clears unrealized PnL on confirmed close and allows reconciled realized PnL later', () => {
  const db = openDb(':memory:');
  try {
    touchWallet(db, mockWallet, 1);
    savePublicPosition(db, { position_pubkey: mockPosition, wallet: mockWallet, pool: mockPool, status: 'open',
      last_checked_at: 1, pnl_sol: 99, pnl_usd: 9900, current_sol: 100, unclaimed_sol: 2, active_bin_id: 12 });
    savePublicPosition(db, { position_pubkey: mockPosition, status: 'closed', last_checked_at: 2, closed_at: 2 });
    const position = () => db.prepare('SELECT * FROM positions WHERE position_pubkey=?').get(mockPosition);
    expect(position()).toMatchObject({ status: 'closed', pnl_sol: null, pnl_usd: null, current_sol: null,
      unclaimed_sol: null, active_bin_id: null });
    savePublicPosition(db, { position_pubkey: mockPosition, status: 'closed', last_checked_at: 3, pnl_sol: -2, pnl_usd: -200 });
    expect(position()).toMatchObject({ status: 'closed', pnl_sol: -2, pnl_usd: -200 });
  } finally { db.close(); }
});

it('saves multiple quality checkboxes from a single CSRF-protected settings form', async () => {
  const db = openDb(':memory:');
  setMeta(db, 'public_worker_started_at', Date.now());
  const app = createWeb({ db, settings: { ...config({ MOCK: '1' }), webPassword: await bcrypt.hash('private', 4) } });
  const headers = { authorization: 'Basic ' + Buffer.from('mock:private').toString('base64') };
  const save = vi.spyOn(filters, 'setAlert').mockImplementation(() => {});
  try {
    const page = await app.inject({ url: '/web/settings', headers });
    const csrf = page.body.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    const response = await app.inject({ method: 'POST', url: '/web/settings',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams([['csrf', csrf], ['action', 'alert'], ['key', 'qualities'],
        ['value', 'verified'], ['value', 'favorite']]).toString() });
    expect(response.statusCode).toBe(303);
    expect(save).toHaveBeenCalledWith('qualities', ['verified', 'favorite']);
  } finally {
    await app.close();
    db.close();
  }
});

it('leaves Fee/TVL unavailable for missing or dust liquidity and preserves real ratios', () => {
  expect(feeTvlRatio(5000, 0.01)).toBeNull();
  expect(feeTvlRatio(5000, 0)).toBeNull();
  expect(feeTvlRatio(null, 2000)).toBeNull();
  expect(feeTvlRatio(20, 2000)).toBe(0.01);
});

it('keeps delayed events visible and sends fresh alerts before delayed alerts', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  const config = filters.loadConfig();
  vi.spyOn(filters, 'loadConfig').mockReturnValue({ ...config, alert: { ...config.alert, qualities: ['observed'] } });
  const send = vi.fn().mockImplementation(() => Promise.resolve(new Response('{"ok":true}')));
  vi.stubGlobal('fetch', send);
  try {
    touchWallet(db, mockWallet, now);
    setMeta(db, 'public_telegram_since', now - 7200000);
    const deliver = publicTelegramDelivery(db, log, { RADAR_PUBLIC_TELEGRAM: '1', TELEGRAM_BOT_TOKEN: 'fake', RADAR_CHAT_ID: '42' });
    for (const [id, age] of [[61, 0], [62, 15 * 60000], [63, 61 * 60000]]) {
      savePublicOpening(db, { position: mockPosition, signature: signature(id),
        timestamp: now - age, wallet: mockWallet, pool: mockPool, openingDepositUsd: 5000 });
    }
    expect(feedEvents(db, {}, now).events.map(row => [row.status, row.ready])).toEqual([
      ['pending', true], ['delayed', true], ['delayed', false],
    ]);
    await deliver();
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[0][1].body).text).not.toContain('Delayed confirmation');
    expect(JSON.parse(send.mock.calls[1][1].body).text).toContain('Delayed confirmation');
  } finally { db.close(); }
});

it('retains the last active position through an empty portfolio and records provider coverage', async () => {
  const db = openDb(':memory:');
  try {
    const row = { position_pubkey: mockPosition, wallet: mockWallet, pool: mockPool, status: 'open', last_checked_at: 1 };
    touchWallet(db, mockWallet, 1);
    savePublicPosition(db, row);
    scheduleWallet(db, mockWallet, 2);
    const providers = { openPositions: async () => [], closedPositions: async () => { throw new Error('Index unavailable'); } };
    await refreshPublicProfiles({ db, providers, referenceOpenPositions: async () => [row], logger: log }, 2);
    expect(db.prepare('SELECT status,last_checked_at FROM positions WHERE position_pubkey=?').get(mockPosition))
      .toEqual({ status: 'open', last_checked_at: 1 });
    expect(JSON.parse(getMeta(db, 'public_profile_coverage:' + mockWallet))).toEqual({ at: 2, meteora: 0, lpAgent: 1, matched: 0 });
    expect(db.prepare('SELECT attempts FROM wallet_jobs WHERE wallet=?').pluck().get(mockWallet)).toBe(1);
  } finally { db.close(); }
});

it('keeps the saved cursor on a provider failure, resumes a burst after restart and deduplicates overlapping sources', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smart-whale-'));
  const path = join(dir, 'radar.sqlite');
  let db = openDb(path);
  const key = 'cursor:' + mockWallet;
  const history = Array.from({ length: 29 }, (_, i) => ({ signature: signature(i + 1) }));
  let failing = true;
  const providers = { signatures: async (_address, { before, limit }) => {
    if (before && failing) throw Error('RPC unavailable');
    const offset = before ? history.findIndex(row => row.signature === before) + 1 : 0;
    return history.slice(offset, offset + limit);
  } };
  try {
    setMeta(db, key, signature(29));
    await expect(catchUp({ db, providers }, mockWallet, key, { pageSize: 8, attribute: true })).rejects.toThrow('RPC unavailable');
    expect(getMeta(db, key)).toBe(signature(29));
    db.close();
    db = openDb(path);
    failing = false;
    const ctx = { db, providers };
    await Promise.all([catchUp(ctx, mockWallet, key, { pageSize: 8, attribute: true }),
      catchUp(ctx, mockWallet, key, { pageSize: 8, attribute: true })]);
    enqueue(db, [signature(1)], Date.now(), mockPool);
    expect(getMeta(db, key)).toBe(signature(1));
    expect(db.prepare('SELECT count(*) FROM event_inbox').pluck().get()).toBe(28);
    expect(db.prepare('SELECT count(*) FROM public_inbox_sources WHERE signature=?').pluck().get(signature(1))).toBe(2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('tracks a new favorite across an unsampled pool and retains a deposit after the indexed position closed', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  try {
    touchWallet(db, mockWallet, now);
    db.prepare('UPDATE wallets SET is_favorite=1 WHERE address=?').run(mockWallet);
    expect(publicWatchAddresses(db)).toContain(mockWallet);
    const providers = mockProviders(now);
    providers.openPoolPositions = async () => ({ positions: new Map(), pool: null });
    providers.positionAdds = async () => [{ eventType: 'add', signature: mockSignature, positionAddress: mockPosition,
      poolAddress: mockPool, userAddress: mockWallet, ixIndex: 0, totalUsd: 500 }];
    enqueue(db, [mockSignature], now, mockWallet);
    await processPublicInbox({ db, providers, logger: log }, []);
    expect(feedEvents(db).events).toMatchObject([{ value: 500, kind: 'opened', favorite: true }]);
    expect(db.prepare('SELECT done_at FROM event_inbox').pluck().get()).toBeGreaterThan(0);
  } finally { db.close(); }
});

it('keeps deposits below the threshold, re-filters them without a re-scan and only marks confirmed Telegram sends', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  const rules = { DEGEN: { enabled: true, enabledAt: 0, minDepositUsd: 2000 } };
  const settings = filters.loadConfig();
  vi.spyOn(filters, 'loadConfig').mockReturnValue({ ...settings, filters: rules, alert: { ...settings.alert, qualities: ['observed'] } });
  const send = vi.fn().mockResolvedValueOnce(new Response('{"ok":false}'))
    .mockResolvedValueOnce(new Response('{"ok":true}'));
  vi.stubGlobal('fetch', send);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    touchWallet(db, mockWallet, now);
    setMeta(db, 'public_telegram_since', now - 1000);
    const deliver = publicTelegramDelivery(db, log, { RADAR_PUBLIC_TELEGRAM: '1', TELEGRAM_BOT_TOKEN: 'fake', RADAR_CHAT_ID: '42' });
    savePublicOpening(db, { position: mockPosition, signature: mockSignature, timestamp: now,
      wallet: mockWallet, pool: mockPool, kind: 'opened', openingDepositUsd: 500,
      alertMarket: { tier: 'DEGEN', mint: mockPosition } });
    await deliver();
    expect(send).not.toHaveBeenCalled();
    expect(feedEvents(db).events[0]).toMatchObject({ status: 'skipped', value: 500 });
    rules.DEGEN.minDepositUsd = 500;
    await deliver();
    expect(feedEvents(db).events[0]).toMatchObject({ status: 'pending', sentAt: null, attempts: 1 });
    clock.mockReturnValue(now + 4000);
    await deliver();
    await deliver();
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[1][1].body).text).toContain('US$500');
    expect(feedEvents(db).events[0]).toMatchObject({ status: 'sent' });
  } finally { db.close(); }
});

it('uses the non-quote mint and keeps discovery windows separated while applying the early volume OR', async () => {
  const raw = { pool_address: mockPool, pool_type: 'dlmm', name: 'TOKEN', tvl: 5000, fee: 15, volume: 1100,
    volume_change_pct: 15, unique_traders: 30, pool_created_at: Date.now() - 3600000, is_blacklisted: false,
    token_x: { address: SOL, organic_score: 99, dev_balance_pct: 90 },
    token_y: { address: mockPosition, organic_score: 80, dev_balance_pct: 0, created_at: Date.now() - 3600000 } };
  expect(normalizePool({ ...raw, discoveryTimeframe: '5m' })).toMatchObject({
    volume24h: null, organicScore: 80, devBalancePct: 0,
  });
  const db = openDb(':memory:');
  try {
    const calls = [];
    await refreshEarlyWatch({ db }, Date.now(), async ({ timeframe, filterBy }) => {
      calls.push(timeframe);
      return { data: timeframe === '5m' && filterBy.startsWith('pool_type=dlmm &&') ? [raw] : [] };
    });
    expect(calls.sort()).toEqual(['1h', '1h', '5m', '5m']);
    const [event] = JSON.parse(getMeta(db, 'early_watch'));
    expect(earlyAssessment(event, filters.earlyDefaults)).toMatchObject({
      baseline: true, early: true, momentum: true, security: 'UNKNOWN', confluenceReady: false,
    });
    await expect(refreshEarlyWatch({ db }, Date.now(), async () => { throw Error('discovery unavailable'); })).rejects.toThrow();
    expect(getMeta(db, 'early_watch_state')).toBe('failed');
    expect(JSON.parse(getMeta(db, 'early_watch'))).toHaveLength(1);
  } finally { db.close(); }
});

it('filters and paginates authenticated History past 200 events', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  setMeta(db, 'public_snapshot_at', now);
  touchWallet(db, mockWallet, now);
  for (let i = 1; i <= 220; i++) savePublicOpening(db, { position: mockPosition,
    signature: signature(i), timestamp: now - i, wallet: mockWallet,
    pool: mockPool, openingDepositUsd: 500, alertMarket: { tier: 'DEGEN', mint: mockPosition } });
  const app = createWeb({ db, settings: { ...config({ MOCK: '1' }), webPassword: await bcrypt.hash('private', 4) } });
  const headers = { authorization: 'Basic ' + Buffer.from('mock:private').toString('base64') };
  try {
    const path = '/web/alerts?wallet=' + mockWallet + '&pool=' + mockPool + '&mint=' + mockPosition + '&tier=DEGEN&page=10';
    expect((await app.inject({ url: path })).statusCode).toBe(401);
    const page = await app.inject({ url: path, headers });
    expect(page.body).toContain('220 events');
    expect(page.body).toContain('Page 10 / 10');
    expect(page.body).toContain(signature(220));
    const empty = await app.inject({ url: path.replace('DEGEN', 'SAVE'), headers });
    expect(empty.body).toContain('0 events');
    expect(empty.body).not.toContain('data-event=');
    expect((await app.inject({ url: '/web/settings', method: 'POST', headers, payload: { action: 'reset' } })).statusCode).toBe(403);
  } finally {
    await app.close();
    db.close();
  }
});

it('replays add, remove and close in one confirmed transaction with separate transfer evidence', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  try {
    const tx = mockTransaction(now);
    const coder = new anchor.BorshInstructionCoder(IDL);
    const instructions = tx.transaction.message.instructions;
    const liquidity = instructions[1];
    const previous = IDL.instructions.find(row => row.name === 'add_liquidity_by_strategy');
    const keys = Object.fromEntries(previous.accounts.map((row, i) => [row.name, liquidity.accounts[i]]));
    for (const name of ['remove_all_liquidity', 'close_position']) {
      const spec = IDL.instructions.find(row => row.name === name);
      instructions.push({ programId: PROGRAM, data: bs58.encode(coder.encode(name, {})),
        accounts: spec.accounts.map(row => keys[row.name] ?? mockWallet) });
    }
    const withdrawal = structuredClone(tx.meta.innerInstructions[0].instructions[0]);
    const transfer = withdrawal.parsed.info;
    [transfer.source, transfer.destination] = [transfer.destination, transfer.source];
    tx.meta.innerInstructions.push({ index: 2, instructions: [withdrawal] });
    const event = { positionAddress: mockPosition, signature: mockSignature, poolAddress: mockPool,
      userAddress: mockWallet, ixIndex: 0 };
    const providers = { transaction: async () => tx,
      positionAdds: async () => [{ ...event, eventType: 'add', totalUsd: 750 }],
      positionRemoves: async () => [{ ...event, eventType: 'remove', totalUsd: 710 }],
      openPoolPositions: async () => ({ positions: new Map(), pool: null }) };
    enqueue(db, [mockSignature], now, mockPool);
    await processPublicInbox({ db, providers, logger: log }, [mockPool]);
    expect(feedEvents(db).events).toMatchObject([{ kind: 'opened', closed: true, value: 750, removedUsd: 710,
      transfers: [{ mint: SOL }], withdrawalTransfers: [{ mint: SOL }] }]);
  } finally { db.close(); }
});

it('delivers a verified opening from a quiet new pool under UNKNOWN, while retaining non-opening events in History', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  const settings = filters.loadConfig();
  const configured = { ...settings, alert: { ...settings.alert, qualities: ['verified'] },
    filters: { ...settings.filters, UNKNOWN: { enabled: true, enabledAt: 0, minDepositUsd: 500 } },
    watch: { wallet: [], token: [] } };
  vi.spyOn(filters, 'loadConfig').mockReturnValue(configured);
  const send = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
  vi.stubGlobal('fetch', send);
  const providers = mockProviders(now);
  const quiet = { address: mockPool, name: 'Quiet new pool', tokenX: SOL, tokenY: mockPosition,
    createdAt: now, tvl: 1, volume24: 0, fees24: 0, feeTvl: 0, security: 'UNKNOWN' };
  providers.openPoolPositions = async () => ({ positions: new Map(), pool: quiet });
  providers.openingMarkets = async () => new Map();
  providers.positionAdds = async () => [{ eventType: 'add', signature: mockSignature, positionAddress: mockPosition,
    poolAddress: mockPool, userAddress: mockWallet, ixIndex: 0, totalUsd: 500 }];
  try {
    touchWallet(db, mockWallet, now);
    db.prepare(`INSERT INTO smart_lp_evaluations(wallet,starts_at,ends_at,cohort,status)
      VALUES (?,?,?,'candidate','verified')`).run(mockWallet, now - 10800000, now - 3600000);
    setMeta(db, 'early_watch_state', 'failed');
    setMeta(db, 'public_snapshot_at', now);
    setMeta(db, 'public_telegram_since', now - 10000);
    const deliver = publicTelegramDelivery(db, log, { RADAR_PUBLIC_TELEGRAM: '1', TELEGRAM_BOT_TOKEN: 'fake', RADAR_CHAT_ID: '42' });
    expect(publicWatchAddresses(db)).toEqual([mockWallet]);
    enqueue(db, [mockSignature], now, mockWallet);
    await processPublicInbox({ db, providers, logger: log }, []);
    savePublicOpening(db, { position: mockPosition, signature: signature(17), timestamp: now, kind: 'added',
      wallet: mockWallet, pool: mockPool, openingDepositUsd: 1000 });
    expect(feedEvents(db, { openings: true }).events).toMatchObject([{ quality: 'verified',
      tier: 'UNKNOWN', value: 500, ready: true, security: 'UNKNOWN', pool: { tvlUsd: 1, volume24hUsd: 0 } }]);
    expect(feedEvents(db).events.find(event => event.kind === 'added')).toMatchObject({ status: 'skipped', reason: 'Opening alerts only' });
    configured.alert.requireSecurity = true;
    expect(feedEvents(db, { openings: true }).events[0]).toMatchObject({ ready: false, reason: 'Security evidence pending' });
    await deliver();
    expect(send).not.toHaveBeenCalled();
    configured.alert.requireSecurity = false;
    await deliver();
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1].body).text).toContain('Posisi baru · UNKNOWN');
    expect(JSON.parse(send.mock.calls[0][1].body).text).toContain('Deposit pembukaan  US$500');
    expect(feedEvents(db, { openings: true }).events[0].status).toBe('sent');
  } finally { db.close(); }
});

it('subscribes new and token-watch pools without requiring pool metrics, and stops token pool targeting after removal', async () => {
  const db = openDb(':memory:');
  const settings = filters.loadConfig();
  const mint = mockPosition;
  const tokenPool = SOL;
  const configured = { ...settings, watch: { wallet: [], token: [mint] } };
  vi.spyOn(filters, 'loadConfig').mockReturnValue(configured);
  const providers = { recentPools: async () => [{ address: mockPool, tvl: 0, volume: 0 }],
    recentTokenPools: vi.fn(async () => [{ address: tokenPool }]) };
  try {
    await refreshRecentPools({ db, providers });
    expect(providers.recentTokenPools).toHaveBeenCalledWith(mint);
    expect(publicWatchAddresses(db)).toEqual([mockPool, tokenPool, mint]);
    configured.watch.token = [];
    expect(publicWatchAddresses(db)).toEqual([mockPool]);
  } finally { db.close(); }
});

it('uses the tape for openings only and renders exact on-chain SOL, indexed USD and token age', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  setMeta(db, 'public_snapshot_at', now);
  setMeta(db, 'sol_usd', 100);
  touchWallet(db, mockWallet, now);
  snapshot(db, { address: mockPool, name: 'TEST-SOL', tokenMint: mockPosition,
    tokenX: mockPosition, tokenY: SOL, tokenXCreatedAt: now - 7200000 }, now);
  savePublicOpening(db, { position: mockPosition, signature: mockSignature, timestamp: now,
    wallet: mockWallet, pool: mockPool, kind: 'opened', openingDepositUsd: 500,
    transfers: [{ mint: SOL, amount: '3000000000', decimals: 9 }],
    alertMarket: { tier: 'DEGEN', mint: mockPosition, marketCapUsd: 5000000 } });
  savePublicOpening(db, { position: mockPosition, signature: signature(89), timestamp: now,
    wallet: mockWallet, pool: mockPool, kind: 'removed', removedUsd: 25 });
  const app = createWeb({ db, settings: { ...config({ MOCK: '1' }), webPassword: await bcrypt.hash('private', 4) } });
  const headers = { authorization: 'Basic ' + Buffer.from('mock:private').toString('base64') };
  try {
    const response = await app.inject({ url: '/web', headers });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('data-slot="table"');
    expect(response.body).toContain('TEST-SOL');
    expect(response.body).toContain('On-chain SOL transfer">3 SOL');
    expect(response.body).toContain('Indexed transaction value in USD">$500');
    expect(response.body).toContain('Age at transaction">2h');
    expect(response.body).toContain('$5,000,000');
    expect(response.body).toContain('Opening activity');
    expect(response.body).not.toContain(signature(89));
    expect((await app.inject({ url: '/web/alerts', headers })).body).toContain(signature(89));
  } finally {
    await app.close();
    db.close();
  }
});

it('protects Favorites and keeps existing wallet history after removing a favorite', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  setMeta(db, 'public_snapshot_at', now);
  touchWallet(db, mockWallet, now);
  db.prepare('UPDATE wallets SET is_favorite=1 WHERE address=?').run(mockWallet);
  savePublicOpening(db, { position: mockPosition, signature: mockSignature, timestamp: now,
    wallet: mockWallet, pool: mockPool, kind: 'opened', openingDepositUsd: 500 });
  const app = createWeb({ db, settings: { ...config({ MOCK: '1' }), webPassword: await bcrypt.hash('private', 4) } });
  const headers = { authorization: 'Basic ' + Buffer.from('mock:private').toString('base64') };
  try {
    expect((await app.inject({ url: '/web/favorites' })).statusCode).toBe(401);
    const favorite = await app.inject({ url: '/web/favorites', headers });
    expect(favorite.body).toContain('Wallet watchlist');
    expect(favorite.body).toContain('Token watchlist');
    const csrf = favorite.body.match(/name="csrf" value="([a-f0-9]+)"/)?.[1];
    expect(csrf).toBeTruthy();
    const result = await app.inject({ url: '/web/settings', method: 'POST', headers,
      payload: { csrf, action: 'unfavorite', value: mockWallet, returnTo: 'favorites' } });
    expect(result.statusCode).toBe(303);
    expect(result.headers.location).toBe('/web/favorites');
    expect((await app.inject({ url: '/web/favorites', headers })).body).toContain('No wallets followed');
    expect((await app.inject({ url: '/web/alerts', headers })).body).toContain(mockSignature);
  } finally {
    await app.close();
    db.close();
  }
});

it('retains a chain opening through failed pool enrichment and delivers the same unknown-tier deposit', async () => {
  const db = openDb(':memory:');
  const now = Date.now();
  const provider = mockProviders(now);
  provider.positionAdds = async () => [{ eventType: 'add', signature: mockSignature, positionAddress: mockPosition,
    poolAddress: mockPool, userAddress: mockWallet, ixIndex: 0, totalUsd: 2400 }];
  provider.openPoolPositions = async () => { throw Error('Pool portfolio unavailable'); };
  provider.marketPool = async () => { throw Error('Market unavailable'); };
  const settings = filters.loadConfig();
  vi.spyOn(filters, 'loadConfig').mockReturnValue({ ...settings, alert: { ...settings.alert, qualities: ['observed'] },
    filters: { ...settings.filters, UNKNOWN: { enabled: true, enabledAt: 0, minDepositUsd: 500 } } });
  const send = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
  vi.stubGlobal('fetch', send);
  try {
    setMeta(db, 'public_telegram_since', now - 10000);
    const deliver = publicTelegramDelivery(db, log, { RADAR_PUBLIC_TELEGRAM: '1', TELEGRAM_BOT_TOKEN: 'fake', RADAR_CHAT_ID: '42' });
    enqueue(db, [mockSignature], now, mockPool);
    await processPublicInbox({ db, providers: provider, logger: log }, [mockPool]);
    const [opening] = feedEvents(db).events;
    expect(opening).toMatchObject({ kind: 'opened', tier: 'UNKNOWN', value: 2400, ready: true });
    await deliver();
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1].body).text).toContain('Deposit pembukaan  US$2,400');
    expect(feedEvents(db).events[0]).toMatchObject({ value: 2400, status: 'sent' });
  } finally { db.close(); }
});
