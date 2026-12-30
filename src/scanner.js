const logger = require("./lib/logger");
const { mapLimit } = require("./lib/http");
const { pickBaseToken, pickQuoteToken, ageMinutes, parseIsoAgeMinutes } = require("./lib/format");
const meteora = require("./services/meteora.service");
const dexpaprika = require("./services/dexpaprika.service");
const rugcheck = require("./services/rugcheck.service");
const dexscreener = require("./services/dexscreener.service");
const solanaWallet = require("./services/solanaWallet.service");
const gmgn = require("./services/gmgn.service");
const { evaluate } = require("./engine/ruleEngine");
const userConfig = require("./state/userConfig.store");
const seenPools = require("./state/seenPools.store");
const lastScan = require("./state/lastScan.store");
const kolWallets = require("./state/kolWallets.store");
const runtime = require("./status-runtime");

function buildToken(rawPool, paprika, rug, dex, gmgnInfo, kol) {
  const pool = meteora.normalizePool(rawPool);
  const base = pickBaseToken(pool.tokenX, pool.tokenY);
  const quote = pickQuoteToken(pool.tokenX, pool.tokenY);
  const mint = base?.address;

  const tokenAgeMeteora = ageMinutes(base?.created_at);
  const tokenAgePaprika = parseIsoAgeMinutes(paprika?.tokenCreatedAt);
  const tokenAgeMinutes = tokenAgeMeteora ?? tokenAgePaprika;
  const poolAgeMinutes = ageMinutes(pool.poolCreatedAt) ?? (paprika?.source === "pool" ? parseIsoAgeMinutes(paprika.createdAt) : null);

  const volumes = Object.fromEntries(["5m", "1h", "6h", "24h"].map(window => [
    window, (rawPool.discoveryTimeframe ?? "24h") === window && rawPool.volume != null
      ? Number(rawPool.volume) : paprika?.source === "pool" ? paprika.volumes?.[window] ?? null : null,
  ]));
  const authority = (flag, indexed) => flag === true || Boolean(indexed) ? true :
    flag === false || indexed === null ? false : null;

  const tvlLiqRatio =
    paprika?.liquidityUsd > 0 && pool.tvl != null ? pool.tvl / paprika.liquidityUsd : null;

  return {
    ...pool,
    volume24h: volumes["24h"],
    mint,
    symbol: base?.symbol || pool.name,
    tokenName: base?.name || pool.name,
    quoteSymbol: quote?.symbol || "",
    priceUsd: dex?.priceUsd > 0 ? dex.priceUsd : paprika?.source === "token" && paprika.lastPriceUsd > 0 ? paprika.lastPriceUsd : null,
    fdvUsd: dex?.fdvUsd > 0 ? dex.fdvUsd : null,
    hasMintAuthority: authority(base?.has_mint_authority, rug?.mintAuthority),
    hasFreezeAuthority: authority(base?.has_freeze_authority, rug?.freezeAuthority),
    tokenAgeMinutes,
    poolAgeMinutes,
    volumes,
    paprikaLiquidityUsd: paprika?.liquidityUsd ?? null,
    tvlLiqRatio,
    dexUrl: dex?.url || `https://dexscreener.com/solana/${mint}`,
    rugcheckUrl: `https://rugcheck.xyz/tokens/${mint}`,
    meteoraUrl: `https://app.meteora.ag/dlmm/${pool.poolAddress}`,
    paprikaUrl: `https://dexpaprika.com/solana/pool/${pool.poolAddress}`,
    gmgnUrl: `https://gmgn.ai/sol/token/${mint}`,
    rugcheck: rug,
    gmgn: gmgnInfo,
    kolAvoid: kol.avoid,
    kolGreen: kol.greenFlag,
    marketCap: base?.market_cap ?? null,
  };
}

async function enrichOne(raw, kolHoldings) {
  const pool = meteora.normalizePool(raw);
  const base = pickBaseToken(pool.tokenX, pool.tokenY);
  const mint = base?.address;
  const [paprikaRes, rugRes, dexRes, gmgnRes] = await Promise.allSettled([
    dexpaprika.enrichPool(pool.poolAddress, mint),
    rugcheck.safeReport(mint),
    dexscreener.bestPairLiquidity(mint, pool.poolAddress),
    gmgn.getTokenInfo(mint),
  ]);

  const paprika = paprikaRes.status === "fulfilled" ? paprikaRes.value : null;
  const rug = rugRes.status === "fulfilled" ? rugRes.value : null;
  const dex = dexRes.status === "fulfilled" ? dexRes.value : null;
  const gmgnInfo = gmgnRes.status === "fulfilled" ? gmgnRes.value : null;
  const kol = solanaWallet.matchKol(kolHoldings, mint);

  return buildToken(raw, paprika, rug, dex, gmgnInfo, kol);
}

async function scanCycle({ alert = true, force = false } = {}) {
  const started = Date.now();
  const config = userConfig.load();
  const status = lastScan.load();
  lastScan.heartbeat();

  if (status.paused && !force) {
    logger.info("scan skipped — paused");
    return { paused: true, recommended: status.recommended || [] };
  }

  let scanned = 0;
  let rejected = 0;
  let errors = 0;
  const rejectReasons = {};
  const recommended = [];
  const freshAlerts = [];

  let pools = [];
  try {
    pools = await meteora.fetchDiscoveryPools(config);
  } catch (err) {
    logger.error("discovery failed", { err: err.message });
    throw err;
  }

  let kolHoldings = [];
  try {
    kolHoldings = await solanaWallet.scanKolHoldings(kolWallets.allTagged());
  } catch (err) {
    logger.warn("KOL snapshot failed, continuing without it", { err: err.message });
  }

  const concurrency = Number(process.env.ENRICH_CONCURRENCY || 3);
  const results = await mapLimit(pools, concurrency, async (raw) => {
    scanned += 1;
    const token = await enrichOne(raw, kolHoldings);
    const verdict = evaluate(token, config);
    return { token, verdict };
  });

  for (const r of results) {
    if (!r.ok) {
      errors += 1;
      logger.warn("token cycle error", { err: r.error.message });
      continue;
    }
    const { token, verdict } = r.value;
    if (!verdict.pass) {
      rejected += 1;
      rejectReasons[verdict.reason] = (rejectReasons[verdict.reason] || 0) + 1;
      logger.debug("reject", { pool: token.poolAddress, reason: verdict.reason });
      continue;
    }
    const item = { token, verdict };
    recommended.push(item);
    if (alert && !seenPools.has(token.poolAddress)) {
      freshAlerts.push(item);
    }
  }

  const summary = {
    at: new Date().toISOString(),
    paused: false,
    heartbeat: new Date().toISOString(),
    scanned,
    rejected,
    rejectReasons,
    errors,
    discoveryTimeframe: config.discoveryTimeframe || "24h",
    ms: Date.now() - started,
    recommended: recommended.map(compactResult),
  };
  lastScan.completeScan(summary, process.env.STATUS_API_DAY_TIMEZONE || "UTC");
  logger.info("scan done", {
    scanned,
    recommended: recommended.length,
    fresh: freshAlerts.length,
    rejected,
    errors,
    ms: summary.ms,
  });

  return { ...summary, recommended, freshAlerts };
}

function compactResult({ token, verdict }) {
  return {
    poolAddress: token.poolAddress,
    mint: token.mint,
    name: token.name,
    symbol: token.symbol,
    quoteSymbol: token.quoteSymbol,
    priceUsd: token.priceUsd,
    fdvUsd: token.fdvUsd,
    poolType: token.poolType,
    marketCap: token.marketCap,
    tvl: token.tvl,
    activeTvl: token.activeTvl,
    volumes: token.volumes,
    volume24h: token.volume24h,
    volume24hKnown: token.volume24h != null,
    fees24h: token.fees24h,
    fees24hKnown: token.fees24h != null,
    feeTvlRatio: token.feeTvlRatio,
    totalLps: token.totalLps,
    uniqueLps: token.uniqueLps,
    holders: token.holders,
    top10HolderPct: token.top10HolderPct,
    devBalancePct: token.devBalancePct,
    volatility: token.volatility,
    tokenAgeMinutes: token.tokenAgeMinutes,
    poolAgeMinutes: token.poolAgeMinutes,
    score: verdict.score,
    category: verdict.category,
    warnings: verdict.warnings,
    kolAvoid: token.kolAvoid,
    kolGreen: token.kolGreen,
    dexUrl: token.dexUrl,
    rugcheckUrl: token.rugcheckUrl,
    meteoraUrl: token.meteoraUrl,
    paprikaUrl: token.paprikaUrl,
    gmgnUrl: token.gmgnUrl,
  };
}

let activeScan;

function runScan(options = {}) {
  if (activeScan) return activeScan.then(result => ({ ...result, freshAlerts: [] }));
  activeScan = executeScan(options).finally(() => { activeScan = null; });
  return activeScan;
}

async function executeScan(options) {
  runtime.scanStarted();
  try {
    return await scanCycle(options);
  } catch (err) {
    try { lastScan.failScan(); } catch { /* keep the original scan failure */ }
    throw err;
  } finally {
    runtime.scanFinished();
  }
}

module.exports = { runScan, enrichOne, compactResult };
