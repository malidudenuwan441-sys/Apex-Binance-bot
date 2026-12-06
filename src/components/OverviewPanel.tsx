import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Calendar, ExternalLink, Newspaper, Pause, Play, RefreshCw, RotateCcw, Square, Trash2, XCircle, Zap } from 'lucide-react';
import { computeProfitLock } from '../bot/profitLock.ts';
import type { ThemeMode } from '../theme';
import type { CandleTimeframe, ExitReason, MarketRegime, OpenPosition, StatusResponse } from '../types';
import { LiveCandlestickChart } from './LiveCandlestickChart';

interface OverviewPanelProps {
  status: StatusResponse;
  theme: ThemeMode;
  actionBanner: string | null;
  onStart: () => Promise<void>;
  onStop: () => Promise<void>;
  onTogglePause: () => Promise<void>;
  onReset: () => Promise<void>;
  onClearHistory: () => Promise<void>;
  onResetRiskGuard: () => Promise<void>;
  onResume: () => Promise<void>;
  onManualClose: (symbol?: string, closeAll?: boolean) => Promise<void>;
  onUpdateConfig: (patch: {
    symbol?: string;
    timeframe?: CandleTimeframe;
    quoteAmountUsdt?: number;
    leverage?: number;
    autoRotateCoins?: boolean;
    newsEventTradingEnabled?: boolean;
    watchlistSymbols?: string[];
    maxDailyLossUsdt?: number;
    maxOpenPositions?: number;
  }) => Promise<void>;
  onRefresh: () => Promise<void>;
  actionLoading: boolean;
}

function formatPrice(val: number | null | undefined): string {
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

function formatTime(iso: string | null): string {
  if (!iso) {
    return '—';
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return '—';
  }
  return d.toLocaleString('en-US', {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}h ${m}m ${s}s`;
}

function formatCountdown(msRemaining: number): string {
  if (!Number.isFinite(msRemaining) || msRemaining <= 0) {
    return '00:00';
  }
  const totalSec = Math.ceil(msRemaining / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatRelativeTime(iso: string, nowMs: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const diffMins = Math.round((ms - nowMs) / 60_000);
  if (Math.abs(diffMins) < 1) return 'now';
  if (diffMins > 0) {
    if (diffMins < 60) return `in ${diffMins}m`;
    const hrs = Math.floor(diffMins / 60);
    const mins = diffMins % 60;
    return mins > 0 ? `in ${hrs}h ${mins}m` : `in ${hrs}h`;
  }
  const absMins = Math.abs(diffMins);
  if (absMins < 60) return `${absMins}m ago`;
  const hrs = Math.floor(absMins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatRegimeLabel(regime: MarketRegime): { text: string; tone: string } {
  switch (regime) {
    case 'TRENDING_UP':
      return { text: 'Uptrend (LONG Eligible)', tone: 'text-emerald-700 dark:text-emerald-400' };
    case 'TRENDING_DOWN':
      return { text: 'Downtrend (SHORT Eligible)', tone: 'text-red-600 dark:text-red-400' };
    case 'LOW_VOLATILITY':
      return { text: 'Low Volatility (Capital Guard)', tone: 'text-amber-700 dark:text-amber-400' };
    default:
      return { text: 'Sideways Chop (Filtered)', tone: 'text-slate-600 dark:text-slate-400' };
  }
}

const TIMEFRAME_OPTIONS: CandleTimeframe[] = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'];

function getMacroTfLabel(primary: CandleTimeframe): CandleTimeframe {
  if (primary === '1m') return '5m';
  if (primary === '3m' || primary === '5m') return '15m';
  if (primary === '15m' || primary === '30m') return '1h';
  return '4h';
}

export function OverviewPanel({
  status,
  theme,
  actionBanner,
  onStart,
  onStop,
  onTogglePause,
  onReset,
  onClearHistory,
  onResetRiskGuard,
  onResume,
  onManualClose,
  onUpdateConfig,
  onRefresh,
  actionLoading,
}: OverviewPanelProps) {
  const { state, openSummary, indicator, wallet, news, market, environment, logs } = status;
  const [reasonFilter, setReasonFilter] = useState<'ALL' | ExitReason>('ALL');
  const [confirmCloseSymbol, setConfirmCloseSymbol] = useState<string | null>(null);
  const [confirmCloseAll, setConfirmCloseAll] = useState(false);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [draftMargin, setDraftMargin] = useState(String(state.quoteAmountUsdt));
  const [draftLeverage, setDraftLeverage] = useState(state.leverage);
  const [draftOrderUsd, setDraftOrderUsd] = useState(() => {
    const lev = state.marketType === 'FUTURES' ? state.leverage : 1;
    return String(Number((state.quoteAmountUsdt * lev).toFixed(2)));
  });
  const [draftMaxDailyLoss, setDraftMaxDailyLoss] = useState(
    String(state.maxDailyLossUsdt ?? 3)
  );
  const [draftMaxOpenPositions, setDraftMaxOpenPositions] = useState(
    state.maxOpenPositions ?? 3
  );
  const [customCoin, setCustomCoin] = useState('');

  useEffect(() => {
    const lev = state.marketType === 'FUTURES' ? state.leverage : 1;
    setDraftMargin(String(state.quoteAmountUsdt));
    setDraftLeverage(state.leverage);
    setDraftOrderUsd(String(Number((state.quoteAmountUsdt * lev).toFixed(2))));
    setDraftMaxDailyLoss(String(state.maxDailyLossUsdt ?? 3));
    setDraftMaxOpenPositions(state.maxOpenPositions ?? 3);
  }, [state.symbol, state.marketType, state.quoteAmountUsdt, state.leverage, state.maxDailyLossUsdt, state.maxOpenPositions]);

  const openPositions: OpenPosition[] = useMemo(() => {
    if (state.openPositions && state.openPositions.length > 0) {
      return state.openPositions;
    }
    if (state.inPosition && state.entryPrice > 0) {
      return [
        {
          symbol: state.symbol,
          marketType: state.marketType,
          positionSide: state.positionSide || 'LONG',
          leverage: state.leverage,
          heldQty: state.heldQty,
          entryPrice: state.entryPrice,
          entryQuoteUsdt: state.entryQuoteUsdt,
          entryOrderId: state.entryOrderId,
          entryTime: state.entryTime || new Date().toISOString(),
          stopLossPercent: state.stopLossPercent,
          partialTakeProfitPercent: state.partialTakeProfitPercent ?? 0,
          takeProfitPercent: state.takeProfitPercent,
          partialTpTaken: Boolean(state.partialTpTaken),
          partialTpRealizedUsdt: state.partialTpRealizedUsdt ?? 0,
          trailingStopEnabled: state.trailingStopEnabled,
          trailingActivationPercent: state.trailingActivationPercent,
          trailingCallbackPercent: state.trailingCallbackPercent,
          highestPrice: state.highestPrice ?? state.entryPrice,
          lowestPrice: state.lowestPrice ?? state.entryPrice,
          trailingArmed: state.trailingArmed,
          profitLockTier: state.profitLockTier ?? (state.trailingArmed ? 1 : 0),
          exchangeStopOrderId: state.exchangeStopOrderId ?? null,
          exchangeStopPrice: state.exchangeStopPrice ?? null,
          lastCheckedPrice: state.lastCheckedPrice ?? null,
          lastStopLossCheckAt: state.lastStopLossCheckAt ?? null,
          livePrice: market.livePrice,
        },
      ];
    }
    return [];
  }, [
    state.openPositions,
    state.inPosition,
    state.symbol,
    state.marketType,
    state.positionSide,
    state.leverage,
    state.heldQty,
    state.entryPrice,
    state.entryQuoteUsdt,
    state.entryOrderId,
    state.entryTime,
    state.stopLossPercent,
    state.partialTakeProfitPercent,
    state.takeProfitPercent,
    state.partialTpTaken,
    state.partialTpRealizedUsdt,
    state.trailingStopEnabled,
    state.trailingActivationPercent,
    state.trailingCallbackPercent,
    state.highestPrice,
    state.lowestPrice,
    state.trailingArmed,
    state.profitLockTier,
    state.exchangeStopOrderId,
    state.exchangeStopPrice,
    state.lastCheckedPrice,
    state.lastStopLossCheckAt,
    market.livePrice,
  ]);

  const maxOpenPositions = state.maxOpenPositions ?? 3;

  useEffect(() => {
    if (openPositions.length === 0) {
      setConfirmCloseSymbol(null);
      setConfirmCloseAll(false);
    } else if (confirmCloseSymbol && !openPositions.some((p) => p.symbol === confirmCloseSymbol)) {
      setConfirmCloseSymbol(null);
    }
  }, [openPositions, confirmCloseSymbol]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  const breakevenPct = Math.max(0.14, state.feePercentPerSide * 2 + 0.04);

  const enrichedPositions = useMemo(() => {
    return openPositions.map((pos) => {
      const side = pos.positionSide || 'LONG';
      const livePx =
        pos.livePrice ?? (pos.symbol === state.symbol ? market.livePrice : null) ?? pos.lastCheckedPrice ?? null;
      const stopTriggerPrice = pos.partialTpTaken
        ? side === 'SHORT'
          ? pos.entryPrice * (1 - breakevenPct / 100)
          : pos.entryPrice * (1 + breakevenPct / 100)
        : side === 'SHORT'
          ? pos.entryPrice * (1 + pos.stopLossPercent / 100)
          : pos.entryPrice * (1 - pos.stopLossPercent / 100);

      const partialTpPrice =
        (pos.partialTakeProfitPercent ?? 0) > 0
          ? side === 'SHORT'
            ? pos.entryPrice * (1 - (pos.partialTakeProfitPercent ?? 0) / 100)
            : pos.entryPrice * (1 + (pos.partialTakeProfitPercent ?? 0) / 100)
          : null;

      const takeProfitTargetPrice =
        pos.takeProfitPercent > 0
          ? side === 'SHORT'
            ? pos.entryPrice * (1 - pos.takeProfitPercent / 100)
            : pos.entryPrice * (1 + pos.takeProfitPercent / 100)
          : null;

      const peakPrice = side === 'SHORT' ? (pos.lowestPrice ?? pos.entryPrice) : (pos.highestPrice ?? pos.entryPrice);
      const profitLock =
        pos.trailingStopEnabled && pos.entryPrice > 0
          ? computeProfitLock({
              side,
              entryPrice: pos.entryPrice,
              peakPrice,
              currentTier: pos.profitLockTier ?? (pos.trailingArmed ? 1 : 0),
              stopLossPercent: pos.stopLossPercent,
              trailingActivationPercent: pos.trailingActivationPercent,
              trailingCallbackPercent: pos.trailingCallbackPercent,
              feePercentPerSide: state.feePercentPerSide,
            })
          : null;

      const estExitNotional = livePx !== null ? livePx * pos.heldQty : pos.entryQuoteUsdt;
      const estRoundTripFeeUsdt =
        pos.estFeeUsdt ?? (pos.entryQuoteUsdt + estExitNotional) * (Math.max(0, state.feePercentPerSide) / 100);
      const grossUsdt =
        livePx !== null
          ? side === 'SHORT'
            ? (pos.entryPrice - livePx) * pos.heldQty
            : (livePx - pos.entryPrice) * pos.heldQty
          : null;
      const unrealizedPnlUsdt =
        pos.unrealizedPnlUsdt !== undefined && pos.unrealizedPnlUsdt !== null
          ? pos.unrealizedPnlUsdt
          : grossUsdt !== null
            ? grossUsdt - estRoundTripFeeUsdt
            : null;

      const marginBase =
        pos.marginUsdt ?? (pos.marketType === 'FUTURES' ? pos.entryQuoteUsdt / Math.max(1, pos.leverage) : pos.entryQuoteUsdt);
      const unrealizedPnlPct =
        pos.unrealizedPnlPct !== undefined && pos.unrealizedPnlPct !== null
          ? pos.unrealizedPnlPct
          : unrealizedPnlUsdt !== null && marginBase > 0
            ? (unrealizedPnlUsdt / marginBase) * 100
            : null;

      const distanceToStopPct =
        livePx !== null && livePx > 0
          ? side === 'SHORT'
            ? ((stopTriggerPrice - livePx) / livePx) * 100
            : ((livePx - stopTriggerPrice) / livePx) * 100
          : null;

      return {
        pos,
        side,
        livePx,
        stopTriggerPrice,
        partialTpPrice,
        takeProfitTargetPrice,
        profitLock,
        estRoundTripFeeUsdt,
        unrealizedPnlUsdt,
        marginBase,
        unrealizedPnlPct,
        distanceToStopPct,
      };
    });
  }, [openPositions, state.symbol, state.feePercentPerSide, market.livePrice, breakevenPct]);

  const combinedTotals = useMemo(() => {
    if (openSummary && openSummary.count === openPositions.length) {
      return openSummary;
    }
    let totalMarginUsdt = 0;
    let totalNotionalUsdt = 0;
    let totalUnrealizedPnlUsdt = 0;
    let totalEstFeesUsdt = 0;
    for (const item of enrichedPositions) {
      totalMarginUsdt += item.marginBase;
      totalNotionalUsdt += item.pos.entryQuoteUsdt;
      totalEstFeesUsdt += item.estRoundTripFeeUsdt;
      if (item.unrealizedPnlUsdt !== null) {
        totalUnrealizedPnlUsdt += item.unrealizedPnlUsdt;
      }
    }
    const totalUnrealizedRoePct =
      totalMarginUsdt > 0 ? (totalUnrealizedPnlUsdt / totalMarginUsdt) * 100 : 0;
    return {
      count: openPositions.length,
      maxOpenPositions,
      totalMarginUsdt,
      totalNotionalUsdt,
      totalUnrealizedPnlUsdt,
      totalUnrealizedRoePct,
      totalEstFeesUsdt,
    };
  }, [openSummary, openPositions.length, enrichedPositions, maxOpenPositions]);

  const winRate =
    state.totalTrades > 0 ? Math.round((state.winningTrades / state.totalTrades) * 100) : 0;

  const filteredTrades = useMemo(() => {
    if (reasonFilter === 'ALL') {
      return state.tradeHistory;
    }
    return state.tradeHistory.filter((t) => t.exitReason === reasonFilter);
  }, [state.tradeHistory, reasonFilter]);

  const formingCountdown =
    indicator?.formingCloseTime !== null && indicator?.formingCloseTime !== undefined
      ? formatCountdown(indicator.formingCloseTime - nowMs)
      : '—';

  const formingDelta =
    indicator?.formingOpenPrice !== null &&
    indicator?.formingOpenPrice !== undefined &&
    indicator?.formingClosePrice !== null &&
    indicator?.formingClosePrice !== undefined
      ? indicator.formingClosePrice - indicator.formingOpenPrice
      : null;

  const engineHeadline = !state.botRunning
    ? 'Bot Stopped'
    : state.paused
      ? 'Bot Paused'
      : openPositions.length > 1
        ? `Running · ${openPositions.length}/${maxOpenPositions} Positions Open`
        : openPositions.length === 1
          ? `Running · ${openPositions[0].positionSide} ${openPositions[0].symbol} Open`
          : 'Running · Autonomous Guard Active';

  const nextActionHint = !state.botRunning
    ? 'Click Start to let the autonomous engine inspect trend, volatility, and live candles.'
    : state.paused
      ? 'New entries are paused. Real-time 0ms Stop-Loss, Take-Profit & Trailing Lock stay active.'
      : openPositions.length > 0 && openPositions.length < maxOpenPositions
        ? `Holding ${openPositions.length}/${maxOpenPositions} trades — continuing to scan other trending coins for open slots.`
        : indicator?.decisionNote || 'Evaluating real-time multi-timeframe structure & dynamic ATR risk.';

  const regimeMeta = indicator ? formatRegimeLabel(indicator.regime) : null;
  const dailyPnl = state.dailyRealizedPnlUsdt ?? 0;
  const profitShieldActive = dailyPnl > 0;

  return (
    <div className="space-y-6">
      {/* Live Bot Control Bar & Trade Allocation */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h2
                className={`text-base font-semibold ${
                  !state.botRunning
                    ? 'text-slate-700 dark:text-slate-300'
                    : state.paused
                      ? 'text-amber-700 dark:text-amber-400'
                      : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {engineHeadline}
              </h2>
              <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                {state.symbol} · Auto {state.timeframe}+{indicator?.macroTimeframe || getMacroTfLabel(state.timeframe)} ·{' '}
                {state.marketType === 'FUTURES' ? `Futures ${state.leverage}x` : 'Spot'} ({environment.executionMode}) ·{' '}
                <span className={market.streamConnected ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-amber-700 dark:text-amber-400'}>
                  {market.streamConnected ? 'LIVE WS 0ms' : 'Syncing'}
                </span>
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{nextActionHint}</p>
            {actionBanner && (
              <p className="text-xs font-medium text-slate-800 dark:text-slate-200 mt-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 inline-block">
                {actionBanner}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={onStart}
              disabled={actionLoading || state.botRunning}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              Start
            </button>

            <button
              type="button"
              onClick={onStop}
              disabled={actionLoading || (!state.botRunning && !state.inPosition)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Square className="w-3.5 h-3.5" />
              Stop
            </button>

            <button
              type="button"
              onClick={onTogglePause}
              disabled={actionLoading}
              className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg border transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
                state.paused
                  ? 'bg-amber-600 hover:bg-amber-700 text-white border-amber-600'
                  : 'bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 border-slate-300 dark:border-slate-700'
              }`}
            >
              {state.paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
              {state.paused ? 'Resume' : 'Pause'}
            </button>

            <button
              type="button"
              onClick={async () => {
                setConfirmCloseSymbol(null);
                setConfirmCloseAll(false);
                setReasonFilter('ALL');
                await onReset();
              }}
              disabled={actionLoading}
              title="Reset stuck positions, locks, and logs (keeps PnL, daily guard & closed trade history)"
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset
            </button>
          </div>
        </div>

        {/* Quick Coin Switcher, Auto-Rotate Watchlist & Trade Size Bar */}
        {(() => {
          const effectiveLev = state.marketType === 'FUTURES' ? draftLeverage : 1;
          const parsedMargin = Number(draftMargin);
          const validMargin =
            Number.isFinite(parsedMargin) && parsedMargin >= 0.25 ? Number(parsedMargin.toFixed(2)) : 0;
          const parsedOrderUsd = Number(draftOrderUsd);
          const effOrder =
            Number.isFinite(parsedOrderUsd) && parsedOrderUsd > 0
              ? parsedOrderUsd
              : validMargin * effectiveLev;
          const minSymNotional = market.filters?.minNotional
            ? Number(market.filters.minNotional)
            : state.symbol === 'BTCUSDT'
              ? 50
              : state.symbol === 'ETHUSDT'
                ? 20
                : 5;
          const currentDailyLossCap = state.maxDailyLossUsdt ?? 3;
          const parsedDailyLoss = Number(draftMaxDailyLoss);
          const validDailyLoss =
            Number.isFinite(parsedDailyLoss) && parsedDailyLoss >= 0.5
              ? Number(parsedDailyLoss.toFixed(2))
              : 0;
          const baseCoins = [
            'SOLUSDT',
            'XRPUSDT',
            'DOGEUSDT',
            'ADAUSDT',
            'BNBUSDT',
            'ETHUSDT',
            'SUIUSDT',
            'LINKUSDT',
            'BTCUSDT',
          ];
          const allCoins = Array.from(
            new Set([...(state.watchlistSymbols || []), ...baseCoins, state.symbol])
          );
          const isDirty =
            validMargin !== state.quoteAmountUsdt ||
            draftLeverage !== state.leverage ||
            validDailyLoss !== currentDailyLossCap ||
            draftMaxOpenPositions !== maxOpenPositions;
          const autoRotate = state.autoRotateCoins !== false;
          const newsEventEnabled = state.newsEventTradingEnabled !== false;

          return (
            <div className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
              {/* 1-Click Coin Switcher Row */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">Switch Coin</span>
                  <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
                    {allCoins.map((sym) => {
                      const active = sym === state.symbol;
                      const openPosForSym = openPositions.find((p) => p.symbol === sym);
                      return (
                        <button
                          key={sym}
                          type="button"
                          disabled={actionLoading}
                          onClick={() => {
                            if (!active) {
                              void onUpdateConfig({ symbol: sym });
                            }
                          }}
                          title={openPosForSym ? `${sym} has an open ${openPosForSym.positionSide} position — click to view chart` : `View ${sym}`}
                          className={`px-2.5 py-1 text-xs font-mono font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 inline-flex items-center gap-1.5 ${
                            active
                              ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-sm'
                              : openPosForSym
                                ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20'
                                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-white/70 dark:hover:bg-slate-700/70'
                          }`}
                        >
                          {openPosForSym && (
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                openPosForSym.positionSide === 'LONG' ? 'bg-emerald-500' : 'bg-red-500'
                              }`}
                            />
                          )}
                          {sym.replace('USDT', '')}
                        </button>
                      );
                    })}
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const clean = customCoin.trim().toUpperCase();
                      if (!clean) return;
                      const pair = clean.endsWith('USDT') ? clean : `${clean}USDT`;
                      const nextList = Array.from(new Set([...(state.watchlistSymbols || []), pair]));
                      setCustomCoin('');
                      void onUpdateConfig({ symbol: pair, watchlistSymbols: nextList });
                    }}
                    className="flex items-center gap-1"
                  >
                    <input
                      type="text"
                      value={customCoin}
                      disabled={actionLoading}
                      onChange={(e) => setCustomCoin(e.target.value.toUpperCase())}
                      placeholder="SUI / AVAX"
                      aria-label="Add custom coin"
                      className="h-7 w-24 px-2 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 disabled:bg-slate-100 dark:disabled:bg-slate-800"
                    />
                    <button
                      type="submit"
                      disabled={actionLoading || customCoin.trim().length < 2}
                      className="h-7 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-md disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      Go
                    </button>
                  </form>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => onUpdateConfig({ newsEventTradingEnabled: !newsEventEnabled })}
                    className={`h-8 px-3 text-xs font-semibold rounded-lg border transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
                      newsEventEnabled
                        ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/60'
                        : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    News &amp; Event Mode: {newsEventEnabled ? 'ON' : 'OFF'}
                  </button>

                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => onUpdateConfig({ autoRotateCoins: !autoRotate })}
                    className={`h-8 px-3 text-xs font-semibold rounded-lg border transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
                      autoRotate
                        ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/60'
                        : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    Auto-Switch Coins: {autoRotate ? 'ON' : 'OFF'}
                  </button>
                </div>
              </div>

              {/* 1-Click Strategy Timeframe Switcher Row */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">Timeframe</span>
                <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
                  {TIMEFRAME_OPTIONS.map((tf) => {
                    const active = tf === state.timeframe;
                    return (
                      <button
                        key={tf}
                        type="button"
                        disabled={actionLoading}
                        onClick={() => {
                          if (!active) {
                            void onUpdateConfig({ timeframe: tf });
                          }
                        }}
                        className={`px-2.5 py-1 text-xs font-mono font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
                          active
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-sm'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-white/70 dark:hover:bg-slate-700/70'
                        }`}
                      >
                        {tf}
                      </button>
                    );
                  })}
                </div>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                  Macro: {indicator?.macroTimeframe || getMacroTfLabel(state.timeframe)}
                </span>
              </div>

              {/* Margin, Leverage & Trade Dollar Size Controls */}
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <label htmlFor="cfg-margin" className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      Margin (USDT)
                    </label>
                    <input
                      id="cfg-margin"
                      type="number"
                      min={0.25}
                      max={100000}
                      step={0.25}
                      value={draftMargin}
                      disabled={actionLoading}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setDraftMargin(raw);
                        const m = Number(raw);
                        if (Number.isFinite(m) && m >= 0) {
                          setDraftOrderUsd(String(Number((m * effectiveLev).toFixed(2))));
                        }
                      }}
                      className="h-8 w-24 px-2.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  {state.marketType === 'FUTURES' && (
                    <div>
                      <label htmlFor="cfg-lev" className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Leverage
                      </label>
                      <select
                        id="cfg-lev"
                        value={draftLeverage}
                        disabled={actionLoading}
                        onChange={(e) => {
                          const nextLev = Number(e.target.value);
                          setDraftLeverage(nextLev);
                          const m = Number(draftMargin);
                          if (Number.isFinite(m) && m >= 0) {
                            setDraftOrderUsd(String(Number((m * nextLev).toFixed(2))));
                          }
                        }}
                        className="h-8 px-2.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                      >
                        {[1, 2, 3, 5, 10, 15, 20].map((lev) => (
                          <option key={lev} value={lev}>
                            {lev}x
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div>
                    <label htmlFor="cfg-order-usd" className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      Trade Size ($ USD)
                    </label>
                    <input
                      id="cfg-order-usd"
                      type="number"
                      min={1}
                      max={2000000}
                      step={0.5}
                      value={draftOrderUsd}
                      disabled={actionLoading}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setDraftOrderUsd(raw);
                        const usd = Number(raw);
                        if (Number.isFinite(usd) && usd >= 0) {
                          setDraftMargin(String(Number((usd / effectiveLev).toFixed(2))));
                        }
                      }}
                      className="h-8 w-28 px-2.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  <div>
                    <label htmlFor="cfg-daily-loss" className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      Daily Loss Max ($)
                    </label>
                    <input
                      id="cfg-daily-loss"
                      type="number"
                      min={0.5}
                      max={10000}
                      step={0.5}
                      value={draftMaxDailyLoss}
                      disabled={actionLoading}
                      onChange={(e) => setDraftMaxDailyLoss(e.target.value)}
                      className="h-8 w-24 px-2.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  <div>
                    <label htmlFor="cfg-max-open" className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      Max Open Trades
                    </label>
                    <select
                      id="cfg-max-open"
                      value={draftMaxOpenPositions}
                      disabled={actionLoading}
                      onChange={(e) => setDraftMaxOpenPositions(Number(e.target.value))}
                      className="h-8 px-2.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                    >
                      {[1, 2, 3, 4, 5].map((n) => (
                        <option key={n} value={n}>
                          {n} {n === 1 ? 'coin' : 'coins'}
                        </option>
                      ))}
                    </select>
                  </div>

                  <button
                    type="button"
                    disabled={actionLoading || !isDirty || validMargin < 0.25 || validDailyLoss < 0.5}
                    onClick={() =>
                      onUpdateConfig({
                        quoteAmountUsdt: validMargin,
                        leverage: draftLeverage,
                        maxDailyLossUsdt: validDailyLoss,
                        maxOpenPositions: draftMaxOpenPositions,
                      })
                    }
                    className="h-8 px-3.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Apply Settings
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 w-full">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mr-1">Quick Trade Size:</span>
                    {[5, 10, 25, 50, 100].map((presetUsd) => {
                      const activePreset = Math.abs(state.quoteAmountUsdt * (state.marketType === 'FUTURES' ? state.leverage : 1) - presetUsd) < 0.15;
                      return (
                        <button
                          key={presetUsd}
                          type="button"
                          disabled={actionLoading}
                          onClick={() => {
                            const nextMargin = Math.max(0.25, Number((presetUsd / effectiveLev).toFixed(2)));
                            setDraftOrderUsd(String(presetUsd));
                            setDraftMargin(String(nextMargin));
                            void onUpdateConfig({
                              quoteAmountUsdt: nextMargin,
                              leverage: draftLeverage,
                            });
                          }}
                          className={`h-7 px-2.5 text-xs font-mono font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                            activePreset
                              ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                          }`}
                        >
                          ${presetUsd}
                        </button>
                      );
                    })}
                  </div>

                  <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <span>
                      Margin ${validMargin.toFixed(2)} × {effectiveLev}x = ${effOrder.toFixed(2)} USDT
                    </span>
                    <span aria-hidden="true"> · </span>
                    <span className={effOrder > 0 && effOrder < minSymNotional ? 'text-amber-700 dark:text-amber-400 font-semibold' : ''}>
                      {state.symbol} min ${minSymNotional}
                      {effOrder > 0 && effOrder < minSymNotional ? ' (Below Binance min)' : ''}
                    </span>
                    {validMargin > 0 && validMargin < 0.25 && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span className="text-red-600 dark:text-red-400 font-semibold">Min margin $0.25</span>
                      </>
                    )}
                    {validDailyLoss > 0 && validDailyLoss < 0.5 && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span className="text-red-600 dark:text-red-400 font-semibold">Min daily cap $0.50</span>
                      </>
                    )}
                    {autoRotate && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span>Scanning trending coins (up to {maxOpenPositions} concurrent)</span>
                      </>
                    )}
                    {!autoRotate && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span>Single-coin focus · Max {maxOpenPositions} concurrent</span>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>
          );
        })()}
      </div>

      {/* Auto-Pause Alert Banner */}
      {state.paused && (
        <div
          role="alert"
          className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-sm font-semibold text-red-900 dark:text-red-200">
                Trading Paused —{' '}
                {(state.dailyRealizedPnlUsdt ?? 0) <= -(state.maxDailyLossUsdt ?? 3)
                  ? 'Daily Max Loss Limit Reached'
                  : state.consecutiveLosses >= state.maxConsecutiveLosses
                    ? 'Consecutive Loss Limit Reached'
                    : 'Manual Pause Active'}
              </h2>
              <p className="text-xs text-red-700 dark:text-red-300 mt-1">
                {state.pauseReason ||
                  `Reached ${state.consecutiveLosses} of ${state.maxConsecutiveLosses} consecutive losses. New entries are blocked.`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onResume}
            disabled={actionLoading}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Play className="w-3.5 h-3.5" />
            Reset &amp; Resume
          </button>
        </div>
      )}

      {/* 5-Column KPI Strip */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800">
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Bot State</div>
          <div className="mt-2 flex items-baseline gap-2">
            <span
              className={`text-xl font-semibold ${
                !state.botRunning
                  ? 'text-slate-600 dark:text-slate-400'
                  : state.paused
                    ? 'text-red-600 dark:text-red-400'
                    : openPositions.length > 0
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {!state.botRunning
                ? 'Stopped'
                : state.paused
                  ? 'Paused'
                  : openPositions.length > 1
                    ? `${openPositions.length} / ${maxOpenPositions} Open`
                    : openPositions.length === 1
                      ? `${openPositions[0].positionSide} Open`
                      : 'Watching'}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
              {openPositions.length === 1 ? openPositions[0].symbol : state.symbol}
            </span>
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
            {state.marketType === 'FUTURES' ? `Futures ${state.leverage}x` : 'Spot'} · {environment.executionMode} ·{' '}
            {state.quoteAmountUsdt} USDT · Slots {openPositions.length}/{maxOpenPositions}
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Binance {environment.executionMode === 'LIVE' ? 'Live' : environment.executionMode === 'TESTNET' ? 'Demo' : 'Paper'} Wallet
          </div>
          <div className="mt-2 text-xl font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {wallet && !wallet.error
              ? `$${wallet.totalBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : state.paperDryRun
                ? 'Paper Mode'
                : 'Unavailable'}
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
            {wallet && !wallet.error
              ? `Free $${wallet.availableBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} · Open ${wallet.unrealizedPnl >= 0 ? '+' : ''}${wallet.unrealizedPnl.toFixed(3)}`
              : wallet?.error
                ? wallet.error
                : 'Connect Binance API keys'}
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Live Binance Price (0ms WS)</div>
          <div className="mt-2 text-xl font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {market.livePrice !== null ? `$${formatPrice(market.livePrice)}` : 'Unavailable'}
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 truncate">
            {market.priceError
              ? market.priceError
              : market.filters
                ? `Step ${market.filters.stepSize} · Min ${Number(market.filters.minNotional)} ${market.filters.quoteAsset}`
                : 'Fetching exchange filters'}
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Cumulative Realized Net PnL</div>
          <div
            className={`mt-2 text-xl font-semibold font-mono tabular-nums ${
              state.totalPnlUsdt > 0
                ? 'text-emerald-700 dark:text-emerald-400'
                : state.totalPnlUsdt < 0
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {state.totalPnlUsdt >= 0 ? '+' : ''}
            {state.totalPnlUsdt.toFixed(3)} USDT
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {state.totalTrades} closed trades · {winRate}% win rate
          </div>
        </div>

        <div className="p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Autonomous Risk Guard</div>
            <button
              type="button"
              disabled={
                actionLoading ||
                (state.consecutiveLosses === 0 &&
                  Math.abs(state.dailyRealizedPnlUsdt ?? 0) < 0.0001 &&
                  !(
                    state.paused &&
                    state.pauseReason &&
                    /consecutive losing trades|Daily max loss/i.test(state.pauseReason)
                  ))
              }
              onClick={() => void onResetRiskGuard()}
              title="Reset consecutive losses and today's realized PnL guard"
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              Reset
            </button>
          </div>
          <div
            className={`mt-2 text-xl font-semibold font-mono tabular-nums ${
              dailyPnl <= -(state.maxDailyLossUsdt ?? 3) ||
              (!profitShieldActive && state.consecutiveLosses >= state.maxConsecutiveLosses) ||
              (profitShieldActive && state.consecutiveLosses >= state.maxConsecutiveLosses * 2) ||
              (state.paused && state.pauseReason && /consecutive|Daily max loss/i.test(state.pauseReason))
                ? 'text-red-600 dark:text-red-400'
                : dailyPnl < 0 || state.consecutiveLosses > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {state.consecutiveLosses} / {state.maxConsecutiveLosses} losses
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            Today {dailyPnl >= 0 ? '+' : ''}
            {dailyPnl.toFixed(2)} / -${(state.maxDailyLossUsdt ?? 3).toFixed(2)} cap ·{' '}
            {profitShieldActive ? 'Profit Shield ON' : 'BTC & Spread Guard ON'}
          </div>
        </div>
      </div>

      {/* Active Positions & Combined Real-Time Profit Monitor */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Active Trades &amp; Real-Time Profit Monitor ({openPositions.length} / {maxOpenPositions} Open)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Evaluated every live Binance tick (0ms) across all open coins · Uptime {formatUptime(environment.uptimeSeconds)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onRefresh}
              disabled={actionLoading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Sync
            </button>
            {openPositions.length > 1 && !confirmCloseAll && (
              <button
                type="button"
                onClick={() => {
                  setConfirmCloseSymbol(null);
                  setConfirmCloseAll(true);
                }}
                disabled={actionLoading}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg hover:bg-red-100 dark:hover:bg-red-900/60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <XCircle className="w-3.5 h-3.5" />
                Close All ({openPositions.length})
              </button>
            )}
            {openPositions.length > 1 && confirmCloseAll && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={async () => {
                    setConfirmCloseAll(false);
                    await onManualClose(undefined, true);
                  }}
                  disabled={actionLoading}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 cursor-pointer whitespace-nowrap"
                >
                  Confirm Close All
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmCloseAll(false)}
                  className="px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>

        {openPositions.length > 0 ? (
          <div className="pt-5 space-y-5">
            {/* Combined Portfolio Open Trades PnL Banner */}
            <div
              className={`rounded-xl border p-4 grid grid-cols-2 lg:grid-cols-4 gap-4 ${
                combinedTotals.totalUnrealizedPnlUsdt >= 0
                  ? 'bg-emerald-50/70 dark:bg-emerald-950/25 border-emerald-200 dark:border-emerald-900/70'
                  : 'bg-red-50/70 dark:bg-red-950/25 border-red-200 dark:border-red-900/70'
              }`}
            >
              <div>
                <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  Combined Open Net PnL ({openPositions.length} {openPositions.length === 1 ? 'Trade' : 'Trades'})
                </div>
                <div
                  className={`mt-1 text-lg font-bold font-mono tabular-nums ${
                    combinedTotals.totalUnrealizedPnlUsdt >= 0
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {combinedTotals.totalUnrealizedPnlUsdt >= 0 ? '+' : ''}
                  {combinedTotals.totalUnrealizedPnlUsdt.toFixed(3)} USDT
                </div>
                <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                  {combinedTotals.totalUnrealizedRoePct >= 0 ? '+' : ''}
                  {combinedTotals.totalUnrealizedRoePct.toFixed(2)}% Combined ROE
                </div>
              </div>

              <div>
                <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">Open Positions</div>
                <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {openPositions.length} / {maxOpenPositions} Active Slots
                </div>
                <div className="mt-0.5 text-xs font-mono text-slate-600 dark:text-slate-400 truncate">
                  {openPositions.map((p) => `${p.symbol.replace('USDT', '')} ${p.positionSide === 'LONG' ? 'L' : 'S'}`).join(' · ')}
                </div>
              </div>

              <div>
                <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">Total Margin &amp; Exposure</div>
                <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  ${combinedTotals.totalMarginUsdt.toFixed(2)} Margin
                </div>
                <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                  Notional ${combinedTotals.totalNotionalUsdt.toFixed(2)} USDT
                </div>
              </div>

              <div>
                <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">Est. Round-Trip Fees</div>
                <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  ~${combinedTotals.totalEstFeesUsdt.toFixed(3)} USDT
                </div>
                <div className="mt-0.5 text-xs font-mono text-slate-600 dark:text-slate-400">
                  Already deducted from Net PnL
                </div>
              </div>
            </div>

            {/* Individual Open Trade Cards */}
            <div className="space-y-4">
              {enrichedPositions.map((item) => {
                const {
                  pos,
                  side,
                  livePx,
                  stopTriggerPrice,
                  partialTpPrice,
                  takeProfitTargetPrice,
                  profitLock,
                  estRoundTripFeeUsdt,
                  unrealizedPnlUsdt,
                  unrealizedPnlPct,
                  distanceToStopPct,
                } = item;
                const isChartFocused = pos.symbol === state.symbol;
                const isConfirmingThis = confirmCloseSymbol === pos.symbol;

                return (
                  <div
                    key={pos.symbol}
                    className={`rounded-xl border p-5 transition-colors ${
                      isChartFocused
                        ? 'border-slate-400 dark:border-slate-600 bg-slate-50/60 dark:bg-slate-800/40'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/30 dark:bg-slate-900/60'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          disabled={actionLoading || isChartFocused}
                          onClick={() => void onUpdateConfig({ symbol: pos.symbol })}
                          className={`text-sm font-bold font-mono inline-flex items-center gap-2 cursor-pointer disabled:cursor-default ${
                            isChartFocused
                              ? 'text-slate-900 dark:text-white'
                              : 'text-slate-800 dark:text-slate-200 hover:underline'
                          }`}
                        >
                          <span>{pos.symbol}</span>
                          <span className={side === 'LONG' ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
                            {side}
                          </span>
                        </button>
                        <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                          {pos.marketType === 'FUTURES' ? `${pos.leverage}x` : 'Spot'} · #{pos.entryOrderId || 'LIVE'}
                          {isChartFocused ? ' · Chart Active' : ''}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-3">
                        <div className="text-right font-mono tabular-nums">
                          <span
                            className={`text-sm font-bold ${
                              unrealizedPnlUsdt !== null && unrealizedPnlUsdt >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {unrealizedPnlUsdt !== null
                              ? `${unrealizedPnlUsdt >= 0 ? '+' : ''}${unrealizedPnlUsdt.toFixed(3)} USDT`
                              : '—'}
                          </span>
                          {unrealizedPnlPct !== null && (
                            <span className="ml-1.5 text-xs text-slate-500 dark:text-slate-400">
                              ({unrealizedPnlPct >= 0 ? '+' : ''}
                              {unrealizedPnlPct.toFixed(2)}% ROE)
                            </span>
                          )}
                        </div>

                        {!isChartFocused && (
                          <button
                            type="button"
                            disabled={actionLoading}
                            onClick={() => void onUpdateConfig({ symbol: pos.symbol })}
                            className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                          >
                            View Chart
                          </button>
                        )}

                        {!isConfirmingThis ? (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmCloseAll(false);
                              setConfirmCloseSymbol(pos.symbol);
                            }}
                            disabled={actionLoading}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg hover:bg-red-100 dark:hover:bg-red-900/60 cursor-pointer whitespace-nowrap"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            Close {pos.symbol.replace('USDT', '')}
                          </button>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={async () => {
                                setConfirmCloseSymbol(null);
                                await onManualClose(pos.symbol, false);
                              }}
                              disabled={actionLoading}
                              className="px-2.5 py-1 text-xs font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 cursor-pointer whitespace-nowrap"
                            >
                              Confirm Close
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmCloseSymbol(null)}
                              className="px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="pt-4 grid grid-cols-2 sm:grid-cols-4 gap-5">
                      <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Entry Price</div>
                        <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          ${formatPrice(pos.entryPrice)}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {formatTime(pos.entryTime)}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Live Price &amp; Qty</div>
                        <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          {livePx !== null ? `$${formatPrice(livePx)}` : 'Syncing...'}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          Qty {pos.heldQty} · {pos.entryQuoteUsdt.toFixed(2)} USDT
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Net Unrealized PnL (After Fees)</div>
                        <div
                          className={`mt-1 text-sm font-semibold font-mono tabular-nums ${
                            unrealizedPnlUsdt !== null && unrealizedPnlUsdt >= 0
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {unrealizedPnlUsdt !== null
                            ? `${unrealizedPnlUsdt >= 0 ? '+' : ''}${unrealizedPnlUsdt.toFixed(3)} USDT`
                            : '—'}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {unrealizedPnlPct !== null
                            ? `${unrealizedPnlPct >= 0 ? '+' : ''}${unrealizedPnlPct.toFixed(2)}% ROE · Fee ~$${estRoundTripFeeUsdt.toFixed(3)}`
                            : 'Awaiting ticker'}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Last Tick Check</div>
                        <div className="mt-1 text-sm font-medium font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          {formatTime(pos.lastStopLossCheckAt)}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {market.streamConnected ? 'Real-time tick stream' : 'Fallback 5s'}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {pos.partialTpTaken ? 'Runner Breakeven Floor' : 'Auto Stop-Loss Trigger'}
                        </div>
                        <div
                          className={`mt-1 text-sm font-semibold font-mono tabular-nums ${
                            pos.partialTpTaken ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          ${formatPrice(stopTriggerPrice)}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {pos.partialTpTaken
                            ? `Fee-safe +${breakevenPct.toFixed(2)}% (TP1 +$${(pos.partialTpRealizedUsdt ?? 0).toFixed(2)} banked)`
                            : distanceToStopPct !== null
                              ? `${distanceToStopPct >= 0 ? '+' : ''}${distanceToStopPct.toFixed(2)}% buffer`
                              : `${pos.stopLossPercent}% dynamic SL`}
                          {pos.exchangeStopOrderId ? ` · STOP #${pos.exchangeStopOrderId}` : ''}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {pos.partialTpTaken ? 'Runner Target (TP2)' : 'TP1 (50%) / Full TP2'}
                        </div>
                        <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                          {!pos.partialTpTaken && partialTpPrice !== null
                            ? `$${formatPrice(partialTpPrice)} → $${formatPrice(takeProfitTargetPrice)}`
                            : takeProfitTargetPrice !== null
                              ? `$${formatPrice(takeProfitTargetPrice)}`
                              : 'Dynamic'}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {!pos.partialTpTaken && (pos.partialTakeProfitPercent ?? 0) > 0
                            ? `50% @ +${pos.partialTakeProfitPercent}% · Runner +${pos.takeProfitPercent}%`
                            : `+${pos.takeProfitPercent}% move (+${(pos.takeProfitPercent * (pos.marketType === 'FUTURES' ? pos.leverage : 1)).toFixed(1)}% ROE)`}
                        </div>
                      </div>
                      <div className="col-span-2">
                        <div className="text-xs text-slate-500 dark:text-slate-400">4-Tier Progressive Profit Lock</div>
                        <div
                          className={`mt-1 text-sm font-semibold font-mono tabular-nums ${
                            profitLock && profitLock.tier >= 1 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {!pos.trailingStopEnabled || !profitLock
                            ? 'Disabled'
                            : profitLock.tier >= 1 && profitLock.lockPrice !== null
                              ? `Lock ${profitLock.tier}/4 · $${formatPrice(profitLock.lockPrice)}`
                              : `Arms Lock 1/4 @ $${formatPrice(profitLock.nextTierArmPrice)}`}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {!pos.trailingStopEnabled || !profitLock
                            ? 'Enable trailing lock in Settings'
                            : profitLock.tier >= 1
                              ? `Peak +${profitLock.peakGainPct.toFixed(2)}% · Locked +${(profitLock.lockedGainPct ?? 0).toFixed(2)}%${
                                  profitLock.nextTier && profitLock.nextTierArmPrice !== null
                                    ? ` · Next ${profitLock.nextTier}/4 @ $${formatPrice(profitLock.nextTierArmPrice)}`
                                    : ' · Max Tier (86% peak)'
                                }`
                              : `Needs +${(profitLock.nextTierArmPct ?? pos.trailingActivationPercent).toFixed(2)}% · 4-tier ratchet`}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="pt-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-sm text-slate-600 dark:text-slate-300">
            <div>
              <div className="font-medium text-slate-900 dark:text-slate-100">
                {!state.botRunning
                  ? 'No active open position — press Start to run the autonomous algorithm'
                  : state.cooldownCandlesRemaining > 0
                    ? `Post-loss cooldown (${state.cooldownCandlesRemaining} candles left) — guarding capital`
                    : `No active open position — scanning coins for up to ${maxOpenPositions} concurrent trades`}
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Last event: {state.lastSignalSummary || 'None recorded yet'}
                {state.lastSignalAt ? ` · ${formatTime(state.lastSignalAt)}` : ''}
              </div>
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400 font-mono shrink-0">
              Mode: {environment.executionMode} · Fee {state.feePercentPerSide}%/side
            </div>
          </div>
        )}
      </div>

      {/* Autonomous Multi-Factor Quant Engine Telemetry */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Autonomous Quant Engine ({state.timeframe} + {indicator?.macroTimeframe || getMacroTfLabel(state.timeframe)} Trend · {state.symbol})
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Inspects up to 420 historical candles (ADX, Volume, Support/Resistance, EMA20/50/200, {indicator?.macroTimeframe || getMacroTfLabel(state.timeframe)} macro &amp; walk-forward backtest)
            </p>
          </div>
          {regimeMeta && (
            <div className={`text-xs font-semibold ${regimeMeta.tone}`}>
              {regimeMeta.text}
            </div>
          )}
        </div>

        {!indicator ? (
          <p className="pt-4 text-xs text-slate-500 dark:text-slate-400">Syncing live Binance candles and computing indicators...</p>
        ) : indicator.error ? (
          <div className="pt-4 text-xs text-red-700 dark:text-red-400">
            Indicator sync issue: {indicator.error}
          </div>
        ) : (
          <div className="pt-5 space-y-5">
            {/* Forming Candle + Autonomous Regime Telemetry */}
            <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg p-4 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Live Forming Candle</div>
                <div
                  className={`mt-1 text-sm font-semibold ${
                    indicator.formingZone === 'GREEN'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : indicator.formingZone === 'RED'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {indicator.formingZone === 'GREEN'
                    ? 'Green (Going Up)'
                    : indicator.formingZone === 'RED'
                      ? 'Red (Going Down)'
                      : 'Grey (Undecided)'}
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  Close in {formingCountdown}
                  {indicator.liveSignal && (
                    <span className={indicator.liveSignal === 'BUY' ? ' text-emerald-700 dark:text-emerald-400 font-semibold' : ' text-red-600 dark:text-red-400 font-semibold'}>
                      {' '}
                      · Live {indicator.liveSignal} ready
                    </span>
                  )}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Forming Open → Live</div>
                <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  ${formatPrice(indicator.formingOpenPrice)} → ${formatPrice(indicator.formingClosePrice)}
                </div>
                <div
                  className={`text-xs font-mono tabular-nums ${
                    formingDelta !== null && formingDelta >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {formingDelta !== null ? `${formingDelta >= 0 ? '+' : ''}${formingDelta.toFixed(2)}` : '—'}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Macro Trend &amp; Structure</div>
                <div
                  className={`mt-1 text-sm font-semibold ${
                    indicator.macroTrend === 'BULLISH'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : indicator.macroTrend === 'BEARISH'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {indicator.macroTimeframe} {indicator.macroTrend}
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  EMA20 ${formatPrice(indicator.emaFast)} · EMA50 ${formatPrice(indicator.emaSlow)}
                </div>
                {indicator.vwap !== null && indicator.vwap !== undefined && (
                  <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    VWAP ${formatPrice(indicator.vwap)} (
                    {(indicator.vwapDistancePct ?? 0) >= 0 ? '+' : ''}
                    {(indicator.vwapDistancePct ?? 0).toFixed(2)}%)
                  </div>
                )}
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Volatility &amp; Oscillators</div>
                <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  ATR {indicator.atrPercent.toFixed(2)}% · RSI {indicator.rsi.toFixed(1)}
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  AO {indicator.ao >= 0 ? '+' : ''}
                  {indicator.ao.toFixed(2)} · AC {indicator.ac >= 0 ? '+' : ''}
                  {indicator.ac.toFixed(2)}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">ADX, Volume &amp; S/R</div>
                <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  ADX {(indicator.adx ?? 0).toFixed(0)} · Vol {(indicator.volumeRatio ?? 1).toFixed(2)}x
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate">
                  S ${formatPrice(indicator.supportLevel)} · R ${formatPrice(indicator.resistanceLevel)}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Setup Score &amp; Old-Candle Edge</div>
                <div
                  className={`mt-1 text-sm font-semibold font-mono tabular-nums ${
                    (indicator.signalScore ?? 0) >= 68
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : (indicator.signalScore ?? 0) >= 50
                        ? 'text-slate-900 dark:text-slate-100'
                        : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  Score {indicator.signalScore ?? 0} / 100
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {indicator.historicalStats && indicator.historicalStats.trades > 0
                    ? `Hist ${indicator.historicalStats.winRate}% (${indicator.historicalStats.wins}/${indicator.historicalStats.trades}, ${indicator.historicalStats.netPnlPct >= 0 ? '+' : ''}${indicator.historicalStats.netPnlPct}%)`
                    : `Scanned ${indicator.historicalStats?.candlesAnalyzed ?? 0} candles`}
                </div>
              </div>
            </div>

            {(indicator.externalSignals || indicator.tradingView) && (
              <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg p-4 grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
                {indicator.tradingView && (
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">TradingView Signal (Free)</div>
                    <div
                      className={`mt-1 text-sm font-semibold font-mono tabular-nums ${
                        indicator.tradingView.rating5m === 'STRONG_BUY' || indicator.tradingView.rating5m === 'BUY'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : indicator.tradingView.rating5m === 'STRONG_SELL' || indicator.tradingView.rating5m === 'SELL'
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {indicator.tradingView.rating5m.replace('_', ' ')} ({indicator.tradingView.score5m >= 0 ? '+' : ''}
                      {indicator.tradingView.score5m.toFixed(2)})
                    </div>
                    <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
                      15m {indicator.tradingView.rating15m.replace('_', ' ')} · 1h {indicator.tradingView.rating1h.replace('_', ' ')}
                    </div>
                    {(indicator.tradingView.rating5m === 'BUY' || indicator.tradingView.rating5m === 'STRONG_BUY') &&
                      indicator.formingZone === 'RED' && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-400 mt-0.5">
                          Live candle RED — new buy blocked
                        </div>
                      )}
                    {(indicator.tradingView.rating5m === 'SELL' || indicator.tradingView.rating5m === 'STRONG_SELL') &&
                      indicator.formingZone === 'GREEN' && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-400 mt-0.5">
                          Live candle GREEN — new sell blocked
                        </div>
                      )}
                  </div>
                )}
                {indicator.externalSignals && (
                  <>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">External Flow Consensus</div>
                      <div
                        className={`mt-1 text-sm font-semibold font-mono tabular-nums ${
                          indicator.externalSignals.bias === 'BULLISH'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : indicator.externalSignals.bias === 'BEARISH'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {indicator.externalSignals.bias} ({indicator.externalSignals.consensusScore >= 0 ? '+' : ''}
                        {indicator.externalSignals.consensusScore})
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        {indicator.externalSignals.openInterestChangePct !== null &&
                        indicator.externalSignals.openInterestChangePct !== undefined
                          ? `OI ${indicator.externalSignals.openInterestChangePct >= 0 ? '+' : ''}${indicator.externalSignals.openInterestChangePct.toFixed(2)}% (${indicator.externalSignals.openInterestTrend || 'FLAT'})`
                          : 'Confirms or blocks entries'}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Top Traders (Smart Money)</div>
                      <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                        {indicator.externalSignals.topTraderLongPct}% L / {indicator.externalSignals.topTraderShortPct}% S
                      </div>
                      <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        Long/Short Ratio {indicator.externalSignals.topTraderRatio.toFixed(2)}x
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">5m Taker Buy/Sell &amp; Funding</div>
                      <div
                        className={`mt-1 text-sm font-semibold font-mono tabular-nums ${
                          indicator.externalSignals.takerBuySellRatio >= 1.07
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : indicator.externalSignals.takerBuySellRatio <= 0.93
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        Taker {indicator.externalSignals.takerBuySellRatio.toFixed(2)}x
                      </div>
                      <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        Funding {indicator.externalSignals.fundingRatePct >= 0 ? '+' : ''}
                        {indicator.externalSignals.fundingRatePct.toFixed(4)}%
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Market Fear &amp; Greed Index</div>
                      <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                        {indicator.externalSignals.fearGreedValue !== null
                          ? `${indicator.externalSignals.fearGreedValue} / 100`
                          : 'Unavailable'}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {indicator.externalSignals.fearGreedLabel || 'Alternative.me live feed'}
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            <LiveCandlestickChart
              symbol={state.symbol}
              timeframe={indicator.timeframe}
              candles={indicator.chartCandles ?? []}
              state={state}
              livePrice={market.livePrice}
              theme={theme}
            />
          </div>
        )}
      </div>

      {/* Live News, Binance Announcements & Macro Event Radar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Newspaper className="w-4 h-4 text-slate-700 dark:text-slate-300" />
              Live News, Binance Announcements &amp; Macro Event Radar
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Guards pre-news fake stop-hunt wicks (12m prior) and catches verified 1m volume + Taker breakouts ({state.newsEventTradingEnabled !== false ? 'Enabled' : 'Disabled'})
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
            <span
              className={`px-2.5 py-1 rounded-md border font-semibold ${
                news?.windowMode === 'PRE_EVENT_GUARD'
                  ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                  : news?.windowMode === 'POST_EVENT_BREAKOUT'
                    ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                    : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
              }`}
            >
              {news?.windowMode === 'PRE_EVENT_GUARD'
                ? `PRE-EVENT WICK GUARD (${news.activeEventDeltaMins ?? 0}m)`
                : news?.windowMode === 'POST_EVENT_BREAKOUT'
                  ? `POST-EVENT BREAKOUT (${Math.abs(news.activeEventDeltaMins ?? 0)}m after)`
                  : 'WINDOW: NORMAL'}
            </span>
            <span
              className={`px-2.5 py-1 rounded-md border font-semibold ${
                news?.overallBias === 'BULLISH'
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                  : news?.overallBias === 'BEARISH'
                    ? 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900'
                    : 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
              }`}
            >
              BIAS: {news?.overallBias || 'NEUTRAL'}
            </span>
          </div>
        </div>

        <div className="pt-4 space-y-4">
          {news?.lastSpike && (
            <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs">
                <Zap
                  className={`w-4 h-4 shrink-0 ${
                    news.lastSpike.signal === 'BUY'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : news.lastSpike.signal === 'SELL'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-slate-500 dark:text-slate-400'
                  }`}
                />
                <span className="font-semibold text-slate-900 dark:text-slate-100 font-mono">{news.lastSpike.symbol} 1m Radar:</span>
                <span className="text-slate-700 dark:text-slate-300 font-mono">{news.lastSpike.note}</span>
              </div>
              {news.lastSpike.signal && (
                <span
                  className={`text-xs font-mono font-semibold px-2 py-0.5 rounded border ${
                    news.lastSpike.signal === 'BUY'
                      ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                      : 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-300 dark:border-red-900'
                  }`}
                >
                  {news.lastSpike.signal} · Score {news.lastSpike.score}/100
                </span>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* USD Macro Economic Events */}
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" />
                  USD Macro Economic Events (CPI / FOMC / NFP)
                </span>
                <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {news?.economicEvents?.length ?? 0} tracked
                </span>
              </div>
              {!news ? (
                <div className="p-4 text-xs text-slate-500 dark:text-slate-400">Loading economic calendar...</div>
              ) : news.economicEvents.length === 0 ? (
                <div className="p-4 text-xs text-slate-500 dark:text-slate-400">No High/Medium USD events in the next 36 hours.</div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800/80 max-h-64 overflow-y-auto">
                  {news.economicEvents.map((ev, idx) => (
                    <div key={`${ev.title}-${idx}`} className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded ${
                              ev.impact === 'High'
                                ? 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900'
                                : 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                            }`}
                          >
                            {ev.impact.toUpperCase()}
                          </span>
                          <span className="font-medium text-slate-900 dark:text-slate-100 truncate">{ev.title}</span>
                        </div>
                        {(ev.forecast || ev.previous) && (
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                            {ev.forecast ? `Forecast ${ev.forecast}` : ''}
                            {ev.forecast && ev.previous ? ' · ' : ''}
                            {ev.previous ? `Prev ${ev.previous}` : ''}
                          </div>
                        )}
                      </div>
                      <div className="text-right font-mono tabular-nums shrink-0">
                        <div className="text-slate-800 dark:text-slate-200 font-medium">{formatRelativeTime(ev.dateIso, nowMs)}</div>
                        <div className="text-[10px] text-slate-400 dark:text-slate-500">{formatTime(ev.dateIso)}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Binance Announcements & Live Crypto Headlines */}
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                  <Newspaper className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" />
                  Binance Listings/Delistings &amp; Crypto Headlines
                </span>
                <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {news?.headlines?.length ?? 0} live
                </span>
              </div>
              {!news ? (
                <div className="p-4 text-xs text-slate-500 dark:text-slate-400">Fetching Binance announcements &amp; RSS feeds...</div>
              ) : news.headlines.length === 0 ? (
                <div className="p-4 text-xs text-slate-500 dark:text-slate-400">No headlines available right now.</div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800/80 max-h-64 overflow-y-auto">
                  {news.headlines.map((item) => (
                    <div key={item.id} className="px-4 py-2.5 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <div className="flex items-start justify-between gap-2">
                        {item.url ? (
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noreferrer"
                            className="font-medium text-slate-900 dark:text-slate-100 hover:text-emerald-700 dark:hover:text-emerald-400 inline-flex items-start gap-1 leading-snug"
                          >
                            <span>{item.title}</span>
                            <ExternalLink className="w-3 h-3 shrink-0 mt-0.5 text-slate-400 dark:text-slate-500" />
                          </a>
                        ) : (
                          <span className="font-medium text-slate-900 dark:text-slate-100 leading-snug">{item.title}</span>
                        )}
                        <span
                          className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                            item.sentiment === 'BULLISH'
                              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                              : item.sentiment === 'BEARISH'
                                ? 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300'
                                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {item.sentiment}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">{item.source}</span>
                        <span>·</span>
                        <span>{item.coins.join(', ')}</span>
                        <span>·</span>
                        <span>{formatRelativeTime(item.publishedAt, nowMs)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Trade History Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Closed Trade Ledger</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Completed round-trip executions with fill pricing, side, and exit trigger
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              {(['ALL', 'SIGNAL', 'PARTIAL_TP', 'TAKE_PROFIT', 'TRAILING_STOP', 'STOP_LOSS', 'MANUAL'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setReasonFilter(tab)}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    reasonFilter === tab
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {tab === 'ALL'
                    ? 'All'
                    : tab === 'SIGNAL'
                      ? 'Signal'
                      : tab === 'PARTIAL_TP'
                        ? 'TP1 50%'
                        : tab === 'TAKE_PROFIT'
                          ? 'Take-Profit'
                          : tab === 'TRAILING_STOP'
                            ? 'Trailing'
                            : tab === 'STOP_LOSS'
                              ? 'Stop-Loss'
                              : 'Manual'}
                </button>
              ))}
            </div>

            {state.tradeHistory.length > 0 || state.totalTrades > 0 || state.totalPnlUsdt !== 0 ? (
              confirmClearHistory ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={async () => {
                      await onClearHistory();
                      setConfirmClearHistory(false);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Confirm Clear
                  </button>
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => setConfirmClearHistory(false)}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => setConfirmClearHistory(true)}
                  title="Clear closed trade history and reset cumulative ledger PnL counters"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/60 border border-red-200 dark:border-red-900 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Reset History
                </button>
              )
            ) : null}
          </div>
        </div>

        {filteredTrades.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <div className="text-sm font-medium text-slate-900 dark:text-slate-100">No closed trades recorded yet</div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-md mx-auto">
              Press Start above and the autonomous algorithm will open and lock profits only when trend, volatility, and momentum align.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/70 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Closed</th>
                  <th className="py-2.5 px-4">Symbol</th>
                  <th className="py-2.5 px-4">Side</th>
                  <th className="py-2.5 px-4">Exit Reason</th>
                  <th className="py-2.5 px-4">Mode</th>
                  <th className="py-2.5 px-4 text-right">Qty</th>
                  <th className="py-2.5 px-4 text-right">Entry</th>
                  <th className="py-2.5 px-4 text-right">Exit</th>
                  <th className="py-2.5 px-4 text-right">Net PnL (USDT)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                {filteredTrades.map((trade) => (
                  <tr key={trade.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50 h-10">
                    <td className="px-4 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {formatTime(trade.closedAt)}
                    </td>
                    <td className="px-4 font-mono font-medium text-slate-900 dark:text-slate-100">{trade.symbol}</td>
                    <td
                      className={`px-4 font-mono font-semibold ${
                        (trade.positionSide || 'LONG') === 'LONG' ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      {trade.positionSide || 'LONG'}
                    </td>
                    <td className="px-4 whitespace-nowrap">
                      <span
                        className={`font-medium ${
                          trade.exitReason === 'STOP_LOSS'
                            ? 'text-red-700 dark:text-red-400'
                            : trade.exitReason === 'TAKE_PROFIT' ||
                                trade.exitReason === 'PARTIAL_TP' ||
                                trade.exitReason === 'TRAILING_STOP'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : trade.exitReason === 'MANUAL'
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {trade.exitReason === 'STOP_LOSS'
                          ? 'Stop-Loss'
                          : trade.exitReason === 'PARTIAL_TP'
                            ? 'Partial TP 50%'
                            : trade.exitReason === 'TAKE_PROFIT'
                              ? 'Take-Profit'
                              : trade.exitReason === 'TRAILING_STOP'
                                ? 'Trailing Lock'
                                : trade.exitReason === 'MANUAL'
                                  ? 'Manual'
                                  : 'Auto / Signal'}
                      </span>
                    </td>
                    <td className="px-4 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {trade.mode} {trade.marketType || 'SPOT'}
                    </td>
                    <td className="px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">{trade.qty}</td>
                    <td className="px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      ${formatPrice(trade.entryPrice)}
                    </td>
                    <td className="px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      ${formatPrice(trade.exitPrice)}
                    </td>
                    <td
                      className={`px-4 text-right font-mono tabular-nums font-medium whitespace-nowrap ${
                        trade.pnlUsdt >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      <div>
                        {trade.pnlUsdt >= 0 ? '+' : ''}
                        {trade.pnlUsdt.toFixed(3)} ({trade.pnlPercent >= 0 ? '+' : ''}
                        {trade.pnlPercent.toFixed(2)}%)
                      </div>
                      {trade.feeUsdt !== undefined && trade.feeUsdt > 0 && (
                        <div className="text-[10px] text-slate-400 dark:text-slate-500">Fee ${trade.feeUsdt.toFixed(3)}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Server Execution Log Stream */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Recent Bot Events</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Live server event buffer (autonomous filters, order fills, profit locks)
            </p>
          </div>
          <span className="text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">{logs.length} entries</span>
        </div>
        <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/80 font-mono text-xs">
          {logs.map((entry) => (
            <div key={entry.id} className="px-4 sm:px-6 py-2 flex flex-wrap sm:flex-nowrap items-start gap-2 sm:gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50">
              <span className="text-slate-400 dark:text-slate-500 tabular-nums shrink-0">{formatTime(entry.timestamp)}</span>
              <span
                className={`w-12 shrink-0 font-semibold ${
                  entry.level === 'ERROR'
                    ? 'text-red-600 dark:text-red-400'
                    : entry.level === 'WARN'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {entry.level}
              </span>
              <span
                className={`w-24 shrink-0 ${
                  entry.category === 'TAKEPROFIT' ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {entry.category}
              </span>
              <span className="text-slate-800 dark:text-slate-200 break-words w-full sm:w-auto sm:min-w-0 sm:flex-1">{entry.message}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
