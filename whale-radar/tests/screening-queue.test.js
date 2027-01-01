import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PublicKey } from '@solana/web3.js';
import { expect, it, vi } from 'vitest';
import { openDb, getMeta, setMeta, touchWallet } from '../src/db.js';
import { performancePeriods } from '../src/discovery/performance.js';
import { screenedWalletGroups } from '../src/discovery/public-leaderboard.js';
import { screenDueWallets } from '../src/discovery/screening-queue.js';
import { mockPool, mockPosition, mockTransaction, mockWallet } from '../src/clients/mock.js';
import { DAY, SOL } from '../src/config.js';
import { positionCashflows } from '../src/strategy/instructions.js';

it('paginates 3,111 wallets and continues the WITA queue after restart with no LP Agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-screening-'));
  const path = join(dir, 'db.sqlite');
  const now = Date.now();
  const month = performancePeriods(now).month[0];
  let db = openDb(path);
  try {
    const addresses = Array.from({ length: 3111 }, (_, i) => {
      const key = Buffer.alloc(32);
      key.writeUInt32BE(i + 1, 28);
      return new PublicKey(key).toBase58();
    });
    db.transaction(() => addresses.forEach(address => touchWallet(db, address, now)))();
    setMeta(db, 'public_screening_enabled', '1');
    const last = screenedWalletGroups(db, now, { discovery: '9999' }).discovery;
    expect(last).toMatchObject({ total: 3111, page: 130 });
    expect(last.rows).toHaveLength(15);
    const closedPositions = vi.fn().mockRejectedValueOnce(new Error('Meteora 429'))
      .mockRejectedValueOnce(new Error('Meteora 504')).mockResolvedValue([]);
    const context = { providers: { closedPositions }, logger: { warn: vi.fn() } };
    await screenDueWallets({ ...context, db }, now);
    expect(closedPositions.mock.calls.map(([, since]) => since)).toEqual([month, month]);
    expect(JSON.parse(getMeta(db, 'public_smart_lp_health'))).toMatchObject({ measured: 2, incomplete: 2, eligible: 0 });
    db.close();
    db = openDb(path);
    await screenDueWallets({ ...context, db }, now + 1000);
    expect(new Set(closedPositions.mock.calls.map(([address]) => address)).size).toBe(4);
    expect(db.prepare("SELECT count(*) FROM public_screening WHERE reason IN ('Meteora 429','Meteora 504')").pluck().get()).toBe(2);
    const nextMonth = performancePeriods(month + 32 * 86400000).month[0];
    await screenDueWallets({ ...context, db }, nextMonth);
    expect(closedPositions.mock.calls.at(-1)[1]).toBe(nextMonth);
    expect(db.prepare('SELECT count(*) FROM public_screening WHERE month=?').pluck().get(month)).toBe(4);
  } finally { db.close(); }
});

it('holds promising indexed history when the independent RPC history has no matching closes', async () => {
  const db = openDb(':memory:');
  const now = Date.UTC(2027, 0, 28);
  const month = performancePeriods(now).month[0];
  try {
    touchWallet(db, mockWallet, now);
    setMeta(db, 'public_screening_enabled', '1');
    const closedPositions = async () => Array.from({ length: 24 }, (_, i) => ({
      position_pubkey: String(i), token_mint: String(i % 5), status: 'closed',
      closed_at: month + (i + 1) * DAY, deposit_sol: 5, pnl_sol: 1, pnl_usd: 150,
    }));
    const providers = { closedPositions, signatures: vi.fn().mockResolvedValue([]) };
    const context = { db, providers, logger: { warn: vi.fn() } };
    await screenDueWallets(context, now);
    expect(db.prepare('SELECT status FROM public_screening').pluck().get()).toBe('queued_proof');
    await screenDueWallets(context, Math.max(now, Date.now()) + 1, true);
    expect(providers.signatures).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT status,attempts,reason FROM public_screening').get()).toMatchObject({
      status: 'queued_proof', attempts: 1, reason: 'Indexed closes differ from wallet transaction history',
    });
    expect(db.prepare('SELECT count(*) FROM smart_lp_evaluations').pluck().get()).toBe(0);
  } finally { db.close(); }
});

it('decodes the actual deposited token units and rejects missing transfer instructions', () => {
  const tx = mockTransaction();
  const expected = tx.meta.innerInstructions[0].instructions[0].parsed.info.tokenAmount.amount;
  const result = positionCashflows(tx, mockPosition, mockPool, mockWallet);
  expect(result.opened).toBe(true);
  expect(result.amounts.get('add').get(SOL)).toBe(BigInt(expected));
  tx.meta.innerInstructions = [];
  expect(positionCashflows(tx, mockPosition, mockPool, mockWallet)).toBeNull();
});
