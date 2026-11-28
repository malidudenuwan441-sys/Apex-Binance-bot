import { computeProfitLock } from './profitLock.ts';
import type {
  AutoRiskProfile,
  CandleTimeframe,
  ChartCandle,
  HistoricalEdgeStats,
  IndicatorBar,
  IndicatorSnapshot,
  MarketRegime,
  PositionSide,
  ProfitLockTier,
  SignalAction,
  ZoneColor,
} from './types.ts';

export interface KlineCandle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

interface AdxPoint {
  adx: number;
  diPlus: number;
  diMinus: number;
}

interface SignalCandidate {
  signal: SignalAction | null;
  score: number;
  setupLabel: string | null;
  blockReason: string | null;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function computeSmaAt(values: number[], period: number, index: number): number | null {
  if (index + 1 < period) {
    return null;
  }
  let sum = 0;
  for (let i = index - period + 1; i <= index; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      return null;
    }
    sum += v;
  }
  return sum / period;
}

function computeEmaSeries(values: number[], period: number): number[] {
  const ema: number[] = new Array(values.length).fill(Number.NaN);
  if (values.length < period) {
    return ema;
  }
  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  let prev = sum / period;
  ema[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    ema[i] = prev;
  }
  return ema;
}

function computeRsiSeries(closes: number[], period = 14): number[] {
  const out: number[] = new Array(closes.length).fill(50);
  if (closes.length <= period) {
    return out;
  }
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) {
      gains += diff;
    } else {
      losses += Math.abs(diff);
    }
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : Number((100 - 100 / (1 + avgGain / avgLoss)).toFixed(2));

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    if (avgLoss === 0) {
      out[i] = 100;
    } else {
      const rs = avgGain / avgLoss;
      out[i] = Number((100 - 100 / (1 + rs)).toFixed(2));
    }
  }
  return out;
}

function computeAtrPercentSeries(candles: KlineCandle[], period = 14): number[] {
  const out: number[] = new Array(candles.length).fill(0);
  if (candles.length <= period) {
    return out;
  }
  const trs: number[] = new Array(candles.length).fill(0);
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prevClose = candles[i - 1].close;
    trs[i] = Math.max(cur.high - cur.low, Math.abs(cur.high - prevClose), Math.abs(cur.low - prevClose));
  }

  let atr = 0;
  for (let i = 1; i <= period; i++) {
    atr += trs[i];
  }
  atr /= period;
  if (candles[period].close > 0) {
    out[period] = Number(((atr / candles[period].close) * 100).toFixed(3));
  }

  for (let i = period + 1; i < candles.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
    if (candles[i].close > 0) {
      out[i] = Number(((atr / candles[i].close) * 100).toFixed(3));
    }
  }
  return out;
}

function computeAdxSeries(candles: KlineCandle[], period = 14): AdxPoint[] {
  const out: AdxPoint[] = Array.from({ length: candles.length }, () => ({
    adx: 0,
    diPlus: 0,
    diMinus: 0,
  }));
  if (candles.length <= period * 2) {
    return out;
  }

  const trs: number[] = new Array(candles.length).fill(0);
  const plusDm: number[] = new Array(candles.length).fill(0);
  const minusDm: number[] = new Array(candles.length).fill(0);

  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    trs[i] = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }

  let smTr = 0;
  let smPlus = 0;
  let smMinus = 0;
  for (let i = 1; i <= period; i++) {
    smTr += trs[i];
    smPlus += plusDm[i];
    smMinus += minusDm[i];
  }

  const dxValues: number[] = new Array(candles.length).fill(0);
  for (let i = period; i < candles.length; i++) {
    if (i > period) {
      smTr = smTr - smTr / period + trs[i];
      smPlus = smPlus - smPlus / period + plusDm[i];
      smMinus = smMinus - smMinus / period + minusDm[i];
    }
    const diPlus = smTr > 0 ? (smPlus / smTr) * 100 : 0;
    const diMinus = smTr > 0 ? (smMinus / smTr) * 100 : 0;
    const sumDi = diPlus + diMinus;
    const dx = sumDi > 0 ? (Math.abs(diPlus - diMinus) / sumDi) * 100 : 0;
    dxValues[i] = dx;
    out[i] = {
      adx: Number(dx.toFixed(2)),
      diPlus: Number(diPlus.toFixed(2)),
      diMinus: Number(diMinus.toFixed(2)),
    };
  }

  // Wilder smooth DX into ADX starting at period * 2 - 1
  const adxStart = period * 2 - 1;
  let adxSum = 0;
  for (let i = period; i <= adxStart; i++) {
    adxSum += dxValues[i];
  }
  let adx = adxSum / period;
  out[adxStart] = {
    ...out[adxStart],
    adx: Number(adx.toFixed(2)),
  };

  for (let i = adxStart + 1; i < candles.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
    out[i] = {
      ...out[i],
      adx: Number(adx.toFixed(2)),
    };
  }

  return out;
}

function computeVolumeRatioAt(candles: KlineCandle[], index: number, period = 20): number {
  if (index < period) {
    return 1;
  }
  let sum = 0;
  for (let i = index - period; i < index; i++) {
    sum += candles[i].volume;
  }
  const avg = sum / period;
  if (avg <= 0) {
    return 1;
  }
  return Number((candles[index].volume / avg).toFixed(2));
}

function computeSupportResistance(
  candles: KlineCandle[],
  endIdx: number,
  lookback = 72
): { support: number | null; resistance: number | null } {
  const start = Math.max(2, endIdx - lookback);
  const stop = Math.max(start, endIdx - 3);
  if (stop - start < 6) {
    return { support: null, resistance: null };
  }

  const currentClose = candles[endIdx].close;
  const swingHighs: number[] = [];
  const swingLows: number[] = [];

  for (let i = start + 2; i < stop - 1; i++) {
    const cur = candles[i];
    if (
      cur.high >= candles[i - 1].high &&
      cur.high >= candles[i - 2].high &&
      cur.high >= candles[i + 1].high &&
      cur.high >= candles[i + 2].high
    ) {
      swingHighs.push(cur.high);
    }
    if (
      cur.low <= candles[i - 1].low &&
      cur.low <= candles[i - 2].low &&
      cur.low <= candles[i + 1].low &&
      cur.low <= candles[i + 2].low
    ) {
      swingLows.push(cur.low);
    }
  }

  let resistance: number | null = null;
  const overhead = swingHighs.filter((h) => h > currentClose * 1.001).sort((a, b) => a - b);
  if (overhead.length > 0) {
    resistance = overhead[0];
  } else {
    let maxHigh = 0;
    for (let i = start; i <= stop; i++) {
      if (candles[i].high > maxHigh) maxHigh = candles[i].high;
    }
    resistance = maxHigh > currentClose ? maxHigh : null;
  }

  let support: number | null = null;
  const underfoot = swingLows.filter((l) => l < currentClose * 0.999).sort((a, b) => b - a);
  if (underfoot.length > 0) {
    support = underfoot[0];
  } else {
    let minLow = Number.POSITIVE_INFINITY;
    for (let i = start; i <= stop; i++) {
      if (candles[i].low < minLow) minLow = candles[i].low;
    }
    support = Number.isFinite(minLow) && minLow < currentClose ? minLow : null;
  }

  return { support, resistance };
}

function computeSeries(candles: KlineCandle[]): { bars: IndicatorBar[]; indexToBar: Map<number, IndicatorBar> } {
  const hl2 = candles.map((k) => (k.high + k.low) / 2);

  const aoSeries: number[] = new Array(candles.length).fill(Number.NaN);
  for (let i = 33; i < candles.length; i++) {
    const sma5 = computeSmaAt(hl2, 5, i);
    const sma34 = computeSmaAt(hl2, 34, i);
    if (sma5 !== null && sma34 !== null) {
      aoSeries[i] = sma5 - sma34;
    }
  }

  const acSeries: number[] = new Array(candles.length).fill(Number.NaN);
  for (let i = 37; i < candles.length; i++) {
    const aoSma5 = computeSmaAt(aoSeries, 5, i);
    if (Number.isFinite(aoSeries[i]) && aoSma5 !== null) {
      acSeries[i] = aoSeries[i] - aoSma5;
    }
  }

  const bars: IndicatorBar[] = [];
  const indexToBar = new Map<number, IndicatorBar>();
  for (let i = 38; i < candles.length; i++) {
    const ao = aoSeries[i];
    const prevAo = aoSeries[i - 1];
    const ac = acSeries[i];
    const prevAc = acSeries[i - 1];

    if (!Number.isFinite(ao) || !Number.isFinite(prevAo) || !Number.isFinite(ac) || !Number.isFinite(prevAc)) {
      continue;
    }

    let zone: ZoneColor = 'GREY';
    if (ao > prevAo && ac > prevAc) {
      zone = 'GREEN';
    } else if (ao < prevAo && ac < prevAc) {
      zone = 'RED';
    }

    const prevZone = bars.length > 0 ? bars[bars.length - 1].zone : null;
    let signal: SignalAction | null = null;
    if (prevZone !== null) {
      if (zone === 'GREEN' && prevZone !== 'GREEN') {
        signal = 'BUY';
      } else if (zone === 'RED' && prevZone !== 'RED') {
        signal = 'SELL';
      }
    }

    const bar: IndicatorBar = {
      closeTime: candles[i].closeTime,
      closePrice: candles[i].close,
      ao: Number(ao.toFixed(4)),
      ac: Number(ac.toFixed(4)),
      zone,
      signal,
    };
    bars.push(bar);
    indexToBar.set(i, bar);
  }

  return { bars, indexToBar };
}

function buildAutoRisk(atrPercent: number, roundTripFeePct: number): AutoRiskProfile {
  return {
    stopLossPercent: Number(clamp(atrPercent * 2.05, 0.58, 1.8).toFixed(2)),
    takeProfitPercent: Number(clamp(atrPercent * 3.7, 1.2, 4.5).toFixed(2)),
    trailingActivationPercent: Number(
      clamp(Math.max(atrPercent * 1.32, roundTripFeePct * 3.1), 0.31, 1.2).toFixed(2)
    ),
    trailingCallbackPercent: Number(clamp(atrPercent * 0.62, 0.18, 0.6).toFixed(2)),
  };
}

function scoreSetup(params: {
  direction: SignalAction;
  macroTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  emaQuick: number;
  emaFast: number;
  emaSlow: number;
  ema200: number;
  closePrice: number;
  adx: AdxPoint;
  volumeRatio: number;
  zone: ZoneColor;
  rsi: number;
  cleanCandle: boolean;
  strongBody: boolean;
  hasClearRoom: boolean;
}): number {
  const {
    direction,
    macroTrend,
    emaQuick,
    emaFast,
    emaSlow,
    ema200,
    closePrice,
    adx,
    volumeRatio,
    zone,
    rsi,
    cleanCandle,
    strongBody,
    hasClearRoom,
  } = params;

  let score = 0;

  // 1. Higher-Timeframe Macro Alignment (max 22)
  if ((direction === 'BUY' && macroTrend === 'BULLISH') || (direction === 'SELL' && macroTrend === 'BEARISH')) {
    score += 22;
  } else if (macroTrend === 'NEUTRAL') {
    score += 7;
  }

  // 2. EMA Stack & 200 Anchor (max 15)
  if (direction === 'BUY') {
    if (emaQuick > emaFast && emaFast >= emaSlow) score += 11;
    else if (closePrice > emaFast) score += 6;
    if (!Number.isFinite(ema200) || closePrice > ema200) score += 4;
  } else {
    if (emaQuick < emaFast && emaFast <= emaSlow) score += 11;
    else if (closePrice < emaFast) score += 6;
    if (!Number.isFinite(ema200) || closePrice < ema200) score += 4;
  }

  // 3. ADX Trend & DI Direction (max 15)
  const diAligned = direction === 'BUY' ? adx.diPlus > adx.diMinus : adx.diMinus > adx.diPlus;
  if (adx.adx >= 22 && diAligned) score += 15;
  else if (adx.adx >= 17 && diAligned) score += 11;
  else if (diAligned) score += 6;

  // 4. Volume Participation vs 20-Candle Avg (max 15)
  if (volumeRatio >= 1.35) score += 15;
  else if (volumeRatio >= 1.05) score += 12;
  else if (volumeRatio >= 0.85) score += 8;
  else if (volumeRatio >= 0.72) score += 4;

  // 5. Bill Williams AO + AC Acceleration Zone (max 15)
  if ((direction === 'BUY' && zone === 'GREEN') || (direction === 'SELL' && zone === 'RED')) {
    score += 15;
  } else if (zone === 'GREY') {
    score += 5;
  }

  // 6. Candle Anatomy & S/R Room (max 10)
  if (cleanCandle) score += 4;
  if (strongBody) score += 3;
  if (hasClearRoom) score += 3;

  // 7. RSI Sweet Spot (max 10)
  if (direction === 'BUY') {
    if (rsi >= 45 && rsi <= 63) score += 10;
    else if (rsi <= 38) score += 9;
    else if (rsi >= 39 && rsi <= 67) score += 6;
  } else {
    if (rsi >= 37 && rsi <= 55) score += 10;
    else if (rsi >= 62) score += 9;
    else if (rsi >= 33 && rsi <= 61) score += 6;
  }

  return clamp(Math.round(score), 0, 100);
}

function evaluateCandleEntryAt(params: {
  candles: KlineCandle[];
  index: number;
  indexToBar: Map<number, IndicatorBar>;
  emaQuickSeries: number[];
  emaFastSeries: number[];
  emaSlowSeries: number[];
  ema200Series: number[];
  rsiSeries: number[];
  atrSeries: number[];
  adxSeries: AdxPoint[];
  macroTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  minTradableAtr: number;
  minScore?: number;
}): SignalCandidate {
  const {
    candles,
    index,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    rsiSeries,
    atrSeries,
    adxSeries,
    macroTrend,
    minTradableAtr,
    minScore = 68,
  } = params;

  const bar = indexToBar.get(index);
  if (!bar || index < 2) {
    return { signal: null, score: 0, setupLabel: null, blockReason: 'Insufficient bars' };
  }

  const lastCandle = candles[index];
  const prevCandle = candles[index - 1];
  const emaQuick = emaQuickSeries[index];
  const emaQuickPrev = emaQuickSeries[index - 1];
  const emaFast = emaFastSeries[index];
  const emaFastPrev = emaFastSeries[index - 1];
  const emaSlow = emaSlowSeries[index];
  const ema200 = ema200Series[index];
  const rsi = rsiSeries[index];
  const atrPercent = atrSeries[index];
  const adx = adxSeries[index] || { adx: 0, diPlus: 0, diMinus: 0 };
  const volumeRatio = computeVolumeRatioAt(candles, index, 20);
  const { support, resistance } = computeSupportResistance(candles, index, 64);

  if (atrPercent < minTradableAtr) {
    return {
      signal: null,
      score: 0,
      setupLabel: null,
      blockReason: `Low volatility (${atrPercent.toFixed(2)}% ATR < ${minTradableAtr.toFixed(2)}% fee edge)`,
    };
  }

  const candleRange = Math.max(0, lastCandle.high - lastCandle.low);
  const candleBody = Math.abs(lastCandle.close - lastCandle.open);
  const upperWick = lastCandle.high - Math.max(lastCandle.open, lastCandle.close);
  const lowerWick = Math.min(lastCandle.open, lastCandle.close) - lastCandle.low;
  const bodyRatio = candleRange > 0 ? candleBody / candleRange : 0;

  const cleanBullCandle =
    lastCandle.close > lastCandle.open &&
    bodyRatio >= 0.35 &&
    upperWick <= Math.max(candleBody * 1.4, candleRange * 0.42);
  const cleanBearCandle =
    lastCandle.close < lastCandle.open &&
    bodyRatio >= 0.35 &&
    lowerWick <= Math.max(candleBody * 1.4, candleRange * 0.42);

  // Pin-bar / engulfing reversal check for snap-back setups
  const bullReversalCandle =
    lastCandle.close > lastCandle.open &&
    (lowerWick >= candleBody * 1.1 || (lastCandle.close > prevCandle.open && prevCandle.close < prevCandle.open));
  const bearReversalCandle =
    lastCandle.close < lastCandle.open &&
    (upperWick >= candleBody * 1.1 || (lastCandle.close < prevCandle.open && prevCandle.close > prevCandle.open));

  const distPct =
    Number.isFinite(emaFast) && emaFast > 0 ? ((lastCandle.close - emaFast) / emaFast) * 100 : 0;
  const prevDistPct =
    Number.isFinite(emaFastPrev) && emaFastPrev > 0 ? ((prevCandle.close - emaFastPrev) / emaFastPrev) * 100 : 0;

  const minRoomPct = Math.max(0.28, atrPercent * 0.65);
  const roomToResPct =
    resistance !== null && lastCandle.close > 0
      ? ((resistance - lastCandle.close) / lastCandle.close) * 100
      : 99;
  const roomToSupPct =
    support !== null && lastCandle.close > 0 ? ((lastCandle.close - support) / lastCandle.close) * 100 : 99;

  const hasLongRoom = roomToResPct >= minRoomPct || volumeRatio >= 1.35;
  const hasShortRoom = roomToSupPct >= minRoomPct || volumeRatio >= 1.35;

  let rawSignal: SignalAction | null = null;
  let setupLabel: string | null = null;
  let blockReason: string | null = null;

  const aboveEma200 = !Number.isFinite(ema200) || lastCandle.close >= ema200;
  const belowEma200 = !Number.isFinite(ema200) || lastCandle.close <= ema200;

  // Path 1: Macro-Aligned Trend Momentum Continuation
  if (
    Number.isFinite(emaQuick) &&
    emaQuick > emaFast &&
    emaFast >= emaSlow &&
    aboveEma200 &&
    cleanBullCandle &&
    bar.zone === 'GREEN' &&
    rsi >= 44 &&
    rsi <= 66 &&
    distPct < atrPercent * 1.25 &&
    macroTrend === 'BULLISH' &&
    adx.adx >= 18 &&
    adx.diPlus > adx.diMinus &&
    volumeRatio >= 0.85
  ) {
    if (!hasLongRoom) {
      blockReason = `Blocked BUY near historical resistance ($${resistance?.toFixed(2)}, ${roomToResPct.toFixed(2)}% room)`;
    } else {
      rawSignal = 'BUY';
      setupLabel = 'Trend Momentum LONG';
    }
  } else if (
    Number.isFinite(emaQuick) &&
    emaQuick < emaFast &&
    emaFast <= emaSlow &&
    belowEma200 &&
    cleanBearCandle &&
    bar.zone === 'RED' &&
    rsi >= 34 &&
    rsi <= 56 &&
    distPct > -atrPercent * 1.25 &&
    macroTrend === 'BEARISH' &&
    adx.adx >= 18 &&
    adx.diMinus > adx.diPlus &&
    volumeRatio >= 0.85
  ) {
    if (!hasShortRoom) {
      blockReason = `Blocked SELL near historical support ($${support?.toFixed(2)}, ${roomToSupPct.toFixed(2)}% room)`;
    } else {
      rawSignal = 'SELL';
      setupLabel = 'Trend Momentum SHORT';
    }
  }
  // Path 2: High-Volume EMA9 Momentum Flip
  else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaQuickPrev) &&
    lastCandle.close > emaQuick &&
    prevCandle.close <= emaQuickPrev &&
    aboveEma200 &&
    cleanBullCandle &&
    bar.zone === 'GREEN' &&
    rsi >= 42 &&
    rsi <= 62 &&
    macroTrend === 'BULLISH' &&
    volumeRatio >= 1.05 &&
    adx.adx >= 17
  ) {
    if (!hasLongRoom) {
      blockReason = `Blocked Momentum Flip BUY near resistance ($${resistance?.toFixed(2)})`;
    } else {
      rawSignal = 'BUY';
      setupLabel = 'Momentum Flip LONG';
    }
  } else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaQuickPrev) &&
    lastCandle.close < emaQuick &&
    prevCandle.close >= emaQuickPrev &&
    belowEma200 &&
    cleanBearCandle &&
    bar.zone === 'RED' &&
    rsi >= 38 &&
    rsi <= 58 &&
    macroTrend === 'BEARISH' &&
    volumeRatio >= 1.05 &&
    adx.adx >= 17
  ) {
    if (!hasShortRoom) {
      blockReason = `Blocked Momentum Flip SELL near support ($${support?.toFixed(2)})`;
    } else {
      rawSignal = 'SELL';
      setupLabel = 'Momentum Flip SHORT';
    }
  }
  // Path 3: Historical Trend Pullback Reclaim (EMA20/EMA50 trend wave bounce)
  else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaFast) &&
    Number.isFinite(emaSlow) &&
    emaFast > emaSlow &&
    aboveEma200 &&
    prevCandle.low <= emaFast * 1.0015 &&
    lastCandle.close > emaFast &&
    lastCandle.close > emaQuick &&
    cleanBullCandle &&
    bar.zone !== 'RED' &&
    rsi >= 43 &&
    rsi <= 62 &&
    macroTrend === 'BULLISH' &&
    adx.adx >= 18 &&
    adx.diPlus >= adx.diMinus &&
    volumeRatio >= 0.9
  ) {
    if (!hasLongRoom) {
      blockReason = `Blocked Pullback LONG near resistance ($${resistance?.toFixed(2)})`;
    } else {
      rawSignal = 'BUY';
      setupLabel = 'Pullback Reclaim LONG';
    }
  } else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaFast) &&
    Number.isFinite(emaSlow) &&
    emaFast < emaSlow &&
    belowEma200 &&
    prevCandle.high >= emaFast * 0.9985 &&
    lastCandle.close < emaFast &&
    lastCandle.close < emaQuick &&
    cleanBearCandle &&
    bar.zone !== 'GREEN' &&
    rsi >= 38 &&
    rsi <= 57 &&
    macroTrend === 'BEARISH' &&
    adx.adx >= 18 &&
    adx.diMinus >= adx.diPlus &&
    volumeRatio >= 0.9
  ) {
    if (!hasShortRoom) {
      blockReason = `Blocked Pullback SHORT near support ($${support?.toFixed(2)})`;
    } else {
      rawSignal = 'SELL';
      setupLabel = 'Pullback Reject SHORT';
    }
  }
  // Path 4: Historical Support / Resistance Snap-Back Reversal (Mean Reversion / V-Bounce)
  else if (
    (distPct < -atrPercent * 1.15 || prevDistPct < -atrPercent * 1.15) &&
    (cleanBullCandle || bullReversalCandle) &&
    rsi <= 41 &&
    volumeRatio >= 1.05 &&
    (!(macroTrend === 'BEARISH' && adx.adx > 26) || (bar.zone === 'GREEN' && bodyRatio >= 0.48 && volumeRatio >= 1.35))
  ) {
    if (!hasLongRoom) {
      blockReason = 'Blocked Snap-Back LONG — tight resistance overhead';
    } else {
      rawSignal = 'BUY';
      setupLabel = 'Support Snap-Back LONG';
    }
  } else if (
    (distPct > atrPercent * 1.15 || prevDistPct > atrPercent * 1.15) &&
    (cleanBearCandle || bearReversalCandle) &&
    rsi >= 59 &&
    volumeRatio >= 1.05 &&
    (!(macroTrend === 'BULLISH' && adx.adx > 26) || (bar.zone === 'RED' && bodyRatio >= 0.48 && volumeRatio >= 1.35))
  ) {
    if (!hasShortRoom) {
      blockReason = 'Blocked Snap-Back SHORT — tight support below';
    } else {
      rawSignal = 'SELL';
      setupLabel = 'Resistance Snap-Back SHORT';
    }
  }
  // Path 5: Fresh 5m Impulse Breakout / Breakdown (catches fast high-volume surges without chasing runaway blow-offs)
  else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaSlow) &&
    lastCandle.close > emaQuick &&
    lastCandle.close > emaFast &&
    lastCandle.close > emaSlow &&
    (prevCandle.close <= emaSlow || prevCandle.low <= emaFast * 1.001 || (macroTrend === 'BULLISH' && prevCandle.close <= emaQuick)) &&
    distPct < Math.max(2.2, atrPercent * (volumeRatio >= 1.8 ? 3.8 : 1.8)) &&
    cleanBullCandle &&
    bodyRatio >= 0.5 &&
    bar.zone === 'GREEN' &&
    volumeRatio >= (macroTrend === 'BEARISH' ? 1.55 : 1.2) &&
    adx.adx >= (macroTrend === 'BEARISH' ? 20 : 17) &&
    adx.diPlus > adx.diMinus &&
    rsi >= 42 &&
    rsi <= (volumeRatio >= 1.8 ? 76 : 66)
  ) {
    if (!hasLongRoom) {
      blockReason = `Blocked Impulse Breakout BUY near resistance ($${resistance?.toFixed(2)})`;
    } else {
      rawSignal = 'BUY';
      setupLabel = 'Impulse Breakout LONG';
    }
  } else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaSlow) &&
    lastCandle.close < emaQuick &&
    lastCandle.close < emaFast &&
    lastCandle.close < emaSlow &&
    (prevCandle.close >= emaSlow || prevCandle.high >= emaFast * 0.999 || (macroTrend === 'BEARISH' && prevCandle.close >= emaQuick)) &&
    distPct > -Math.max(2.2, atrPercent * (volumeRatio >= 1.8 ? 3.8 : 1.8)) &&
    cleanBearCandle &&
    bodyRatio >= 0.5 &&
    bar.zone === 'RED' &&
    volumeRatio >= (macroTrend === 'BULLISH' ? 1.55 : 1.2) &&
    adx.adx >= (macroTrend === 'BULLISH' ? 20 : 17) &&
    adx.diMinus > adx.diPlus &&
    rsi >= (volumeRatio >= 1.8 ? 18 : 32) &&
    rsi <= 58
  ) {
    if (!hasShortRoom) {
      blockReason = `Blocked Impulse Breakdown SELL near support ($${support?.toFixed(2)})`;
    } else {
      rawSignal = 'SELL';
      setupLabel = 'Impulse Breakdown SHORT';
    }
  }
  // Path 6: Early EMA9 + EMA20 Trend-Turn Reclaim / Loss (captures fast structural shifts before lagging EMA50/15m cross)
  else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaFast) &&
    lastCandle.close > emaQuick &&
    lastCandle.close > emaFast &&
    (prevCandle.close <= emaFast || prevCandle.low <= emaFast * 1.001) &&
    distPct < atrPercent * 1.65 &&
    cleanBullCandle &&
    bodyRatio >= 0.45 &&
    bar.zone === 'GREEN' &&
    volumeRatio >= 1.1 &&
    adx.adx >= 16 &&
    rsi >= 38 &&
    rsi <= 65 &&
    macroTrend !== 'BEARISH'
  ) {
    if (!hasLongRoom) {
      blockReason = `Blocked EMA20 Reclaim BUY near resistance ($${resistance?.toFixed(2)})`;
    } else {
      rawSignal = 'BUY';
      setupLabel = 'EMA20 Reclaim LONG';
    }
  } else if (
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaFast) &&
    lastCandle.close < emaQuick &&
    lastCandle.close < emaFast &&
    (prevCandle.close >= emaFast || prevCandle.high >= emaFast * 0.999) &&
    distPct > -atrPercent * 1.65 &&
    cleanBearCandle &&
    bodyRatio >= 0.45 &&
    bar.zone === 'RED' &&
    volumeRatio >= 1.1 &&
    adx.adx >= 16 &&
    rsi >= 35 &&
    rsi <= 62 &&
    macroTrend !== 'BULLISH'
  ) {
    if (!hasShortRoom) {
      blockReason = `Blocked EMA20 Breakdown SELL near support ($${support?.toFixed(2)})`;
    } else {
      rawSignal = 'SELL';
      setupLabel = 'EMA20 Breakdown SHORT';
    }
  }

  if (!rawSignal) {
    const directionalHint: SignalAction =
      lastCandle.close >= emaFast ? 'BUY' : 'SELL';
    const baseScore = scoreSetup({
      direction: directionalHint,
      macroTrend,
      emaQuick,
      emaFast,
      emaSlow,
      ema200,
      closePrice: lastCandle.close,
      adx,
      volumeRatio,
      zone: bar.zone,
      rsi,
      cleanCandle: directionalHint === 'BUY' ? cleanBullCandle : cleanBearCandle,
      strongBody: bodyRatio >= 0.45,
      hasClearRoom: directionalHint === 'BUY' ? hasLongRoom : hasShortRoom,
    });
    return { signal: null, score: baseScore, setupLabel: null, blockReason };
  }

  const score = scoreSetup({
    direction: rawSignal,
    macroTrend,
    emaQuick,
    emaFast,
    emaSlow,
    ema200,
    closePrice: lastCandle.close,
    adx,
    volumeRatio,
    zone: bar.zone,
    rsi,
    cleanCandle: rawSignal === 'BUY' ? cleanBullCandle || bullReversalCandle : cleanBearCandle || bearReversalCandle,
    strongBody: bodyRatio >= 0.45,
    hasClearRoom: rawSignal === 'BUY' ? hasLongRoom : hasShortRoom,
  });

  if (score < minScore) {
    return {
      signal: null,
      score,
      setupLabel,
      blockReason: `Filtered ${setupLabel} — confidence score ${score}/100 below ${minScore} threshold`,
    };
  }

  return { signal: rawSignal, score, setupLabel, blockReason: null };
}

function computeMacroTrendAt(
  closedMacro: KlineCandle[],
  cutoffTimeMs: number,
  fallbackFast: number,
  fallbackSlow: number,
  latestPrice?: number
): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
  // Find slice of closed macro candles up to cutoffTimeMs
  let count = 0;
  while (count < closedMacro.length && closedMacro[count].closeTime <= cutoffTimeMs) {
    count++;
  }
  if (count >= 25) {
    const macroCloses = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      macroCloses[i] = closedMacro[i].close;
    }
    const macroEma20 = computeEmaSeries(macroCloses, 20);
    const macroEma50 = computeEmaSeries(macroCloses, 50);
    const mLast = macroCloses[count - 1];
    const mEma20 = macroEma20[count - 1];
    const mEma20Prev = macroEma20[count - 2];
    const mEma50 = macroEma50[count - 1];
    const spotRef = latestPrice ?? mLast;

    if (Number.isFinite(mEma20) && Number.isFinite(mEma20Prev)) {
      const fastAboveSlow = !Number.isFinite(mEma50) || mEma20 >= mEma50 || spotRef > mEma50;
      const fastBelowSlow = !Number.isFinite(mEma50) || mEma20 <= mEma50 || spotRef < mEma50;
      if (mLast > mEma20 && mEma20 >= mEma20Prev && fastAboveSlow) {
        return spotRef < mEma20 * 0.9985 ? 'NEUTRAL' : 'BULLISH';
      }
      if (mLast < mEma20 && mEma20 <= mEma20Prev && fastBelowSlow) {
        return spotRef > mEma20 * 1.0015 ? 'NEUTRAL' : 'BEARISH';
      }
    }
    return 'NEUTRAL';
  }
  if (Number.isFinite(fallbackFast) && Number.isFinite(fallbackSlow)) {
    return fallbackFast > fallbackSlow ? 'BULLISH' : fallbackFast < fallbackSlow ? 'BEARISH' : 'NEUTRAL';
  }
  return 'NEUTRAL';
}

function runHistoricalBacktest(params: {
  closedKlines: KlineCandle[];
  closedMacro: KlineCandle[];
  indexToBar: Map<number, IndicatorBar>;
  emaQuickSeries: number[];
  emaFastSeries: number[];
  emaSlowSeries: number[];
  ema200Series: number[];
  rsiSeries: number[];
  atrSeries: number[];
  adxSeries: AdxPoint[];
  roundTripFeePct: number;
  feePercentPerSide: number;
  minTradableAtr: number;
}): HistoricalEdgeStats {
  const {
    closedKlines,
    closedMacro,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    rsiSeries,
    atrSeries,
    adxSeries,
    roundTripFeePct,
    feePercentPerSide,
    minTradableAtr,
  } = params;

  const endIdx = closedKlines.length - 2;
  const startIdx = Math.max(55, endIdx - 360);
  if (endIdx - startIdx < 30) {
    return {
      candlesAnalyzed: closedKlines.length,
      trades: 0,
      wins: 0,
      winRate: 0,
      netPnlPct: 0,
    };
  }

  let inPos = false;
  let side: PositionSide = 'LONG';
  let entryPrice = 0;
  let entryIdx = 0;
  let peakPrice = 0;
  let tier: ProfitLockTier = 0;
  let risk = buildAutoRisk(0.4, roundTripFeePct);

  let trades = 0;
  let wins = 0;
  let netPnlPct = 0;

  for (let i = startIdx; i <= endIdx; i++) {
    const candle = closedKlines[i];
    const bar = indexToBar.get(i);

    if (inPos) {
      const candlesHeld = i - entryIdx;
      const prevPeak = peakPrice;
      peakPrice = side === 'SHORT' ? Math.min(peakPrice, candle.low) : Math.max(peakPrice, candle.high);

      const slPrice =
        side === 'SHORT'
          ? entryPrice * (1 + risk.stopLossPercent / 100)
          : entryPrice * (1 - risk.stopLossPercent / 100);
      const tpPrice =
        side === 'SHORT'
          ? entryPrice * (1 - risk.takeProfitPercent / 100)
          : entryPrice * (1 + risk.takeProfitPercent / 100);

      const lockBefore = computeProfitLock({
        side,
        entryPrice,
        peakPrice: prevPeak,
        currentTier: tier,
        stopLossPercent: risk.stopLossPercent,
        trailingActivationPercent: risk.trailingActivationPercent,
        trailingCallbackPercent: risk.trailingCallbackPercent,
        feePercentPerSide,
      });

      let exitPrice: number | null = null;

      // Conservative intrabar check: SL checked first, then Trailing Lock, then TP
      const slHit = side === 'SHORT' ? candle.high >= slPrice : candle.low <= slPrice;
      const lockHit =
        lockBefore.tier >= 1 &&
        lockBefore.lockPrice !== null &&
        (side === 'SHORT' ? candle.high >= lockBefore.lockPrice : candle.low <= lockBefore.lockPrice);
      const tpHit = side === 'SHORT' ? candle.low <= tpPrice : candle.high >= tpPrice;

      if (slHit) {
        exitPrice = slPrice;
      } else if (lockHit && lockBefore.lockPrice !== null) {
        exitPrice = lockBefore.lockPrice;
      } else if (tpHit) {
        exitPrice = tpPrice;
      } else {
        const lockAfter = computeProfitLock({
          side,
          entryPrice,
          peakPrice,
          currentTier: tier,
          stopLossPercent: risk.stopLossPercent,
          trailingActivationPercent: risk.trailingActivationPercent,
          trailingCallbackPercent: risk.trailingCallbackPercent,
          feePercentPerSide,
        });
        tier = lockAfter.tier;
        const grossClosePct =
          side === 'SHORT'
            ? ((entryPrice - candle.close) / entryPrice) * 100
            : ((candle.close - entryPrice) / entryPrice) * 100;
        const netClosePct = grossClosePct - roundTripFeePct;
        const adverseZone =
          bar !== undefined &&
          ((side === 'LONG' && bar.zone === 'RED') || (side === 'SHORT' && bar.zone === 'GREEN'));

        if (netClosePct > 0.28 && adverseZone) {
          exitPrice = candle.close;
        } else if (
          candlesHeld >= 2 &&
          tier === 0 &&
          netClosePct <= -0.25 &&
          i >= 2 &&
          ((side === 'LONG' &&
            closedKlines[i - 1].close < closedKlines[i - 1].open &&
            candle.close < candle.open &&
            candle.close < emaFastSeries[i]) ||
            (side === 'SHORT' &&
              closedKlines[i - 1].close > closedKlines[i - 1].open &&
              candle.close > candle.open &&
              candle.close > emaFastSeries[i]))
        ) {
          exitPrice = candle.close;
        } else if (candlesHeld >= 18 && tier === 0 && (adverseZone || netClosePct <= 0.15)) {
          // Stale-trade time-decay exit: free capital when momentum stalls after 18 candles
          exitPrice = candle.close;
        }
      }

      if (exitPrice !== null) {
        const grossPct =
          side === 'SHORT'
            ? ((entryPrice - exitPrice) / entryPrice) * 100
            : ((exitPrice - entryPrice) / entryPrice) * 100;
        const tradeNetPct = grossPct - roundTripFeePct;
        trades += 1;
        if (tradeNetPct > 0) {
          wins += 1;
        }
        netPnlPct += tradeNetPct;
        inPos = false;
        continue;
      }
    }

    if (!inPos) {
      const ef = emaFastSeries[i];
      const es = emaSlowSeries[i];
      const e200 = ema200Series[i];
      let localMacro = computeMacroTrendAt(closedMacro, candle.closeTime, ef, es, candle.close);
      if (localMacro === 'NEUTRAL' && Number.isFinite(e200) && Number.isFinite(es)) {
        if (candle.close > e200 && ef > es) localMacro = 'BULLISH';
        else if (candle.close < e200 && ef < es) localMacro = 'BEARISH';
      }

      const candidate = evaluateCandleEntryAt({
        candles: closedKlines,
        index: i,
        indexToBar,
        emaQuickSeries,
        emaFastSeries,
        emaSlowSeries,
        ema200Series,
        rsiSeries,
        atrSeries,
        adxSeries,
        macroTrend: localMacro,
        minTradableAtr,
        minScore: 68,
      });

      if (candidate.signal) {
        inPos = true;
        side = candidate.signal === 'BUY' ? 'LONG' : 'SHORT';
        entryPrice = candle.close;
        entryIdx = i;
        peakPrice = candle.close;
        tier = 0;
        risk = buildAutoRisk(atrSeries[i], roundTripFeePct);
      }
    }
  }

  const winRate = trades > 0 ? Math.round((wins / trades) * 100) : 0;
  return {
    candlesAnalyzed: endIdx - startIdx + 1,
    trades,
    wins,
    winRate,
    netPnlPct: Number(netPnlPct.toFixed(2)),
  };
}

export function getMacroTimeframe(primary: CandleTimeframe): CandleTimeframe {
  if (primary === '1m') return '5m';
  if (primary === '3m' || primary === '5m') return '15m';
  if (primary === '15m' || primary === '30m') return '1h';
  return '4h';
}

/**
 * Institutional Multi-Factor Autonomous Quant Evaluation:
 * Inspects deep historical candles (up to 320 primary + 120 macro),
 * ADX(14) trend strength, Volume SMA(20), Swing Support/Resistance headroom,
 * Bill Williams AO/AC acceleration zones, EMA(9/20/50/200), and walk-forward
 * historical backtest edge before approving any BUY or SELL order.
 */
export function evaluateBillWilliamsSignals(
  symbol: string,
  timeframe: CandleTimeframe,
  rawKlines: KlineCandle[],
  macroKlines: KlineCandle[] = [],
  feePercentPerSide = 0.05,
  nowMs = Date.now()
): IndicatorSnapshot {
  const closedKlines = rawKlines.filter((k) => k.closeTime <= nowMs);
  if (closedKlines.length < 55) {
    throw new Error(
      `Need at least 55 closed ${timeframe} candles for autonomous multi-filter evaluation (got ${closedKlines.length})`
    );
  }

  const { bars, indexToBar } = computeSeries(closedKlines);
  if (bars.length < 2) {
    throw new Error('Insufficient valid Bill Williams indicator bars');
  }

  const latestIdx = closedKlines.length - 1;
  const latest = bars[bars.length - 1];
  const previous = bars[bars.length - 2];

  const closes = closedKlines.map((k) => k.close);
  const emaQuickSeries = computeEmaSeries(closes, 9);
  const emaFastSeries = computeEmaSeries(closes, 20);
  const emaSlowSeries = computeEmaSeries(closes, 50);
  const ema200Series = computeEmaSeries(closes, 200);
  const rsiSeries = computeRsiSeries(closes, 14);
  const atrSeries = computeAtrPercentSeries(closedKlines, 14);
  const adxSeries = computeAdxSeries(closedKlines, 14);

  const emaQuick = emaQuickSeries[latestIdx];
  const emaFast = emaFastSeries[latestIdx];
  const emaSlow = emaSlowSeries[latestIdx];
  const ema200 = ema200Series[latestIdx];
  const rsi = rsiSeries[latestIdx];
  const atrPercent = atrSeries[latestIdx];
  const adxPoint = adxSeries[latestIdx] || { adx: 0, diPlus: 0, diMinus: 0 };
  const volumeRatio = computeVolumeRatioAt(closedKlines, latestIdx, 20);
  const { support: supportLevel, resistance: resistanceLevel } = computeSupportResistance(
    closedKlines,
    latestIdx,
    64
  );

  // Macro higher-timeframe trend alignment (EMA20 + EMA50 + slope + live break guard)
  const closedMacro = macroKlines.filter((k) => k.closeTime <= nowMs);
  const macroTimeframe = getMacroTimeframe(timeframe);
  const lastCandle = closedKlines[latestIdx];
  const lastRaw = rawKlines[rawKlines.length - 1];
  const liveSpotPrice = lastRaw && lastRaw.closeTime > nowMs ? lastRaw.close : lastCandle.close;
  let macroTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (closedMacro.length >= 25) {
    const macroCloses = closedMacro.map((k) => k.close);
    const macroEma20 = computeEmaSeries(macroCloses, 20);
    const macroEma50 = computeEmaSeries(macroCloses, 50);
    const mLast = macroCloses[macroCloses.length - 1];
    const mEma20 = macroEma20[macroEma20.length - 1];
    const mEma20Prev = macroEma20[macroEma20.length - 2];
    const mEma50 = macroEma50[macroEma50.length - 1];

    if (Number.isFinite(mEma20) && Number.isFinite(mEma20Prev)) {
      const fastAboveSlow = !Number.isFinite(mEma50) || mEma20 >= mEma50 || liveSpotPrice > mEma50;
      const fastBelowSlow = !Number.isFinite(mEma50) || mEma20 <= mEma50 || liveSpotPrice < mEma50;
      if (mLast > mEma20 && mEma20 >= mEma20Prev && fastAboveSlow) {
        macroTrend = liveSpotPrice < mEma20 * 0.9985 ? 'NEUTRAL' : 'BULLISH';
      } else if (mLast < mEma20 && mEma20 <= mEma20Prev && fastBelowSlow) {
        macroTrend = liveSpotPrice > mEma20 * 1.0015 ? 'NEUTRAL' : 'BEARISH';
      }
    }
  } else if (Number.isFinite(emaFast) && Number.isFinite(emaSlow)) {
    macroTrend = emaFast > emaSlow ? 'BULLISH' : emaFast < emaSlow ? 'BEARISH' : 'NEUTRAL';
  }

  const roundTripFeePct = Math.max(0.02, feePercentPerSide * 2);
  const minTradableAtr = Math.max(0.14, roundTripFeePct * 1.35);
  const autoRisk = buildAutoRisk(atrPercent, roundTripFeePct);

  let regime: MarketRegime = 'CHOPPY';
  if (atrPercent >= minTradableAtr) {
    if (lastCandle.close > emaFast && emaFast >= emaSlow && adxPoint.adx >= 16) {
      regime = 'TRENDING_UP';
    } else if (lastCandle.close < emaFast && emaFast <= emaSlow && adxPoint.adx >= 16) {
      regime = 'TRENDING_DOWN';
    } else {
      regime = 'CHOPPY';
    }
  } else {
    regime = 'LOW_VOLATILITY';
  }

  const historicalStats = runHistoricalBacktest({
    closedKlines,
    closedMacro,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    rsiSeries,
    atrSeries,
    adxSeries,
    roundTripFeePct,
    feePercentPerSide,
    minTradableAtr,
  });

  const candidate = evaluateCandleEntryAt({
    candles: closedKlines,
    index: latestIdx,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    rsiSeries,
    atrSeries,
    adxSeries,
    macroTrend,
    minTradableAtr,
    minScore: 68,
  });

  const poorHistoricalEdge =
    historicalStats.trades >= 3 &&
    (historicalStats.winRate < 46 || (historicalStats.winRate <= 52 && historicalStats.netPnlPct <= -0.25));

  let pendingSignal: SignalAction | null = candidate.signal;
  let signalScore = candidate.score;
  let decisionNote: string;

  // Guard against entering late on a closed-candle signal when the current forming candle has already reversed
  let staleReversalReason: string | null = null;
  if (pendingSignal && lastRaw && lastRaw.closeTime > nowMs && lastCandle.close > 0) {
    if (pendingSignal === 'SELL') {
      const bouncedAboveClose = ((lastRaw.close - lastCandle.close) / lastCandle.close) * 100 >= 0.09;
      const bouncedOffWick =
        lastRaw.close > lastRaw.open &&
        lastRaw.low > 0 &&
        ((lastRaw.close - lastRaw.low) / lastRaw.low) * 100 >= 0.14 &&
        lastRaw.close >= lastCandle.close;
      if (bouncedAboveClose || bouncedOffWick) {
        staleReversalReason = `Skipped stale SHORT (${candidate.setupLabel}) — live price bouncing up off low`;
        pendingSignal = null;
      }
    } else if (pendingSignal === 'BUY') {
      const droppedBelowClose = ((lastCandle.close - lastRaw.close) / lastCandle.close) * 100 >= 0.09;
      const droppedOffWick =
        lastRaw.close < lastRaw.open &&
        lastRaw.high > 0 &&
        ((lastRaw.high - lastRaw.close) / lastRaw.high) * 100 >= 0.14 &&
        lastRaw.close <= lastCandle.close;
      if (droppedBelowClose || droppedOffWick) {
        staleReversalReason = `Skipped stale LONG (${candidate.setupLabel}) — live price pulling back from high`;
        pendingSignal = null;
      }
    }
  }

  if (staleReversalReason) {
    decisionNote = `${staleReversalReason} (ADX ${adxPoint.adx.toFixed(0)} · Vol ${volumeRatio.toFixed(2)}x).`;
  } else if (pendingSignal && poorHistoricalEdge && signalScore < 92) {
    pendingSignal = null;
    decisionNote = `Historical Guard blocked ${candidate.setupLabel}: ${symbol} old candles show ${historicalStats.winRate}% win rate (${historicalStats.netPnlPct}% net across ${historicalStats.trades} setups).`;
  } else if (pendingSignal) {
    decisionNote = `${candidate.setupLabel} (Score ${signalScore}/100 · ADX ${adxPoint.adx.toFixed(0)} · Vol ${volumeRatio.toFixed(2)}x · ${macroTimeframe} ${macroTrend}${
      historicalStats.trades > 0 ? ` · Hist ${historicalStats.winRate}% win` : ''
    }).`;
  } else if (candidate.blockReason) {
    decisionNote = `${candidate.blockReason} (Score ${signalScore}/100 · ADX ${adxPoint.adx.toFixed(0)} · Vol ${volumeRatio.toFixed(2)}x).`;
  } else {
    decisionNote = `Inspecting ${closedKlines.length} candles (${regime}, Score ${signalScore}/100, ADX ${adxPoint.adx.toFixed(0)}, Vol ${volumeRatio.toFixed(2)}x, RSI ${rsi.toFixed(1)}).`;
  }

  // Live forming candle confirmation (catches trend continuations + strong EMA9/EMA20 breakouts)
  let formingCloseTime: number | null = null;
  let formingOpenPrice: number | null = null;
  let formingClosePrice: number | null = null;
  let formingZone: ZoneColor | null = null;
  let liveSignal: SignalAction | null = null;

  if (lastRaw && lastRaw.closeTime > nowMs) {
    formingCloseTime = lastRaw.closeTime;
    formingOpenPrice = lastRaw.open;
    formingClosePrice = lastRaw.close;
    const allBars = computeSeries(rawKlines).bars;
    if (allBars.length > 0) {
      formingZone = allBars[allBars.length - 1].zone;
    }

    const elapsedMs = nowMs - lastRaw.openTime;
    const liveBodyPct = lastRaw.open > 0 ? (Math.abs(lastRaw.close - lastRaw.open) / lastRaw.open) * 100 : 0;
    const minLiveBodyPct = Math.max(0.08, atrPercent * 0.35);
    const liveUpperWick = lastRaw.high - Math.max(lastRaw.open, lastRaw.close);
    const liveLowerWick = Math.min(lastRaw.open, lastRaw.close) - lastRaw.low;
    const liveBodyAbs = Math.abs(lastRaw.close - lastRaw.open);
    const projectedVolRatio =
      elapsedMs > 10_000
        ? Math.max(volumeRatio, computeVolumeRatioAt([...closedKlines, lastRaw], closedKlines.length, 20))
        : volumeRatio;

    if (
      atrPercent >= minTradableAtr &&
      elapsedMs >= 40_000 &&
      liveBodyPct >= minLiveBodyPct &&
      adxPoint.adx >= 16 &&
      !poorHistoricalEdge
    ) {
      const strongLiveBullBreak =
        lastRaw.close > emaQuick &&
        lastRaw.close > emaFast &&
        liveBodyPct >= Math.max(0.18, atrPercent * 0.55) &&
        projectedVolRatio >= 0.9;
      const strongLiveBearBreak =
        lastRaw.close < emaQuick &&
        lastRaw.close < emaFast &&
        liveBodyPct >= Math.max(0.18, atrPercent * 0.55) &&
        projectedVolRatio >= 0.9;

      if (
        lastRaw.close > lastRaw.open &&
        formingZone === 'GREEN' &&
        Number.isFinite(emaQuick) &&
        lastRaw.close > emaQuick &&
        (lastRaw.close > emaFast || (macroTrend === 'BULLISH' && projectedVolRatio >= 1.1)) &&
        ((emaFast >= emaSlow * 0.999 && macroTrend !== 'BEARISH' && adxPoint.diPlus >= adxPoint.diMinus) ||
          (strongLiveBullBreak && macroTrend !== 'BEARISH')) &&
        liveUpperWick <= liveBodyAbs * 0.55 &&
        rsi <= (adxPoint.adx >= 22 ? 80 : 72) &&
        (resistanceLevel === null ||
          lastRaw.close >= resistanceLevel ||
          projectedVolRatio >= 1.35 ||
          ((resistanceLevel - lastRaw.close) / lastRaw.close) * 100 >= Math.max(0.24, atrPercent * 0.55))
      ) {
        const liveScore = scoreSetup({
          direction: 'BUY',
          macroTrend,
          emaQuick,
          emaFast,
          emaSlow,
          ema200,
          closePrice: lastRaw.close,
          adx: adxPoint,
          volumeRatio: projectedVolRatio,
          zone: 'GREEN',
          rsi,
          cleanCandle: true,
          strongBody: true,
          hasClearRoom: true,
        });
        if (liveScore >= 64) {
          liveSignal = 'BUY';
          signalScore = Math.max(signalScore, liveScore);
        }
      } else if (
        lastRaw.close < lastRaw.open &&
        formingZone === 'RED' &&
        Number.isFinite(emaQuick) &&
        lastRaw.close < emaQuick &&
        (lastRaw.close < emaFast || (macroTrend === 'BEARISH' && projectedVolRatio >= 1.1)) &&
        ((emaFast <= emaSlow * 1.001 && macroTrend !== 'BULLISH' && adxPoint.diMinus >= adxPoint.diPlus) ||
          (strongLiveBearBreak && macroTrend !== 'BULLISH')) &&
        liveLowerWick <= liveBodyAbs * 0.55 &&
        rsi >= (adxPoint.adx >= 22 ? 12 : 26) &&
        (supportLevel === null ||
          lastRaw.close <= supportLevel ||
          projectedVolRatio >= 1.35 ||
          ((lastRaw.close - supportLevel) / lastRaw.close) * 100 >= Math.max(0.24, atrPercent * 0.55))
      ) {
        const liveScore = scoreSetup({
          direction: 'SELL',
          macroTrend,
          emaQuick,
          emaFast,
          emaSlow,
          ema200,
          closePrice: lastRaw.close,
          adx: adxPoint,
          volumeRatio: projectedVolRatio,
          zone: 'RED',
          rsi,
          cleanCandle: true,
          strongBody: true,
          hasClearRoom: true,
        });
        if (liveScore >= 64) {
          liveSignal = 'SELL';
          signalScore = Math.max(signalScore, liveScore);
        }
      }
    }
  }

  // Build candlestick series (last 90 closed candles + live forming candle)
  const chartCandles: ChartCandle[] = [];
  const startIdx = Math.max(0, closedKlines.length - 90);
  for (let i = startIdx; i < closedKlines.length; i++) {
    const k = closedKlines[i];
    const ef = emaFastSeries[i];
    const es = emaSlowSeries[i];
    chartCandles.push({
      time: Math.floor(k.openTime / 1000),
      open: k.open,
      high: k.high,
      low: k.low,
      close: k.close,
      emaFast: Number.isFinite(ef) ? Number(ef.toFixed(4)) : undefined,
      emaSlow: Number.isFinite(es) ? Number(es.toFixed(4)) : undefined,
    });
  }
  if (lastRaw && lastRaw.closeTime > nowMs) {
    const lastClosedOpenSec = chartCandles.length > 0 ? chartCandles[chartCandles.length - 1].time : 0;
    const formingOpenSec = Math.floor(lastRaw.openTime / 1000);
    if (formingOpenSec > lastClosedOpenSec) {
      chartCandles.push({
        time: formingOpenSec,
        open: lastRaw.open,
        high: lastRaw.high,
        low: lastRaw.low,
        close: lastRaw.close,
      });
    }
  }

  return {
    symbol,
    timeframe,
    macroTimeframe,
    currentZone: latest.zone,
    previousZone: previous.zone,
    ao: latest.ao,
    ac: latest.ac,
    rsi,
    atrPercent,
    adx: adxPoint.adx,
    volumeRatio,
    signalScore,
    supportLevel: supportLevel !== null ? Number(supportLevel.toFixed(4)) : null,
    resistanceLevel: resistanceLevel !== null ? Number(resistanceLevel.toFixed(4)) : null,
    historicalStats,
    emaFast: Number.isFinite(emaFast) ? Number(emaFast.toFixed(4)) : latest.closePrice,
    emaSlow: Number.isFinite(emaSlow) ? Number(emaSlow.toFixed(4)) : latest.closePrice,
    macroTrend,
    regime,
    autoRisk,
    decisionNote,
    lastClosedPrice: latest.closePrice,
    lastCandleCloseTime: latest.closeTime,
    pendingSignal,
    liveSignal,
    formingCloseTime,
    formingOpenPrice,
    formingClosePrice,
    formingZone,
    recentBars: bars.slice(-16),
    chartCandles,
    evaluatedAt: new Date(nowMs).toISOString(),
    error: null,
  };
}
