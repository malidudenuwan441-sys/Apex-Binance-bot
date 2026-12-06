import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { Maximize2 } from 'lucide-react';
import { computeProfitLock } from '../bot/profitLock.ts';
import type { ThemeMode } from '../theme';
import type { BotState, CandleTimeframe, ChartCandle } from '../types';

interface LiveCandlestickChartProps {
  symbol: string;
  timeframe: CandleTimeframe;
  candles: ChartCandle[];
  state: BotState;
  livePrice: number | null;
  theme: ThemeMode;
}

interface HoveredCandleInfo {
  open: number;
  high: number;
  low: number;
  close: number;
  emaFast?: number;
  emaSlow?: number;
  timeSec: number;
}

function timeframeToSeconds(tf: CandleTimeframe): number {
  switch (tf) {
    case '1m':
      return 60;
    case '3m':
      return 180;
    case '5m':
      return 300;
    case '15m':
      return 900;
    case '30m':
      return 1800;
    case '1h':
      return 3600;
    case '4h':
      return 14400;
    default:
      return 300;
  }
}

function formatChartPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) {
    return '—';
  }
  if (val >= 1000) {
    return val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  if (val >= 1) {
    return val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  }
  return val.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 });
}

function getPricePrecision(samplePrice: number | null): { precision: number; minMove: number } {
  if (samplePrice === null || !Number.isFinite(samplePrice) || samplePrice >= 100) {
    return { precision: 2, minMove: 0.01 };
  }
  if (samplePrice >= 1) {
    return { precision: 4, minMove: 0.0001 };
  }
  return { precision: 6, minMove: 0.000001 };
}

function formatCandleClock(timeSec: number): string {
  const d = new Date(timeSec * 1000);
  if (Number.isNaN(d.getTime())) {
    return '—';
  }
  return d.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function findMatchingCandleTime(isoTime: string | null, sortedTimes: number[], tfSec: number): number | null {
  if (!isoTime || sortedTimes.length === 0) {
    return null;
  }
  const ms = Date.parse(isoTime);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const bucketSec = Math.floor(ms / 1000 / tfSec) * tfSec;
  const first = sortedTimes[0];
  const last = sortedTimes[sortedTimes.length - 1];

  if (bucketSec < first - tfSec || bucketSec > last + tfSec * 2) {
    return null;
  }

  let matched = first;
  for (let i = 0; i < sortedTimes.length; i += 1) {
    const t = sortedTimes[i];
    if (t <= bucketSec) {
      matched = t;
    } else {
      break;
    }
  }
  return matched;
}

function getChartPalette(theme: ThemeMode) {
  if (theme === 'light') {
    return {
      background: '#ffffff',
      textColor: '#475569',
      gridColor: '#f1f5f9',
      crosshairColor: '#94a3b8',
      labelBg: '#0f172a',
      borderColor: '#e2e8f0',
      upColor: '#059669',
      downColor: '#dc2626',
    };
  }
  return {
    background: '#0b0e14',
    textColor: '#94a3b8',
    gridColor: '#161d29',
    crosshairColor: '#475569',
    labelBg: '#1e293b',
    borderColor: '#1e293b',
    upColor: '#0ecb81',
    downColor: '#f6465d',
  };
}

export function LiveCandlestickChart({
  symbol,
  timeframe,
  candles,
  state,
  livePrice,
  theme,
}: LiveCandlestickChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick', Time> | null>(null);
  const emaFastSeriesRef = useRef<ISeriesApi<'Line', Time> | null>(null);
  const emaSlowSeriesRef = useRef<ISeriesApi<'Line', Time> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);

  const entryLineRef = useRef<IPriceLine | null>(null);
  const slLineRef = useRef<IPriceLine | null>(null);
  const tpLineRef = useRef<IPriceLine | null>(null);
  const trailLineRef = useRef<IPriceLine | null>(null);

  const lastSymbolTfRef = useRef<string>('');
  const hasFittedInitialRef = useRef(false);
  const candleLookupRef = useRef<Map<number, ChartCandle>>(new Map());

  const [hovered, setHovered] = useState<HoveredCandleInfo | null>(null);

  const activePos = useMemo(() => {
    if (state.openPositions) {
      return state.openPositions.find((p) => p.symbol === symbol) ?? null;
    }
    if (state.inPosition && state.symbol === symbol && state.entryPrice > 0) {
      return {
        symbol: state.symbol,
        positionSide: state.positionSide || 'LONG',
        entryPrice: state.entryPrice,
        entryTime: state.entryTime,
        stopLossPercent: state.stopLossPercent,
        partialTakeProfitPercent: state.partialTakeProfitPercent ?? 0,
        takeProfitPercent: state.takeProfitPercent,
        partialTpTaken: Boolean(state.partialTpTaken),
        trailingStopEnabled: state.trailingStopEnabled,
        trailingActivationPercent: state.trailingActivationPercent,
        trailingCallbackPercent: state.trailingCallbackPercent,
        highestPrice: state.highestPrice ?? state.entryPrice,
        lowestPrice: state.lowestPrice ?? state.entryPrice,
        trailingArmed: state.trailingArmed,
        profitLockTier: state.profitLockTier ?? (state.trailingArmed ? 1 : 0),
      };
    }
    return null;
  }, [
    state.openPositions,
    state.inPosition,
    state.symbol,
    state.positionSide,
    state.entryPrice,
    state.entryTime,
    state.stopLossPercent,
    state.partialTakeProfitPercent,
    state.takeProfitPercent,
    state.partialTpTaken,
    state.trailingStopEnabled,
    state.trailingActivationPercent,
    state.trailingCallbackPercent,
    state.highestPrice,
    state.lowestPrice,
    state.trailingArmed,
    state.profitLockTier,
    symbol,
  ]);

  const dedupedCandles = useMemo(() => {
    if (!candles || candles.length === 0) {
      return [];
    }
    const byTime = new Map<number, ChartCandle>();
    for (const c of candles) {
      if (
        Number.isFinite(c.time) &&
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close)
      ) {
        byTime.set(Math.floor(c.time), {
          ...c,
          time: Math.floor(c.time),
        });
      }
    }
    return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  }, [candles]);

  useEffect(() => {
    const map = new Map<number, ChartCandle>();
    for (const c of dedupedCandles) {
      map.set(c.time, c);
    }
    candleLookupRef.current = map;
  }, [dedupedCandles]);

  // Initialize Lightweight Charts instance once
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const palette = getChartPalette(theme);
    const chart = createChart(container, {
      width: Math.max(300, container.clientWidth),
      height: 360,
      layout: {
        background: { type: ColorType.Solid, color: palette.background },
        textColor: palette.textColor,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: palette.gridColor, style: LineStyle.Solid },
        horzLines: { color: palette.gridColor, style: LineStyle.Solid },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: palette.crosshairColor,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: palette.labelBg,
        },
        horzLine: {
          color: palette.crosshairColor,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: palette.labelBg,
        },
      },
      rightPriceScale: {
        borderColor: palette.borderColor,
        scaleMargins: { top: 0.14, bottom: 0.14 },
      },
      timeScale: {
        borderColor: palette.borderColor,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
        barSpacing: 8,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
      },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: palette.upColor,
      downColor: palette.downColor,
      borderUpColor: palette.upColor,
      borderDownColor: palette.downColor,
      wickUpColor: palette.upColor,
      wickDownColor: palette.downColor,
      priceLineVisible: true,
      lastValueVisible: true,
    });

    const emaFastSeries = chart.addSeries(LineSeries, {
      color: '#38bdf8',
      lineWidth: 1,
      crosshairMarkerVisible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    const emaSlowSeries = chart.addSeries(LineSeries, {
      color: '#f59e0b',
      lineWidth: 1,
      crosshairMarkerVisible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    const markersPlugin = createSeriesMarkers(candleSeries, []);

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || typeof param.time !== 'number') {
        setHovered(null);
        return;
      }
      const match = candleLookupRef.current.get(param.time);
      if (match) {
        setHovered({
          open: match.open,
          high: match.high,
          low: match.low,
          close: match.close,
          emaFast: match.emaFast,
          emaSlow: match.emaSlow,
          timeSec: match.time,
        });
      }
    });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    emaFastSeriesRef.current = emaFastSeries;
    emaSlowSeriesRef.current = emaSlowSeries;
    markersPluginRef.current = markersPlugin;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 0 && chartRef.current) {
          chartRef.current.applyOptions({ width: w });
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      emaFastSeriesRef.current = null;
      emaSlowSeriesRef.current = null;
      markersPluginRef.current = null;
      entryLineRef.current = null;
      slLineRef.current = null;
      tpLineRef.current = null;
      trailLineRef.current = null;
      hasFittedInitialRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Update chart colors seamlessly when toggling Light / Dark theme
  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    if (!chart || !candleSeries) {
      return;
    }
    const palette = getChartPalette(theme);
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: palette.background },
        textColor: palette.textColor,
      },
      grid: {
        vertLines: { color: palette.gridColor, style: LineStyle.Solid },
        horzLines: { color: palette.gridColor, style: LineStyle.Solid },
      },
      crosshair: {
        vertLine: {
          color: palette.crosshairColor,
          labelBackgroundColor: palette.labelBg,
        },
        horzLine: {
          color: palette.crosshairColor,
          labelBackgroundColor: palette.labelBg,
        },
      },
      rightPriceScale: {
        borderColor: palette.borderColor,
      },
      timeScale: {
        borderColor: palette.borderColor,
      },
    });
    candleSeries.applyOptions({
      upColor: palette.upColor,
      downColor: palette.downColor,
      borderUpColor: palette.upColor,
      borderDownColor: palette.downColor,
      wickUpColor: palette.upColor,
      wickDownColor: palette.downColor,
    });
  }, [theme]);

  // Push candlestick + EMA data updates in real time (0ms SSE)
  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    const emaFastSeries = emaFastSeriesRef.current;
    const emaSlowSeries = emaSlowSeriesRef.current;
    if (!chart || !candleSeries || !emaFastSeries || !emaSlowSeries || dedupedCandles.length === 0) {
      return;
    }

    const latestClose = livePrice ?? dedupedCandles[dedupedCandles.length - 1]?.close ?? null;
    const { precision, minMove } = getPricePrecision(latestClose);
    candleSeries.applyOptions({
      priceFormat: {
        type: 'price',
        precision,
        minMove,
      },
    });

    const ohlcData = dedupedCandles.map((c) => ({
      time: c.time as UTCTimestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));

    const emaFastData = dedupedCandles
      .filter((c) => typeof c.emaFast === 'number' && Number.isFinite(c.emaFast))
      .map((c) => ({
        time: c.time as UTCTimestamp,
        value: c.emaFast as number,
      }));

    const emaSlowData = dedupedCandles
      .filter((c) => typeof c.emaSlow === 'number' && Number.isFinite(c.emaSlow))
      .map((c) => ({
        time: c.time as UTCTimestamp,
        value: c.emaSlow as number,
      }));

    candleSeries.setData(ohlcData);
    emaFastSeries.setData(emaFastData);
    emaSlowSeries.setData(emaSlowData);

    const key = `${symbol}:${timeframe}`;
    if (lastSymbolTfRef.current !== key || !hasFittedInitialRef.current) {
      lastSymbolTfRef.current = key;
      hasFittedInitialRef.current = true;
      chart.timeScale().fitContent();
    }
  }, [dedupedCandles, livePrice, symbol, timeframe]);

  // Render Buy/Sell & Exit trade markers on exact candles
  useEffect(() => {
    const markersPlugin = markersPluginRef.current;
    if (!markersPlugin) {
      return;
    }
    if (dedupedCandles.length === 0) {
      markersPlugin.setMarkers([]);
      return;
    }

    const tfSec = timeframeToSeconds(timeframe);
    const sortedTimes = dedupedCandles.map((c) => c.time);
    const markers: SeriesMarker<Time>[] = [];

    for (const trade of state.tradeHistory) {
      if (trade.symbol !== symbol) {
        continue;
      }
      const side = trade.positionSide || 'LONG';
      const entryCandleTime = findMatchingCandleTime(trade.openedAt, sortedTimes, tfSec);
      if (entryCandleTime !== null) {
        markers.push({
          time: entryCandleTime as UTCTimestamp,
          position: side === 'LONG' ? 'belowBar' : 'aboveBar',
          shape: side === 'LONG' ? 'arrowUp' : 'arrowDown',
          color: side === 'LONG' ? '#0ecb81' : '#f6465d',
          text: side === 'LONG' ? 'BUY' : 'SELL',
        });
      }

      const exitCandleTime = findMatchingCandleTime(trade.closedAt, sortedTimes, tfSec);
      if (exitCandleTime !== null) {
        const isWin = trade.pnlUsdt >= 0;
        const exitLabel =
          trade.exitReason === 'TAKE_PROFIT'
            ? 'TP'
            : trade.exitReason === 'PARTIAL_TP'
              ? 'TP50%'
              : trade.exitReason === 'TRAILING_STOP'
                ? 'TRAIL'
                : trade.exitReason === 'STOP_LOSS'
                  ? 'SL'
                  : trade.exitReason === 'MANUAL'
                    ? 'CLOSE'
                    : 'EXIT';
        markers.push({
          time: exitCandleTime as UTCTimestamp,
          position: side === 'LONG' ? 'aboveBar' : 'belowBar',
          shape: side === 'LONG' ? 'arrowDown' : 'arrowUp',
          color: trade.exitReason === 'STOP_LOSS' ? '#f6465d' : isWin ? '#0ecb81' : '#f59e0b',
          text: exitLabel,
        });
      }
    }

    if (activePos && activePos.entryTime) {
      const activeSide = activePos.positionSide || 'LONG';
      const activeCandleTime = findMatchingCandleTime(activePos.entryTime, sortedTimes, tfSec);
      if (activeCandleTime !== null) {
        markers.push({
          time: activeCandleTime as UTCTimestamp,
          position: activeSide === 'LONG' ? 'belowBar' : 'aboveBar',
          shape: activeSide === 'LONG' ? 'arrowUp' : 'arrowDown',
          color: activeSide === 'LONG' ? '#0ecb81' : '#f6465d',
          text: activeSide === 'LONG' ? 'OPEN BUY' : 'OPEN SELL',
        });
      }
    }

    markers.sort((a, b) => Number(a.time) - Number(b.time));
    markersPlugin.setMarkers(markers);
  }, [dedupedCandles, state.tradeHistory, activePos, symbol, timeframe]);

  // Render live Entry, Stop-Loss, Take-Profit, and Trailing Profit Lock lines when a trade is active
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) {
      return;
    }

    const clearLine = (ref: { current: IPriceLine | null }) => {
      if (ref.current) {
        try {
          candleSeries.removePriceLine(ref.current);
        } catch {
          // Ignore if series was disposed
        }
        ref.current = null;
      }
    };

    clearLine(entryLineRef);
    clearLine(slLineRef);
    clearLine(tpLineRef);
    clearLine(trailLineRef);

    if (!activePos || activePos.entryPrice <= 0) {
      return;
    }

    const activeSide = activePos.positionSide || 'LONG';
    const breakevenPct = Math.max(0.14, state.feePercentPerSide * 2 + 0.04);
    const slPrice = activePos.partialTpTaken
      ? activeSide === 'SHORT'
        ? activePos.entryPrice * (1 - breakevenPct / 100)
        : activePos.entryPrice * (1 + breakevenPct / 100)
      : activeSide === 'SHORT'
        ? activePos.entryPrice * (1 + activePos.stopLossPercent / 100)
        : activePos.entryPrice * (1 - activePos.stopLossPercent / 100);

    const tpPrice =
      activePos.takeProfitPercent > 0
        ? activeSide === 'SHORT'
          ? activePos.entryPrice * (1 - activePos.takeProfitPercent / 100)
          : activePos.entryPrice * (1 + activePos.takeProfitPercent / 100)
        : null;

    const peakPrice = activeSide === 'SHORT' ? (activePos.lowestPrice ?? activePos.entryPrice) : (activePos.highestPrice ?? activePos.entryPrice);
    const profitLock = activePos.trailingStopEnabled
      ? computeProfitLock({
          side: activeSide,
          entryPrice: activePos.entryPrice,
          peakPrice,
          currentTier: activePos.profitLockTier ?? (activePos.trailingArmed ? 1 : 0),
          stopLossPercent: activePos.stopLossPercent,
          trailingActivationPercent: activePos.trailingActivationPercent,
          trailingCallbackPercent: activePos.trailingCallbackPercent,
          feePercentPerSide: state.feePercentPerSide,
        })
      : null;

    entryLineRef.current = candleSeries.createPriceLine({
      price: activePos.entryPrice,
      color: '#38bdf8',
      lineWidth: 1,
      lineStyle: LineStyle.Solid,
      axisLabelVisible: true,
      title: `ENTRY ${activeSide}`,
    });

    slLineRef.current = candleSeries.createPriceLine({
      price: slPrice,
      color: activePos.partialTpTaken ? '#10b981' : '#f6465d',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: activePos.partialTpTaken ? `BE SAFE +${breakevenPct.toFixed(2)}%` : `SL -${activePos.stopLossPercent}%`,
    });

    if (tpPrice !== null) {
      tpLineRef.current = candleSeries.createPriceLine({
        price: tpPrice,
        color: '#0ecb81',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: activePos.partialTpTaken
          ? `TP2 +${activePos.takeProfitPercent}%`
          : (activePos.partialTakeProfitPercent ?? 0) > 0
            ? `TP1 +${activePos.partialTakeProfitPercent}% / TP2 +${activePos.takeProfitPercent}%`
            : `TP +${activePos.takeProfitPercent}%`,
      });
    }

    if (profitLock) {
      const lockActive = profitLock.tier >= 1 && profitLock.lockPrice !== null;
      const linePrice = lockActive ? profitLock.lockPrice : profitLock.nextTierArmPrice;
      if (linePrice !== null) {
        trailLineRef.current = candleSeries.createPriceLine({
          price: linePrice,
          color: lockActive ? (profitLock.tier >= 3 ? '#fbbf24' : '#f59e0b') : '#64748b',
          lineWidth: 1,
          lineStyle: lockActive ? LineStyle.Dotted : LineStyle.SparseDotted,
          axisLabelVisible: true,
          title: lockActive
            ? `LOCK ${profitLock.tier}/4 (+${(profitLock.lockedGainPct ?? 0).toFixed(2)}%)`
            : `LOCK 1/4 ARM`,
        });
      }
    }
  }, [activePos, state.feePercentPerSide]);

  const latestCandle = dedupedCandles.length > 0 ? dedupedCandles[dedupedCandles.length - 1] : null;
  const activeDisplay = hovered ?? (latestCandle
    ? {
        open: latestCandle.open,
        high: latestCandle.high,
        low: latestCandle.low,
        close: latestCandle.close,
        emaFast: latestCandle.emaFast,
        emaSlow: latestCandle.emaSlow,
        timeSec: latestCandle.time,
      }
    : null);

  const isUpCandle = activeDisplay ? activeDisplay.close >= activeDisplay.open : true;
  const candlePct =
    activeDisplay && activeDisplay.open > 0
      ? ((activeDisplay.close - activeDisplay.open) / activeDisplay.open) * 100
      : null;

  return (
    <div className="rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200 transition-colors duration-150">
      {/* Chart Top Bar: Pair, OHLC + EMA Telemetry & Fit Control */}
      <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800/90 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono tabular-nums">
          <span className="font-semibold text-slate-900 dark:text-white">
            {symbol} · {timeframe} · BINANCE
          </span>
          {activeDisplay ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
              <span className="text-slate-500 dark:text-slate-400">
                {formatCandleClock(activeDisplay.timeSec)}
              </span>
              <span>
                <span className="text-slate-400 dark:text-slate-500">O </span>
                <span className={isUpCandle ? 'text-emerald-600 dark:text-[#0ecb81]' : 'text-red-600 dark:text-[#f6465d]'}>
                  {formatChartPrice(activeDisplay.open)}
                </span>
              </span>
              <span>
                <span className="text-slate-400 dark:text-slate-500">H </span>
                <span className={isUpCandle ? 'text-emerald-600 dark:text-[#0ecb81]' : 'text-red-600 dark:text-[#f6465d]'}>
                  {formatChartPrice(activeDisplay.high)}
                </span>
              </span>
              <span>
                <span className="text-slate-400 dark:text-slate-500">L </span>
                <span className={isUpCandle ? 'text-emerald-600 dark:text-[#0ecb81]' : 'text-red-600 dark:text-[#f6465d]'}>
                  {formatChartPrice(activeDisplay.low)}
                </span>
              </span>
              <span>
                <span className="text-slate-400 dark:text-slate-500">C </span>
                <span className={isUpCandle ? 'text-emerald-600 dark:text-[#0ecb81]' : 'text-red-600 dark:text-[#f6465d]'}>
                  {formatChartPrice(activeDisplay.close)}
                </span>
                {candlePct !== null && (
                  <span className={`ml-1 ${isUpCandle ? 'text-emerald-600 dark:text-[#0ecb81]' : 'text-red-600 dark:text-[#f6465d]'}`}>
                    ({candlePct >= 0 ? '+' : ''}
                    {candlePct.toFixed(2)}%)
                  </span>
                )}
              </span>
              {activeDisplay.emaFast !== undefined && (
                <span>
                  <span className="text-sky-600 dark:text-sky-400">EMA20 </span>
                  <span className="text-slate-700 dark:text-slate-300">{formatChartPrice(activeDisplay.emaFast)}</span>
                </span>
              )}
              {activeDisplay.emaSlow !== undefined && (
                <span>
                  <span className="text-amber-600 dark:text-amber-400">EMA50 </span>
                  <span className="text-slate-700 dark:text-slate-300">{formatChartPrice(activeDisplay.emaSlow)}</span>
                </span>
              )}
            </div>
          ) : (
            <span className="text-[11px] text-slate-500 dark:text-slate-400">Loading live Binance candles...</span>
          )}
        </div>

        <button
          type="button"
          onClick={() => chartRef.current?.timeScale().fitContent()}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800/80 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
          title="Fit candles to screen"
        >
          <Maximize2 className="w-3 h-3" />
          Fit Chart
        </button>
      </div>

      {/* Candlestick Canvas */}
      <div className="relative w-full">
        <div ref={containerRef} className="w-full h-[360px]" />
        {dedupedCandles.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center bg-white/90 dark:bg-[#0b0e14]/90 text-xs font-mono text-slate-500 dark:text-slate-400">
            Syncing real-time Binance candlesticks...
          </div>
        )}
      </div>

      {/* Subtle Bottom Legend */}
      <div className="px-4 py-2 border-t border-slate-200 dark:border-slate-800/90 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-500 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="text-emerald-600 dark:text-[#0ecb81]">▲ BUY / TP</span>
          <span className="text-red-600 dark:text-[#f6465d]">▼ SELL / SL</span>
          <span className="text-sky-600 dark:text-sky-400">— ENTRY / EMA20</span>
          <span className="text-amber-600 dark:text-amber-400">— TRAIL / EMA50</span>
        </div>
        <span className="text-slate-400 dark:text-slate-500">Scroll or pinch to zoom · Drag to pan</span>
      </div>
    </div>
  );
}
