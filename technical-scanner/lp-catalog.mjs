import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { trendingWindows } from './lp-center.mjs';
import { catalog } from './universe.mjs';
import { addressPattern, dexPaprika, discovery, jupiter, normalizePool, products, quoteSymbols, sourceStatus } from './providers.mjs';
import { encode, parse, seconds } from './store.mjs';

const legacyProgram = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
const proProgram = JSON.parse(readFileSync(new URL('../whale-radar/src/strategy/dlmm-pro.idl.json', import.meta.url))).address;
const pairDiscriminator = createHash('sha256').update('account:LbPair').digest().subarray(0, 8);
const laneNames = ['dexpaprika', 'low-cap', 'early', 'high-volume'];
const chunk = (rows, size) => Array.from({ length: Math.ceil(rows.length / size) },
  (_, i) => rows.slice(i * size, (i + 1) * size));
const numeric = value => Number.isFinite(value) && value >= 0 ? value : null;

export function poolProgram(account) {
  if (account?.owner === proProgram) return { product: 'dlmm-pro', supportsLimitOrders: true };
  if (account?.owner !== legacyProgram || account.data?.[1] !== 'base64') return null;
  const bytes = Buffer.from(account.data[0], 'base64');
  if (bytes.length < 440 || !bytes.subarray(0, 8).equals(pairDiscriminator)) return null;
  // Anchor LbPair layout: static function_type and first pubkey of each 144-byte RewardInfo.
  const type = bytes[35];
  const hasRewards = [264, 408].some(offset => bytes.subarray(offset, offset + 32).some(byte => byte !== 0));
  return { product: 'dlmm', swapsEnabled: bytes[82] === 0,
    supportsLimitOrders: type === 2 ? true : type === 1 ? false : type === 0 ? !hasRewards : null };
}

export function dexMetrics(payload, pool, program, now) {
  const tokens = payload?.tokens;
  const updatedAt = Date.parse(payload?.last_updated) / 1000;
  if (payload?.id !== pool.address || payload.chain !== 'solana' || program?.product !== pool.product ||
      payload.factory_id !== (pool.product === 'dlmm' ? legacyProgram : proProgram) || tokens?.length !== 2 ||
      !tokens.some(token => token.id === pool.baseMint) || !tokens.some(token => token.id === pool.quoteMint)) return null;
  const sameSide = tokens[0].id === pool.baseMint;
  const activity = Object.fromEntries(['5m', '1h', '6h', '24h'].map(window => {
    const row = payload[window] ?? payload.summary?.[window];
    const buy = numeric(row?.buys), sell = numeric(row?.sells);
    return [window, { volumeUsd: numeric(row?.volume_usd), buyCount: sameSide ? buy : sell,
      sellCount: sameSide ? sell : buy, swapCount: buy !== null && sell !== null ? buy + sell : null }];
  }));
  return { source: 'dexpaprika_pool', checkedAt: now, observedAt: Number.isFinite(updatedAt) ? updatedAt : null, product: pool.product,
    liquidityUsd: numeric(payload.liquidity_usd),
    fdvUsd: numeric(tokens.find(token => token.id === pool.baseMint)?.fdv), activity,
    candles: { status: 'incompatible_quote', unit: 'USD', requiredUnit: 'quote_per_base' } };
}

export function catalogPools(getLane, lanes = laneNames) {
  const rows = new Map();
  for (const product of Object.keys(products)) for (const lane of lanes) {
    for (const pool of getLane(product + ':' + lane)?.pools ?? []) {
      const old = rows.get(pool.address);
      if (old && old.product !== pool.product) continue;
      const primary = !old || (pool.productMetrics && (!old.productMetrics || pool.observedAt >= old.observedAt))
        ? pool : old;
      rows.set(pool.address, { ...primary,
        fdvUsd: primary.fdvUsd ?? pool.fdvUsd ?? old?.fdvUsd ?? null,
        tokenCreatedAt: primary.tokenCreatedAt ?? pool.tokenCreatedAt ?? old?.tokenCreatedAt ?? null,
        categories: [...new Set([...(old?.categories ?? []), lane.startsWith('trending:') ? 'trending' : lane])],
      });
    }
  }
  return rows;
}

export function centerRefresh(db, get, config) {
  const read = db.prepare('SELECT payload, updated_at FROM cache WHERE kind=? AND id=?');
  const save = db.prepare(`INSERT INTO cache VALUES (?,?,?,?)
    ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`);
  const stamp = (kind, id, payload) => save.run(kind, id, encode(payload), seconds());
  const cached = (kind, id) => parse(read.get(kind, id)?.payload);
  const due = (ids, kind, ttl, limit) => ids.map(id => [id, read.get(kind, id)?.updated_at ?? 0])
    .filter(([, at]) => seconds() - at >= ttl).sort((a, b) => a[1] - b[1]).slice(0, limit).map(([id]) => id);
  const report = (key, status, extra) => stamp('center_health', key, { status, checkedAt: seconds(), ...extra });
  const rpcUrl = config.rpcHttp ?? 'https://api.mainnet-beta.solana.com';
  let rpcBlockedUntil = 0;

  async function refreshCatalog() {
    await Promise.all(Object.keys(products).map(async product => {
      const result = await catalog(get, product, {
        discoveryPages: 4, pageSize: 100, lanePages: 3, segmentSize: 100, minVolume: 0, smallCap: 3000000,
      }, seconds, (lane, status, _error, extra) => report(product + ':' + lane, status, extra));
      for (const [lane, pools] of result) stamp('center_catalog', product + ':' + lane,
        { observedAt: seconds(), pools: [...pools.values()] });
    }));
  }

  async function refreshTrending() {
    for (const window of trendingWindows) for (const product of Object.keys(products)) {
      const type = product.replace('-', '_');
      const key = product + ':trending:' + window;
      const rows = new Map();
      let cursor;
      let capped = false;
      try {
        for (let page = 0; page < 2; page++) {
          const result = await get(discovery, '/pools', { category: 'all', timeframe: window, sort_by: 'volume:desc',
            page_size: 60, filter_by: 'pool_type=' + type, ...(cursor ? { after_key: cursor } : {}) });
          if (!Array.isArray(result.data)) throw new Error('invalid_pool_list');
          const observedAt = seconds();
          for (const raw of result.data) {
            if (raw.pool_type !== type) continue;
            const pool = normalizePool({ ...raw, address: raw.pool_address, created_at: raw.pool_created_at,
              current_price: raw.pool_price, pool_config: { ...raw.dlmm_params, ...raw.dlmm_pro_params, base_fee_pct: raw.fee_pct },
              volume: { [window]: raw.volume }, lookup_only: true,
            }, product, observedAt);
            if (pool && !rows.has(pool.address)) rows.set(pool.address, { ...pool, rankingActivity: {
              window, observedAt, volumeUsd: numeric(raw.volume), swapCount: numeric(raw.swap_count),
              uniqueTraders: numeric(raw.unique_traders),
            } });
          }
          capped = result.has_more === true;
          if (!capped) break;
          if (typeof result.after_key !== 'string' || !result.after_key || result.after_key === cursor) {
            throw new Error('invalid_discovery_cursor');
          }
          cursor = result.after_key;
        }
        stamp('center_catalog', key, { observedAt: seconds(), capped, pools: [...rows.values()] });
        report(key, rows.size ? 'ok' : 'empty', { count: rows.size, capped });
      } catch (error) {
        report(key, sourceStatus(error));
      }
    }
  }

  function lookupPools() {
    const rows = new Map();
    for (const { metadata } of db.prepare('SELECT metadata FROM pools WHERE active=1').all()) {
      const pool = parse(metadata);
      rows.set(pool.address, pool);
    }
    for (const [address, pool] of catalogPools(lane => cached('center_catalog', lane),
      trendingWindows.map(window => 'trending:' + window))) {
      if (!rows.has(address)) rows.set(address, pool);
    }
    for (const [address, pool] of catalogPools(lane => cached('center_catalog', lane))) {
      if (!rows.has(address)) rows.set(address, pool);
    }
    return rows;
  }

  async function refreshPrograms(rows, requested) {
    if (seconds() < rpcBlockedUntil) return;
    for (const batch of chunk(requested ?? due([...rows.keys()], 'center_program', 1800, 100), 50)) {
      try {
        const response = await fetch(rpcUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts',
            params: [batch, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 440 } }] }) });
        if (!response.ok) {
          const retry = response.headers.get('retry-after');
          const wait = /^\d+$/.test(retry ?? '') ? Number(retry) : Date.parse(retry) / 1000 - seconds();
          if (Number.isFinite(wait)) rpcBlockedUntil = seconds() + Math.max(60, wait);
          throw Object.assign(new Error('rpc_response'), { status: response.status });
        }
        const data = (await response.json()).result?.value;
        if (!Array.isArray(data) || data.length !== batch.length) throw new Error('invalid_accounts');
        batch.forEach((address, i) => stamp('center_program', address, poolProgram(data[i])));
        report('solana_programs', 'ok');
      } catch (error) {
        rpcBlockedUntil = Math.max(rpcBlockedUntil, seconds() + 60);
        report('solana_programs', sourceStatus(error));
        break;
      }
    }
  }

  async function refreshTokens(rows) {
    const mints = [...new Set([...rows.values()].map(pool => pool.baseMint))];
    const solDue = due([quoteSymbols.SOL], 'center_sol', 180, 1);
    const catalogDue = due(mints, 'token', 240, 200);
    for (const batch of chunk([...new Set([...solDue, ...catalogDue])], 100)) {
      try {
        const tokens = await get(jupiter, '/search', { query: batch.join(',') });
        if (!Array.isArray(tokens)) throw new Error('invalid_tokens');
        const byMint = new Map(tokens.map(token => [token.id, token]));
        for (const mint of batch) {
          const token = byMint.get(mint) ?? { status: 'empty' };
          stamp('token', mint, token);
          if (mint === quoteSymbols.SOL) stamp('center_sol', mint, token);
        }
        report('jupiter', tokens.length ? 'ok' : 'empty');
      } catch (error) {
        report('jupiter', sourceStatus(error));
        break;
      }
    }
  }

  async function refreshActivity(rows) {
    for (const w of ['5m', '1h', '24h']) {
      // Discovery limits filter_by to 2048 characters, including the exact addresses.
      for (const batch of chunk(due([...rows.keys()], 'activity_' + w, 120, 300), 30)) {
        try {
          const result = await get(discovery, '/pools', { category: 'all', timeframe: w, page_size: batch.length,
            filter_by: `pool_address=[${batch.join(',')}]` });
          if (!Array.isArray(result.data)) throw new Error('invalid_pool_list');
          const byAddress = new Map(result.data.map(row => [row.pool_address, row]));
          for (const address of batch) {
            const row = byAddress.get(address);
            const observedAt = seconds();
            stamp('activity_' + w, address, row ? { volume: row.volume, swap_count: row.swap_count,
              unique_traders: row.unique_traders, observedAt } : { status: 'empty' });
            if (row && w === '24h') stamp('discovery', address, {
              base: [row.token_x, row.token_y].find(token => token?.address === rows.get(address).baseMint),
              activeTvl: row.active_tvl, lockedPct: row.permanent_lock_liquidity_pct,
              vestingPct: row.vesting_lock_liquidity_pct, observedAt,
            });
          }
          report('activity_' + w, result.data.length ? 'ok' : 'empty');
        } catch (error) {
          report('activity_' + w, sourceStatus(error));
          break;
        }
      }
    }
  }

  async function refreshDex(rows) {
    if (!config.dexEnabled) return;
    const verified = [...rows.values()].filter(pool => cached('center_program', pool.address)?.product === pool.product);
    const limit = config.dexKey ? 6 : 1;
    // The persisted rolling window covers restarts and all requests in this worker.
    const now = seconds();
    const calls = (cached('center_quota', 'dexpaprika') ?? []).filter(at => now - at < 30 * 86400);
    const budget = config.dexKey ? 100000 : 10000;
    const recent = calls.filter(at => now - at < 300).length;
    const available = Math.max(0, Math.min(limit - recent, budget - calls.length));
    const ledger = () => {
      calls.push(seconds());
      stamp('center_quota', 'dexpaprika', calls);
    };
    const cursor = cached('center_dex_cursor', 'search');
    const search = available > 0 && due(['dex_search'], 'center_health', cursor?.cursor ? 60 : 900, 1).length > 0;
    if (search) {
      ledger();
      await discoverDex(rows);
    }
    const byAddress = new Map(verified.map(pool => [pool.address, pool]));
    for (const address of due([...byAddress.keys()], 'center_dex', 900, available - Number(search))) {
      ledger();
      try {
        const payload = await get(dexPaprika, '/networks/solana/pools/' + address);
        const metrics = dexMetrics(payload, byAddress.get(address), cached('center_program', address), seconds());
        stamp('center_dex', address, metrics);
        report('dexpaprika', metrics ? 'ok' : 'unverified_identity');
      } catch (error) {
        if (error.status === 404) stamp('center_dex', address, null);
        report('dexpaprika', sourceStatus(error));
        if (error.status !== 404) break;
      }
    }
  }

  async function discoverDex(rows) {
    const status = cached('center_dex_cursor', 'search');
    const cursor = config.dexKey ? status?.cursor : null;
    const page = (status?.page ?? 0) + 1;
    try {
      const result = await get(dexPaprika, '/networks/solana/pools/search', {
        dex_name: 'Meteora', limit: 50, order_by: 'volume_usd_24h', sort: 'desc', ...(cursor ? { cursor } : {}),
      });
      if (!Array.isArray(result.results)) throw new Error('invalid_dex_page');
      const candidates = [...new Set(result.results.filter(pool => pool.chain === 'solana' && pool.dex_id === 'meteora' &&
        addressPattern.test(pool.id ?? '') && !rows.has(pool.id)).map(pool => pool.id))];
      await refreshPrograms(rows, due(candidates, 'center_program', 1800, 50));
      const addresses = candidates.filter(address => cached('center_program', address)?.product === 'dlmm');
      const known = new Map((cached('center_catalog', 'dlmm:dexpaprika')?.pools ?? [])
        .filter(pool => seconds() - pool.observedAt <= 4500).map(pool => [pool.address, pool]));
      for (const batch of chunk(addresses, 25)) {
        const met = await get(products.dlmm, '/pools', { page_size: batch.length, filter_by: `pool_address=[${batch.join(',')}]` });
        if (!Array.isArray(met.data)) throw new Error('invalid_pool_list');
        for (const row of met.data) {
          const pool = normalizePool(row, 'dlmm', seconds());
          if (pool && batch.includes(pool.address)) known.set(pool.address, pool);
        }
      }
      stamp('center_catalog', 'dlmm:dexpaprika', { observedAt: seconds(), pools: [...known.values()].slice(-250) });
      const next = config.dexKey && page < 5 && result.has_next_page && result.next_cursor &&
        result.next_cursor !== cursor ? result.next_cursor : null;
      // Keep opaque provider cursors outside API health payloads.
      stamp('center_health', 'dex_search', { status: 'ok', checkedAt: seconds(), count: known.size, capped: Boolean(result.has_next_page) });
      stamp('center_dex_cursor', 'search', { cursor: next, page: next ? page : 0 });
    } catch (error) {
      report('dex_search', sourceStatus(error));
      if (error.status === 400) stamp('center_dex_cursor', 'search', null);
    }
  }

  return { refreshCatalog, refreshTrending, async enrich() {
    const rows = lookupPools();
    await Promise.all([refreshPrograms(rows).then(() => refreshDex(rows)), refreshTokens(rows), refreshActivity(rows)]);
  } };
}
