import { addressPattern, discovery, normalizePool, products, sourceStatus } from './providers.mjs';

export async function catalog(get, product, config, now, report) {
  const base = products[product];
  const pools = new Map();
  for (const [lane, pageCount, sort, filter] of [
    ['high-volume', config.discoveryPages, 'volume_24h:desc', config.minVolume ? `volume_24h>=${config.minVolume}` : ''],
    ['early', config.lanePages ?? 2, 'pool_created_at:desc', ''],
    ['low-cap', config.lanePages ?? 2, 'volume:desc', `pool_type=${product.replace('-', '_')} && base_token_market_cap<=${config.smallCap ?? 1000000}`],
  ]) {
    const found = new Map();
    let cursor;
    try {
      let more = false;
      for (let page = 1; page <= pageCount; page++) {
        const low = lane === 'low-cap';
        const response = await get(low ? discovery : base, '/pools', {
          ...(low ? { category: 'all', timeframe: '24h', ...(cursor ? { after_key: cursor } : {}) } : { page }),
          page_size: lane === 'high-volume' ? config.pageSize : config.segmentSize,
          sort_by: sort, ...(filter ? { filter_by: filter } : {}),
        });
        if (!Array.isArray(response.data)) throw new Error('invalid_pool_list');
        for (const row of response.data) {
          const pool = normalizePool(low ? {
            ...row, address: row.pool_address, created_at: row.pool_created_at, current_price: row.pool_price,
            pool_config: { ...row.dlmm_params, ...row.dlmm_pro_params, base_fee_pct: row.fee_pct },
            volume: { '24h': row.volume }, fees: { '24h': row.fee }, fee_tvl_ratio: { '24h': row.fee_tvl_ratio },
            lookup_only: true,
          } : row, product, now());
          if (pool) found.set(pool.address, pool);
        }
        if (low) {
          more = response.has_more === true;
          if (!response.has_more) break;
          if (!response.after_key || response.after_key === cursor) throw new Error('invalid_discovery_cursor');
          cursor = response.after_key;
        } else {
          more = response.data.length > 0 && (Number.isInteger(response.pages) ? page < response.pages :
            response.data.length === (lane === 'high-volume' ? config.pageSize : config.segmentSize));
          if (!more) break;
        }
      }
      report(lane, found.size ? 'ok' : 'empty', undefined, { count: found.size, capped: more });
      pools.set(lane, found);
    } catch (error) {
      report(lane, sourceStatus(error), error);
    }
  }
  return pools;
}

export async function walletPools(get, wallet, report) {
  const lanes = {};
  for (const [product, base] of Object.entries(products)) {
    for (const kind of ['positions', 'orders']) {
      const legacy = product === 'dlmm' && kind === 'positions';
      const path = kind === 'orders' ? `/wallets/${wallet}/limit_orders/open/pools`
        : legacy ? '/portfolio/open' : `/wallets/${wallet}/positions/pools`;
      const pools = [];
      const lane = product + ':' + kind;
      try {
        let more;
        for (let page = 1; page <= 3; page++) {
          const result = await get(base, path, { page, page_size: 20,
            ...(legacy ? { user: wallet } : kind === 'positions' ? { status: 'open' } : {}) });
          const rows = legacy ? result.pools : result.data;
          if (!Array.isArray(rows)) throw new Error('invalid_wallet_pools');
          for (const row of rows) {
            const address = legacy ? row.poolAddress : row.pool?.pool_address ?? row.pool_address;
            if (!addressPattern.test(address ?? '')) throw new Error('invalid_wallet_pool');
            pools.push({ address, product, kind });
          }
          more = legacy ? result.hasNext : page < result.pages;
          if (!more) break;
        }
        lanes[lane] = pools;
        report(lane, more ? 'truncated' : pools.length ? 'ok' : 'empty');
      } catch (error) {
        report(lane, sourceStatus(error));
      }
    }
  }
  return lanes;
}
