import { SOL, USDC, finite } from '../config.js';
import { closureEvents, positionCashflows, PROGRAM } from '../strategy/instructions.js';
import { parseProPositions, PRO_PROGRAM } from '../strategy/dlmm-pro.js';

const PAGE = 100;
const BUCKET = 300000;

async function addressHistory(providers, address, start, limit, visit) {
  let before;
  for (let page = 0; page < limit; page++) {
    const rows = await providers.signatures(address, { before, limit: PAGE });
    if (!Array.isArray(rows) || rows.some(row => !row.signature || !Number.isFinite(row.blockTime))) {
      throw new Error('Incomplete signature history');
    }
    for (const row of rows) {
      if (row.blockTime * 1000 < start) return;
      if (!row.err) await visit(row);
    }
    if (rows.length < PAGE) return;
    const last = rows.at(-1).signature;
    if (last === before) throw new Error('Signature pagination did not advance');
    before = last;
  }
  throw new Error('RPC history exceeds the screening budget');
}

async function transaction(providers, row) {
  const tx = await providers.transaction(row.signature);
  if (!tx?.meta || tx.meta.err || tx.blockTime !== row.blockTime ||
      tx.transaction?.signatures?.[0] !== row.signature) throw new Error('Confirmed transaction unavailable');
  return tx;
}

export async function verifyOnChainCloses(providers, wallet, start, end, expected) {
  const closed = new Map();
  await addressHistory(providers, wallet, start, 10, async row => {
    const at = row.blockTime * 1000;
    if (at >= end) return;
    const tx = await transaction(providers, row);
    const keys = tx.transaction.message.accountKeys;
    if (!keys.some(key => [PROGRAM, PRO_PROGRAM].includes(typeof key === 'string' ? key : key.pubkey))) return;
    for (const event of [...closureEvents(tx), ...parseProPositions(tx).filter(item => item.closed)]) {
      const owner = event.owner ?? event.wallet;
      if (!owner) throw new Error('Unconfirmed position owner in wallet history');
      if (owner === wallet) closed.set(event.position, at);
    }
  });
  return closed.size === expected.length && expected.every(row => closed.get(row.position_pubkey) === row.closed_at);
}

function matchesAmounts(actual, indexed, decimals, tokens) {
  return tokens.every(({ mint, side }) => {
    const reported = finite(indexed?.[side]?.amount);
    const raw = actual.get(mint) ?? 0n;
    if (reported == null || reported < 0) return false;
    if (!raw) return reported === 0;
    const digits = decimals.get(mint);
    if (!Number.isInteger(digits)) return false;
    const quantity = Number(raw) / 10 ** digits;
    return Math.abs(reported - quantity) <= Math.max(1e-12, Math.abs(quantity) * 1e-10);
  });
}

export async function provePosition(db, providers, row, wallet) {
  const { indexed, tokens } = row;
  if (!indexed || !tokens?.tokenX || !tokens.tokenY || !row.opened_at) throw new Error('Incomplete position metadata');
  const fields = { add: indexed.allTimeDeposits, remove: indexed.allTimeWithdrawals, claim_fee: indexed.allTimeFees };
  const fingerprint = JSON.stringify([wallet, row.pool, row.opened_at, row.closed_at, tokens, fields]);
  const saved = db.prepare('SELECT fees FROM public_position_proofs WHERE position=? AND fingerprint=?').pluck()
    .get(row.position_pubkey, fingerprint);
  if (saved) return new Map(JSON.parse(saved));
  const totals = new Map();
  const decimals = new Map();
  const fees = new Map();
  let opened = false;
  let closed = false;
  await addressHistory(providers, row.position_pubkey, row.opened_at, 5, async sig => {
    const at = sig.blockTime * 1000;
    if (at > row.closed_at) return;
    const tx = await transaction(providers, sig);
    const cashflows = positionCashflows(tx, row.position_pubkey, row.pool, wallet);
    if (!cashflows) throw new Error('Unsupported or unreconciled position instructions');
    if (!cashflows.opened && !cashflows.closed && !cashflows.amounts.size) return;
    if (cashflows.opened && at === row.opened_at) opened = true;
    if (cashflows.closed && at === row.closed_at) closed = true;
    for (const balance of [...tx.meta.preTokenBalances ?? [], ...tx.meta.postTokenBalances ?? []]) {
      if (Number.isInteger(balance.uiTokenAmount?.decimals)) decimals.set(balance.mint, balance.uiTokenAmount.decimals);
    }
    for (const [kind, amounts] of cashflows.amounts) {
      const target = totals.get(kind) ?? new Map();
      for (const [mint, value] of amounts) target.set(mint, (target.get(mint) ?? 0n) + value);
      totals.set(kind, target);
    }
    const payer = tx.transaction.message.accountKeys[0];
    if (!payer || !Number.isSafeInteger(tx.meta.fee) || tx.meta.fee < 0) throw new Error('Transaction fee unavailable');
    if ((typeof payer === 'string' ? payer : payer.pubkey) === wallet) fees.set(sig.signature, { sol: tx.meta.fee / 1e9, at });
  });
  const mints = [{ mint: tokens.tokenX, side: 'tokenX' }, { mint: tokens.tokenY, side: 'tokenY' }];
  if (!opened || !closed || !['add', 'remove'].every(kind => totals.has(kind)) ||
      !Object.entries(fields).every(([kind, field]) => matchesAmounts(totals.get(kind) ?? new Map(), field, decimals, mints))) {
    throw new Error('On-chain transfers differ from indexed cashflows');
  }
  db.prepare(`INSERT INTO public_position_proofs VALUES (?,?,?) ON CONFLICT(position)
    DO UPDATE SET fingerprint=excluded.fingerprint,fees=excluded.fees`).run(row.position_pubkey, fingerprint, JSON.stringify([...fees]));
  return fees;
}

export async function gasAdjustedPositions(db, providers, wallet, rows) {
  const audited = [];
  const use = new Map();
  for (const row of rows) {
    const fees = await provePosition(db, providers, row, wallet);
    audited.push({ row, fees });
    for (const [signature, fee] of fees) {
      const entry = use.get(signature) ?? { ...fee, count: 0 };
      entry.count++;
      use.set(signature, entry);
    }
  }
  const quotes = new Map();
  for (const entry of use.values()) {
    if (!entry.sol) continue;
    const bucket = Math.floor(entry.at / BUCKET) * BUCKET;
    if (!quotes.has(bucket)) quotes.set(bucket, await providers.solUsdAt(bucket));
    const price = quotes.get(bucket);
    if (!(price > 0)) throw new Error('Historical SOL/USDC fee quote unavailable');
    entry.usd = price * entry.sol;
  }
  const net = audited.map(({ row, fees }) => {
    let sol = 0;
    let usd = 0;
    for (const signature of fees.keys()) {
      const fee = use.get(signature);
      sol += fee.sol / fee.count;
      usd += (fee.usd ?? 0) / fee.count;
    }
    return { ...row, pnl_sol: row.pnl_sol - sol, pnl_usd: row.pnl_usd - usd };
  });
  return { net, gasSol: [...use.values()].reduce((sum, fee) => sum + fee.sol, 0) };
}

export function solUsdcPool(rows) {
  return rows.find(row => [row.token_x?.address, row.token_y?.address].includes(SOL) &&
    [row.token_x?.address, row.token_y?.address].includes(USDC));
}
