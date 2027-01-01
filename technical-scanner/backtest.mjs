import { distancePct } from './indicator.mjs';

export function backtest(rows, interval, rules) {
  const { warmup, nearPct, maxBars, feeBps, slippageBps } = rules;
  const cost = (feeBps + slippageBps) / 10000;
  let trade = null, wasNear = false, samples = 0, wins = 0, pnlPct = 0, maePct = 0, cancelled = 0;
  for (let i = 1; i < rows.length; i++) {
    const previous = rows[i - 1];
    const bar = rows[i];
    if (bar.time !== previous.time + interval) {
      if (trade) cancelled++;
      trade = null;
      wasNear = false;
      continue;
    }
    const support = previous.count >= warmup && previous.direction === 'bullish' ? previous.lower : null;
    const distance = support > 0 ? -distancePct(support, previous.close) : null;
    const near = distance !== null && distance >= 0 && distance <= nearPct;
    if (trade && (!support || previous.close < support || i - trade.index >= maxBars)) trade.exit = true;
    if (trade?.exit && bar.volume > 0) {
      const pnl = (bar.open * (1 - cost) / trade.entry - 1) * 100;
      samples++;
      if (pnl > 0) wins++;
      pnlPct += pnl;
      maePct += trade.maePct;
      trade = null;
    } else if (!trade && near && !wasNear && bar.volume > 0 && bar.open >= support &&
        -distancePct(support, bar.open) <= nearPct) {
      trade = { index: i, entry: bar.open * (1 + cost), maePct: 0, exit: false };
    }
    if (trade && bar.volume > 0) trade.maePct = Math.max(trade.maePct, (1 - bar.low / trade.entry) * 100);
    wasNear = near;
  }
  return {
    rules, candleCount: rows.length, from: rows[0]?.time ?? null, to: rows.at(-1)?.time ?? null,
    sampleSize: samples, wins, hitRatePct: samples ? wins / samples * 100 : null,
    meanPnlPct: samples ? pnlPct / samples : null, meanMaePct: samples ? maePct / samples : null,
    incompleteTrades: cancelled + Number(Boolean(trade)),
  };
}
