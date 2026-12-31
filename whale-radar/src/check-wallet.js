import pino from 'pino';
import { config } from './config.js';
import { createProviders } from './clients/providers.js';
import { publicHistoryProviders } from './discovery/public-leaderboard.js';
import { closedPerformance, performancePeriods } from './discovery/performance.js';
import { isAddress } from './strategy/instructions.js';

const [wallet, period = 'month'] = process.argv.slice(2);
const periods = performancePeriods(Date.now());
if (!isAddress(wallet) || !Object.hasOwn(periods, period)) {
  console.error('Usage: npm run check:wallet -- WALLET [month|previous|7d|30d|90d]');
  process.exit(1);
}

const settings = config();
if (!settings.lpKey) {
  console.error('LP_AGENT_API_KEY is required for the LP Agent comparison');
  process.exit(1);
}
const logger = pino({ level: 'silent' });
const signal = AbortSignal.timeout(120000);
const lp = createProviders(settings, logger, signal);
const meteora = publicHistoryProviders(settings, logger, signal, lp);
const [start, end] = periods[period];
const inPeriod = rows => rows.filter(row => row.status === 'closed' && row.closed_at >= start && row.closed_at < end);
const key = row => row.pool + ':' + row.position_pubkey;
const ledger = row => {
  const flows = [row.deposit_sol, row.withdraw_sol, row.fees_sol];
  const pnl = flows.every(Number.isFinite) ? row.withdraw_sol + row.fees_sol - row.deposit_sol : null;
  return { ...row, pnl_sol: pnl != null && Math.abs(pnl) < 1e-9 ? 0 : pnl };
};

try {
  const [lpRows, meteoraRows] = (await Promise.all([lp.closedPositions(wallet, start), meteora.closedPositions(wallet, start)])).map(inPeriod);
  const lpById = new Map(lpRows.map(row => [key(row), row]));
  const meteoraById = new Map(meteoraRows.map(row => [key(row), row]));
  const sharedLp = lpRows.filter(row => meteoraById.has(key(row)));
  const sharedMeteora = sharedLp.map(row => meteoraById.get(key(row)));
  const ledgerLp = sharedLp.map(ledger);
  const ledgerMeteora = sharedMeteora.map(ledger);
  const outcome = pnl => pnl == null ? 'unpriced' : pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven';
  const differences = ledgerLp.flatMap((row, index) => {
    const counterpart = ledgerMeteora[index];
    const fields = ['deposit_sol', 'withdraw_sol', 'fees_sol'].filter(field => row[field] == null || counterpart[field] == null ?
      row[field] !== counterpart[field] : Math.abs(row[field] - counterpart[field]) >= 1e-9);
    return fields.length ? [{ position: row.position_pubkey, fields,
      lpAgent: { pnlSol: row.pnl_sol, outcome: outcome(row.pnl_sol) },
      meteora: { pnlSol: counterpart.pnl_sol, outcome: outcome(counterpart.pnl_sol) } }] : [];
  });
  const summarize = rows => {
    const { count, priced, unpriced, wins, losses, breakeven, winRate, netSol, roi } = closedPerformance(rows, start, end);
    return { count, priced, unpriced, wins, losses, breakeven, winRate, pnlSol: netSol, roi };
  };
  console.log(JSON.stringify({ wallet, period, from: new Date(start), toExclusive: new Date(end),
    protocol: 'Meteora DLMM confirmed by shared pool and position IDs',
    reported: { lpAgent: summarize(lpRows), meteora: summarize(meteoraRows) },
    matched: { count: sharedLp.length, definition: 'Withdrawals + claimed fees − deposits in SOL. Network costs excluded.',
      lpAgent: summarize(ledgerLp), meteora: summarize(ledgerMeteora), differences,
      closeTimeDifferences: sharedLp.filter((row, i) => row.closed_at !== sharedMeteora[i].closed_at).map(key) },
    lpAgentOnly: lpRows.filter(row => !meteoraById.has(key(row))).map(key),
    meteoraOnly: meteoraRows.filter(row => !lpById.has(key(row))).map(key),
  }, null, 2));
} catch (error) {
  console.error('Wallet comparison failed · ' + error.name + (error.status ? ' HTTP ' + error.status : ''));
  process.exitCode = 1;
}
