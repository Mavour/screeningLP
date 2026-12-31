import { DAY } from '../config.js';

const WITA = 8 * 3600000;

export function performancePeriods(now) {
  const local = new Date(now + WITA);
  const month = offset => Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + offset, 1) - WITA;
  return {
    month: [month(0), now + 1], previous: [month(-1), month(0)],
    '7d': [now - 7 * DAY, now + 1], '30d': [now - 30 * DAY, now + 1], '90d': [now - 90 * DAY, now + 1],
  };
}

export function closedPerformance(positions, start, end) {
  const closed = [...new Map(positions.filter(row => row.status === 'closed' &&
    row.closed_at >= start && row.closed_at < end).map(row => [row.position_pubkey, row])).values()]
    .sort((a, b) => a.closed_at - b.closed_at);
  const priced = closed.filter(row => Number.isFinite(row.pnl_sol) && row.deposit_sol > 0);
  const usdPriced = priced.filter(row => Number.isFinite(row.pnl_usd)).length;
  const weeks = new Map();
  let netSol = 0;
  let netUsd = 0;
  let capital = 0;
  let wins = 0;
  let losses = 0;
  let profit = 0;
  let loss = 0;
  let largest = 0;
  let peak = 0;
  let drawdown = 0;
  for (const row of priced) {
    const pnl = row.pnl_sol;
    const week = Math.floor((row.closed_at + WITA + 3 * DAY) / (7 * DAY));
    weeks.set(week, (weeks.get(week) ?? 0) + pnl);
    netSol += pnl;
    netUsd += row.pnl_usd ?? 0;
    capital += row.deposit_sol;
    peak = Math.max(peak, netSol);
    drawdown = Math.max(drawdown, peak - netSol);
    if (pnl > 0) {
      wins++;
      profit += pnl;
      largest = Math.max(largest, pnl);
    } else if (pnl < 0) {
      losses++;
      loss -= pnl;
    }
  }
  return { start, end, count: closed.length, priced: priced.length, unpriced: closed.length - priced.length,
    usdUnpriced: priced.length - usdPriced, netSol: priced.length ? netSol : null, netUsd: usdPriced === closed.length && usdPriced ? netUsd : null,
    roi: capital > 0 ? netSol / capital : null, winRate: priced.length ? wins / priced.length : null,
    wins, losses, breakeven: priced.length - wins - losses,
    tokens: new Set(priced.map(row => row.token_mint).filter(Boolean)).size,
    positiveWeeks: [...weeks.values()].filter(pnl => pnl > 0).length,
    profitFactor: loss > 0 ? profit / loss : null, noLosses: loss === 0 && profit > 0,
    largestShare: profit > 0 ? largest / profit : null, drawdown: priced.length ? drawdown : null };
}

export function historicalFailures(stats, rules) {
  const checks = [
    [stats.unpriced === 0 && stats.usdUnpriced === 0, 'Unpriced or unreconciled closes'],
    [stats.priced >= rules.minClosedPositions, 'Too few priced closes'],
    [stats.tokens >= rules.minUniqueTokens, 'Too few distinct tokens'],
    [stats.netSol != null && stats.netSol >= rules.minNetProfitSol, 'SOL PnL below threshold'],
    [stats.netUsd > rules.minNetProfitUsd, 'USD PnL must exceed threshold'],
    [stats.roi != null && stats.roi * 100 >= rules.minNetRoiPct, 'ROI below threshold'],
    [stats.winRate != null && stats.winRate * 100 >= rules.minWinRatePct, 'Win rate below threshold'],
    [stats.noLosses || stats.profitFactor >= rules.minProfitFactor, 'Profit factor below threshold'],
    [stats.positiveWeeks >= rules.minPositiveWeeks, 'Too few positive weeks'],
    [stats.largestShare != null && stats.largestShare * 100 <= rules.maxProfitConcentrationPct, 'Profit too concentrated'],
    [!rules.maxRealizedDrawdownSol || stats.drawdown <= rules.maxRealizedDrawdownSol, 'Drawdown above threshold'],
  ];
  return checks.filter(([pass]) => !pass).map(([, reason]) => reason);
}
