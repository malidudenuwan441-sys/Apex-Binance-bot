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

function computeVolumeRatioAt(candles: KlineCandle[], index: number, period = 12): number {
  const win = Math.min(period, index);
  if (win < 6) {
    return 1;
  }
  const slice: number[] = [];
  for (let i = index - win; i < index; i++) {
    slice.push(candles[i].volume);
  }
  slice.sort((a, b) => a - b);
  // Drop top 2 outlier volume spikes so a single liquidation/news spike does not starve entries for hours
  const trimCount = Math.max(4, slice.length - 2);
  let sum = 0;
  for (let i = 0; i < trimCount; i++) {
    sum += slice[i];
  }
  const avg = sum / trimCount;
  if (avg <= 0) {
    return 1;
  }
  return Number((candles[index].volume / avg).toFixed(2));
}

function computeVwapSeries(candles: KlineCandle[]): number[] {
  const out: number[] = new Array(candles.length).fill(Number.NaN);
  if (candles.length === 0) {
    return out;
  }

  let dayKey = Math.floor(candles[0].openTime / 86_400_000);
  let dayStartIdx = 0;
  let cumPv = 0;
  let cumVol = 0;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const currentDay = Math.floor(c.openTime / 86_400_000);
    if (currentDay !== dayKey) {
      dayKey = currentDay;
      dayStartIdx = i;
      cumPv = 0;
      cumVol = 0;
    }

    const typical = (c.high + c.low + c.close) / 3;
    const vol = Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0;
    cumPv += typical * vol;
    cumVol += vol;

    const candlesInSession = i - dayStartIdx + 1;
    if (candlesInSession >= 12 && cumVol > 0) {
      out[i] = cumPv / cumVol;
    } else {
      // Early UTC session (< 12 candles): smooth with trailing 24-candle rolling VWAP
      const winStart = Math.max(0, i - 23);
      let rollPv = 0;
      let rollVol = 0;
      for (let j = winStart; j <= i; j++) {
        const wc = candles[j];
        const wTyp = (wc.high + wc.low + wc.close) / 3;
        const wVol = Number.isFinite(wc.volume) && wc.volume > 0 ? wc.volume : 0;
        rollPv += wTyp * wVol;
        rollVol += wVol;
      }
      out[i] = rollVol > 0 ? rollPv / rollVol : c.close;
    }
  }

  return out;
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

function buildAutoRisk(
  atrPercent: number,
  roundTripFeePct: number,
  timeframe: CandleTimeframe = '5m'
): AutoRiskProfile {
  const tfSlBounds: Record<CandleTimeframe, [number, number, number]> = {
    '1m': [1.55, 0.42, 0.78],
    '3m': [1.55, 0.48, 0.92],
    '5m': [1.55, 0.56, 1.05],
    '15m': [1.50, 0.85, 1.85],
    '30m': [1.40, 1.00, 1.95],
    '1h': [1.20, 1.15, 2.15],
    '4h': [1.10, 1.35, 2.60],
  };
  const [atrMult, minSl, maxSl] = tfSlBounds[timeframe] ?? tfSlBounds['5m'];
  const stopLossPercent = Number(clamp(atrPercent * atrMult, minSl, maxSl).toFixed(2));
  const trailActMult = timeframe === '30m' ? 1.02 : 0.90;
  const trailCbMult = timeframe === '30m' ? 0.42 : 0.36;
  const trailingActivationPercent = Number(
    clamp(Math.max(stopLossPercent * trailActMult, roundTripFeePct * 5.2), 0.58, Math.max(1.10, stopLossPercent * 1.22)).toFixed(2)
  );
  const takeProfitPercent = Number(clamp(Math.max(stopLossPercent * 3.0, atrPercent * 4.0), 1.80, 6.5).toFixed(2));
  const trailingCallbackPercent = Number(
    clamp(Math.max(atrPercent * 0.55, stopLossPercent * trailCbMult), 0.26, 0.80).toFixed(2)
  );
  return {
    stopLossPercent,
    partialTakeProfitPercent: 0,
    takeProfitPercent,
    trailingActivationPercent,
    trailingCallbackPercent,
  };
}

function scoreSetup(params: {
  direction: SignalAction;
  macroTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  emaQuick: number;
  emaFast: number;
  emaSlow: number;
  ema200: number;
  vwap?: number;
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
    vwap,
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

  // 2. EMA Stack, 200 Anchor & Intraday VWAP Alignment (max 19)
  if (direction === 'BUY') {
    if (emaQuick > emaFast && emaFast >= emaSlow) score += 11;
    else if (closePrice > emaFast) score += 6;
    if (!Number.isFinite(ema200) || closePrice > ema200) score += 4;
    if (vwap !== undefined && Number.isFinite(vwap) && vwap > 0) {
      if (closePrice >= vwap) score += 4;
      else if (closePrice < vwap * 0.997) score -= 4;
    }
  } else {
    if (emaQuick < emaFast && emaFast <= emaSlow) score += 11;
    else if (closePrice < emaFast) score += 6;
    if (!Number.isFinite(ema200) || closePrice < ema200) score += 4;
    if (vwap !== undefined && Number.isFinite(vwap) && vwap > 0) {
      if (closePrice <= vwap) score += 4;
      else if (closePrice > vwap * 1.003) score -= 4;
    }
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

  // 7. RSI Sweet Spot (max 10 — rewards strong trend continuations when ADX + macro align)
  if (direction === 'BUY') {
    if (rsi >= 45 && rsi <= 65) score += 10;
    else if (rsi <= 38) score += 9;
    else if (rsi > 65 && rsi <= 76 && adx.adx >= 20 && macroTrend === 'BULLISH') score += 8;
    else if (rsi >= 39 && rsi <= 68) score += 6;
  } else {
    if (rsi >= 35 && rsi <= 55) score += 10;
    else if (rsi >= 62) score += 9;
    else if (rsi >= 24 && rsi < 35 && adx.adx >= 20 && macroTrend === 'BEARISH') score += 8;
    else if (rsi >= 32 && rsi <= 61) score += 6;
  }

  return clamp(Math.round(score), 0, 100);
}

function evaluateCandleEntryAt(params: {
  timeframe: CandleTimeframe;
  candles: KlineCandle[];
  index: number;
  indexToBar: Map<number, IndicatorBar>;
  emaQuickSeries: number[];
  emaFastSeries: number[];
  emaSlowSeries: number[];
  ema200Series: number[];
  vwapSeries: number[];
  rsiSeries: number[];
  atrSeries: number[];
  adxSeries: AdxPoint[];
  macroTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  minTradableAtr: number;
  minScore?: number;
}): SignalCandidate {
  const {
    timeframe,
    candles,
    index,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    vwapSeries,
    rsiSeries,
    atrSeries,
    adxSeries,
    macroTrend,
    minTradableAtr,
    minScore = 74,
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
  const vwap = vwapSeries[index];
  const rsi = rsiSeries[index];
  const atrPercent = atrSeries[index];
  const adx = adxSeries[index] || { adx: 0, diPlus: 0, diMinus: 0 };
  const volumeRatio = computeVolumeRatioAt(candles, index);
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
  const distQuickPct =
    Number.isFinite(emaQuick) && emaQuick > 0 ? ((lastCandle.close - emaQuick) / emaQuick) * 100 : 0;
  const prevDistPct =
    Number.isFinite(emaFastPrev) && emaFastPrev > 0 ? ((prevCandle.close - emaFastPrev) / emaFastPrev) * 100 : 0;

  const minRoomPct = Math.max(0.28, atrPercent * 0.65);
  const roomToResPct =
    resistance !== null && lastCandle.close > 0
      ? ((resistance - lastCandle.close) / lastCandle.close) * 100
      : 99;
  const roomToSupPct =
    support !== null && lastCandle.close > 0 ? ((lastCandle.close - support) / lastCandle.close) * 100 : 99;

  const hardMinRoomPct = 0.16;
  const hasLongRoom =
    roomToResPct >= minRoomPct ||
    (roomToResPct >= hardMinRoomPct &&
      (volumeRatio >= 1.35 ||
        (adx.adx >= 25 && volumeRatio >= 1.15) ||
        (macroTrend === 'BULLISH' &&
          bodyRatio >= 0.65 &&
          volumeRatio >= 1.2 &&
          roomToResPct >= minRoomPct * 0.4)));
  const hasShortRoom =
    roomToSupPct >= minRoomPct ||
    (roomToSupPct >= hardMinRoomPct &&
      (volumeRatio >= 1.35 ||
        (adx.adx >= 25 && volumeRatio >= 1.15) ||
        (macroTrend === 'BEARISH' &&
          bodyRatio >= 0.65 &&
          volumeRatio >= 1.2 &&
          roomToSupPct >= minRoomPct * 0.4)));

  let rawSignal: SignalAction | null = null;
  let setupLabel: string | null = null;
  let blockReason: string | null = null;

  const adxPrevPoint = adxSeries[Math.max(0, index - 1)] || adx;
  const adxRising = adx.adx >= adxPrevPoint.adx - 0.5;
  const diBullSlope =
    adx.diPlus > adx.diMinus || (adx.diPlus >= adxPrevPoint.diPlus + 2.0 && adx.diPlus >= adx.diMinus * 0.9);
  const diBearSlope =
    adx.diMinus > adx.diPlus || (adx.diMinus >= adxPrevPoint.diMinus + 2.0 && adx.diMinus >= adx.diPlus * 0.9);

  const aboveEma200 = !Number.isFinite(ema200) || lastCandle.close >= ema200;
  const belowEma200 = !Number.isFinite(ema200) || lastCandle.close <= ema200;
  const emaFast3Ago = index >= 3 ? emaFastSeries[index - 3] : Number.NaN;
  const emaFastSlopePct =
    Number.isFinite(emaFast) && Number.isFinite(emaFast3Ago) && emaFast3Ago > 0
      ? ((emaFast - emaFast3Ago) / emaFast3Ago) * 100
      : 0;
  const maxHighTfReclaimAtr = timeframe === '15m' || timeframe === '30m' ? 1.55 : 2.65;
  const trendRsiFloor = adx.adx >= 18 ? 30 : 36;
  const trendRsiCeil = adx.adx >= 18 ? 69 : 63;
  const candleMovePct =
    lastCandle.open > 0 ? (Math.abs(lastCandle.close - lastCandle.open) / lastCandle.open) * 100 : 0;
  const notBlowOffVol =
    volumeRatio <= 3.5 &&
    !(volumeRatio > 2.2 && candleMovePct > Math.max(0.7, atrPercent * 2.1)) &&
    !(volumeRatio > 2.4 && bodyRatio < 0.45);

  const isFastStructureTf = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';

  let recentBlowOffBull = false;
  let recentBlowOffBear = false;
  let recentBlowOffTopSpike = false;
  for (let j = Math.max(1, index - 4); j < index; j++) {
    const b = candles[j];
    const vr = computeVolumeRatioAt(candles, j);
    const bMovePct = b.open > 0 ? (Math.abs(b.close - b.open) / b.open) * 100 : 0;
    if (vr >= 3.5 && bMovePct >= atrPercent * 1.6) {
      if (b.close > b.open) recentBlowOffBull = true;
      else if (b.close < b.open) recentBlowOffBear = true;
    }
    if (j >= index - 3) {
      const bRange = Math.max(0, b.high - b.low);
      const bUpperWick = b.high - Math.max(b.open, b.close);
      if (
        vr >= 4.0 &&
        bRange > 0 &&
        bUpperWick / bRange >= 0.28 &&
        lastCandle.close < b.close &&
        lastCandle.high < b.high
      ) {
        recentBlowOffTopSpike = true;
      }
    }
  }

  // Post-Pump Blow-Off Top Reversal SHORT: catches parabolic exhaustion drops within candles 2-3
  const twoConsecutiveLowerReds =
    lastCandle.close < lastCandle.open &&
    prevCandle.close < prevCandle.open &&
    lastCandle.close < prevCandle.close;

  if (
    recentBlowOffTopSpike &&
    twoConsecutiveLowerReds &&
    !recentBlowOffBear &&
    adx.adx >= 20 &&
    rsi >= 60 &&
    volumeRatio >= 1.0
  ) {
    if (!hasShortRoom) {
      blockReason = `Blocked Blow-Off Reversal SELL near support ($${support?.toFixed(2)})`;
    } else {
      rawSignal = 'SELL';
      setupLabel = 'Blow-Off Top Reversal SHORT';
    }
  }
  // Path 4: Historical Support / Resistance Snap-Back Reversal (Mean Reversion / V-Bounce)
  else if (
    !recentBlowOffBull &&
    (distPct < -atrPercent * 1.15 || prevDistPct < -atrPercent * 1.15) &&
    cleanBullCandle &&
    bar.zone !== 'RED' &&
    rsi <= 40 &&
    volumeRatio >= 1.1 &&
    (!(macroTrend === 'BEARISH' && adx.adx > 26) || (bar.zone === 'GREEN' && bodyRatio >= 0.48 && volumeRatio >= 1.35))
  ) {
    if (!hasLongRoom) {
      blockReason = 'Blocked Snap-Back LONG — tight resistance overhead';
    } else {
      rawSignal = 'BUY';
      setupLabel = 'Support Snap-Back LONG';
    }
  } else if (
    notBlowOffVol &&
    !recentBlowOffBear &&
    (distPct > atrPercent * 1.15 || prevDistPct > atrPercent * 1.15) &&
    cleanBearCandle &&
    bodyRatio >= 0.5 &&
    bar.zone === 'RED' &&
    macroTrend !== 'BULLISH' &&
    rsi >= 64 &&
    volumeRatio >= 1.25
  ) {
    if (!hasShortRoom) {
      blockReason = 'Blocked Snap-Back SHORT — tight support below';
    } else {
      rawSignal = 'SELL';
      setupLabel = 'Resistance Snap-Back SHORT';
    }
  }
  // Path 7: EMA20 Structure Reclaim LONG & SHORT (strict macro + EMA50/200 + zone alignment across all timeframes)
  else if (
    notBlowOffVol &&
    !recentBlowOffBull &&
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaFast) &&
    Number.isFinite(emaFastPrev) &&
    lastCandle.close > emaFast &&
    prevCandle.close <= emaFastPrev &&
    lastCandle.close > emaQuick &&
    (!Number.isFinite(emaSlow) || lastCandle.close > emaSlow) &&
    aboveEma200 &&
    cleanBullCandle &&
    bar.zone === 'GREEN' &&
    macroTrend === 'BULLISH' &&
    adx.adx >= 18 &&
    adx.diPlus > adx.diMinus &&
    volumeRatio >= 1.15 &&
    rsi >= 44 &&
    rsi <= 64 &&
    distPct < atrPercent * 1.5
  ) {
    if (!hasLongRoom) {
      blockReason = `Blocked Structure Reclaim BUY near resistance ($${resistance?.toFixed(2)})`;
    } else {
      rawSignal = 'BUY';
      setupLabel = 'EMA20 Structure Reclaim LONG';
    }
  } else if (
    notBlowOffVol &&
    !recentBlowOffBear &&
    Number.isFinite(emaQuick) &&
    Number.isFinite(emaFast) &&
    Number.isFinite(emaFastPrev) &&
    lastCandle.close < emaFast &&
    prevCandle.close >= emaFastPrev &&
    lastCandle.close < emaQuick &&
    (!Number.isFinite(emaSlow) || lastCandle.close < emaSlow) &&
    belowEma200 &&
    cleanBearCandle &&
    bar.zone === 'RED' &&
    macroTrend === 'BEARISH' &&
    adx.adx >= 18 &&
    adx.diMinus > adx.diPlus &&
    volumeRatio >= (isFastStructureTf ? 1.15 : 1.50) &&
    (isFastStructureTf || (emaFastSlopePct >= -0.02 && atrPercent <= maxHighTfReclaimAtr)) &&
    rsi >= 35 &&
    rsi <= 56 &&
    distPct > -atrPercent * 1.5
  ) {
    if (!hasShortRoom) {
      blockReason = `Blocked Structure Reclaim SELL near support ($${support?.toFixed(2)})`;
    } else {
      rawSignal = 'SELL';
      setupLabel = 'EMA20 Structure Reclaim SHORT';
    }
  }

  // Trend Continuation Setups: EMA9 Pullback LONG & Engulfing (<= 5m), EMA9 Dip Continuation SHORT (all timeframes)
  const isFastContinuationTf = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
  const prev2Candle = candles[index - 2];
  const prevRange = Math.max(0, prevCandle.high - prevCandle.low);
  const prevIsPauseDoji =
    prevRange > 0 && Math.abs(prevCandle.close - prevCandle.open) / prevRange <= 0.18;
  const hadRecentBearPullback =
    prevCandle.close > prevCandle.open ||
    (prev2Candle !== undefined && prev2Candle.close > prev2Candle.open) ||
    (prevIsPauseDoji && adx.adx >= 18 && bar.zone === 'RED' && bodyRatio >= 0.6 && volumeRatio >= 1.15);
  const hadRecentBullPullback =
    prevCandle.close < prevCandle.open ||
    (prev2Candle !== undefined && prev2Candle.close < prev2Candle.open) ||
    (prevIsPauseDoji && adx.adx >= 18 && bar.zone === 'GREEN' && bodyRatio >= 0.6 && volumeRatio >= 1.15);
  const isMidTf = timeframe === '15m' || timeframe === '30m';
  const bullTrendRsiMax =
    adx.adx >= 24 && macroTrend === 'BULLISH' && aboveEma200 ? (isMidTf ? 70 : 66) : 62;
  const bearTrendRsiMin = isFastContinuationTf ? (adx.adx >= 20 ? 31 : 35) : 33;
  const highTfLongAligned =
    isFastContinuationTf || (aboveEma200 && atrPercent <= maxHighTfReclaimAtr);
  const bullContZoneOk =
    bar.zone === 'GREEN' ||
    (isMidTf && bar.zone === 'GREY' && adx.adx >= 26 && bodyRatio >= 0.56 && volumeRatio >= 1.05);

  if (!rawSignal) {
    if (
      highTfLongAligned &&
      notBlowOffVol &&
      !recentBlowOffBull &&
      macroTrend === 'BULLISH' &&
      Number.isFinite(emaQuick) &&
      Number.isFinite(emaFast) &&
      Number.isFinite(emaSlow) &&
      emaQuick > emaFast &&
      emaFast >= emaSlow &&
      hadRecentBullPullback &&
      lastCandle.low <= emaQuick * 1.0025 &&
      lastCandle.close > emaQuick &&
      lastCandle.close > emaFast &&
      cleanBullCandle &&
      bodyRatio >= 0.48 &&
      bullContZoneOk &&
      adx.adx >= 18 &&
      adxRising &&
      adx.diPlus > adx.diMinus &&
      volumeRatio >= 1.0 &&
      rsi >= 44 &&
      rsi <= bullTrendRsiMax
    ) {
      if (!hasLongRoom) {
        blockReason = `Blocked EMA9 Dip Bounce BUY near resistance ($${resistance?.toFixed(4)})`;
      } else {
        rawSignal = 'BUY';
        setupLabel = 'EMA9 Trend Pullback LONG';
      }
    } else if (
      notBlowOffVol &&
      !recentBlowOffBear &&
      macroTrend === 'BEARISH' &&
      Number.isFinite(emaQuick) &&
      Number.isFinite(emaFast) &&
      Number.isFinite(emaSlow) &&
      emaQuick < emaFast &&
      emaFast <= emaSlow &&
      hadRecentBearPullback &&
      lastCandle.high >= emaQuick * 0.9975 &&
      lastCandle.close < emaQuick &&
      lastCandle.close < emaFast &&
      cleanBearCandle &&
      bodyRatio >= 0.48 &&
      bar.zone === 'RED' &&
      adx.adx >= 18 &&
      adxRising &&
      adx.diMinus > adx.diPlus &&
      volumeRatio >= 1.0 &&
      rsi >= bearTrendRsiMin &&
      rsi <= 56
    ) {
      if (!hasShortRoom) {
        blockReason = `Blocked EMA9 Dip Bounce SELL near support ($${support?.toFixed(4)})`;
      } else {
        rawSignal = 'SELL';
        setupLabel = 'EMA9 Trend Pullback SHORT';
      }
    } else if (
      highTfLongAligned &&
      notBlowOffVol &&
      !recentBlowOffBull &&
      macroTrend === 'BULLISH' &&
      Number.isFinite(emaQuick) &&
      Number.isFinite(emaFast) &&
      (isFastContinuationTf || (Number.isFinite(emaSlow) && lastCandle.close > emaSlow)) &&
      prevCandle.close < prevCandle.open &&
      lastCandle.close > lastCandle.open &&
      lastCandle.close >= prevCandle.open * 0.9998 &&
      lastCandle.close > emaQuick &&
      lastCandle.close > emaFast &&
      Math.abs(distPct) < atrPercent * 1.45 &&
      bodyRatio >= 0.45 &&
      bullContZoneOk &&
      adx.adx >= 18 &&
      adx.diPlus >= adx.diMinus * 0.95 &&
      volumeRatio >= 0.95 &&
      rsi >= 42 &&
      rsi <= bullTrendRsiMax
    ) {
      if (!hasLongRoom) {
        blockReason = `Blocked EMA9 Engulfing BUY near resistance ($${resistance?.toFixed(4)})`;
      } else {
        rawSignal = 'BUY';
        setupLabel = 'EMA9 Engulfing Reclaim LONG';
      }
    }
  }


  const distSlowPct =
    Number.isFinite(emaSlow) && emaSlow > 0 ? Math.abs((lastCandle.close - emaSlow) / emaSlow) * 100 : 0;
  const isStructureReclaim = Boolean(setupLabel && setupLabel.startsWith('EMA20 Structure'));
  const isSnapBack = Boolean(setupLabel && setupLabel.includes('Snap-Back'));
  const isBlowOffReversal = setupLabel === 'Blow-Off Top Reversal SHORT';
  const isEma9TightPullback =
    Boolean(setupLabel && (setupLabel.includes('Pullback') || setupLabel.includes('Engulfing'))) &&
    Number.isFinite(emaQuick) &&
    lastCandle.low <= emaQuick * 1.005 &&
    Math.abs(distPct) <= Math.max(0.55, atrPercent * 2.0);
  if (
    rawSignal &&
    !isStructureReclaim &&
    !isBlowOffReversal &&
    !isEma9TightPullback &&
    distSlowPct > Math.max(0.7, atrPercent * 2.8)
  ) {
    return {
      signal: null,
      score: 0,
      setupLabel,
      blockReason: `Blocked over-extended ${setupLabel} (${distSlowPct.toFixed(2)}% > EMA50 cap)`,
    };
  }

  // Intraday VWAP Alignment Guard: only enforce hard block on fast intraday dip/engulf scalps (<= 5m)
  // Higher-timeframe EMA20+EMA50 reclaims frequently trigger early reversals before daily UTC VWAP catches up.
  if (
    rawSignal &&
    isFastStructureTf &&
    !isStructureReclaim &&
    !isSnapBack &&
    !isBlowOffReversal &&
    Number.isFinite(vwap) &&
    vwap > 0
  ) {
    if (rawSignal === 'BUY' && lastCandle.close < vwap * 0.9988) {
      return {
        signal: null,
        score: 0,
        setupLabel,
        blockReason: `VWAP Guard blocked ${setupLabel} — price below intraday VWAP ($${vwap.toFixed(4)})`,
      };
    }
    if (rawSignal === 'SELL' && lastCandle.close > vwap * 1.0012) {
      return {
        signal: null,
        score: 0,
        setupLabel,
        blockReason: `VWAP Guard blocked ${setupLabel} — price above intraday VWAP ($${vwap.toFixed(4)})`,
      };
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
      vwap,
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

  const baseScore = scoreSetup({
    direction: rawSignal,
    macroTrend,
    emaQuick,
    emaFast,
    emaSlow,
    ema200,
    vwap,
    closePrice: lastCandle.close,
    adx,
    volumeRatio,
    zone: bar.zone,
    rsi,
    cleanCandle: rawSignal === 'BUY' ? cleanBullCandle || bullReversalCandle : cleanBearCandle || bearReversalCandle,
    strongBody: bodyRatio >= 0.45,
    hasClearRoom: rawSignal === 'BUY' ? hasLongRoom : hasShortRoom,
  });
  const score = isBlowOffReversal ? Math.max(baseScore, 80) : isSnapBack ? Math.max(baseScore, 76) : baseScore;

  const effectiveMinScore =
    isBlowOffReversal || isSnapBack ? Math.min(minScore, 50) : isStructureReclaim ? Math.min(minScore, 70) : minScore;
  if (score < effectiveMinScore) {
    return {
      signal: null,
      score,
      setupLabel,
      blockReason: `Filtered ${setupLabel} — confidence score ${score}/100 below ${effectiveMinScore} threshold`,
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
  timeframe: CandleTimeframe;
  closedKlines: KlineCandle[];
  closedMacro: KlineCandle[];
  indexToBar: Map<number, IndicatorBar>;
  emaQuickSeries: number[];
  emaFastSeries: number[];
  emaSlowSeries: number[];
  ema200Series: number[];
  vwapSeries: number[];
  rsiSeries: number[];
  atrSeries: number[];
  adxSeries: AdxPoint[];
  roundTripFeePct: number;
  feePercentPerSide: number;
  minTradableAtr: number;
}): HistoricalEdgeStats {
  const {
    timeframe,
    closedKlines,
    closedMacro,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    vwapSeries,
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
  let partialTaken = false;
  let realizedLegsNetPct = 0;
  let risk = buildAutoRisk(0.5, roundTripFeePct, timeframe);

  let trades = 0;
  let wins = 0;
  let netPnlPct = 0;
  let lastLossSide: PositionSide | null = null;
  let lastLossIdx = -999;

  for (let i = startIdx; i <= endIdx; i++) {
    const candle = closedKlines[i];
    const bar = indexToBar.get(i);

    if (inPos) {
      const candlesHeld = i - entryIdx;
      const prevPeak = peakPrice;
      peakPrice = side === 'SHORT' ? Math.min(peakPrice, candle.low) : Math.max(peakPrice, candle.high);

      const prevPeakGainPct =
        entryPrice > 0
          ? side === 'SHORT'
            ? ((entryPrice - prevPeak) / entryPrice) * 100
            : ((prevPeak - entryPrice) / entryPrice) * 100
          : 0;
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

      // Breakeven Shield protects only BEFORE Profit Lock Tier 1 arms, and locks a fee-safe positive floor (+0.18%+)
      const beArmPct = Math.max(0.60, risk.stopLossPercent * 0.90);
      const beFloorPct = Math.max(0.18, roundTripFeePct + 0.08);
      const breakevenShieldArmed = lockBefore.tier === 0 && !partialTaken && prevPeakGainPct >= beArmPct;
      const slPrice = breakevenShieldArmed
        ? side === 'SHORT'
          ? entryPrice * (1 - beFloorPct / 100)
          : entryPrice * (1 + beFloorPct / 100)
        : side === 'SHORT'
          ? entryPrice * (1 + risk.stopLossPercent / 100)
          : entryPrice * (1 - risk.stopLossPercent / 100);
      const tp1Price =
        side === 'SHORT'
          ? entryPrice * (1 - risk.partialTakeProfitPercent / 100)
          : entryPrice * (1 + risk.partialTakeProfitPercent / 100);
      const tpPrice =
        side === 'SHORT'
          ? entryPrice * (1 - risk.takeProfitPercent / 100)
          : entryPrice * (1 + risk.takeProfitPercent / 100);

      const breakevenPct = beFloorPct;
      const breakevenPrice =
        side === 'SHORT' ? entryPrice * (1 - breakevenPct / 100) : entryPrice * (1 + breakevenPct / 100);
      const effectiveFloorPrice = partialTaken
        ? lockBefore.lockPrice !== null
          ? side === 'SHORT'
            ? Math.min(lockBefore.lockPrice, breakevenPrice)
            : Math.max(lockBefore.lockPrice, breakevenPrice)
          : breakevenPrice
        : lockBefore.tier >= 1
          ? lockBefore.lockPrice
          : null;

      let exitPrice: number | null = null;

      const lockHit =
        effectiveFloorPrice !== null &&
        (side === 'SHORT' ? candle.high >= effectiveFloorPrice : candle.low <= effectiveFloorPrice);
      const slHit = !partialTaken && (side === 'SHORT' ? candle.high >= slPrice : candle.low <= slPrice);
      const tp1Hit =
        !partialTaken &&
        risk.partialTakeProfitPercent > 0 &&
        (side === 'SHORT' ? candle.low <= tp1Price : candle.high >= tp1Price);
      const tpHit = side === 'SHORT' ? candle.low <= tpPrice : candle.high >= tpPrice;

      if (lockHit && effectiveFloorPrice !== null) {
        exitPrice = effectiveFloorPrice;
      } else if (slHit) {
        exitPrice = slPrice;
      } else {
        if (tp1Hit) {
          partialTaken = true;
          realizedLegsNetPct = 0.5 * (risk.partialTakeProfitPercent - roundTripFeePct);
          tier = Math.max(tier, 1) as ProfitLockTier;
        }
        if (tpHit) {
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

          if (netClosePct > Math.max(0.60, risk.stopLossPercent * 0.85) && adverseZone) {
            exitPrice = candle.close;
          } else if (
            (candlesHeld >= 14 && tier === 0 && adverseZone && netClosePct <= -0.05) ||
            (candlesHeld >= 20 && tier === 0 && (adverseZone || netClosePct <= -0.05) && netClosePct <= 0.15)
          ) {
            // Two-stage Time-Decay Guard: cut adverse stalled trades at 14 candles, flat dead trades at 20 candles
            exitPrice = candle.close;
          }
        }
      }

      if (exitPrice !== null) {
        const grossPct =
          side === 'SHORT'
            ? ((entryPrice - exitPrice) / entryPrice) * 100
            : ((exitPrice - entryPrice) / entryPrice) * 100;
        const remainingWeight = partialTaken ? 0.5 : 1.0;
        const tradeNetPct = realizedLegsNetPct + remainingWeight * (grossPct - roundTripFeePct);
        trades += 1;
        if (tradeNetPct > 0) {
          wins += 1;
        } else {
          lastLossSide = side;
          lastLossIdx = i;
        }
        netPnlPct += tradeNetPct;
        inPos = false;
        partialTaken = false;
        realizedLegsNetPct = 0;
        continue;
      }
    }

    if (!inPos) {
      const ef = emaFastSeries[i];
      const es = emaSlowSeries[i];
      const localMacro = computeMacroTrendAt(closedMacro, candle.closeTime, ef, es, candle.close);

      const candidate = evaluateCandleEntryAt({
        timeframe,
        candles: closedKlines,
        index: i,
        indexToBar,
        emaQuickSeries,
        emaFastSeries,
        emaSlowSeries,
        ema200Series,
        vwapSeries,
        rsiSeries,
        atrSeries,
        adxSeries,
        macroTrend: localMacro,
        minTradableAtr,
        minScore: 74,
      });

      if (candidate.signal) {
        const nextSide: PositionSide = candidate.signal === 'BUY' ? 'LONG' : 'SHORT';
        if (lastLossSide === nextSide && i - lastLossIdx <= 4) {
          continue;
        }
        inPos = true;
        side = nextSide;
        entryPrice = candle.close;
        entryIdx = i;
        peakPrice = candle.close;
        tier = 0;
        partialTaken = false;
        realizedLegsNetPct = 0;
        risk = buildAutoRisk(atrSeries[i], roundTripFeePct, timeframe);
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
  const vwapSeries = computeVwapSeries(closedKlines);
  const rsiSeries = computeRsiSeries(closes, 14);
  const atrSeries = computeAtrPercentSeries(closedKlines, 14);
  const adxSeries = computeAdxSeries(closedKlines, 14);

  const emaQuick = emaQuickSeries[latestIdx];
  const emaFast = emaFastSeries[latestIdx];
  const emaSlow = emaSlowSeries[latestIdx];
  const ema200 = ema200Series[latestIdx];
  const vwap = vwapSeries[latestIdx];
  const rsi = rsiSeries[latestIdx];
  const atrPercent = atrSeries[latestIdx];
  const adxPoint = adxSeries[latestIdx] || { adx: 0, diPlus: 0, diMinus: 0 };
  const volumeRatio = computeVolumeRatioAt(closedKlines, latestIdx);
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
  const minTradableAtr = Math.max(0.15, roundTripFeePct * 1.5);
  const autoRisk = buildAutoRisk(atrPercent, roundTripFeePct, timeframe);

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
    timeframe,
    closedKlines,
    closedMacro,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    vwapSeries,
    rsiSeries,
    atrSeries,
    adxSeries,
    roundTripFeePct,
    feePercentPerSide,
    minTradableAtr,
  });

  const candidate = evaluateCandleEntryAt({
    timeframe,
    candles: closedKlines,
    index: latestIdx,
    indexToBar,
    emaQuickSeries,
    emaFastSeries,
    emaSlowSeries,
    ema200Series,
    vwapSeries,
    rsiSeries,
    atrSeries,
    adxSeries,
    macroTrend,
    minTradableAtr,
    minScore: 74,
  });

  const poorHistoricalEdge =
    (historicalStats.trades >= 6 &&
      historicalStats.netPnlPct <= -0.5 &&
      (historicalStats.winRate < 36 || (historicalStats.winRate <= 42 && historicalStats.netPnlPct <= -1.2))) ||
    (historicalStats.trades >= 3 && historicalStats.winRate === 0 && historicalStats.netPnlPct <= -1.0);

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
  } else if (pendingSignal && poorHistoricalEdge && signalScore < 90) {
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

    const tfDurationMs: Record<CandleTimeframe, number> = {
      '1m': 60_000,
      '3m': 180_000,
      '5m': 300_000,
      '15m': 900_000,
      '30m': 1_800_000,
      '1h': 3_600_000,
      '4h': 14_400_000,
    };
    const candleDurationMs = tfDurationMs[timeframe] ?? 300_000;
    const minLiveElapsedMs = Math.max(35_000, Math.round(candleDurationMs * 0.65));

    const elapsedMs = nowMs - lastRaw.openTime;
    const liveBodyPct = lastRaw.open > 0 ? (Math.abs(lastRaw.close - lastRaw.open) / lastRaw.open) * 100 : 0;
    const minLiveBodyPct = Math.max(0.10, atrPercent * 0.40);
    const liveUpperWick = lastRaw.high - Math.max(lastRaw.open, lastRaw.close);
    const liveLowerWick = Math.min(lastRaw.open, lastRaw.close) - lastRaw.low;
    const liveBodyAbs = Math.abs(lastRaw.close - lastRaw.open);
    const projectedVolRatio =
      elapsedMs > 10_000
        ? Math.max(volumeRatio, computeVolumeRatioAt([...closedKlines, lastRaw], closedKlines.length))
        : volumeRatio;

    const prevAdxObj = adxSeries[Math.max(0, latestIdx - 1)] || adxPoint;
    const prevAdxVal = prevAdxObj.adx;
    const adxNotCollapsing = adxPoint.adx >= prevAdxVal - 1.0 || adxPoint.adx >= 22;
    const liveDistFastPct =
      Number.isFinite(emaFast) && emaFast > 0 ? Math.abs((lastRaw.close - emaFast) / emaFast) * 100 : 0;
    const liveDistSlowPct =
      Number.isFinite(emaSlow) && emaSlow > 0 ? Math.abs((lastRaw.close - emaSlow) / emaSlow) * 100 : 0;
    const liveBodyRatio =
      lastRaw.high > lastRaw.low ? liveBodyAbs / (lastRaw.high - lastRaw.low) : 0;
    const liveNotBlowOff =
      projectedVolRatio <= 3.5 &&
      !(projectedVolRatio > 2.2 && liveBodyPct > Math.max(0.7, atrPercent * 2.1)) &&
      !(projectedVolRatio > 2.4 && liveBodyRatio < 0.45);
    const minLiveRoomPct = Math.max(0.28, atrPercent * 0.65);

    const liveRsiSeries = computeRsiSeries([...closes, lastRaw.close], 14);
    const liveRsi = liveRsiSeries[liveRsiSeries.length - 1] ?? rsi;

    const isLiveTightPullback =
      Number.isFinite(emaQuick) &&
      lastRaw.low <= emaQuick * 1.005 &&
      lastRaw.high >= emaQuick * 0.995 &&
      liveDistFastPct <= Math.max(0.55, atrPercent * 2.0);

    if (
      atrPercent >= minTradableAtr &&
      elapsedMs >= minLiveElapsedMs &&
      liveBodyPct >= minLiveBodyPct &&
      liveBodyRatio >= 0.45 &&
      liveDistFastPct <= Math.max(0.4, atrPercent * 1.4) &&
      (isLiveTightPullback || liveDistSlowPct <= Math.max(0.7, atrPercent * 2.8)) &&
      liveNotBlowOff &&
      adxPoint.adx >= 20 &&
      adxNotCollapsing &&
      !poorHistoricalEdge
    ) {
      // Only confirm mature near-close EMA9/EMA20 pivots OR mature EMA9 Trend Pullbacks (<= 5m)
      const isFastLiveTf = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
      const isLivePivotLong =
        Number.isFinite(emaQuick) &&
        Number.isFinite(emaFast) &&
        ((lastRaw.close > emaQuick && lastCandle.close <= emaQuick) ||
          (lastRaw.close > emaFast && lastCandle.close <= emaFast)) &&
        (!Number.isFinite(ema200) || lastRaw.close >= ema200);
      const isLivePivotShort =
        Number.isFinite(emaQuick) &&
        Number.isFinite(emaFast) &&
        ((lastRaw.close < emaQuick && lastCandle.close >= emaQuick) ||
          (lastRaw.close < emaFast && lastCandle.close >= emaFast)) &&
        (!Number.isFinite(ema200) || lastRaw.close <= ema200);

      const isLiveDipLong =
        (isFastLiveTf || (!Number.isFinite(ema200) || lastRaw.close >= ema200)) &&
        Number.isFinite(emaQuick) &&
        Number.isFinite(emaFast) &&
        Number.isFinite(emaSlow) &&
        emaQuick > emaFast &&
        emaFast >= emaSlow &&
        lastCandle.close < lastCandle.open &&
        lastRaw.low <= emaQuick * 1.0025;
      const isLiveDipShort =
        (isFastLiveTf || (!Number.isFinite(ema200) || lastRaw.close <= ema200)) &&
        Number.isFinite(emaQuick) &&
        Number.isFinite(emaFast) &&
        Number.isFinite(emaSlow) &&
        emaQuick < emaFast &&
        emaFast <= emaSlow &&
        lastCandle.close > lastCandle.open &&
        lastRaw.high >= emaQuick * 0.9975;
      const liveBullRsiCap = adxPoint.adx >= 24 && macroTrend === 'BULLISH' ? 68 : 62;

      if (
        macroTrend === 'BULLISH' &&
        (isLivePivotLong || isLiveDipLong) &&
        adxPoint.diPlus > adxPoint.diMinus &&
        lastRaw.close > lastRaw.open &&
        formingZone === 'GREEN' &&
        lastRaw.close > emaQuick &&
        lastRaw.close > emaFast &&
        (!isFastLiveTf || !Number.isFinite(vwap) || vwap <= 0 || lastRaw.close >= vwap * 0.9988) &&
        liveUpperWick <= liveBodyAbs * 0.42 &&
        rsi <= liveBullRsiCap &&
        liveRsi >= 45 &&
        liveRsi <= liveBullRsiCap &&
        projectedVolRatio >= (isLiveDipLong ? 0.92 : 1.05) &&
        (resistanceLevel === null ||
          lastRaw.close >= resistanceLevel ||
          ((resistanceLevel - lastRaw.close) / lastRaw.close) * 100 >= minLiveRoomPct)
      ) {
        const liveScore = scoreSetup({
          direction: 'BUY',
          macroTrend,
          emaQuick,
          emaFast,
          emaSlow,
          ema200,
          vwap,
          closePrice: lastRaw.close,
          adx: adxPoint,
          volumeRatio: projectedVolRatio,
          zone: formingZone ?? 'GREY',
          rsi: liveRsi,
          cleanCandle: true,
          strongBody: true,
          hasClearRoom: true,
        });
        if (liveScore >= 76) {
          liveSignal = 'BUY';
          signalScore = Math.max(signalScore, liveScore);
        }
      } else if (
        macroTrend === 'BEARISH' &&
        (isLivePivotShort || isLiveDipShort) &&
        adxPoint.diMinus > adxPoint.diPlus &&
        lastRaw.close < lastRaw.open &&
        (isLiveDipShort ? formingZone !== 'GREEN' : formingZone === 'RED') &&
        lastRaw.close < emaQuick &&
        lastRaw.close < emaFast &&
        (!Number.isFinite(vwap) || vwap <= 0 || lastRaw.close <= vwap * 1.0012) &&
        liveLowerWick <= liveBodyAbs * 0.42 &&
        rsi >= 43 &&
        liveRsi >= 38 &&
        liveRsi <= 56 &&
        projectedVolRatio >= (isLiveDipShort ? 0.92 : 1.05) &&
        (supportLevel === null ||
          lastRaw.close <= supportLevel ||
          ((lastRaw.close - supportLevel) / lastRaw.close) * 100 >= minLiveRoomPct)
      ) {
        const liveScore = scoreSetup({
          direction: 'SELL',
          macroTrend,
          emaQuick,
          emaFast,
          emaSlow,
          ema200,
          vwap,
          closePrice: lastRaw.close,
          adx: adxPoint,
          volumeRatio: projectedVolRatio,
          zone: formingZone ?? 'GREY',
          rsi: liveRsi,
          cleanCandle: true,
          strongBody: true,
          hasClearRoom: true,
        });
        if (liveScore >= 76) {
          liveSignal = 'SELL';
          signalScore = Math.max(signalScore, liveScore);
        }
      }
    }
  }

  // Build candlestick series (last 90 closed candles + live forming candle)
  const roundPx = (val: number) => {
    const abs = Math.abs(val);
    const dec = abs < 0.01 ? 7 : abs < 0.1 ? 6 : abs < 1 ? 5 : 4;
    return Number(val.toFixed(dec));
  };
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
      emaFast: Number.isFinite(ef) ? roundPx(ef) : undefined,
      emaSlow: Number.isFinite(es) ? roundPx(es) : undefined,
    });
  }
  if (lastRaw && lastRaw.closeTime > nowMs) {
    const lastClosedOpenSec = chartCandles.length > 0 ? chartCandles[chartCandles.length - 1].time : 0;
    const formingOpenSec = Math.floor(lastRaw.openTime / 1000);
    if (formingOpenSec > lastClosedOpenSec) {
      const kFast = 2 / 21;
      const kSlow = 2 / 51;
      const formingEmaFast = Number.isFinite(emaFast)
        ? roundPx(lastRaw.close * kFast + emaFast * (1 - kFast))
        : undefined;
      const formingEmaSlow = Number.isFinite(emaSlow)
        ? roundPx(lastRaw.close * kSlow + emaSlow * (1 - kSlow))
        : undefined;
      chartCandles.push({
        time: formingOpenSec,
        open: lastRaw.open,
        high: lastRaw.high,
        low: lastRaw.low,
        close: lastRaw.close,
        emaFast: formingEmaFast,
        emaSlow: formingEmaSlow,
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
    vwap: Number.isFinite(vwap) ? Number(vwap.toFixed(4)) : null,
    vwapDistancePct:
      Number.isFinite(vwap) && vwap > 0
        ? Number((((liveSpotPrice - vwap) / vwap) * 100).toFixed(2))
        : null,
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
