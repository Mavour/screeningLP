// Instruction discriminators and event schemas from Meteora's MIT-licensed DLMM Pro SDK.
// https://github.com/MeteoraAg/dlmm-pro-sdk/blob/ce0caf1402b38c68abf6821cf50d4b1960e35d7a/src/idl/dlmm-pro/dlmm_pro.json
import { readFileSync } from 'node:fs';
import anchor from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { isAddress, scope } from './instructions.js';

export const PRO_IDL = JSON.parse(readFileSync(new URL('./dlmm-pro.idl.json', import.meta.url)));
export const PRO_PROGRAM = PRO_IDL.address;
const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], new PublicKey(PRO_PROGRAM));
const eventSigner = eventAuthority.toBase58();
const coder = new anchor.BorshEventCoder(PRO_IDL);
const cpiTag = Buffer.from('e445a52e51cb9a1d', 'hex');
const specs = new Map(PRO_IDL.instructions.map(spec => [Buffer.from(spec.discriminator).toString('hex'), spec]));
const lifecycle = {
  EvtOpenPosition: 'opened', EvtAddLiquidity: 'added', EvtRemoveLiquidity: 'removed', EvtClosePosition: 'closed',
};
const expectedEvent = name => name === 'open_position' ? 'EvtOpenPosition' : name === 'close_position' ? 'EvtClosePosition' :
  name.startsWith('add_liquidity') ? 'EvtAddLiquidity' : 'EvtRemoveLiquidity';
const getKey = value => typeof value === 'string' ? value : value?.pubkey;

function data(ix) {
  if (ix.programId !== PRO_PROGRAM || typeof ix.data !== 'string') return null;
  try { return Buffer.from(bs58.decode(ix.data)); } catch { return null; }
}

export function parseProPositions(tx) {
  if (!tx?.meta || tx.meta.err || !Array.isArray(tx.transaction?.message?.instructions)) return [];
  const decimals = new Map([...tx.meta.preTokenBalances ?? [], ...tx.meta.postTokenBalances ?? []]
    .filter(row => Number.isInteger(row.uiTokenAmount?.decimals)).map(row => [row.mint, row.uiTokenAmount.decimals]));
  const seen = new Set();
  const events = new Map();
  for (const { instruction, children } of scope(tx)) {
    const spec = specs.get(data(instruction)?.subarray(0, 8).toString('hex'));
    if (!spec) continue;
    const accounts = Object.fromEntries(spec.accounts.map((key, i) => [key, getKey(instruction.accounts?.[i])]));
    if (accounts.event_authority !== eventSigner) continue;
    for (const ix of children) {
      if (seen.has(ix) || ix.accounts?.length !== 1 || getKey(ix.accounts[0]) !== eventSigner) continue;
      const bytes = data(ix);
      if (!bytes?.subarray(0, cpiTag.length).equals(cpiTag)) continue;
      let event;
      try { event = coder.decode(bytes.subarray(cpiTag.length).toString('base64')); } catch { continue; }
      if (event?.name !== expectedEvent(spec.name)) continue;
      const { pool, position, owner, nft_mint, nft_account } = event.data;
      const key = position.toBase58();
      if (key !== accounts.position || pool.toBase58() !== accounts.pool || nft_account.toBase58() !== accounts.nft_account ||
          (accounts.nft_mint && nft_mint.toBase58() !== accounts.nft_mint) || (accounts.owner && owner.toBase58() !== accounts.owner)) continue;
      seen.add(ix);
      const row = events.get(key) ?? { protocol: 'dlmm_pro', pool: accounts.pool, position: key, wallet: owner.toBase58(),
        nftMint: nft_mint.toBase58(), actions: new Set(), mints: new Set(), added: new Map(), removed: new Map(),
        proRanges: null, proLiquidity: [] };
      if (row.wallet !== owner.toBase58() || row.pool !== accounts.pool) continue;
      const action = lifecycle[event.name];
      row.actions.add(action);
      if (action === 'opened') {
        row.proRanges = event.data.tick_ranges.map(range => ({ lower: range.tick_lower_id, upper: range.tick_upper_id }));
      }
      if (action === 'added' || action === 'removed') {
        const bitmap = BigInt(event.data.bitmap.toString());
        const slots = Array.from({ length: 64 }, (_, slot) => slot).filter(slot => (bitmap & (1n << BigInt(slot))) !== 0n);
        if (slots.length === event.data.liquidities.length) {
          row.proLiquidity.push({ action, sqrtPrice: event.data.current_sqrt_price.toString(),
            slots: slots.map((slot, i) => ({ slot, liquidity: event.data.liquidities[i].toString() })) });
        }
        for (const [side, amount] of [['x', event.data.amount_x], ['y', event.data.amount_y]]) {
          const mint = accounts['token_' + side + '_mint'];
          if (!isAddress(mint)) continue;
          row.mints.add(mint);
          if (!amount.isZero()) row[action].set(mint, (row[action].get(mint) ?? 0n) + BigInt(amount.toString()));
        }
      }
      events.set(key, row);
    }
  }
  const serialize = amounts => [...amounts].map(([mint, amount]) => ({
    mint, amount: amount.toString(), decimals: decimals.get(mint) ?? null,
  }));
  return [...events.values()].map(({ actions, mints, added, removed, ...row }) => ({
    ...row, kind: ['opened', 'added', 'removed', 'closed'].find(action => actions.has(action)),
    actions: [...actions], mints: [...mints], transfers: serialize(added),
    withdrawalTransfers: serialize(removed), closed: actions.has('closed'), valuation: 'unavailable',
  }));
}
