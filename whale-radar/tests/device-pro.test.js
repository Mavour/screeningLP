import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PublicKey } from '@solana/web3.js';
import bcrypt from 'bcryptjs';
import bs58 from 'bs58';
import { expect, it } from 'vitest';
import { config, SOL } from '../src/config.js';
import { openDb, setMeta } from '../src/db.js';
import { feedEvents } from '../src/feed.js';
import { mockPool, mockPosition, mockSignature, mockWallet } from '../src/clients/mock.js';
import { publicTelegramMessage } from '../src/notify/public-telegram.js';
import { processPublicInbox, publicLiquidityLogs } from '../src/realtime/public-worker.js';
import { enqueue } from '../src/realtime/worker.js';
import { parseProPositions, PRO_IDL, PRO_PROGRAM } from '../src/strategy/dlmm-pro.js';
import { createWeb } from '../src/web/server.js';

const main = { log: { info() {}, warn() {} } };
const auth = { authorization: 'Basic ' + Buffer.from('mock:private').toString('base64') };

it('keeps a remembered cookie across app and database restart and revokes it at logout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-session-'));
  const path = join(dir, 'db.sqlite');
  const settings = { ...config({ MOCK: '1' }), webPassword: await bcrypt.hash('private', 4) };
  let db = openDb(path);
  let app = createWeb({ db, settings });
  try {
    const request = await app.inject({ url: '/web?wallet=' + mockWallet, headers: { accept: 'text/html' } });
    expect(request.statusCode).toBe(303);
    const login = await app.inject(request.headers.location);
    const csrf = login.body.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)[1];
    const challenge = login.headers['set-cookie'].split(';')[0];
    const payload = { csrf, username: 'mock', password: 'private', remember: '1', next: '//elsewhere.example' };
    expect((await app.inject({ method: 'POST', url: '/web/login', payload })).statusCode).toBe(403);
    const result = await app.inject({ method: 'POST', url: '/web/login', headers: { cookie: challenge }, payload });
    expect(result.statusCode).toBe(303);
    expect(result.headers.location).toBe('/web');
    const [header] = result.headers['set-cookie'];
    expect(header).toContain('HttpOnly; Secure; SameSite=Lax; Max-Age=2592000');
    const session = header.split(';')[0];
    const raw = session.split('=')[1];
    expect(db.prepare('SELECT digest FROM web_sessions').pluck().get()).not.toContain(raw);
    expect((await app.inject({ url: '/api/agent-dorm/status', headers: { cookie: session } })).statusCode).toBe(404);
    await app.close();
    db.close();
    db = openDb(path);
    app = createWeb({ db, settings });
    const authenticated = await app.inject({ url: '/web/settings', headers: { cookie: session } });
    expect(authenticated.statusCode).toBe(200);
    const logout = authenticated.body.match(/action="\/web\/logout"><input[^>]*name="csrf" value="([a-f0-9]+)"/)[1];
    expect((await app.inject({ method: 'POST', url: '/web/logout', headers: { cookie: session },
      payload: { csrf: 'invalid' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/web/logout', headers: { cookie: session },
      payload: { csrf: logout } })).statusCode).toBe(303);
    expect((await app.inject({ url: '/web/settings', headers: { cookie: session } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/web/settings', headers: auth })).statusCode).toBe(200);
    const manifest = (await app.inject('/web/manifest.webmanifest')).json();
    expect(manifest).toMatchObject({ start_url: '/web', scope: '/web', display: 'standalone' });
    expect(login.body).toContain('rel="apple-touch-icon"');
    for (const name of ['radar-180.png', 'radar-192.png', 'radar-512.png', 'radar.svg']) {
      expect((await app.inject('/web/' + name)).statusCode).toBe(200);
    }
  } finally {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const [authority] = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], new PublicKey(PRO_PROGRAM));
const pubkeyBytes = value => Buffer.from(bs58.decode(value));
const realMint = mockPosition;
const nft = mockPool;
const nftAccount = mockWallet;
function proFixture() {
  const names = ['open_position', 'add_liquidity', 'remove_liquidity_by_bps', 'close_position'];
  const evts = ['EvtOpenPosition', 'EvtAddLiquidity', 'EvtRemoveLiquidity', 'EvtClosePosition'];
  const accounts = { pool: mockPool, position: mockPosition, owner: mockWallet, nft_mint: nft,
    nft_account: nftAccount, event_authority: authority.toBase58(), token_x_mint: SOL, token_y_mint: realMint };
  const pubkeys = [mockPool, mockWallet, mockPosition, nft, nftAccount].map(pubkeyBytes);
  const innerInstructions = evts.map((name, index) => {
    const event = PRO_IDL.events.find(row => row.name === name);
    const tail = name === 'EvtOpenPosition' ? Buffer.alloc(20) : name === 'EvtClosePosition' ? Buffer.alloc(0) : Buffer.alloc(60);
    if (name === 'EvtOpenPosition') {
      tail.writeUInt32LE(2, 0);
      [-20, -10, 10, 20].forEach((tick, i) => tail.writeInt32LE(tick, 4 + 4 * i));
    }
    if (name.includes('Liquidity')) {
      tail.writeBigUInt64LE(BigInt(index === 1 ? 2e9 : 1e9));
      tail.writeBigUInt64LE(2n, 32);
      tail.writeUInt32LE(1, 40);
      tail.writeBigUInt64LE(index === 1 ? 1000n : 500n, 44);
    }
    const encoded = Buffer.concat([Buffer.from('e445a52e51cb9a1d', 'hex'), Buffer.from(event.discriminator), ...pubkeys, tail]);
    return { index, instructions: [{ programId: PRO_PROGRAM, accounts: [authority.toBase58()], data: bs58.encode(encoded) }] };
  });
  const instructions = names.map(name => {
    const spec = PRO_IDL.instructions.find(row => row.name === name);
    return { programId: PRO_PROGRAM, accounts: spec.accounts.map(account => accounts[account] ?? mockWallet),
      data: bs58.encode(Buffer.from(spec.discriminator)) };
  });
  return { blockTime: Math.floor(Date.now() / 1000), transaction: { signatures: [mockSignature], message: { instructions } },
    meta: { err: null, innerInstructions, postTokenBalances: [{ mint: SOL, uiTokenAmount: { decimals: 9 } }] } };
}

it('validates Pro open/add/remove/close against program events and keeps one unpriced lifecycle row', async () => {
  const tx = proFixture();
  const [event] = parseProPositions(tx);
  expect(event).toMatchObject({ protocol: 'dlmm_pro', kind: 'opened', wallet: mockWallet,
    actions: ['opened', 'added', 'removed', 'closed'], closed: true,
    transfers: [{ mint: SOL, amount: '2000000000', decimals: 9 }],
    withdrawalTransfers: [{ mint: SOL, amount: '1000000000', decimals: 9 }], valuation: 'unavailable',
    proRanges: [{ lower: -20, upper: -10 }, { lower: 10, upper: 20 }],
    proLiquidity: [{ action: 'added', slots: [{ slot: 1, liquidity: '1000' }] },
      { action: 'removed', slots: [{ slot: 1, liquidity: '500' }] }] });
  const forged = structuredClone(tx);
  for (const group of forged.meta.innerInstructions) group.instructions[0].accounts = [mockWallet];
  expect(parseProPositions(forged)).toEqual([]);
  expect(parseProPositions({ ...tx, meta: { ...tx.meta, err: {} } })).toEqual([]);
  expect(publicLiquidityLogs(['Program ' + PRO_PROGRAM + ' invoke [1]', 'Program log: Instruction: OpenPosition'])).toBe(true);

  const db = openDb(':memory:');
  try {
    const now = Date.now();
    setMeta(db, 'public_snapshot_at', now);
    setMeta(db, 'public_telegram_since', now - 10000);
    setMeta(db, 'public_telegram_state', 'enabled');
    setMeta(db, 'early_watch', JSON.stringify([{ address: mockPool, protocol: 'dlmm_pro', name: 'Real Pro pool' }]));
    enqueue(db, [mockSignature], now, mockPool);
    await processPublicInbox({ db, providers: { transaction: async () => tx }, logger: main.log }, [mockPool]);
    db.exec('UPDATE event_inbox SET done_at=NULL');
    await processPublicInbox({ db, providers: { transaction: async () => tx }, logger: main.log }, [mockPool]);
    const events = feedEvents(db).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ protocol: 'DLMM Pro', kind: 'opened', ready: false, value: null });
    const text = publicTelegramMessage(events[0], { source: 'Solana RPC' });
    const url = 'https://app.lpagent.io/portfolio?address=' + mockWallet + '&chain=SOL';
    expect(text.text).toContain(url.replace('&', '&amp;'));
    expect(text.reply_markup.inline_keyboard.at(-1)).toContainEqual({ text: 'Copy wallet', copy_text: { text: mockWallet } });
  } finally { db.close(); }
});

it('decodes the real confirmed DLMM Pro liquidity addition from mainnet', () => {
  const tx = JSON.parse(readFileSync(new URL('../fixtures/dlmm-pro-add-real.json', import.meta.url)));
  const events = parseProPositions(tx);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ kind: 'added', actions: ['added'], protocol: 'dlmm_pro', valuation: 'unavailable' });
  expect(events[0].transfers.some(row => BigInt(row.amount) > 0n)).toBe(true);
});
