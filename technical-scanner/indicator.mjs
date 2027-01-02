export const frames = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400 };

export function* candleWindows(earliest, now, interval) {
  const first = Math.max(0, Math.floor(earliest / interval) * interval);
  const span = 42 * interval;
  for (let keepFrom = first; keepFrom <= now; keepFrom += span) {
    // Meteora may omit leading no-swap candles when the query has no prior trade.
    yield { keepFrom, start: Math.max(0, keepFrom - 6 * interval), end: Math.min(keepFrom + span - 1, now) };
  }
}

export function normalizeCandles(rows, interval, inverted) {
  const candles = new Map();
  for (const row of rows) {
    const { timestamp: time, open, high, low, close, volume } = row;
    if (!Number.isSafeInteger(time) || time < 0 || time % interval !== 0 ||
        ![open, high, low, close].every(Number.isFinite) || low <= 0 ||
        low > Math.min(open, close) || high < Math.max(open, close) ||
        !Number.isFinite(volume) || volume < 0) continue;
    candles.set(time, inverted
      ? { time, open: 1 / open, high: 1 / low, low: 1 / high, close: 1 / close, volume }
      : { time, open, high, low, close, volume });
  }
  return [...candles.values()].sort((a, b) => a.time - b.time);
}

export function aggregate15m(candles) {
  const byTime = new Map(candles.map(candle => [candle.time, candle]));
  const result = [];
  for (const first of candles) {
    if (first.time % 900 !== 0) continue;
    const middle = byTime.get(first.time + 300);
    const last = byTime.get(first.time + 600);
    if (!middle || !last) continue;
    result.push({
      time: first.time, open: first.open, close: last.close,
      high: Math.max(first.high, middle.high, last.high),
      low: Math.min(first.low, middle.low, last.low),
      volume: first.volume + middle.volume + last.volume,
    });
  }
  return result;
}

export function extendSeries(history, candles, interval, length, multiplier, now) {
  const added = [];
  let previous = history.at(-1);
  for (const candle of candles) {
    const { time, close, high, low } = candle;
    if (time + interval > now || (previous && time <= previous.time)) continue;
    if (previous && time !== previous.time + interval) previous = undefined;
    const count = (previous?.count ?? 0) + 1;
    const tr = previous
      ? Math.max(high - low, Math.abs(high - previous.close), Math.abs(low - previous.close))
      : high - low;
    const sum = count <= length ? (previous?.sum ?? 0) + tr : null;
    const atr = count < length ? null
      : count === length ? sum / length : (previous.atr * (length - 1) + tr) / length;
    let upper = null, lower = null, direction = null, lastFlipAt = previous?.lastFlipAt ?? null;
    if (atr !== null) {
      upper = (high + low) / 2 + multiplier * atr;
      lower = (high + low) / 2 - multiplier * atr;
      if (previous?.atr != null) {
        if (previous.close <= previous.upper) upper = Math.min(upper, previous.upper);
        if (previous.close >= previous.lower) lower = Math.max(lower, previous.lower);
        direction = previous.direction === 'bearish' || previous.upper === previous.lower
          ? (close > upper ? 'bullish' : 'bearish')
          : (close < lower ? 'bearish' : 'bullish');
        if (previous.direction !== direction) lastFlipAt = time + interval;
      } else {
        direction = 'bearish';
      }
    }
    const value = direction === 'bullish' ? lower : upper;
    previous = { ...candle, count, sum, atr, upper, lower, direction, value, lastFlipAt };
    added.push(previous);
  }
  return added;
}

export function reconcileSeries(history, incoming, interval, length, multiplier, cutoff) {
  if (!history.length) return extendSeries(history, incoming, interval, length, multiplier, cutoff);
  const stored = new Map(history.map(bar => [bar.time, bar]));
  let changedAt = Infinity;
  for (const bar of incoming) {
    // Keep the retained first bar as the checkpoint for the ATR and final bands.
    if (bar.time <= history[0].time || bar.time + interval > cutoff) continue;
    const saved = stored.get(bar.time);
    if (saved && ['open', 'high', 'low', 'close', 'volume'].every(field => saved[field] === bar[field])) continue;
    stored.set(bar.time, bar);
    changedAt = Math.min(changedAt, bar.time);
  }
  if (!Number.isFinite(changedAt)) return history;
  const prefix = history.filter(bar => bar.time < changedAt);
  const tail = [...stored.values()].filter(bar => bar.time >= changedAt).sort((a, b) => a.time - b.time);
  return [...prefix, ...extendSeries(prefix, tail, interval, length, multiplier, cutoff)];
}

export function chartSupertrend(bar, interval, warmup) {
  const warmedUp = bar.count >= warmup && bar.value > 0;
  const direction = warmedUp ? bar.direction : null;
  return { time: bar.time, confirmedAt: bar.time + interval, atr: warmedUp ? bar.atr : null,
    value: warmedUp ? bar.value : null, direction, support: direction === 'bullish' ? bar.value : null,
    resistance: direction === 'bearish' ? bar.value : null, lastFlipAt: warmedUp ? bar.lastFlipAt : null,
    warmedUp, segment: bar.time - (bar.count - 1) * interval };
}

export const distancePct = (support, price) => (support / price - 1) * 100;

export function signal(point, price, timeframe, config, now) {
  const interval = frames[timeframe];
  const expectedClose = Math.floor(now / interval) * interval;
  const confirmedAt = point ? point.time + interval : null;
  const candleFresh = confirmedAt === expectedClose ||
    (now - expectedClose < 45 && confirmedAt === expectedClose - interval);
  const priceFresh = Boolean(price && price.value > 0 && price.time <= now && now - price.time <= config.maxPriceAge);
  const ready = point?.count >= config.warmup && point.value > 0;
  const direction = ready ? point.direction : null;
  const support = direction === 'bullish' ? point.lower : null;
  const resistance = direction === 'bearish' ? point.upper : null;
  const distance = support > 0 && price ? distancePct(support, price.value) : null;
  const fresh = candleFresh && priceFresh;
  return {
    timeframe, direction, support, resistance, distancePct: distance,
    level: support ?? resistance,
    levelDistancePct: price?.value > 0 && (support ?? resistance) > 0
      ? distancePct(support ?? resistance, price.value) : null,
    status: !ready ? 'insufficient_data' : fresh ? 'ok' : 'stale',
    confirmedAt, lastFlipAt: ready ? point.lastFlipAt : null,
    price: price?.value ?? null, priceAt: price?.time ?? null, priceObservedAt: price?.observedAt ?? null,
    priceSource: price ? 'meteora_5m_last_traded_close' : null,
    candleFresh, priceFresh, fresh, validSupport: fresh && distance !== null && distance <= 0,
  };
}

export function transition(previous, current, config, now) {
  if (!current.fresh || !current.direction) return { state: previous, events: [] };
  const state = { ...previous, detected: { ...previous?.detected } };
  const events = [];
  function emit(type, cooldown = 0) {
    if (now - (state.detected[type] ?? -Infinity) < cooldown) return false;
    state.detected[type] = now;
    events.push(type);
    return true;
  }
  const { distancePct: distance, direction } = current;
  const broken = distance !== null && distance > 0;
  const sameLevel = previous?.support === current.support;
  if (previous?.direction && direction !== previous.direction) emit('trend_flip');
  if (broken && (!sameLevel || !previous?.broken)) emit('support_break');
  const reclaiming = sameLevel && previous?.broken && !broken;
  if (reclaiming && distance <= -0.1) emit('support_reclaim');
  state.broken = broken || Boolean(reclaiming && distance > -0.1);
  const touch = !broken && distance !== null && -distance <= Math.min(0.15, config.nearPct);
  if (touch && (!sameLevel || !previous?.touch)) emit('support_touch', 60);
  state.touch = touch || Boolean(sameLevel && previous?.touch && !broken && distance !== null && distance >= -0.35);
  const near = current.validSupport && -distance <= config.nearPct;
  const inHysteresis = current.validSupport && -distance <= config.nearPct + 0.25;
  if (previous?.near && !inHysteresis) emit('proximity_exit');
  state.near = near || Boolean(previous?.near && inHysteresis);
  if (near && !previous?.near) {
    emit('near_support');
    state.qualifiedAt = now;
  }
  return { state: { ...state, direction, support: current.support }, events };
}
