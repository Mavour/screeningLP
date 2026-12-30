import { getMeta, setMeta } from '../db.js';
import { enqueue } from './worker.js';

const pending = new Map();

export function catchUp(ctx, address, key, options) {
  if (pending.has(key)) return pending.get(key);
  const work = readHistory(ctx, address, key, options).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

async function readHistory(ctx, address, key, { pageSize = 100, startAt = Date.now(), attribute = false } = {}) {
  const previous = getMeta(ctx.db, key);
  let before;
  let newest;
  const visited = new Set();
  for (;;) {
    ctx.signal?.throwIfAborted();
    const rows = await ctx.providers.signatures(address, { limit: pageSize, before });
    if (!Array.isArray(rows) || rows.some(row => typeof row?.signature !== 'string')) {
      throw new Error('Invalid signature page');
    }
    newest ??= rows[0];
    const boundary = rows.findIndex(row => previous ? row.signature === previous :
      row.blockTime != null && row.blockTime * 1000 < startAt);
    const batch = boundary < 0 ? rows : rows.slice(0, boundary);
    ctx.db.transaction(() => {
      enqueue(ctx.db, batch.filter(row => !row.err).reverse().map(row => row.signature), Date.now(), attribute ? address : null);
      if ((boundary >= 0 || (!previous && !rows.length)) && newest) {
        if (getMeta(ctx.db, key) === previous) setMeta(ctx.db, key, newest.signature);
      }
    }).immediate();
    if (boundary >= 0 || (!previous && !rows.length)) return;
    if (!rows.length) throw new Error('RPC history did not reach the saved cursor');
    before = rows.at(-1).signature;
    if (visited.has(before)) throw new Error('RPC signature cursor did not advance');
    visited.add(before);
  }
}
