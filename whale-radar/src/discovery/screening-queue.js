import userSettings from '../../../src/state/radarAlertFilters.store.js';
import { DAY } from '../config.js';
import { getMeta, setMeta } from '../db.js';
import { parallel } from '../clients/http.js';
import { enrollWallets } from './leaderboard.js';
import { gasAdjustedPositions, verifyOnChainCloses } from './onchain-history.js';
import { closedPerformance, historicalFailures, performancePeriods } from './performance.js';

const CONCURRENCY = 2;

export async function screenDueWallets({ db, providers, signal, logger }, now = Date.now(), proof = false) {
  const [month, end] = performancePeriods(now).month;
  const { wallet: rules } = userSettings.loadConfig();
  const policy = JSON.stringify(rules);
  if (!proof && getMeta(db, 'public_screening_policy') !== policy) {
    db.transaction(() => {
      db.prepare('UPDATE public_screening SET due_at=min(due_at,?) WHERE month=? AND attempts=0').run(now, month);
      setMeta(db, 'public_screening_policy', policy);
    }).immediate();
  }
  const queue = db.prepare(`SELECT w.address,s.attempts FROM wallets w LEFT JOIN public_screening s
    ON s.wallet=w.address AND s.month=? WHERE w.is_blacklisted=0 AND coalesce(s.due_at,0)<=?
    AND (coalesce(s.status,'')='queued_proof')=?
    ORDER BY CASE WHEN s.checked_at IS NULL AND (w.is_favorite=1 OR w.current_rank IS NOT NULL
      OR w.realized_pnl_sol>0) THEN 0 ELSE 1 END,
    coalesce(s.due_at,0),w.address LIMIT ?`).all(month, now, Number(proof), proof ? 1 : CONCURRENCY);
  const save = db.prepare(`INSERT INTO public_screening VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(wallet,month) DO UPDATE SET checked_at=excluded.checked_at,due_at=excluded.due_at,
    attempts=excluded.attempts,status=excluded.status,reason=excluded.reason,indexed=excluded.indexed,net=excluded.net`);
  await parallel(queue, CONCURRENCY, async ({ address, attempts }) => {
    let indexed;
    let net;
    let status = 'insufficient';
    let reason;
    let retry = false;
    try {
      const positions = await providers.closedPositions(address, month);
      const rows = positions.filter(row => row.status === 'closed' && row.closed_at >= month && row.closed_at < end);
      indexed = closedPerformance(rows, month, end);
      const precheck = historicalFailures(indexed, rules);
      if (precheck.length) {
        reason = precheck.join(' · ');
        if (indexed.unpriced || indexed.usdUnpriced) retry = true;
        else if (indexed.count >= rules.minClosedPositions) status = 'not_qualified';
      } else if (!proof) {
        status = 'queued_proof';
        reason = 'Awaiting on-chain cashflow verification';
      } else if (!await verifyOnChainCloses(providers, address, month, end, rows)) {
        reason = 'Indexed closes differ from wallet transaction history';
        retry = true;
      } else {
        const evidence = await gasAdjustedPositions(db, providers, address, rows);
        net = { ...closedPerformance(evidence.net, month, end), gasSol: evidence.gasSol };
        const failures = historicalFailures(net, rules);
        status = failures.length ? 'not_qualified' : 'historical';
        reason = failures.length ? failures.join(' · ') : 'Meteora cashflows and Solana transactions reconciled';
      }
    } catch (error) {
      retry = true;
      reason = error.message || 'Screening data unavailable';
      logger.warn({ wallet: address, reason }, 'Wallet screening deferred');
    }
    signal?.throwIfAborted();
    const checked = Math.max(now, Date.now());
    const count = retry ? (attempts ?? 0) + 1 : 0;
    if (proof && retry) status = 'queued_proof';
    const delay = retry ? Math.min(6 * 3600000, 60000 * 2 ** Math.min(count - 1, 9)) : status === 'queued_proof' ? 0 : DAY;
    db.transaction(() => {
      save.run(address, month, checked, checked + delay, count, status, reason,
        indexed ? JSON.stringify(indexed) : null, net ? JSON.stringify(net) : null);
      if (status === 'historical' && performancePeriods(checked).month[0] === month) {
        enrollWallets(db, [address], 'candidate', checked, 30);
      }
    }).immediate();
  });
  const totals = db.prepare(`SELECT count(*) AS candidates,count(s.wallet) AS measured,
    coalesce(sum(s.status='historical'),0) AS eligible,coalesce(sum(s.attempts>0),0) AS incomplete,
    coalesce(sum(s.wallet IS NULL OR s.due_at<=?),0) AS backlog,
    min(s.checked_at) AS first_checked, max(s.checked_at) AS last_checked
    FROM wallets w LEFT JOIN public_screening s ON s.wallet=w.address AND s.month=? WHERE w.is_blacklisted=0`)
    .get(now, month);
  const elapsed = (totals.last_checked - totals.first_checked) / 1000;
  setMeta(db, 'public_smart_lp_health', JSON.stringify({ ...totals, month, minClosed: rules.minClosedPositions, state: 'continuous',
    etaSeconds: totals.measured > 1 && elapsed > 0 ? Math.ceil(totals.backlog * elapsed / (totals.measured - 1)) : null }));
}
