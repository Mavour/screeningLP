import { createRequire } from 'node:module';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import { mergeLabels } from './distribution.js';

const require = createRequire(import.meta.url);
// Anchor exposes BN through its CommonJS object, which Node may not detect as a named export.
const { BN, BorshAccountsCoder, BorshEventCoder, BorshInstructionCoder } = anchor;
// The SDK's CJS entry works under Node 20+ without its extensionless ESM imports.
export const DLMM = require('@meteora-ag/dlmm');
export const { IDL } = DLMM;
export const PROGRAM = IDL.address;
export const MAX_TRANSACTION_VERSION = 1;
const coder = new BorshInstructionCoder(IDL);
const accountsCoder = new BorshAccountsCoder(IDL);
const eventCoder = new BorshEventCoder(IDL);
const eventCpiTag = Buffer.from('e445a52e51cb9a1d', 'hex');
const specs = new Map(IDL.instructions.map(spec => [spec.name, spec]));
const tokenPrograms = new Set(['spl-token', 'spl-token-2022']);
const readKey = value => typeof value === 'string' ? value : value?.pubkey;

export function decodeInstruction(ix) {
  if (ix.programId !== PROGRAM || typeof ix.data !== 'string') return null;
  let decoded;
  try { decoded = coder.decode(ix.data, 'base58'); }
  catch { return null; }
  if (!decoded) return null;
  const spec = specs.get(decoded.name);
  const accounts = Object.fromEntries(spec.accounts.map((account, index) => [account.name, readKey(ix.accounts?.[index])]));
  const p = decoded.data.liquidity_parameter?.strategy_parameters;
  const variant = Object.keys(p?.strategy_type ?? {})[0]?.toLowerCase();
  const label = variant?.startsWith('bidask') ? 'BIDASK' : variant?.startsWith('spot') ? 'SPOT' : variant?.startsWith('curve') ? 'CURVE' : null;
  return { name: decoded.name, args: decoded.data, accounts, label,
    lower: p?.min_bin_id ?? decoded.data.lower_bin_id,
    upper: p?.max_bin_id ?? (decoded.data.width > 0 ? decoded.data.lower_bin_id + decoded.data.width - 1 : null) };
}

export function accountOwner(account) {
  if (account?.owner !== PROGRAM || account.data?.[1] !== 'base64') return null;
  const bytes = Buffer.from(account.data[0], 'base64');
  try {
    const name = IDL.accounts.find(entry => Buffer.from(entry.discriminator).equals(bytes.subarray(0, 8)))?.name;
    if (!['PositionV2', 'Position'].includes(name)) return null;
    return accountsCoder.decode(name, bytes).owner.toBase58();
  } catch { return null; }
}

export function isSignature(value) {
  if (typeof value !== 'string' || value.length < 64 || value.length > 88) return false;
  try { return bs58.decode(value).length === 64; }
  catch { return false; }
}

export function isAddress(value) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  try { return bs58.decode(value).length === 32; }
  catch { return false; }
}

export function scope(tx) {
  const inner = new Map((tx.meta.innerInstructions ?? []).map(group => [group.index, group.instructions]));
  return tx.transaction.message.instructions.flatMap((instruction, index) => {
    const children = inner.get(index) ?? [];
    return [{ instruction, children }, ...children.map((child, offset) => {
      const descendants = [];
      if (child.stackHeight != null) {
        for (let i = offset + 1; i < children.length && children[i].stackHeight > child.stackHeight; i++) {
          descendants.push(children[i]);
        }
      }
      return { instruction: child, children: descendants };
    })];
  });
}

function transfers(children, accounts, removing) {
  const pairs = [[accounts.user_token_x, accounts.reserve_x, accounts.token_x_mint],
    [accounts.user_token_y, accounts.reserve_y, accounts.token_y_mint],
    [accounts.user_token, accounts.reserve, accounts.token_mint]];
  const amounts = new Map();
  for (const ix of children) {
    if (!tokenPrograms.has(ix.program) || !['transfer', 'transferChecked', 'transferCheckedWithFee'].includes(ix.parsed?.type)) continue;
    const info = ix.parsed.info;
    const pair = pairs.find(([source, dest, mint]) => source && dest && mint && info.source === (removing ? dest : source) && info.destination === (removing ? source : dest));
    if (!pair) continue;
    const mint = pair[2];
    if (info.mint && info.mint !== mint) continue;
    const amount = info.tokenAmount?.amount ?? info.amount;
    if (typeof amount !== 'string' || !/^\d+$/.test(amount)) continue;
    amounts.set(mint, (amounts.get(mint) ?? 0n) + BigInt(amount));
  }
  return amounts;
}

function openingActiveBins(scoped) {
  const bins = new Map();
  for (const { instruction: ix } of scoped) {
    if (ix.programId !== PROGRAM || ix.accounts?.length !== 1 || typeof ix.data !== 'string') continue;
    try {
      const bytes = Buffer.from(bs58.decode(ix.data));
      if (!bytes.subarray(0, eventCpiTag.length).equals(eventCpiTag)) continue;
      const event = eventCoder.decode(bytes.subarray(eventCpiTag.length).toString('base64'));
      if (event?.name !== 'AddLiquidity') continue;
      const { lb_pair, position, active_bin_id } = event.data;
      const key = lb_pair.toBase58() + ':' + position.toBase58();
      if (!bins.has(key)) bins.set(key, active_bin_id);
    } catch { /* Ignore undecodable event data. */ }
  }
  return bins;
}

export function parsePositions(tx, includeRemovals = false) {
  if (!tx?.meta || tx.meta.err || !Array.isArray(tx.transaction?.message?.instructions)) return [];
  const scoped = scope(tx);
  const instructions = scoped.map(row => ({ ...row, decoded: decodeInstruction(row.instruction) })).filter(row => row.decoded);
  const initial = new Map(instructions.filter(row => row.decoded.name.startsWith('initialize_position'))
    .map(({ decoded }) => [decoded.accounts.position, decoded]));
  const activeBins = initial.size ? openingActiveBins(scoped) : new Map();
  const decimals = new Map([...tx.meta.preTokenBalances ?? [], ...tx.meta.postTokenBalances ?? []]
    .filter(row => Number.isInteger(row.uiTokenAmount?.decimals)).map(row => [row.mint, row.uiTokenAmount.decimals]));
  const groups = new Map();
  for (const { decoded, children } of instructions) {
    const a = decoded.accounts;
    const removing = /^remove_(?:all_)?liquidity/.test(decoded.name);
    if ((!decoded.name.startsWith('add_liquidity') && !(includeRemovals && removing)) || !a.position || !a.lb_pair) continue;
    const key = a.position + (removing ? ':remove' : ':add');
    const open = initial.get(a.position);
    const row = groups.get(key) ?? {
      position: a.position, pool: a.lb_pair, owner: open?.accounts.owner, sender: a.sender,
      mints: [a.token_x_mint, a.token_y_mint, a.token_mint].filter(Boolean),
      kind: removing ? 'removed' : open ? 'opened' : 'added', lower: open?.lower ?? decoded.lower, upper: open?.upper ?? decoded.upper,
      activeBin: activeBins.get(a.lb_pair + ':' + a.position) ?? null,
      label: null, amounts: new Map(), decimals,
    };
    row.label = mergeLabels(row.label, decoded.label);
    for (const [mint, amount] of transfers(children, a, removing)) {
      if (amount > 0n) row.amounts.set(mint, (row.amounts.get(mint) ?? 0n) + amount);
    }
    groups.set(key, row);
  }
  return [...groups.values()];
}

export function openingRebalance(tx, position, step) {
  if (!tx?.meta || tx.meta.err || !Array.isArray(tx.transaction?.message?.instructions)) return null;
  const matches = scope(tx).map(row => decodeInstruction(row.instruction)).filter(row =>
    row?.name === 'rebalance_liquidity' && row.accounts.position === position.position_pubkey &&
    row.accounts.lb_pair === position.pool && row.args.params.adds.length);
  if (!matches.length) return null;
  const history = { strategy_label: 'Custom rebalance', strategy_source: 'instruction', confidence: 1 };
  const params = matches[0].args.params;
  if (matches.length !== 1 || !Number.isInteger(step) || step <= 0) return history;
  if (params.adds.reduce((width, add) => width + add.max_delta_id - add.min_delta_id + 1, 0) > DLMM.MAX_BINS_PER_POSITION.toNumber() ||
    params.adds.some(add => add.min_delta_id > add.max_delta_id)) return history;

  const bins = params.adds.flatMap(add => {
    const signed = (value, flag) => (add.bit_flag & flag) ? value.neg() : value;
    return DLMM.toAmountIntoBins(new BN(params.active_id), new BN(add.min_delta_id), new BN(add.max_delta_id),
      signed(add.delta_x, 4), signed(add.delta_y, 8), signed(add.x0, 1), signed(add.y0, 2),
      new BN(step), add.favor_x_in_active_id);
  });
  const hasX = bins.some(bin => bin.amountX.gtn(0));
  const hasY = bins.some(bin => bin.amountY.gtn(0));
  if (hasX === hasY || bins.some(bin => bin.amountX.isNeg() || bin.amountY.isNeg())) return history;
  return { ...history, one_sided: 1, openingAllocation: {
    at: tx.blockTime ? tx.blockTime * 1000 : null,
    bins: bins.map(bin => ({ id: bin.binId.toNumber(), liquidity: (hasX ? bin.amountX : bin.amountY).toString() })),
  } };
}

export function closurePositions(tx) {
  if (!tx?.meta || tx.meta.err || !Array.isArray(tx.transaction?.message?.instructions)) return [];
  return [...new Set(scope(tx).map(row => decodeInstruction(row.instruction))
    .filter(row => row?.name.startsWith('close_position') && row.accounts.position)
    .map(row => row.accounts.position))];
}

export function closureEvents(tx) {
  if (!tx?.meta || tx.meta.err || !Array.isArray(tx.transaction?.message?.instructions)) return [];
  const scoped = scope(tx);
  const closures = new Map(scoped.map(row => decodeInstruction(row.instruction))
    .filter(row => row?.name.startsWith('close_position') && row.accounts.position)
    .map(row => [row.accounts.position, { position: row.accounts.position, pool: row.accounts.lb_pair }]));
  for (const { instruction } of scoped) {
    if (instruction.programId !== PROGRAM || instruction.accounts?.length !== 1 || typeof instruction.data !== 'string') continue;
    try {
      const bytes = Buffer.from(bs58.decode(instruction.data));
      if (!bytes.subarray(0, eventCpiTag.length).equals(eventCpiTag)) continue;
      const event = eventCoder.decode(bytes.subarray(eventCpiTag.length).toString('base64'));
      if (event?.name !== 'PositionClose') continue;
      const position = event.data.position.toBase58();
      if (closures.has(position)) closures.get(position).owner = event.data.owner.toBase58();
    } catch { /* Ignore undecodable event data. */ }
  }
  return [...closures.values()];
}

export function positionCashflows(tx, position, pool, wallet) {
  const amounts = new Map();
  let closed = false;
  let opened = false;
  for (const { instruction, children } of scope(tx)) {
    const decoded = decodeInstruction(instruction);
    if (!decoded || decoded.accounts.position !== position) continue;
    const { name, accounts } = decoded;
    if (accounts.lb_pair && accounts.lb_pair !== pool) return null;
    if (name.startsWith('close_position')) {
      if (!closureEvents(tx).some(row => row.position === position && row.owner === wallet)) return null;
      closed = true;
      continue;
    }
    if (name.startsWith('initialize_position')) {
      if (accounts.owner !== wallet) return null;
      opened = true;
      continue;
    }
    const kind = name.startsWith('add_liquidity') ? 'add' : /^remove_(?:all_)?liquidity/.test(name) ? 'remove' :
      name.startsWith('claim_fee') ? 'claim_fee' : null;
    if (!kind || accounts.sender !== wallet) return null;
    // Fee-on-transfer tokens and missing inner instructions require separate net transfer evidence.
    if (children.some(ix => ix.program === 'spl-token-2022') || !children.length) return null;
    const forKind = amounts.get(kind) ?? new Map();
    for (const [mint, amount] of transfers(children, accounts, kind !== 'add')) {
      forKind.set(mint, (forKind.get(mint) ?? 0n) + amount);
    }
    amounts.set(kind, forKind);
  }
  return { amounts, closed, opened };
}
