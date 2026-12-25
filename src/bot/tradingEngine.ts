import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { evaluateBillWilliamsSignals, getMacroTimeframe } from './billWilliams.ts';
import { binanceClient, roundStepSize } from './binanceClient.ts';
import { botLogger } from './logger.ts';
import { MarketStream } from './marketStream.ts';
import { newsEventService } from './newsEventService.ts';
import { computeProfitLock } from './profitLock.ts';
import { getDefaultBotState, loadBotState, saveBotState } from './stateStore.ts';
import { tradingViewClient } from './tradingViewClient.ts';
import type {
  BotState,
  CandleTimeframe,
  ExitReason,
  IndicatorSnapshot,
  MarketType,
  NewsEventSnapshot,
  OpenPosition,
  OpenPositionsSummary,
  PositionSide,
  ProfitLockTier,
  SignalAction,
  TradeRecord,
  WebhookPayload,
} from './types.ts';
import { syncLegacyFieldsFromPositions } from './stateStore.ts';

const STRATEGY_FALLBACK_MS = 8000;
const RISK_FALLBACK_MS = 5000;
const ALLOWED_TIMEFRAMES = new Set<CandleTimeframe>(['1m', '3m', '5m', '15m', '30m', '1h', '4h']);

export interface WebhookResult {
  status: 'executed' | 'ignored';
  reason?: string;
  action: SignalAction;
  symbol: string;
  trade?: TradeRecord;
  state: BotState;
}

export interface StartBotResult {
  actionSummary: string;
  executedSignal: SignalAction | null;
  state: BotState;
  indicator: IndicatorSnapshot | null;
}

export interface ConfigUpdatePayload {
  symbol?: string;
  marketType?: MarketType;
  leverage?: number;
  quoteAmountUsdt?: number;
  stopLossPercent?: number;
  takeProfitPercent?: number;
  trailingStopEnabled?: boolean;
  trailingActivationPercent?: number;
  trailingCallbackPercent?: number;
  feePercentPerSide?: number;
  maxConsecutiveLosses?: number;
  maxOpenPositions?: number;
  stopLossPollMs?: number;
  autoStrategyEnabled?: boolean;
  timeframe?: CandleTimeframe;
  autoRotateCoins?: boolean;
  newsEventTradingEnabled?: boolean;
  watchlistSymbols?: string[];
  maxDailyLossUsdt?: number;
  paperDryRun?: boolean;
}

export class TradingEngine extends EventEmitter {
  private state: BotState;
  private mutexTail: Promise<void> = Promise.resolve();
  private stopLossTimer: ReturnType<typeof setInterval> | null = null;
  private strategyTimer: ReturnType<typeof setInterval> | null = null;
  private indicatorSnapshot: IndicatorSnapshot | null = null;
  private newsSnapshot: NewsEventSnapshot | null = null;
  private stream = new MarketStream();
  private livePrice: number | null = null;
  private lastTickAt: number | null = null;
  private livePricesBySymbol = new Map<string, { price: number; at: number }>();
  private tickRiskBusySymbols = new Set<string>();
  private lastRiskEvalPriceBySymbol = new Map<string, number>();
  private lastExchangeSlCheckBySymbol = new Map<string, number>();
  private lastLiveEntryCandleCloseTime: number | null = null;
  private lastWatchlistScanAt = 0;
  private lastEventSpikeScanAt = 0;
  private lastSubTfScanAt = 0;
  private lastFocusSwitchAt = 0;
  private lastClosedAtBySymbol = new Map<string, { atMs: number; side: PositionSide; pnlUsdt: number }>();
  private lastSubTfEntryKeyBySymbol = new Map<string, number>();
  private postCloseScanTimer: ReturnType<typeof setTimeout> | null = null;
  private isShuttingDown = false;

  constructor() {
    super();
    this.state = loadBotState();
    this.livePrice = this.state.lastCheckedPrice;
    if (this.livePrice && this.livePrice > 0) {
      this.livePricesBySymbol.set(this.state.symbol, { price: this.livePrice, at: Date.now() });
    }
    for (const pos of this.getOpenPositions()) {
      const px = pos.lastCheckedPrice ?? pos.entryPrice;
      if (px > 0) {
        this.livePricesBySymbol.set(pos.symbol, { price: px, at: Date.now() });
      }
    }
  }

  private getOpenPositions(): OpenPosition[] {
    if (!Array.isArray(this.state.openPositions)) {
      this.state.openPositions = [];
    }
    return this.state.openPositions;
  }

  private findOpenPosition(symbol: string): OpenPosition | undefined {
    const clean = symbol.trim().toUpperCase();
    return this.getOpenPositions().find((p) => p.symbol === clean);
  }

  private hasOpenPosition(symbol: string): boolean {
    return Boolean(this.findOpenPosition(symbol));
  }

  private getMaxOpenPositions(): number {
    return Math.max(1, Math.min(5, Math.floor(this.state.maxOpenPositions ?? 3)));
  }

  private hasOpenCapacity(): boolean {
    return this.getOpenPositions().length < this.getMaxOpenPositions();
  }

  private syncStreamSymbols(): void {
    const extras = this.getOpenPositions()
      .map((p) => p.symbol)
      .filter((s) => s !== this.state.symbol);
    this.stream.setExtraSymbols(extras);
  }

  private syncLegacyPositionFields(persist = false): void {
    syncLegacyFieldsFromPositions(this.state);
    this.syncStreamSymbols();
    if (persist) {
      saveBotState(this.state);
    }
  }

  private ensureDailyPnlWindow(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (this.state.dailyLossDate !== today) {
      this.state.dailyLossDate = today;
      this.state.dailyRealizedPnlUsdt = 0;
      if (this.state.paused && this.state.pauseReason?.startsWith('Daily max loss limit')) {
        this.state.paused = false;
        this.state.pauseReason = null;
        botLogger.info('STATE', `New UTC day (${today}): daily PnL counter reset and daily loss pause lifted.`);
      }
      if (!this.state.paused && this.state.consecutiveLosses >= this.state.maxConsecutiveLosses) {
        this.state.paused = true;
        this.state.pauseReason = `Paused across UTC day rollover: ${this.state.consecutiveLosses}/${this.state.maxConsecutiveLosses} consecutive losing trades require operator review`;
        botLogger.warn('STATE', this.state.pauseReason);
      }
    }
  }

  private emitChange(): void {
    this.emit('change');
  }

  start(): void {
    this.setupMarketStream();
    this.restartRiskFallbackPoller();
    this.restartStrategyFallbackPoller();
    botLogger.info(
      'SYSTEM',
      `Autonomous TradingEngine started (running=${this.state.botRunning}, ${binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType)} ${this.state.marketType}, tf=${this.state.timeframe}+${getMacroTimeframe(this.state.timeframe)})`
    );
  }

  stop(): void {
    this.isShuttingDown = true;
    this.stream.stop();
    if (this.stopLossTimer) {
      clearInterval(this.stopLossTimer);
      this.stopLossTimer = null;
    }
    if (this.strategyTimer) {
      clearInterval(this.strategyTimer);
      this.strategyTimer = null;
    }
    if (this.postCloseScanTimer) {
      clearTimeout(this.postCloseScanTimer);
      this.postCloseScanTimer = null;
    }
    saveBotState(this.state);
    botLogger.info('SYSTEM', 'TradingEngine stopped cleanly and state.json flushed');
  }

  private setupMarketStream(): void {
    this.stream.removeAllListeners();

    this.stream.on('status', () => {
      this.emitChange();
    });

    this.stream.on('tick', ({ symbol, price, eventTime }) => {
      if (this.isShuttingDown) return;
      const isFocusSymbol = symbol === this.state.symbol;
      const openPos = this.findOpenPosition(symbol);
      if (!isFocusSymbol && !openPos) return;

      this.livePricesBySymbol.set(symbol, { price, at: eventTime });
      if (openPos) {
        openPos.lastCheckedPrice = price;
      }

      if (isFocusSymbol) {
        this.livePrice = price;
        this.lastTickAt = eventTime;
        this.state.lastCheckedPrice = price;

        if (this.indicatorSnapshot && this.indicatorSnapshot.symbol === symbol) {
          const candles = this.indicatorSnapshot.chartCandles;
          let nextCandles = candles;
          if (candles.length > 0 && this.indicatorSnapshot.formingCloseTime !== null) {
            const last = candles[candles.length - 1];
            const prevClosed = candles.length >= 2 ? candles[candles.length - 2] : null;
            const kFast = 2 / 21;
            const kSlow = 2 / 51;
            const anchorFast = prevClosed?.emaFast ?? last.emaFast;
            const anchorSlow = prevClosed?.emaSlow ?? last.emaSlow;
            nextCandles = [
              ...candles.slice(0, -1),
              {
                ...last,
                high: Math.max(last.high, price),
                low: Math.min(last.low, price),
                close: price,
                emaFast:
                  typeof anchorFast === 'number' && Number.isFinite(anchorFast)
                    ? Number((price * kFast + anchorFast * (1 - kFast)).toFixed(4))
                    : last.emaFast,
                emaSlow:
                  typeof anchorSlow === 'number' && Number.isFinite(anchorSlow)
                    ? Number((price * kSlow + anchorSlow * (1 - kSlow)).toFixed(4))
                    : last.emaSlow,
              },
            ];
          }
          this.indicatorSnapshot = {
            ...this.indicatorSnapshot,
            formingClosePrice: price,
            chartCandles: nextCandles,
          };
        }
      }

      this.emitChange();

      // Instant 0ms SL / TP / Trailing Profit evaluation on every live tick per open symbol
      if (openPos && !this.tickRiskBusySymbols.has(symbol)) {
        const prev = this.lastRiskEvalPriceBySymbol.get(symbol) ?? null;
        if (prev === null || Math.abs(price - prev) / prev >= 0.0001) {
          this.lastRiskEvalPriceBySymbol.set(symbol, price);
          this.tickRiskBusySymbols.add(symbol);
          void this.evaluateRiskAtPrice(price, symbol).finally(() => {
            this.tickRiskBusySymbols.delete(symbol);
          });
        }
      }
    });

    this.stream.on('kline', ({ symbol, candle, isClosed }) => {
      if (this.isShuttingDown || symbol !== this.state.symbol) return;
      this.livePricesBySymbol.set(symbol, { price: candle.close, at: Date.now() });
      this.livePrice = candle.close;
      this.lastTickAt = Date.now();
      this.state.lastCheckedPrice = candle.close;

      if (this.indicatorSnapshot && this.indicatorSnapshot.symbol === symbol) {
        const openSec = Math.floor(candle.openTime / 1000);
        const candles = this.indicatorSnapshot.chartCandles;
        let nextCandles = candles;
        if (candles.length > 0) {
          const last = candles[candles.length - 1];
          const prevClosed = candles.length >= 2 ? candles[candles.length - 2] : null;
          const kFast = 2 / 21;
          const kSlow = 2 / 51;
          const anchorFast = last.time === openSec ? (prevClosed?.emaFast ?? last.emaFast) : last.emaFast;
          const anchorSlow = last.time === openSec ? (prevClosed?.emaSlow ?? last.emaSlow) : last.emaSlow;
          const updatedBar = {
            time: openSec,
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close,
            emaFast:
              typeof anchorFast === 'number' && Number.isFinite(anchorFast)
                ? Number((candle.close * kFast + anchorFast * (1 - kFast)).toFixed(4))
                : undefined,
            emaSlow:
              typeof anchorSlow === 'number' && Number.isFinite(anchorSlow)
                ? Number((candle.close * kSlow + anchorSlow * (1 - kSlow)).toFixed(4))
                : undefined,
          };
          if (last.time === openSec) {
            nextCandles = [...candles.slice(0, -1), { ...last, ...updatedBar }];
          } else if (openSec > last.time) {
            nextCandles = [...candles.slice(-89), updatedBar];
          }
        }

        this.indicatorSnapshot = {
          ...this.indicatorSnapshot,
          formingCloseTime: isClosed ? null : candle.closeTime,
          formingOpenPrice: candle.open,
          formingClosePrice: candle.close,
          chartCandles: nextCandles,
        };
      }

      this.emitChange();

      if (isClosed) {
        // Immediate candle-close evaluation with 0ms delay
        void this.evaluateAutoStrategy();
      }
    });

    const extraSymbols = this.getOpenPositions()
      .map((p) => p.symbol)
      .filter((s) => s !== this.state.symbol);

    this.stream.start(
      this.state.symbol,
      this.state.timeframe,
      this.state.marketType,
      binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType),
      extraSymbols
    );
  }

  private enrichOpenPosition(pos: OpenPosition): OpenPosition {
    const livePrice =
      this.livePricesBySymbol.get(pos.symbol)?.price ??
      this.stream.getLastPrice(pos.symbol) ??
      pos.lastCheckedPrice ??
      (pos.symbol === this.state.symbol ? this.livePrice : null) ??
      null;
    const marginUsdt =
      pos.marketType === 'FUTURES'
        ? Number((pos.entryQuoteUsdt / Math.max(1, pos.leverage)).toFixed(4))
        : Number(pos.entryQuoteUsdt.toFixed(4));
    const feeRate = Math.max(0, this.state.feePercentPerSide) / 100;
    const exitNotional = livePrice && livePrice > 0 ? livePrice * pos.heldQty : pos.entryQuoteUsdt;
    const estFeeUsdt = Number(((pos.entryQuoteUsdt + exitNotional) * feeRate).toFixed(4));

    let unrealizedPnlUsdt: number | null = null;
    let unrealizedPnlPct: number | null = null;
    if (livePrice && livePrice > 0 && pos.entryPrice > 0 && pos.heldQty > 0) {
      const gross =
        pos.positionSide === 'SHORT'
          ? (pos.entryPrice - livePrice) * pos.heldQty
          : (livePrice - pos.entryPrice) * pos.heldQty;
      unrealizedPnlUsdt = Number((gross - estFeeUsdt).toFixed(4));
      unrealizedPnlPct = marginUsdt > 0 ? Number(((unrealizedPnlUsdt / marginUsdt) * 100).toFixed(2)) : 0;
    }

    return {
      ...pos,
      livePrice,
      marginUsdt,
      estFeeUsdt,
      unrealizedPnlUsdt,
      unrealizedPnlPct,
    };
  }

  getOpenPositionsSummary(): OpenPositionsSummary {
    const enriched = this.getOpenPositions().map((p) => this.enrichOpenPosition(p));
    let totalMarginUsdt = 0;
    let totalNotionalUsdt = 0;
    let totalUnrealizedPnlUsdt = 0;
    let totalEstFeesUsdt = 0;

    for (const pos of enriched) {
      totalMarginUsdt += pos.marginUsdt ?? 0;
      totalNotionalUsdt += pos.entryQuoteUsdt;
      totalUnrealizedPnlUsdt += pos.unrealizedPnlUsdt ?? 0;
      totalEstFeesUsdt += pos.estFeeUsdt ?? 0;
    }

    const totalUnrealizedRoePct =
      totalMarginUsdt > 0 ? Number(((totalUnrealizedPnlUsdt / totalMarginUsdt) * 100).toFixed(2)) : 0;

    return {
      count: enriched.length,
      maxOpenPositions: this.getMaxOpenPositions(),
      totalMarginUsdt: Number(totalMarginUsdt.toFixed(4)),
      totalNotionalUsdt: Number(totalNotionalUsdt.toFixed(4)),
      totalUnrealizedPnlUsdt: Number(totalUnrealizedPnlUsdt.toFixed(4)),
      totalUnrealizedRoePct,
      totalEstFeesUsdt: Number(totalEstFeesUsdt.toFixed(4)),
    };
  }

  getState(): BotState {
    const openPositions = this.getOpenPositions().map((p) => this.enrichOpenPosition(p));
    return {
      ...this.state,
      openPositions,
      maxOpenPositions: this.getMaxOpenPositions(),
      tradeHistory: [...this.state.tradeHistory],
    };
  }

  getIndicatorSnapshot(): IndicatorSnapshot | null {
    return this.indicatorSnapshot;
  }

  getNewsEventSnapshot(): NewsEventSnapshot | null {
    return this.newsSnapshot;
  }

  async getLiveNewsSnapshot(forceRefresh = false): Promise<NewsEventSnapshot | null> {
    try {
      const base = await newsEventService.getSnapshot(forceRefresh);
      const spike = await newsEventService.evaluateEventSpike(this.state.symbol, base).catch(() => null);
      const enriched: NewsEventSnapshot = {
        ...base,
        lastSpike: spike ?? base.lastSpike,
      };
      this.newsSnapshot = enriched;
      return enriched;
    } catch {
      return this.newsSnapshot;
    }
  }

  getLiveMarketInfo(): { livePrice: number | null; streamConnected: boolean; lastTickAt: number | null } {
    return {
      livePrice: this.livePrice ?? this.state.lastCheckedPrice,
      streamConnected: this.stream.isConnected(),
      lastTickAt: this.lastTickAt,
    };
  }

  private restartRiskFallbackPoller(): void {
    if (this.stopLossTimer) {
      clearInterval(this.stopLossTimer);
      this.stopLossTimer = null;
    }
    if (this.isShuttingDown) {
      return;
    }
    this.stopLossTimer = setInterval(() => {
      void this.checkStopLoss();
    }, RISK_FALLBACK_MS);
  }

  private restartStrategyFallbackPoller(): void {
    if (this.strategyTimer) {
      clearInterval(this.strategyTimer);
      this.strategyTimer = null;
    }
    if (this.isShuttingDown) {
      return;
    }
    void this.evaluateAutoStrategy();
    this.strategyTimer = setInterval(() => {
      void this.evaluateAutoStrategy();
    }, STRATEGY_FALLBACK_MS);
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutexTail.then(task, task);
    this.mutexTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async fetchAndEvaluateSnapshot(symbol: string, timeframe: CandleTimeframe): Promise<IndicatorSnapshot> {
    const macroTf = getMacroTimeframe(timeframe);
    const [klines, macroKlines, externalSignals, tradingView] = await Promise.all([
      binanceClient.getKlines(symbol, timeframe, 420, this.state.marketType, this.state.paperDryRun),
      binanceClient.getKlines(symbol, macroTf, 120, this.state.marketType, this.state.paperDryRun).catch(() => []),
      binanceClient.getExternalMarketSignals(symbol).catch(() => null),
      tradingViewClient.getSignals(symbol, this.state.marketType).catch(() => null),
    ]);

    const snapshot = evaluateBillWilliamsSignals(
      symbol,
      timeframe,
      klines,
      macroKlines,
      this.state.feePercentPerSide
    );
    snapshot.externalSignals = externalSignals;
    snapshot.tradingView = tradingView;

    // Override forming price with live WebSocket price only when matching real market range (prevents Testnet thin-book lag from skewing VWAP/EMA math)
    if (
      symbol === this.state.symbol &&
      this.livePrice &&
      this.livePrice > 0 &&
      (this.state.marketType === 'SPOT' || !this.state.paperDryRun)
    ) {
      const refCandlePx = snapshot.formingClosePrice ?? snapshot.lastClosedPrice;
      const divPct = refCandlePx > 0 ? (Math.abs(this.livePrice - refCandlePx) / refCandlePx) * 100 : 0;
      if (divPct <= 0.35) {
        snapshot.formingClosePrice = this.livePrice;
      }
    }

    this.applyExternalConsensusSignal(snapshot);

    return snapshot;
  }

  private applyExternalConsensusSignal(snapshot: IndicatorSnapshot): void {
    if (snapshot.error || snapshot.pendingSignal || snapshot.liveSignal || snapshot.regime === 'LOW_VOLATILITY') {
      return;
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
    const candleDurationMs = tfDurationMs[snapshot.timeframe] ?? 300_000;
    const elapsedMs =
      snapshot.formingCloseTime !== null
        ? candleDurationMs - Math.max(0, snapshot.formingCloseTime - Date.now())
        : 0;
    if (elapsedMs < Math.max(30_000, Math.round(candleDurationMs * 0.55))) {
      return;
    }

    const volRatio = snapshot.volumeRatio ?? 1;
    const adxVal = snapshot.adx ?? 0;
    if (snapshot.atrPercent < 0.15 || snapshot.atrPercent > 0.72 || volRatio < 0.92 || volRatio > 3.5 || adxVal < 20) {
      return;
    }

    const hist = snapshot.historicalStats;
    const poorHistoricalEdge = Boolean(
      hist &&
        ((hist.trades >= 6 &&
          (hist.winRate < 36 || (hist.winRate <= 42 && hist.netPnlPct <= -1.2))) ||
          (hist.trades >= 3 && hist.winRate === 0 && hist.netPnlPct <= -1.0))
    );
    if (poorHistoricalEdge) {
      return;
    }

    const tv = snapshot.tradingView;
    const ext = snapshot.externalSignals;
    if (!tv || !ext) {
      return;
    }

    const formingUp =
      snapshot.formingOpenPrice !== null &&
      snapshot.formingClosePrice !== null &&
      snapshot.formingClosePrice > snapshot.formingOpenPrice;
    const formingDown =
      snapshot.formingOpenPrice !== null &&
      snapshot.formingClosePrice !== null &&
      snapshot.formingClosePrice < snapshot.formingOpenPrice;

    const formingMovePct =
      snapshot.formingOpenPrice && snapshot.formingClosePrice && snapshot.formingOpenPrice > 0
        ? (Math.abs(snapshot.formingClosePrice - snapshot.formingOpenPrice) / snapshot.formingOpenPrice) * 100
        : 0;
    const maxSingleCandleMovePct = Math.max(0.75, snapshot.atrPercent * 2.1);

    const livePriceRef = snapshot.formingClosePrice ?? snapshot.lastClosedPrice;
    const distFromEmaFastPct =
      snapshot.emaFast > 0 ? Math.abs((livePriceRef - snapshot.emaFast) / snapshot.emaFast) * 100 : 0;
    const maxChasingDistPct = Math.max(0.38, snapshot.atrPercent * 1.35);
    if (distFromEmaFastPct > maxChasingDistPct) {
      return;
    }

    if (
      ext.openInterestChangePct !== null &&
      ext.openInterestChangePct !== undefined &&
      ext.openInterestChangePct <= -0.65
    ) {
      return;
    }

    const vwapLongOk = !snapshot.vwap || snapshot.vwap <= 0 || livePriceRef >= snapshot.vwap * 0.9988;
    const vwapShortOk = !snapshot.vwap || snapshot.vwap <= 0 || livePriceRef <= snapshot.vwap * 1.0012;

    const minRoomPct = Math.max(0.28, snapshot.atrPercent * 0.7);
    const roomToResPct =
      snapshot.resistanceLevel !== null && snapshot.resistanceLevel !== undefined && livePriceRef > 0
        ? ((snapshot.resistanceLevel - livePriceRef) / livePriceRef) * 100
        : 99;
    const roomToSupPct =
      snapshot.supportLevel !== null && snapshot.supportLevel !== undefined && livePriceRef > 0
        ? ((livePriceRef - snapshot.supportLevel) / livePriceRef) * 100
        : 99;

    const hasLongRoom = roomToResPct >= minRoomPct;
    const hasShortRoom = roomToSupPct >= minRoomPct;

    // Require BOTH TradingView AND live Binance Taker Flow / Consensus to agree — never fight flow!
    const bullFlowConfirmed =
      (ext.bias === 'BULLISH' || ext.consensusScore >= 12) &&
      ext.takerBuySellRatio >= 1.12 &&
      ext.consensusScore >= 12;
    const bearFlowConfirmed =
      (ext.bias === 'BEARISH' || ext.consensusScore <= -12) &&
      ext.takerBuySellRatio <= 0.88 &&
      ext.consensusScore <= -12;

    const isStrongTvBuy = tv.rating5m === 'STRONG_BUY' && (tv.rating15m === 'BUY' || tv.rating15m === 'STRONG_BUY');
    const isStrongTvSell = tv.rating5m === 'STRONG_SELL' && (tv.rating15m === 'SELL' || tv.rating15m === 'STRONG_SELL');

    // Require a fresh EMA20 break or open-near-EMA20 launch (never chase mid-trend spike tops!)
    const freshBreakUp =
      snapshot.lastClosedPrice <= snapshot.emaFast ||
      (snapshot.formingOpenPrice !== null && snapshot.formingOpenPrice <= snapshot.emaFast * 1.0015);
    const freshBreakDown =
      snapshot.lastClosedPrice >= snapshot.emaFast ||
      (snapshot.formingOpenPrice !== null && snapshot.formingOpenPrice >= snapshot.emaFast * 0.9985);

    const liveBrokenUp =
      freshBreakUp &&
      snapshot.formingClosePrice !== null &&
      snapshot.formingClosePrice > snapshot.emaFast &&
      snapshot.formingClosePrice > snapshot.emaSlow;
    const liveBrokenDown =
      freshBreakDown &&
      snapshot.formingClosePrice !== null &&
      snapshot.formingClosePrice < snapshot.emaFast &&
      snapshot.formingClosePrice < snapshot.emaSlow;

    const trendLongOk =
      isStrongTvBuy &&
      bullFlowConfirmed &&
      (snapshot.signalScore ?? 0) >= 70 &&
      snapshot.macroTrend === 'BULLISH' &&
      snapshot.regime === 'TRENDING_UP' &&
      vwapLongOk &&
      liveBrokenUp;

    if (
      trendLongOk &&
      snapshot.currentZone !== 'RED' &&
      snapshot.formingZone === 'GREEN' &&
      formingUp &&
      formingMovePct >= Math.max(0.08, snapshot.atrPercent * 0.35) &&
      formingMovePct < maxSingleCandleMovePct &&
      snapshot.rsi >= 45 &&
      snapshot.rsi <= 60 &&
      hasLongRoom
    ) {
      snapshot.liveSignal = 'BUY';
      snapshot.signalScore = Math.max(snapshot.signalScore ?? 0, 84);
      snapshot.decisionNote = `Consensus LONG (${tv.rating5m.replace('_', ' ')} + TV15m ${tv.rating15m.replace('_', ' ')} + Taker ${ext.takerBuySellRatio}x · Score ${snapshot.signalScore}/100).`;
      return;
    }

    const trendShortOk =
      isStrongTvSell &&
      bearFlowConfirmed &&
      (snapshot.signalScore ?? 0) >= 70 &&
      snapshot.macroTrend === 'BEARISH' &&
      snapshot.regime === 'TRENDING_DOWN' &&
      vwapShortOk &&
      liveBrokenDown;

    if (
      trendShortOk &&
      snapshot.currentZone !== 'GREEN' &&
      snapshot.formingZone === 'RED' &&
      formingDown &&
      formingMovePct >= Math.max(0.08, snapshot.atrPercent * 0.35) &&
      formingMovePct < maxSingleCandleMovePct &&
      snapshot.rsi >= 38 &&
      snapshot.rsi <= 56 &&
      hasShortRoom
    ) {
      snapshot.liveSignal = 'SELL';
      snapshot.signalScore = Math.max(snapshot.signalScore ?? 0, 84);
      snapshot.decisionNote = `Consensus SHORT (${tv.rating5m.replace('_', ' ')} + TV15m ${tv.rating15m.replace('_', ' ')} + Taker ${ext.takerBuySellRatio}x · Score ${snapshot.signalScore}/100).`;
    }
  }

  async refreshIndicatorPreview(): Promise<IndicatorSnapshot | null> {
    if (this.indicatorSnapshot && Date.now() - Date.parse(this.indicatorSnapshot.evaluatedAt) < 4000) {
      if (this.livePrice && this.livePrice > 0) {
        return {
          ...this.indicatorSnapshot,
          formingClosePrice: this.livePrice,
        };
      }
      return this.indicatorSnapshot;
    }
    try {
      const snapshot = await this.fetchAndEvaluateSnapshot(this.state.symbol, this.state.timeframe);
      this.indicatorSnapshot = snapshot;
      if (!this.hasOpenPosition(this.state.symbol)) {
        this.applyAutoRiskProfile(snapshot);
      }
    } catch {
      // Keep last snapshot on transient fetch error
    }
    return this.indicatorSnapshot;
  }

  private applyAutoRiskProfile(snapshot: IndicatorSnapshot): void {
    this.state.stopLossPercent = snapshot.autoRisk.stopLossPercent;
    this.state.partialTakeProfitPercent = snapshot.autoRisk.partialTakeProfitPercent;
    this.state.takeProfitPercent = snapshot.autoRisk.takeProfitPercent;
    this.state.trailingStopEnabled = true;
    this.state.trailingActivationPercent = snapshot.autoRisk.trailingActivationPercent;
    this.state.trailingCallbackPercent = snapshot.autoRisk.trailingCallbackPercent;
  }

  async startBot(): Promise<StartBotResult> {
    return this.runExclusive(async () => {
      this.state.botRunning = true;
      this.state.autoStrategyEnabled = true;
      this.state.paused = false;
      this.state.pauseReason = null;
      this.state.consecutiveLosses = 0;
      this.state.cooldownCandlesRemaining = 0;
      this.lastWatchlistScanAt = 0;
      this.lastFocusSwitchAt = 0;
      this.lastClosedAtBySymbol.clear();
      if (this.postCloseScanTimer) {
        clearTimeout(this.postCloseScanTimer);
        this.postCloseScanTimer = null;
      }

      const activeSymbol = this.state.symbol;
      const timeframe = this.state.timeframe;
      let autoPaperNotice = '';
      if (!this.state.paperDryRun && !binanceClient.hasCredentials(this.state.marketType)) {
        this.state.paperDryRun = true;
        autoPaperNotice = ' (No API keys in .env — running Live-Price Paper Dry-Run)';
        botLogger.warn(
          'SYSTEM',
          `No ${this.state.marketType} API keys configured in .env; switched to Paper Dry-Run using live Binance prices.`
        );
      }

      let actionSummary = `Autonomous bot started on ${activeSymbol} (${timeframe})${autoPaperNotice}.`;
      let executedSignal: SignalAction | null = null;

      try {
        if (this.state.autoRotateCoins) {
          const picked = await this.tryRotateWatchlist(timeframe, true, true, !this.state.inPosition);
          if (picked && this.state.inPosition) {
            const openList = this.getOpenPositions();
            const firstOpen = openList[0];
            executedSignal =
              firstOpen.positionSide === 'SHORT' ? 'SELL' : 'BUY';
            actionSummary =
              openList.length > 1
                ? `Bot started! Opened ${openList.length} concurrent trades (${openList.map((p) => `${p.symbol} ${p.positionSide}`).join(', ')}).`
                : `Bot started! Auto-selected ${firstOpen.symbol} and opened ${firstOpen.positionSide} (Score ${this.indicatorSnapshot?.signalScore ?? 0}/100).`;
          } else if (picked) {
            saveBotState(this.state);
            actionSummary = `Bot started! Auto-selected best-moving ${this.state.symbol} (${
              this.indicatorSnapshot?.decisionNote || 'awaiting entry confirmation'
            })`;
          } else {
            const snapshot = await this.fetchAndEvaluateSnapshot(activeSymbol, timeframe);
            this.indicatorSnapshot = snapshot;
            this.state.lastProcessedCandleTime = snapshot.lastCandleCloseTime;
            this.state.lastZoneColor = snapshot.currentZone;
            if (!this.hasOpenPosition(activeSymbol)) {
              this.applyAutoRiskProfile(snapshot);
            }
            saveBotState(this.state);
            actionSummary = `Bot started! ${snapshot.decisionNote}`;
          }
        } else {
          const snapshot = await this.fetchAndEvaluateSnapshot(activeSymbol, timeframe);
          this.indicatorSnapshot = snapshot;
          this.state.lastProcessedCandleTime = snapshot.lastCandleCloseTime;
          this.state.lastZoneColor = snapshot.currentZone;
          if (!this.hasOpenPosition(activeSymbol)) {
            this.applyAutoRiskProfile(snapshot);
          }

          const initialSignal: SignalAction | null = snapshot.pendingSignal ?? snapshot.liveSignal ?? null;

          if (initialSignal === 'SELL' && this.state.marketType === 'SPOT' && !this.hasOpenPosition(activeSymbol)) {
            saveBotState(this.state);
            actionSummary = `Bot started (${timeframe} · ${snapshot.regime}). Bearish setup in Spot mode — guarding capital until LONG entry.`;
          } else if (initialSignal && !this.hasOpenPosition(activeSymbol) && this.hasOpenCapacity()) {
            const isLiveEntry = !snapshot.pendingSignal && snapshot.formingCloseTime !== null;
            if (isLiveEntry) {
              this.lastLiveEntryCandleCloseTime = snapshot.formingCloseTime;
            }
            botLogger.info(
              'SYSTEM',
              `Autonomous START confirmed ${initialSignal} (Score ${snapshot.signalScore ?? 0}/100): regime=${snapshot.regime}, macro=${snapshot.macroTrend}, ATR=${snapshot.atrPercent}%, ADX=${snapshot.adx ?? 0}, Vol=${snapshot.volumeRatio ?? 1}x`
            );
            const result = await this.processSignalLocked(
              initialSignal,
              activeSymbol,
              `${isLiveEntry ? 'AUTO_LIVE_START' : 'AUTO_START'}_${timeframe}`
            );
            executedSignal = result.status === 'executed' ? initialSignal : null;
            actionSummary =
              result.status === 'executed'
                ? `Bot started! Opened ${initialSignal === 'BUY' ? 'LONG' : 'SHORT'} on ${activeSymbol} (Score ${snapshot.signalScore ?? 0}/100).`
                : `Bot started! ${snapshot.decisionNote}`;
          } else {
            saveBotState(this.state);
            actionSummary = `Bot started! ${snapshot.decisionNote}`;
          }
        }

        if (this.hasOpenCapacity() && this.state.newsEventTradingEnabled !== false) {
          const eventOpened = await this.tryEventSpikeEntry(timeframe, true);
          if (eventOpened && this.getOpenPositions().length > 0) {
            const openList = this.getOpenPositions();
            const newest = openList[openList.length - 1];
            executedSignal = newest.positionSide === 'SHORT' ? 'SELL' : 'BUY';
            actionSummary =
              openList.length > 1
                ? `Bot started! Running ${openList.length} concurrent trades (${openList.map((p) => `${p.symbol} ${p.positionSide}`).join(', ')}).`
                : `Bot started! News/Event 1m Spike caught ${newest.positionSide} on ${newest.symbol} (${this.newsSnapshot?.lastSpike?.note || 'event surge'}).`;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to evaluate initial market structure';
        saveBotState(this.state);
        botLogger.error('SYSTEM', `Start evaluation error: ${msg}`);
        actionSummary = `Bot started, awaiting Binance candle sync: ${msg}`;
      }

      botLogger.info('SYSTEM', actionSummary);
      this.emitChange();
      return {
        actionSummary,
        executedSignal,
        state: this.getState(),
        indicator: this.indicatorSnapshot,
      };
    });
  }

  async stopBot(): Promise<{ closedTrade: TradeRecord | null; closedTrades: TradeRecord[]; state: BotState }> {
    return this.runExclusive(async () => {
      this.state.botRunning = false;
      if (this.postCloseScanTimer) {
        clearTimeout(this.postCloseScanTimer);
        this.postCloseScanTimer = null;
      }

      const openList = [...this.getOpenPositions()];
      const closedTrades: TradeRecord[] = [];
      if (openList.length > 0) {
        botLogger.info(
          'SYSTEM',
          `Operator clicked STOP: closing ${openList.length} open position(s) (${openList.map((p) => `${p.symbol} ${p.positionSide}`).join(', ')})...`
        );
        for (const pos of openList) {
          const trade = await this.closePositionBySymbol(pos.symbol, 'MANUAL');
          closedTrades.push(trade);
        }
      } else {
        saveBotState(this.state);
      }

      botLogger.info('SYSTEM', 'Bot stopped by operator.');
      this.emitChange();
      return {
        closedTrade: closedTrades[0] ?? null,
        closedTrades,
        state: this.getState(),
      };
    });
  }

  async togglePause(): Promise<BotState> {
    return this.runExclusive(async () => {
      if (this.state.paused) {
        this.ensureDailyPnlWindow();
        if ((this.state.dailyRealizedPnlUsdt ?? 0) <= -(this.state.maxDailyLossUsdt ?? 3)) {
          this.state.dailyRealizedPnlUsdt = 0;
        }
        this.state.paused = false;
        this.state.pauseReason = null;
        this.state.consecutiveLosses = 0;
        this.state.cooldownCandlesRemaining = 0;
        saveBotState(this.state);
        botLogger.info('STATE', 'Bot resumed by operator (loss counter & cooldown reset)');
      } else {
        this.state.paused = true;
        this.state.pauseReason = 'Paused manually by operator';
        saveBotState(this.state);
        botLogger.warn('STATE', 'Bot paused manually by operator (new entries blocked; real-time SL/TP remains active)');
      }
      this.emitChange();
      return this.getState();
    });
  }

  async resetBot(): Promise<BotState> {
    return this.runExclusive(async () => {
      const prevSymbol = this.state.symbol;
      const prevTimeframe = this.state.timeframe;
      const prevMarketType = this.state.marketType;
      const prevLeverage = this.state.leverage;
      const prevPaperDryRun = this.state.paperDryRun;
      const prevQuoteAmount = this.state.quoteAmountUsdt;
      const prevFeePercent = this.state.feePercentPerSide;
      const prevAutoRotate = this.state.autoRotateCoins;
      const prevNewsEventTrading = this.state.newsEventTradingEnabled;
      const prevWatchlist = this.state.watchlistSymbols ? [...this.state.watchlistSymbols] : undefined;
      const prevMaxDailyLoss = this.state.maxDailyLossUsdt;
      const prevMaxOpenPositions = this.getMaxOpenPositions();

      const openList = [...this.getOpenPositions()];
      if (openList.length > 0) {
        const execMode = binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType);
        for (const pos of openList) {
          if (execMode !== 'PAPER') {
            try {
              await this.closePositionBySymbol(pos.symbol, 'MANUAL');
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Unable to close exchange position cleanly';
              botLogger.warn('STATE', `Exchange close during reset (${pos.symbol}) reported: ${msg}`);
              if (prevMarketType === 'FUTURES') {
                await binanceClient.cancelAllFuturesOpenOrders(pos.symbol).catch(() => undefined);
              }
            }
          }
        }
      } else if (!prevPaperDryRun && prevMarketType === 'FUTURES') {
        await binanceClient.cancelAllFuturesOpenOrders(prevSymbol).catch(() => undefined);
      }

      this.ensureDailyPnlWindow();
      const preservedTotalTrades = this.state.totalTrades;
      const preservedWinningTrades = this.state.winningTrades;
      const preservedTotalPnlUsdt = this.state.totalPnlUsdt;
      const preservedTradeHistory = [...this.state.tradeHistory];
      const preservedDailyLossDate = this.state.dailyLossDate;
      const preservedDailyRealizedPnlUsdt = this.state.dailyRealizedPnlUsdt;
      const preservedConsecutiveLosses =
        this.state.consecutiveLosses >= this.state.maxConsecutiveLosses ? 0 : this.state.consecutiveLosses;

      const fresh = getDefaultBotState();
      this.state = {
        ...fresh,
        botRunning: false,
        openPositions: [],
        maxOpenPositions: prevMaxOpenPositions,
        symbol: prevSymbol,
        timeframe: prevTimeframe,
        marketType: prevMarketType,
        leverage: prevLeverage,
        paperDryRun: prevPaperDryRun,
        quoteAmountUsdt: prevQuoteAmount,
        feePercentPerSide: prevFeePercent,
        maxDailyLossUsdt: prevMaxDailyLoss ?? fresh.maxDailyLossUsdt,
        dailyLossDate: preservedDailyLossDate ?? fresh.dailyLossDate,
        dailyRealizedPnlUsdt: preservedDailyRealizedPnlUsdt ?? fresh.dailyRealizedPnlUsdt,
        consecutiveLosses: preservedConsecutiveLosses,
        totalTrades: preservedTotalTrades,
        winningTrades: preservedWinningTrades,
        totalPnlUsdt: preservedTotalPnlUsdt,
        tradeHistory: preservedTradeHistory,
        autoRotateCoins: prevAutoRotate ?? fresh.autoRotateCoins,
        newsEventTradingEnabled: prevNewsEventTrading ?? fresh.newsEventTradingEnabled,
        watchlistSymbols: prevWatchlist && prevWatchlist.length > 0 ? prevWatchlist : fresh.watchlistSymbols,
        lastCheckedPrice: this.livePrice,
      };
      this.syncLegacyPositionFields(false);

      if (this.indicatorSnapshot) {
        this.applyAutoRiskProfile(this.indicatorSnapshot);
      }

      this.lastRiskEvalPriceBySymbol.clear();
      this.lastExchangeSlCheckBySymbol.clear();
      this.tickRiskBusySymbols.clear();
      this.lastLiveEntryCandleCloseTime = null;
      this.lastWatchlistScanAt = 0;
      this.lastFocusSwitchAt = 0;
      this.lastClosedAtBySymbol.clear();
      if (this.postCloseScanTimer) {
        clearTimeout(this.postCloseScanTimer);
        this.postCloseScanTimer = null;
      }

      botLogger.clear();
      saveBotState(this.state);
      botLogger.info(
        'STATE',
        `Bot reset cleanly by operator (${this.state.symbol}; runtime locks & logs cleared, PnL & closed trade ledger preserved)`
      );
      this.emitChange();
      return this.getState();
    });
  }

  async clearTradeHistory(): Promise<BotState> {
    return this.runExclusive(async () => {
      const removedCount = this.state.tradeHistory.length;
      this.state.tradeHistory = [];
      this.state.totalTrades = 0;
      this.state.winningTrades = 0;
      this.state.totalPnlUsdt = 0;
      saveBotState(this.state);
      botLogger.info(
        'STATE',
        `Trade history cleared by operator (${removedCount} closed trade records & cumulative PnL reset; runtime & daily risk guard preserved)`
      );
      this.emitChange();
      return this.getState();
    });
  }

  async resetRiskGuard(): Promise<BotState> {
    return this.runExclusive(async () => {
      const prevLosses = this.state.consecutiveLosses;
      const prevDailyPnl = this.state.dailyRealizedPnlUsdt ?? 0;
      this.state.consecutiveLosses = 0;
      this.state.dailyRealizedPnlUsdt = 0;
      this.state.cooldownCandlesRemaining = 0;
      this.state.dailyLossDate = new Date().toISOString().slice(0, 10);
      this.lastClosedAtBySymbol.clear();
      if (
        this.state.paused &&
        this.state.pauseReason &&
        /consecutive losing trades|Daily max loss/i.test(this.state.pauseReason)
      ) {
        this.state.paused = false;
        this.state.pauseReason = null;
      }
      saveBotState(this.state);
      botLogger.info(
        'STATE',
        `Autonomous Risk Guard reset by operator (cleared ${prevLosses} consecutive losses & ${prevDailyPnl >= 0 ? '+' : ''}${prevDailyPnl.toFixed(2)} USDT daily PnL)`
      );
      this.emitChange();
      return this.getState();
    });
  }

  private async evaluateSmartExitForPosition(
    pos: OpenPosition,
    snapshot: IndicatorSnapshot,
    timeframe: CandleTimeframe
  ): Promise<boolean> {
    const side: PositionSide = pos.positionSide;
    const currentPrice =
      this.livePricesBySymbol.get(pos.symbol)?.price ??
      pos.lastCheckedPrice ??
      snapshot.lastClosedPrice;
    const grossPct =
      side === 'SHORT'
        ? ((pos.entryPrice - currentPrice) / pos.entryPrice) * 100
        : ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;
    const netPct = grossPct - this.state.feePercentPerSide * 2;

    const oppositeConfirmed =
      ((side === 'LONG' && snapshot.pendingSignal === 'SELL') ||
        (side === 'SHORT' && snapshot.pendingSignal === 'BUY')) &&
      (netPct >= -0.25 || (snapshot.signalScore ?? 0) >= 82);
    const adverseZone =
      (side === 'LONG' && snapshot.currentZone === 'RED') ||
      (side === 'SHORT' && snapshot.currentZone === 'GREEN');
    const adverseProfitLock = netPct > Math.max(0.60, pos.stopLossPercent * 0.85) && adverseZone;

    const tfMinutes: Record<CandleTimeframe, number> = {
      '1m': 1,
      '3m': 3,
      '5m': 5,
      '15m': 15,
      '30m': 30,
      '1h': 60,
      '4h': 240,
    };
    const candleMs = (tfMinutes[timeframe] ?? 5) * 60_000;
    const heldMs = pos.entryTime ? Math.max(0, Date.now() - Date.parse(pos.entryTime)) : 0;
    const candlesHeld = heldMs / candleMs;

    const timeDecayExit =
      (candlesHeld >= 14 &&
        pos.profitLockTier === 0 &&
        !pos.trailingArmed &&
        adverseZone &&
        netPct <= -0.05) ||
      (candlesHeld >= 20 &&
        pos.profitLockTier === 0 &&
        !pos.trailingArmed &&
        (adverseZone || netPct <= -0.05) &&
        netPct <= 0.15);

    if (!oppositeConfirmed && !adverseProfitLock && !timeDecayExit) {
      return false;
    }

    const exitTag = oppositeConfirmed
      ? 'opposite high-conviction signal'
      : adverseProfitLock
        ? `+${netPct.toFixed(2)}% net profit lock`
        : `Time-Decay Guard (${Math.floor(candlesHeld)} candles stalled @ ${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%)`;
    botLogger.info('SYSTEM', `Autonomous exit for ${pos.symbol} ${side} (${exitTag})`);
    await this.closePositionBySymbol(pos.symbol, 'SIGNAL');

    if (
      this.state.marketType === 'FUTURES' &&
      !this.state.paused &&
      oppositeConfirmed &&
      snapshot.pendingSignal
    ) {
      await this.processSignalLocked(snapshot.pendingSignal, pos.symbol, `AUTO_FLIP_${timeframe}`);
    }
    return true;
  }

  async evaluateAutoStrategy(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    await this.runExclusive(async () => {
      if (this.isShuttingDown) {
        return;
      }

      const activeSymbol = this.state.symbol;
      const timeframe = this.state.timeframe;

      try {
        const snapshot = await this.fetchAndEvaluateSnapshot(activeSymbol, timeframe);
        this.indicatorSnapshot = snapshot;

        if (!this.hasOpenPosition(activeSymbol)) {
          this.applyAutoRiskProfile(snapshot);
        }

        if (!this.state.botRunning || !this.state.autoStrategyEnabled || this.state.paused) {
          this.emitChange();
          return;
        }

        if (this.state.lastProcessedCandleTime === snapshot.lastCandleCloseTime) {
          if (
            !this.hasOpenPosition(activeSymbol) &&
            this.hasOpenCapacity() &&
            this.state.cooldownCandlesRemaining === 0 &&
            snapshot.liveSignal &&
            snapshot.formingCloseTime !== null &&
            this.lastLiveEntryCandleCloseTime !== snapshot.formingCloseTime
          ) {
            if (!(snapshot.liveSignal === 'SELL' && this.state.marketType === 'SPOT')) {
              const res = await this.processSignalLocked(snapshot.liveSignal, activeSymbol, `AUTO_LIVE_${timeframe}`);
              if (res.status === 'executed') {
                this.lastLiveEntryCandleCloseTime = snapshot.formingCloseTime;
                botLogger.info(
                  'SYSTEM',
                  `Live Candle Confirmation (${snapshot.liveSignal} ${activeSymbol}): mature ${timeframe} forming candle (${snapshot.formingZone}) aligned with EMA9/EMA20 (ATR ${snapshot.atrPercent}%, RSI ${snapshot.rsi.toFixed(1)}).`
                );
                if (!this.hasOpenCapacity()) {
                  this.emitChange();
                  return;
                }
              }
            }
          }
          if (this.hasOpenCapacity() && this.state.cooldownCandlesRemaining === 0) {
            await this.tryRotateWatchlist(timeframe, false, false, !this.state.inPosition);
          }
          if (
            this.hasOpenCapacity() &&
            this.state.cooldownCandlesRemaining === 0 &&
            (timeframe === '30m' || timeframe === '1h' || timeframe === '4h')
          ) {
            await this.tryHigherTfSubConfirmation(timeframe, snapshot);
          }
          if (
            this.hasOpenCapacity() &&
            this.state.cooldownCandlesRemaining === 0 &&
            this.state.newsEventTradingEnabled !== false
          ) {
            await this.tryEventSpikeEntry(timeframe, false);
          }
          this.emitChange();
          return;
        }

        const isInitialBootstrap = this.state.lastProcessedCandleTime === null;
        this.state.lastProcessedCandleTime = snapshot.lastCandleCloseTime;
        this.state.lastZoneColor = snapshot.currentZone;

        if (isInitialBootstrap) {
          saveBotState(this.state);
          botLogger.info(
            'SYSTEM',
            `Autonomous ${timeframe}+${snapshot.macroTimeframe} synced on ${activeSymbol}: Regime=${snapshot.regime}, ATR=${snapshot.atrPercent}%, Zone=${snapshot.currentZone}`
          );
          this.emitChange();
          return;
        }

        // Check smart exits across ALL open positions on every closed candle
        const currentOpen = [...this.getOpenPositions()];
        for (const pos of currentOpen) {
          const posSnap =
            pos.symbol === activeSymbol
              ? snapshot
              : await this.fetchAndEvaluateSnapshot(pos.symbol, timeframe).catch(() => null);
          if (posSnap) {
            await this.evaluateSmartExitForPosition(pos, posSnap, timeframe);
          }
        }

        if (this.state.cooldownCandlesRemaining > 0) {
          this.state.cooldownCandlesRemaining -= 1;
          saveBotState(this.state);
          botLogger.info(
            'SYSTEM',
            `Post-loss cooldown active (${this.state.cooldownCandlesRemaining} ${timeframe} candles remaining) — guarding new entries.`
          );
          this.emitChange();
          return;
        }

        // Fresh entry on focus coin if not already holding it and capacity allows
        if (this.hasOpenCapacity() && !this.hasOpenPosition(activeSymbol) && snapshot.pendingSignal) {
          if (snapshot.pendingSignal === 'SELL' && this.state.marketType === 'SPOT') {
            saveBotState(this.state);
          } else {
            botLogger.info('SYSTEM', snapshot.decisionNote);
            await this.processSignalLocked(snapshot.pendingSignal, activeSymbol, `AUTO_QUANT_${timeframe}`);
          }
        }

        // Concurrent multi-coin scan: hunt other trending coins even while 1+ positions are already open!
        if (this.hasOpenCapacity()) {
          const rotated = await this.tryRotateWatchlist(timeframe, false, false, !this.state.inPosition);
          if (
            this.hasOpenCapacity() &&
            (timeframe === '30m' || timeframe === '1h' || timeframe === '4h')
          ) {
            await this.tryHigherTfSubConfirmation(timeframe, snapshot);
          }
          if (this.hasOpenCapacity() && this.state.newsEventTradingEnabled !== false) {
            await this.tryEventSpikeEntry(timeframe, false);
          }
          if (!rotated && !this.state.inPosition) {
            saveBotState(this.state);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Auto-strategy candle check failed';
        if (this.indicatorSnapshot) {
          this.indicatorSnapshot = { ...this.indicatorSnapshot, error: msg, evaluatedAt: new Date().toISOString() };
        }
        botLogger.error('SYSTEM', `Autonomous strategy error (${activeSymbol} ${timeframe}): ${msg}`);
      }
      this.emitChange();
    });
  }

  private async tryRotateWatchlist(
    timeframe: CandleTimeframe,
    forceScan = false,
    includeCurrent = false,
    switchToTopMover = false
  ): Promise<boolean> {
    if (
      !this.state.autoRotateCoins ||
      !this.hasOpenCapacity() ||
      !this.state.botRunning ||
      this.state.paused
    ) {
      return false;
    }

    if (!forceScan && Date.now() - this.lastWatchlistScanAt < 7_000) {
      return false;
    }
    this.lastWatchlistScanAt = Date.now();

    const orderBudget =
      this.state.quoteAmountUsdt * (this.state.marketType === 'FUTURES' ? Math.max(1, this.state.leverage) : 1);
    const dynamicMovers = await binanceClient.getTopActiveUsdtSymbols(this.state.marketType, 14).catch(() => []);
    const combinedSymbols = Array.from(
      new Set([
        ...(includeCurrent ? [this.state.symbol] : []),
        ...(this.state.watchlistSymbols || []),
        ...dynamicMovers,
      ])
    )
      .filter((s) => !this.hasOpenPosition(s))
      .slice(0, 22);
    const pool = includeCurrent
      ? combinedSymbols
      : combinedSymbols.filter((s) => s !== this.state.symbol);

    const evaluated = await Promise.all(
      pool.map(async (candidate) => {
        const filters = await binanceClient.getSymbolFilters(candidate, this.state.marketType).catch(() => null);
        if (!filters || orderBudget < Number(filters.minNotional) * 0.95) {
          return null;
        }
        const snap = await this.fetchAndEvaluateSnapshot(candidate, timeframe).catch(() => null);
        if (!snap || (snap.atrPercent > 0.72 && (timeframe === '1m' || timeframe === '3m' || timeframe === '5m'))) {
          return null;
        }

        const hist = snap.historicalStats;
        const ext = snap.externalSignals;
        const tv = snap.tradingView;
        const sig = snap.pendingSignal ?? snap.liveSignal ?? null;

        const adxPts = Math.min(20, (snap.adx ?? 0) * 0.65);
        const volPts = Math.min(18, (snap.volumeRatio ?? 1) * 6);
        const opportunityScore = this.computeOpportunityScore(snap, candidate);

        if (!sig || (sig === 'SELL' && this.state.marketType === 'SPOT')) {
          return { candidate, snap, sig: null as SignalAction | null, rankScore: -1, opportunityScore };
        }

        const side: PositionSide = sig === 'BUY' ? 'LONG' : 'SHORT';
        const guardBlock = await this.checkEntryGuards(side, candidate, `AUTO_ROTATE_${timeframe}`, snap);
        if (guardBlock) {
          return { candidate, snap, sig: null as SignalAction | null, rankScore: -1, opportunityScore };
        }

        const extBonus = ext
          ? sig === 'BUY'
            ? ext.bias === 'BULLISH'
              ? 6
              : ext.bias === 'BEARISH'
                ? -8
                : 0
            : ext.bias === 'BEARISH'
              ? 6
              : ext.bias === 'BULLISH'
                ? -8
                : 0
          : 0;
        const tvBonus = tv
          ? sig === 'BUY'
            ? tv.rating5m === 'STRONG_BUY'
              ? 8
              : tv.rating5m === 'BUY'
                ? 4
                : tv.rating5m === 'SELL' || tv.rating5m === 'STRONG_SELL'
                  ? -6
                  : 0
            : tv.rating5m === 'STRONG_SELL'
              ? 8
              : tv.rating5m === 'SELL'
                ? 4
                : tv.rating5m === 'BUY' || tv.rating5m === 'STRONG_BUY'
                  ? -6
                  : 0
          : 0;
        const rankScore =
          (snap.signalScore ?? 65) +
          extBonus +
          tvBonus +
          adxPts * 0.4 +
          volPts * 0.3 +
          (hist ? hist.netPnlPct * 12 + (hist.winRate - 50) * 0.3 : 0);
        return { candidate, snap, sig, rankScore, opportunityScore };
      })
    );

    const validItems = evaluated.filter((item): item is NonNullable<typeof item> => item !== null);
    const executablePicks = validItems
      .filter((item): item is typeof item & { sig: SignalAction } => item.sig !== null)
      .sort((a, b) => b.rankScore - a.rankScore);

    let openedAny = false;
    for (const pick of executablePicks) {
      if (!this.hasOpenCapacity() || this.state.paused || !this.state.botRunning) {
        break;
      }
      if (this.hasOpenPosition(pick.candidate)) {
        continue;
      }
      const { candidate, snap, sig, rankScore } = pick;
      const hadZeroPositions = this.getOpenPositions().length === 0;
      const prevSymbol = this.state.symbol;

      botLogger.info(
        'SYSTEM',
        `Concurrent Scanner (${candidate} · slot ${this.getOpenPositions().length + 1}/${this.getMaxOpenPositions()}): ${sig} Score=${snap.signalScore ?? 0}/100, Rank=${rankScore.toFixed(1)}, Hist=${snap.historicalStats?.winRate ?? 0}% win, ADX=${snap.adx ?? 0}, Vol=${snap.volumeRatio ?? 1}x.`
      );
      try {
        const res = await this.processSignalLocked(sig, candidate, `AUTO_ROTATE_${timeframe}`);
        if (res.status === 'executed') {
          openedAny = true;
          if (hadZeroPositions) {
            this.state.symbol = candidate;
            this.state.lastProcessedCandleTime = snap.lastCandleCloseTime;
            this.state.lastZoneColor = snap.currentZone;
            if (!snap.pendingSignal && snap.formingCloseTime !== null) {
              this.lastLiveEntryCandleCloseTime = snap.formingCloseTime;
            }
            this.indicatorSnapshot = snap;
            this.livePrice = snap.formingClosePrice ?? snap.lastClosedPrice;
            this.applyAutoRiskProfile(snap);
            if (prevSymbol !== candidate) {
              this.stream.reconfigure(
                candidate,
                timeframe,
                this.state.marketType,
                binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType),
                this.getOpenPositions()
                  .map((p) => p.symbol)
                  .filter((s) => s !== candidate)
              );
            }
            saveBotState(this.state);
          } else {
            this.syncStreamSymbols();
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Watchlist entry error';
        botLogger.warn('ORDER', `Concurrent watchlist entry ${candidate} skipped: ${msg}`);
      }
    }

    if (openedAny) {
      return true;
    }

    // No coin has an immediate entry trigger right now — switch focus when idle to strongest active mover
    if (
      switchToTopMover &&
      !this.state.inPosition &&
      validItems.length > 0 &&
      (forceScan || Date.now() - this.lastFocusSwitchAt >= 20_000)
    ) {
      const activeMovers = validItems.filter((item) => item.snap.regime !== 'LOW_VOLATILITY');
      const topMover = [...(activeMovers.length > 0 ? activeMovers : validItems)].sort(
        (a, b) => b.opportunityScore - a.opportunityScore
      )[0];
      const currentEntry = validItems.find((item) => item.candidate === this.state.symbol);
      const currentOpp =
        currentEntry?.opportunityScore ??
        (this.indicatorSnapshot ? this.computeOpportunityScore(this.indicatorSnapshot, this.state.symbol) : 0);

      if (
        topMover &&
        topMover.snap.regime !== 'LOW_VOLATILITY' &&
        topMover.candidate !== this.state.symbol &&
        (forceScan || topMover.opportunityScore >= currentOpp + 8)
      ) {
        const prevSymbol = this.state.symbol;
        this.state.symbol = topMover.candidate;
        this.state.cooldownCandlesRemaining = 0;
        this.state.lastProcessedCandleTime = topMover.snap.lastCandleCloseTime;
        this.state.lastZoneColor = topMover.snap.currentZone;
        this.indicatorSnapshot = topMover.snap;
        this.livePrice = topMover.snap.formingClosePrice ?? topMover.snap.lastClosedPrice;
        this.applyAutoRiskProfile(topMover.snap);
        this.stream.reconfigure(
          topMover.candidate,
          timeframe,
          this.state.marketType,
          binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType),
          this.getOpenPositions()
            .map((p) => p.symbol)
            .filter((s) => s !== topMover.candidate)
        );
        this.lastFocusSwitchAt = Date.now();
        saveBotState(this.state);
        botLogger.info(
          'SYSTEM',
          `Auto-Switched Focus (${prevSymbol} -> ${topMover.candidate}): strongest live movement (Score ${topMover.snap.signalScore ?? 0}/100 · ADX ${(topMover.snap.adx ?? 0).toFixed(0)} · Vol ${(topMover.snap.volumeRatio ?? 1).toFixed(2)}x · ATR ${topMover.snap.atrPercent}%).`
        );
        return true;
      }
    }

    return false;
  }

  private async tryHigherTfSubConfirmation(
    timeframe: CandleTimeframe,
    focusSnap?: IndicatorSnapshot | null,
    forceScan = false
  ): Promise<boolean> {
    if (
      (timeframe !== '30m' && timeframe !== '1h' && timeframe !== '4h') ||
      !this.hasOpenCapacity() ||
      !this.state.botRunning ||
      this.state.paused ||
      this.state.cooldownCandlesRemaining > 0
    ) {
      return false;
    }

    if (!forceScan && Date.now() - this.lastSubTfScanAt < 20_000) {
      return false;
    }
    this.lastSubTfScanAt = Date.now();

    const orderBudget =
      this.state.quoteAmountUsdt * (this.state.marketType === 'FUTURES' ? Math.max(1, this.state.leverage) : 1);
    const candidatePool = (
      this.state.autoRotateCoins
        ? Array.from(new Set([this.state.symbol, ...(this.state.watchlistSymbols || [])]))
        : [this.state.symbol]
    )
      .filter((s) => !this.hasOpenPosition(s))
      .slice(0, 6);

    let openedAny = false;
    for (const candidate of candidatePool) {
      if (!this.hasOpenCapacity() || this.state.paused || !this.state.botRunning) {
        break;
      }
      const filters = await binanceClient.getSymbolFilters(candidate, this.state.marketType).catch(() => null);
      if (!filters || orderBudget < Number(filters.minNotional) * 0.95) {
        continue;
      }

      const parentSnap =
        candidate === this.state.symbol && focusSnap
          ? focusSnap
          : await this.fetchAndEvaluateSnapshot(candidate, timeframe).catch(() => null);
      if (!parentSnap || parentSnap.error || parentSnap.regime === 'LOW_VOLATILITY') {
        continue;
      }

      const parentBull =
        parentSnap.macroTrend === 'BULLISH' &&
        parentSnap.regime === 'TRENDING_UP' &&
        (parentSnap.adx ?? 0) >= 20 &&
        (parentSnap.signalScore ?? 0) >= 74 &&
        parentSnap.formingZone !== 'RED';
      const parentBear =
        parentSnap.macroTrend === 'BEARISH' &&
        parentSnap.regime === 'TRENDING_DOWN' &&
        (parentSnap.adx ?? 0) >= 20 &&
        (parentSnap.signalScore ?? 0) >= 74 &&
        parentSnap.formingZone !== 'GREEN';

      if (!parentBull && !parentBear) {
        continue;
      }

      const snap15m = await this.fetchAndEvaluateSnapshot(candidate, '15m').catch(() => null);
      if (!snap15m || snap15m.error || snap15m.regime === 'LOW_VOLATILITY' || snap15m.atrPercent > 1.65) {
        continue;
      }

      const sig15 = snap15m.pendingSignal ?? snap15m.liveSignal;
      if (!sig15 || (sig15 === 'SELL' && this.state.marketType === 'SPOT')) {
        continue;
      }
      if ((sig15 === 'BUY' && !parentBull) || (sig15 === 'SELL' && !parentBear)) {
        continue;
      }
      if ((snap15m.signalScore ?? 0) < 78) {
        continue;
      }

      const candleKey = snap15m.pendingSignal
        ? snap15m.lastCandleCloseTime
        : (snap15m.formingCloseTime ?? snap15m.lastCandleCloseTime);
      if (this.lastSubTfEntryKeyBySymbol.get(candidate) === candleKey) {
        continue;
      }

      const side: PositionSide = sig15 === 'BUY' ? 'LONG' : 'SHORT';
      const parentRisk = parentSnap.autoRisk;
      const risk15m = snap15m.autoRisk;
      const blendedAutoRisk =
        risk15m && parentRisk
          ? (() => {
              const blendedSl = Number(
                Math.max(
                  risk15m.stopLossPercent,
                  Math.min(parentRisk.stopLossPercent, risk15m.stopLossPercent * 1.25)
                ).toFixed(2)
              );
              const slScale = risk15m.stopLossPercent > 0 ? blendedSl / risk15m.stopLossPercent : 1;
              return {
                ...risk15m,
                stopLossPercent: blendedSl,
                trailingActivationPercent: Number(
                  Math.max(risk15m.trailingActivationPercent, blendedSl * 0.95).toFixed(2)
                ),
                trailingCallbackPercent: Number(
                  Math.min(0.85, Math.max(risk15m.trailingCallbackPercent, risk15m.trailingCallbackPercent * slScale)).toFixed(2)
                ),
                takeProfitPercent: Number(
                  Math.min(7.0, Math.max(risk15m.takeProfitPercent, blendedSl * 3.0)).toFixed(2)
                ),
              };
            })()
          : risk15m ?? parentRisk;
      const blendedSnap: IndicatorSnapshot = blendedAutoRisk
        ? { ...snap15m, autoRisk: blendedAutoRisk }
        : snap15m;

      const guardBlock = await this.checkEntryGuards(side, candidate, `AUTO_MTF_15m_${timeframe}`, blendedSnap);
      if (guardBlock) {
        continue;
      }

      botLogger.info(
        'SYSTEM',
        `[MTF 15m->${timeframe}] ${sig15} ${candidate} aligned (${timeframe} Score=${parentSnap.signalScore}/100 ADX=${(parentSnap.adx ?? 0).toFixed(0)}, 15m Score=${snap15m.signalScore}/100): ${snap15m.decisionNote}`
      );
      const res = await this.processSignalLocked(sig15, candidate, `AUTO_MTF_15m_${timeframe}`, blendedSnap);
      if (res.status === 'executed') {
        this.lastSubTfEntryKeyBySymbol.set(candidate, candleKey);
        openedAny = true;
        this.syncStreamSymbols();
      }
    }

    return openedAny;
  }

  private computeRecent1hRangePct(snap: IndicatorSnapshot | null | undefined): number {
    const candles = snap?.chartCandles;
    if (!candles || candles.length < 4) return 0;
    const latestBar = candles[candles.length - 1];
    const cutoffSec = latestBar.time - 3600;
    let minLow = Number.POSITIVE_INFINITY;
    let maxHigh = 0;
    let count = 0;
    for (let i = candles.length - 1; i >= 0; i--) {
      const bar = candles[i];
      if (bar.high > maxHigh) maxHigh = bar.high;
      if (bar.low < minLow) minLow = bar.low;
      count++;
      if (bar.time <= cutoffSec && count >= 4) {
        break;
      }
    }
    if (!Number.isFinite(minLow) || minLow <= 0 || maxHigh <= minLow) {
      return 0;
    }
    return ((maxHigh - minLow) / minLow) * 100;
  }

  private computeOpportunityScore(snap: IndicatorSnapshot, symbol: string): number {
    const hist = snap.historicalStats;
    const ext = snap.externalSignals;
    const tv = snap.tradingView;
    const adxPts = Math.min(20, (snap.adx ?? 0) * 0.65);
    const volPts = Math.min(18, (snap.volumeRatio ?? 1) * 6);
    const atrPts = snap.regime === 'LOW_VOLATILITY' ? -40 : Math.min(14, snap.atrPercent * 38);
    // Reward real 1-hour directional movement so bot naturally hunts active moving coins instead of sleepy ones
    let move1hPts = 0;
    const candles = snap.chartCandles;
    if (candles && candles.length >= 6) {
      const latestBar = candles[candles.length - 1];
      const targetTimeSec = latestBar.time - 3600;
      let refBar = candles[0];
      for (let i = candles.length - 1; i >= 0; i--) {
        refBar = candles[i];
        if (candles[i].time <= targetTimeSec) {
          break;
        }
      }
      if (refBar && refBar.close > 0) {
        const absMove1hPct = Math.abs((latestBar.close - refBar.close) / refBar.close) * 100;
        move1hPts = Math.min(18, absMove1hPct * 8);
      }
    }
    const range1hPct = this.computeRecent1hRangePct(snap);
    const deadRangePenalty = range1hPct > 0 && range1hPct < 0.52 && snap.atrPercent < 0.27 ? -25 : 0;
    const tvAlignPts = tv ? Math.round(Math.abs(tv.score5m) * 14 + Math.abs(tv.score15m) * 8) : 0;
    const extPts = ext ? Math.round(Math.abs(ext.consensusScore) * 0.12) : 0;
    const histPts = hist ? hist.netPnlPct * 12 + (hist.winRate - 50) * 0.35 : 0;
    const recentClose = this.lastClosedAtBySymbol.get(symbol);
    const tfMinutes: Record<CandleTimeframe, number> = {
      '1m': 1,
      '3m': 3,
      '5m': 5,
      '15m': 15,
      '30m': 30,
      '1h': 60,
      '4h': 240,
    };
    const candleMs = (tfMinutes[this.state.timeframe] ?? 5) * 60_000;
    const cooldownWaitMs = recentClose
      ? recentClose.pnlUsdt < 0
        ? Math.max(300_000, candleMs * 4)
        : 75_000
      : 0;
    const cooldownPenalty = recentClose && Date.now() - recentClose.atMs < cooldownWaitMs ? -12 : 0;
    return (
      (snap.signalScore ?? 45) +
      adxPts +
      volPts +
      atrPts +
      move1hPts +
      deadRangePenalty +
      tvAlignPts +
      extPts +
      histPts +
      cooldownPenalty
    );
  }

  private async tryEventSpikeEntry(timeframe: CandleTimeframe, forceScan = false): Promise<boolean> {
    if (
      this.state.newsEventTradingEnabled === false ||
      !this.hasOpenCapacity() ||
      !this.state.botRunning ||
      this.state.paused ||
      this.state.cooldownCandlesRemaining > 0
    ) {
      return false;
    }

    if (!forceScan && Date.now() - this.lastEventSpikeScanAt < 6_000) {
      return false;
    }
    this.lastEventSpikeScanAt = Date.now();

    const newsSnap = await newsEventService.getSnapshot().catch(() => null);
    if (!newsSnap) {
      return false;
    }
    this.newsSnapshot = newsSnap;
    if (newsSnap.windowMode === 'PRE_EVENT_GUARD') {
      return false;
    }

    const orderBudget =
      this.state.quoteAmountUsdt * (this.state.marketType === 'FUTURES' ? Math.max(1, this.state.leverage) : 1);
    const dynamicMovers = this.state.autoRotateCoins
      ? await binanceClient.getTopActiveUsdtSymbols(this.state.marketType, 14).catch(() => [])
      : [];
    const pool = (
      this.state.autoRotateCoins
        ? Array.from(new Set([this.state.symbol, ...(this.state.watchlistSymbols || []), ...dynamicMovers]))
        : [this.state.symbol]
    )
      .filter((s) => !this.hasOpenPosition(s))
      .slice(0, 22);

    const spikeResults = await Promise.all(
      pool.map(async (candidate) => {
        const filters = await binanceClient.getSymbolFilters(candidate, this.state.marketType).catch(() => null);
        if (!filters || orderBudget < Number(filters.minNotional) * 0.95) {
          return null;
        }
        const spike = await newsEventService.evaluateEventSpike(candidate, newsSnap).catch(() => null);
        if (!spike) return null;
        return spike;
      })
    );

    const validSpikes = spikeResults.filter((s): s is NonNullable<typeof s> => s !== null);
    const activeSpike = validSpikes.find((s) => s.symbol === this.state.symbol) ?? validSpikes[0] ?? null;
    if (activeSpike) {
      this.newsSnapshot = { ...newsSnap, lastSpike: activeSpike };
    }

    const candidates = validSpikes
      .filter((s) => s.signal !== null && s.score >= 76 && !(s.signal === 'SELL' && this.state.marketType === 'SPOT'))
      .sort((a, b) => b.score - a.score);

    let openedAny = false;
    for (const pick of candidates) {
      if (!this.hasOpenCapacity() || this.state.paused || !this.state.botRunning) {
        break;
      }
      if (this.hasOpenPosition(pick.symbol)) {
        continue;
      }

      const side: PositionSide = pick.signal === 'BUY' ? 'LONG' : 'SHORT';
      const guardBlock = await this.checkEntryGuards(side, pick.symbol, 'AUTO_NEWS_EVENT_1m');
      if (guardBlock) {
        continue;
      }

      const snap = await this.fetchAndEvaluateSnapshot(pick.symbol, timeframe).catch(() => null);
      if (!snap || snap.error || snap.regime === 'LOW_VOLATILITY') {
        continue;
      }
      const isFastTf = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
      const maxTfSpikeAtr = isFastTf ? 0.72 : timeframe === '15m' || timeframe === '30m' ? 1.65 : 2.5;
      if (snap.atrPercent > maxTfSpikeAtr) {
        continue;
      }
      const hist = snap.historicalStats;
      const poorHist = Boolean(
        hist &&
          ((hist.trades >= 6 &&
            hist.netPnlPct <= -0.5 &&
            (hist.winRate < 36 || (hist.winRate <= 42 && hist.netPnlPct <= -1.2))) ||
            (hist.trades >= 3 && hist.winRate === 0 && hist.netPnlPct <= -1.0))
      );
      if (poorHist || snap.atrPercent < 0.15 || (snap.adx ?? 0) < 20 || (snap.volumeRatio ?? 1) > 3.5) {
        continue;
      }
      const range1hPct = this.computeRecent1hRangePct(snap);
      if (range1hPct > 0 && range1hPct < 0.52 && (snap.volumeRatio ?? 1) < 1.35 && snap.atrPercent < 0.27) {
        continue;
      }
      const spotRef = snap.formingClosePrice ?? snap.lastClosedPrice;
      const distFastPct = snap.emaFast > 0 ? Math.abs((spotRef - snap.emaFast) / snap.emaFast) * 100 : 0;
      if (distFastPct > Math.max(0.45, snap.atrPercent * 1.55)) {
        continue;
      }
      const distSlowPct = snap.emaSlow > 0 ? Math.abs((spotRef - snap.emaSlow) / snap.emaSlow) * 100 : 0;
      const isCatalyst = pick.triggerType === 'POST_EVENT_BREAKOUT' || pick.triggerType === 'BREAKING_NEWS';
      if (!isCatalyst && distSlowPct > Math.max(0.75, snap.atrPercent * 2.8)) {
        continue;
      }
      if ((!isCatalyst || !isFastTf) && (snap.signalScore ?? 0) < (isFastTf ? 70 : 72)) {
        continue;
      }
      const minRoomPct = Math.max(0.28, snap.atrPercent * 0.65);
      if (side === 'LONG') {
        if (!isCatalyst && (snap.rsi < 45 || snap.rsi > 60)) continue;
        if (!isCatalyst && snap.currentZone === 'RED') continue;
        if (snap.macroTrend === 'BEARISH') continue;
        if ((!isCatalyst || !isFastTf) && snap.macroTrend !== 'BULLISH') continue;
        if (!isCatalyst && snap.regime !== 'TRENDING_UP') continue;
        if (!(spotRef > snap.emaFast && snap.emaFast >= snap.emaSlow)) continue;
        if (!isCatalyst && isFastTf && snap.vwap && snap.vwap > 0 && spotRef < snap.vwap * 0.9988) continue;
        if (isCatalyst ? snap.formingZone === 'RED' : snap.formingZone !== 'GREEN') continue;
        const roomUp =
          snap.resistanceLevel !== null && snap.resistanceLevel !== undefined && spotRef > 0
            ? ((snap.resistanceLevel - spotRef) / spotRef) * 100
            : 99;
        if (roomUp < minRoomPct) continue;
      } else {
        if (!isCatalyst && (snap.rsi < 38 || snap.rsi > 56)) continue;
        if (!isCatalyst && snap.currentZone === 'GREEN') continue;
        if (snap.macroTrend === 'BULLISH') continue;
        if ((!isCatalyst || !isFastTf) && snap.macroTrend !== 'BEARISH') continue;
        if (!isCatalyst && snap.regime !== 'TRENDING_DOWN') continue;
        if (!(spotRef < snap.emaFast && snap.emaFast <= snap.emaSlow)) continue;
        if (!isCatalyst && isFastTf && snap.vwap && snap.vwap > 0 && spotRef > snap.vwap * 1.0012) continue;
        if (isCatalyst ? snap.formingZone === 'GREEN' : snap.formingZone !== 'RED') continue;
        const roomDown =
          snap.supportLevel !== null && snap.supportLevel !== undefined && spotRef > 0
            ? ((spotRef - snap.supportLevel) / spotRef) * 100
            : 99;
        if (roomDown < minRoomPct) continue;
      }

      const hadZeroPositions = this.getOpenPositions().length === 0;
      const prevSymbol = this.state.symbol;

      this.newsSnapshot = { ...newsSnap, lastSpike: pick };
      botLogger.info(
        'ORDER',
        `[NEWS/EVENT 1m + Quant] ${pick.note} (${pick.symbol} · Score ${pick.score}/100 · Macro ${snap.macroTrend})`
      );
      try {
        const res = await this.processSignalLocked(pick.signal!, pick.symbol, 'AUTO_NEWS_EVENT_1m', snap);
        if (res.status === 'executed') {
          openedAny = true;
          if (hadZeroPositions) {
            this.state.symbol = pick.symbol;
            this.indicatorSnapshot = snap;
            this.state.lastProcessedCandleTime = snap.lastCandleCloseTime;
            this.state.lastZoneColor = snap.currentZone;
            this.applyAutoRiskProfile(snap);
            this.livePrice = spotRef;
            if (prevSymbol !== pick.symbol) {
              this.stream.reconfigure(
                pick.symbol,
                timeframe,
                this.state.marketType,
                binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType),
                this.getOpenPositions()
                  .map((p) => p.symbol)
                  .filter((s) => s !== pick.symbol)
              );
            }
            saveBotState(this.state);
          } else {
            this.syncStreamSymbols();
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'News spike entry error';
        botLogger.warn('ORDER', `[NEWS/EVENT 1m] ${pick.symbol} skipped: ${msg}`);
      }
    }

    return openedAny;
  }

  private async runPostCloseWatchlistScan(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }
    await this.runExclusive(async () => {
      if (
        this.isShuttingDown ||
        !this.state.botRunning ||
        !this.hasOpenCapacity() ||
        this.state.paused ||
        !this.state.autoStrategyEnabled
      ) {
        return;
      }
      const timeframe = this.state.timeframe;
      try {
        if (this.state.autoRotateCoins) {
          const rotated = await this.tryRotateWatchlist(timeframe, true, true, !this.state.inPosition);
          if (rotated) {
            this.emitChange();
            return;
          }
        }
        if (!this.hasOpenPosition(this.state.symbol) && this.hasOpenCapacity()) {
          const snap = await this.fetchAndEvaluateSnapshot(this.state.symbol, timeframe);
          this.indicatorSnapshot = snap;
          this.applyAutoRiskProfile(snap);
          const sig = snap.pendingSignal ?? snap.liveSignal ?? null;
          if (sig && !(sig === 'SELL' && this.state.marketType === 'SPOT')) {
            await this.processSignalLocked(sig, this.state.symbol, `AUTO_POST_CLOSE_${timeframe}`, snap);
          } else if (this.state.newsEventTradingEnabled !== false && (await this.tryEventSpikeEntry(timeframe, true))) {
            this.emitChange();
            return;
          } else {
            saveBotState(this.state);
            botLogger.info(
              'SYSTEM',
              `Post-trade scan ready on ${this.state.symbol}: ${snap.decisionNote}`
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Post-close watchlist scan error';
        botLogger.warn('SYSTEM', `Post-trade scan warning: ${msg}`);
      }
      this.emitChange();
    });
  }

  async handleWebhook(payload: WebhookPayload): Promise<WebhookResult> {
    const rawAction = typeof payload.action === 'string' ? payload.action.trim().toUpperCase() : '';
    if (rawAction !== 'BUY' && rawAction !== 'SELL') {
      throw new Error(`Invalid action "${payload.action}". Expected "BUY" or "SELL".`);
    }
    const action: SignalAction = rawAction;

    const requestedSymbol =
      typeof payload.symbol === 'string' && payload.symbol.trim().length > 0
        ? payload.symbol.trim().toUpperCase()
        : this.state.symbol;

    if (!/^[A-Z0-9]{4,20}$/.test(requestedSymbol)) {
      throw new Error(`Invalid symbol "${requestedSymbol}". Expected uppercase pair like BTCUSDT.`);
    }

    return this.runExclusive(async () => {
      const res = await this.processSignalLocked(action, requestedSymbol, 'WEBHOOK');
      this.emitChange();
      return res;
    });
  }

  private async processSignalLocked(
    action: SignalAction,
    requestedSymbol: string,
    sourceLabel: string,
    precomputedSnap?: IndicatorSnapshot
  ): Promise<WebhookResult> {
    const nowIso = new Date().toISOString();
    this.state.lastSignalAt = nowIso;
    const existingPos = this.findOpenPosition(requestedSymbol);

    if (this.state.marketType === 'SPOT') {
      if (action === 'BUY') {
        if (this.state.paused) {
          const reason = 'BOT_PAUSED';
          this.state.lastSignalSummary = `Ignored ${sourceLabel} BUY ${requestedSymbol} (${reason})`;
          saveBotState(this.state);
          botLogger.warn(
            'WEBHOOK',
            `[${sourceLabel}] BUY ${requestedSymbol} ignored: bot is paused (${this.state.pauseReason || 'risk guard'})`
          );
          return { status: 'ignored', reason, action, symbol: requestedSymbol, state: this.getState() };
        }

        if (existingPos) {
          const reason = 'ALREADY_IN_POSITION';
          this.state.lastSignalSummary = `Ignored duplicate ${sourceLabel} BUY ${requestedSymbol} (already open)`;
          saveBotState(this.state);
          return { status: 'ignored', reason, action, symbol: requestedSymbol, state: this.getState() };
        }

        if (!this.hasOpenCapacity()) {
          const reason = 'MAX_POSITIONS_REACHED';
          this.state.lastSignalSummary = `Ignored ${sourceLabel} BUY ${requestedSymbol} (${this.getOpenPositions().length}/${this.getMaxOpenPositions()} open)`;
          saveBotState(this.state);
          return { status: 'ignored', reason, action, symbol: requestedSymbol, state: this.getState() };
        }

        return this.openPositionLocked('LONG', requestedSymbol, sourceLabel, nowIso, precomputedSnap);
      }

      if (!existingPos) {
        const reason = 'NOT_IN_POSITION';
        this.state.lastSignalSummary = `Ignored ${sourceLabel} SELL ${requestedSymbol} (no open position for ${requestedSymbol})`;
        saveBotState(this.state);
        return { status: 'ignored', reason, action, symbol: requestedSymbol, state: this.getState() };
      }

      const trade = await this.closePositionBySymbol(existingPos.symbol, 'SIGNAL');
      return { status: 'executed', action, symbol: requestedSymbol, trade, state: this.getState() };
    }

    const desiredSide: PositionSide = action === 'BUY' ? 'LONG' : 'SHORT';

    if (existingPos && existingPos.positionSide === desiredSide) {
      const reason = `ALREADY_IN_${desiredSide}`;
      this.state.lastSignalSummary = `Ignored duplicate ${sourceLabel} ${action} ${requestedSymbol} (already ${desiredSide})`;
      saveBotState(this.state);
      return { status: 'ignored', reason, action, symbol: requestedSymbol, state: this.getState() };
    }

    let closedTrade: TradeRecord | undefined;
    if (existingPos && existingPos.positionSide !== desiredSide) {
      closedTrade = await this.closePositionBySymbol(existingPos.symbol, 'SIGNAL');
    }

    if (this.state.paused) {
      const reason = 'BOT_PAUSED';
      this.state.lastSignalSummary = `Closed opposite & paused (${reason}); skipped opening ${desiredSide} ${requestedSymbol}`;
      saveBotState(this.state);
      return {
        status: closedTrade ? 'executed' : 'ignored',
        reason,
        action,
        symbol: requestedSymbol,
        trade: closedTrade,
        state: this.getState(),
      };
    }

    if (!this.hasOpenPosition(requestedSymbol) && !this.hasOpenCapacity()) {
      const reason = 'MAX_POSITIONS_REACHED';
      this.state.lastSignalSummary = `Ignored ${sourceLabel} ${action} ${requestedSymbol} (${this.getOpenPositions().length}/${this.getMaxOpenPositions()} slots filled)`;
      saveBotState(this.state);
      return {
        status: closedTrade ? 'executed' : 'ignored',
        reason,
        action,
        symbol: requestedSymbol,
        trade: closedTrade,
        state: this.getState(),
      };
    }

    const opened = await this.openPositionLocked(desiredSide, requestedSymbol, sourceLabel, nowIso, precomputedSnap);
    return {
      ...opened,
      trade: closedTrade,
    };
  }

  private async checkEntryGuards(
    side: PositionSide,
    requestedSymbol: string,
    sourceLabel: string,
    candidateSnap?: IndicatorSnapshot
  ): Promise<string | null> {
    this.ensureDailyPnlWindow();
    const maxDaily = this.state.maxDailyLossUsdt ?? 3;
    const dailyPnl = this.state.dailyRealizedPnlUsdt ?? 0;
    if (maxDaily > 0 && dailyPnl <= -maxDaily) {
      this.state.paused = true;
      this.state.pauseReason = `Daily max loss limit reached (${dailyPnl.toFixed(2)} / -${maxDaily.toFixed(2)} USDT today)`;
      saveBotState(this.state);
      return this.state.pauseReason;
    }

    if (sourceLabel === 'WEBHOOK') {
      return null;
    }

    // Directional Correlation Guard: cap concurrent same-side altcoin exposure and stop adding into a failing wave
    const sameSideOpen = this.getOpenPositions().filter((p) => p.positionSide === side);
    const maxSameSide = Math.max(1, Math.min(2, this.getMaxOpenPositions() - 1));
    if (sameSideOpen.length >= maxSameSide) {
      return `Correlation Guard held ${side} ${requestedSymbol}: already holding ${sameSideOpen.length}/${maxSameSide} ${side} positions (${sameSideOpen.map((p) => p.symbol).join(', ')})`;
    }
    for (const openPos of sameSideOpen) {
      const refPx =
        this.livePricesBySymbol.get(openPos.symbol)?.price ?? openPos.lastCheckedPrice ?? openPos.entryPrice;
      if (openPos.entryPrice > 0 && refPx > 0) {
        const movePct =
          openPos.positionSide === 'SHORT'
            ? ((openPos.entryPrice - refPx) / openPos.entryPrice) * 100
            : ((refPx - openPos.entryPrice) / openPos.entryPrice) * 100;
        if (movePct <= -0.35) {
          return `Correlation Guard held ${side} ${requestedSymbol}: open ${side} ${openPos.symbol} is currently underwater (${movePct.toFixed(2)}%)`;
        }
      }
    }

    const tfMinutes: Record<CandleTimeframe, number> = {
      '1m': 1,
      '3m': 3,
      '5m': 5,
      '15m': 15,
      '30m': 30,
      '1h': 60,
      '4h': 240,
    };
    const candleMs = (tfMinutes[this.state.timeframe] ?? 5) * 60_000;

    // Same-Side Loss Streak Guard: if last 2 closed trades were BOTH losses on this same side within 3h, pause this direction for 2 candles (min 30m)
    const lastTwoClosed = this.state.tradeHistory.slice(0, 2);
    if (
      lastTwoClosed.length === 2 &&
      lastTwoClosed.every((t) => t.positionSide === side && t.pnlUsdt < 0)
    ) {
      const latestLossMs = Date.parse(lastTwoClosed[0].closedAt);
      const sideCooldownMs = Math.max(1_800_000, candleMs * 2);
      if (Number.isFinite(latestLossMs) && Date.now() - latestLossMs < sideCooldownMs) {
        const minsLeft = Math.ceil((sideCooldownMs - (Date.now() - latestLossMs)) / 60_000);
        return `Directional Streak Guard held ${side} ${requestedSymbol}: last 2 trades were ${side} losses (cooling ${minsLeft}m to avoid reversal pile-up)`;
      }
    }

    const recentClose = this.lastClosedAtBySymbol.get(requestedSymbol);
    if (recentClose && recentClose.side === side) {
      const waitMs = recentClose.pnlUsdt < 0 ? Math.max(300_000, candleMs * 4) : 75_000;
      const elapsed = Date.now() - recentClose.atMs;
      if (elapsed < waitMs) {
        const secsLeft = Math.ceil((waitMs - elapsed) / 1000);
        return `Re-entry Guard held ${side} ${requestedSymbol}: cooling ${secsLeft}s after recent exit to prevent chop`;
      }
    } else {
      const persistedLoss = this.state.tradeHistory.find(
        (t) =>
          t.symbol === requestedSymbol &&
          t.positionSide === side &&
          t.pnlUsdt < 0 &&
          Date.now() - Date.parse(t.closedAt) < Math.max(600_000, candleMs * 6)
      );
      if (persistedLoss) {
        const secsLeft = Math.ceil(
          (Math.max(600_000, candleMs * 6) - (Date.now() - Date.parse(persistedLoss.closedAt))) / 1000
        );
        return `Re-entry Guard held ${side} ${requestedSymbol}: cooling ${secsLeft}s after recent Stop-Loss`;
      }
    }

    const activeSnap = candidateSnap ?? (this.indicatorSnapshot?.symbol === requestedSymbol ? this.indicatorSnapshot : null);
    if (activeSnap) {
      const range1hPct = this.computeRecent1hRangePct(activeSnap);
      if (range1hPct > 0 && range1hPct < 0.52 && (activeSnap.volumeRatio ?? 1) < 1.35 && activeSnap.atrPercent < 0.27) {
        return `Dead-Range Guard held ${side} ${requestedSymbol}: 1h range only ${range1hPct.toFixed(2)}% (<0.52%) — awaiting active breakout`;
      }
    }

    const highConvictionQuant = Boolean(
      activeSnap &&
        (activeSnap.signalScore ?? 0) >= 80 &&
        (activeSnap.adx ?? 0) >= 22 &&
        ((side === 'LONG' && activeSnap.macroTrend === 'BULLISH') ||
          (side === 'SHORT' && activeSnap.macroTrend === 'BEARISH'))
    );

    const spread = await binanceClient.getBookSpread(requestedSymbol, this.state.marketType);
    if (spread && spread.spreadPct > 0.14) {
      return `Spread Guard blocked ${side} ${requestedSymbol}: wide Bid/Ask spread ${spread.spreadPct.toFixed(3)}% (> 0.14%)`;
    }

    if (
      this.state.marketType === 'FUTURES' &&
      !this.state.paperDryRun &&
      binanceClient.getExecutionMode(false, 'FUTURES') === 'TESTNET'
    ) {
      const [futPx, spotPx] = await Promise.all([
        binanceClient.getFuturesTickerPrice(requestedSymbol).catch(() => 0),
        binanceClient.getTickerPrice(requestedSymbol).catch(() => 0),
      ]);
      if (futPx > 0 && spotPx > 0) {
        const divPct = (Math.abs(futPx - spotPx) / spotPx) * 100;
        if (divPct > 0.45) {
          return `Testnet Book Guard held ${side} ${requestedSymbol}: Demo price ($${futPx}) diverged ${divPct.toFixed(2)}% from market ($${spotPx})`;
        }
      }
    }

    if (requestedSymbol !== 'BTCUSDT') {
      const btc = await binanceClient.getBtcCrashGuardStatus();
      if (side === 'LONG' && btc.crashLongBlocked) {
        return `BTC Crash Guard blocked LONG ${requestedSymbol}: BTCUSDT dropped ${btc.change1Pct}% (5m) / ${btc.change3Pct}% (15m)`;
      }
      if (side === 'SHORT' && btc.surgeShortBlocked) {
        return `BTC Surge Guard blocked SHORT ${requestedSymbol}: BTCUSDT surged +${btc.change1Pct}% (5m) / +${btc.change3Pct}% (15m)`;
      }
      if (
        side === 'LONG' &&
        btc.btcTrend === 'BEARISH' &&
        !(highConvictionQuant && (activeSnap?.volumeRatio ?? 1) >= 1.6)
      ) {
        return `BTC Trend Guard blocked LONG ${requestedSymbol}: BTC 5m/15m bearish drift (${btc.change6Pct}% in 30m)`;
      }
      if (
        side === 'SHORT' &&
        btc.btcTrend === 'BULLISH' &&
        !(highConvictionQuant && (activeSnap?.volumeRatio ?? 1) >= 1.6)
      ) {
        return `BTC Trend Guard blocked SHORT ${requestedSymbol}: BTC 5m/15m bullish drift (+${btc.change6Pct}% in 30m)`;
      }
    }

    const ext = await binanceClient.getExternalMarketSignals(requestedSymbol).catch(() => null);
    if (ext) {
      const longHeavySellBlock = highConvictionQuant
        ? ext.takerBuySellRatio <= 0.65
        : (ext.bias === 'BEARISH' && ext.consensusScore <= -25 && ext.takerBuySellRatio < 0.9) ||
          ext.takerBuySellRatio <= 0.78;
      const shortHeavyBuyBlock = highConvictionQuant
        ? ext.takerBuySellRatio >= 1.65
        : (ext.bias === 'BULLISH' && ext.consensusScore >= 25 && ext.takerBuySellRatio > 1.12) ||
          ext.takerBuySellRatio >= 1.25;

      if (side === 'LONG' && longHeavySellBlock) {
        return `Market Flow Guard blocked LONG ${requestedSymbol}: heavy sell flow (Taker ${ext.takerBuySellRatio}x, Score ${ext.consensusScore})`;
      }
      if (side === 'SHORT' && shortHeavyBuyBlock) {
        return `Market Flow Guard blocked SHORT ${requestedSymbol}: heavy buy flow (Taker ${ext.takerBuySellRatio}x, Score +${ext.consensusScore})`;
      }

      if (
        ext.openInterestChangePct !== null &&
        ext.openInterestChangePct !== undefined &&
        ext.openInterestChangePct <= -0.8 &&
        !highConvictionQuant &&
        (side === 'LONG' ? ext.takerBuySellRatio < 1.3 : ext.takerBuySellRatio > 0.77)
      ) {
        return `Open Interest Guard blocked ${side} ${requestedSymbol}: Futures OI draining (${ext.openInterestChangePct.toFixed(2)}%) without aggressive taker flow`;
      }
    }

    const tv = await tradingViewClient.getSignals(requestedSymbol, this.state.marketType).catch(() => null);
    if (tv) {
      if (side === 'LONG' && tv.score5m <= -0.15 && tv.score15m <= -0.1) {
        return `TradingView Guard blocked LONG ${requestedSymbol}: TV 5m ${tv.rating5m} (${tv.score5m}) & 15m ${tv.rating15m}`;
      }
      if (side === 'SHORT' && tv.score5m >= 0.15 && tv.score15m >= 0.1) {
        return `TradingView Guard blocked SHORT ${requestedSymbol}: TV 5m ${tv.rating5m} (+${tv.score5m}) & 15m ${tv.rating15m}`;
      }
    }

    if (this.state.newsEventTradingEnabled !== false) {
      const newsSnap = await newsEventService.getSnapshot().catch(() => null);
      if (newsSnap) {
        this.newsSnapshot = { ...newsSnap, lastSpike: this.newsSnapshot?.lastSpike ?? newsSnap.lastSpike };
        const newsGuardReason = newsEventService.getCoinNewsGuard(newsSnap, requestedSymbol, side);
        if (newsGuardReason) {
          return newsGuardReason;
        }
      }
    }

    return null;
  }

  private async openPositionLocked(
    side: PositionSide,
    requestedSymbol: string,
    sourceLabel: string,
    nowIso: string,
    precomputedSnap?: IndicatorSnapshot
  ): Promise<WebhookResult> {
    const orderSide: SignalAction = side === 'LONG' ? 'BUY' : 'SELL';
    if (this.hasOpenPosition(requestedSymbol)) {
      return { status: 'ignored', reason: 'ALREADY_IN_POSITION', action: orderSide, symbol: requestedSymbol, state: this.getState() };
    }
    if (!this.hasOpenCapacity()) {
      return { status: 'ignored', reason: 'MAX_POSITIONS_REACHED', action: orderSide, symbol: requestedSymbol, state: this.getState() };
    }

    const activeSnap =
      precomputedSnap ??
      (this.indicatorSnapshot?.symbol === requestedSymbol
        ? this.indicatorSnapshot
        : await this.fetchAndEvaluateSnapshot(requestedSymbol, this.state.timeframe).catch(() => undefined));

    const guardReason = await this.checkEntryGuards(side, requestedSymbol, sourceLabel, activeSnap);
    if (guardReason) {
      this.state.lastSignalSummary = guardReason;
      saveBotState(this.state);
      botLogger.warn('STATE', guardReason);
      return { status: 'ignored', reason: 'RISK_GUARD_BLOCKED', action: orderSide, symbol: requestedSymbol, state: this.getState() };
    }

    const modeLabel = binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType);
    const riskProfile = activeSnap?.autoRisk ?? {
      stopLossPercent: this.state.stopLossPercent,
      partialTakeProfitPercent: this.state.partialTakeProfitPercent ?? 0,
      takeProfitPercent: this.state.takeProfitPercent,
      trailingActivationPercent: this.state.trailingActivationPercent,
      trailingCallbackPercent: this.state.trailingCallbackPercent,
    };

    let effectiveMarginUsdt = this.state.quoteAmountUsdt;
    let riskSizedNote = '';
    if (this.state.marketType === 'FUTURES') {
      const configuredMargin = this.state.quoteAmountUsdt;
      const leverageMult = Math.max(1, this.state.leverage || 1);
      const configuredNotional = configuredMargin * leverageMult;
      const slRiskPct = riskProfile.stopLossPercent + this.state.feePercentPerSide * 2;
      const maxDaily = this.state.maxDailyLossUsdt ?? 0;
      const maxLossBudgetUsdt = Math.max(
        0.45,
        Math.min(configuredMargin * 0.08, maxDaily > 0 ? maxDaily * 0.16 : Infinity)
      );
      const safeNotionalUsdt = slRiskPct > 0 ? maxLossBudgetUsdt / (slRiskPct / 100) : configuredNotional;
      if (safeNotionalUsdt < configuredNotional) {
        const symbolFilters = await binanceClient
          .getSymbolFilters(requestedSymbol, 'FUTURES')
          .catch(() => null);
        const minNotionalForPair = symbolFilters
          ? Math.max(5, Number(symbolFilters.minNotional) || 5)
          : requestedSymbol === 'BTCUSDT'
            ? 50
            : requestedSymbol === 'ETHUSDT'
              ? 20
              : 5;
        const targetNotional = Math.min(
          configuredNotional,
          Math.max(safeNotionalUsdt, minNotionalForPair * 1.05)
        );
        effectiveMarginUsdt = Number((targetNotional / leverageMult).toFixed(4));
        riskSizedNote = ` [Risk-Sized margin $${effectiveMarginUsdt.toFixed(2)}/$${configuredMargin.toFixed(2)}]`;
      }
    }

    if (!this.state.paperDryRun) {
      const wallet = await binanceClient.getWalletBalance(this.state.marketType, false).catch(() => null);
      if (wallet && !wallet.error && wallet.availableBalance > 0 && wallet.availableBalance < effectiveMarginUsdt * 1.05) {
        const msg = `Insufficient free margin ($${wallet.availableBalance.toFixed(2)} < $${effectiveMarginUsdt.toFixed(2)}) for ${requestedSymbol}`;
        botLogger.warn('STATE', msg);
        return { status: 'ignored', reason: 'INSUFFICIENT_BALANCE', action: orderSide, symbol: requestedSymbol, state: this.getState() };
      }
    }

    botLogger.info(
      'ORDER',
      `[${sourceLabel}] Opening ${this.state.marketType} ${side} (${orderSide}) ${requestedSymbol} [Slot ${this.getOpenPositions().length + 1}/${this.getMaxOpenPositions()}] for ${effectiveMarginUsdt} USDT (${this.state.leverage}x, ${modeLabel}) [Auto SL=${riskProfile.stopLossPercent}%, TP=${riskProfile.takeProfitPercent}%, Trail=${riskProfile.trailingActivationPercent}%/${riskProfile.trailingCallbackPercent}%]${riskSizedNote}`
    );

    if (this.state.marketType === 'FUTURES' && !this.state.paperDryRun) {
      await binanceClient.cancelAllFuturesOpenOrders(requestedSymbol).catch(() => undefined);
      const strayPos = await binanceClient.getFuturesPosition(requestedSymbol);
      if (strayPos && Math.abs(strayPos.positionAmt) > 0) {
        const strayCloseSide: SignalAction = strayPos.positionAmt > 0 ? 'SELL' : 'BUY';
        botLogger.warn(
          'STATE',
          `Found residual Binance position (${strayPos.positionAmt} ${requestedSymbol}) before opening ${side}; closing residual first.`
        );
        await binanceClient.placeFuturesCloseOrder(
          requestedSymbol,
          strayCloseSide,
          Math.abs(strayPos.positionAmt),
          false
        );
        binanceClient.invalidateWalletCache();
      }
    }

    const order =
      this.state.marketType === 'FUTURES'
        ? await binanceClient.placeFuturesOpenOrder(
            requestedSymbol,
            orderSide,
            effectiveMarginUsdt,
            this.state.leverage,
            this.state.paperDryRun
          )
        : await binanceClient.placeMarketBuy(requestedSymbol, effectiveMarginUsdt, this.state.paperDryRun);
    binanceClient.invalidateWalletCache();

    let actualQty = order.sellableQty;
    let actualEntryPrice = order.avgPrice;
    let actualEntryQuote = order.cummulativeQuoteQty;

    if (this.state.marketType === 'FUTURES' && !this.state.paperDryRun) {
      const confirmedPos = await binanceClient.getFuturesPosition(requestedSymbol);
      if (confirmedPos && Math.abs(confirmedPos.positionAmt) > 0) {
        const absPos = Math.abs(confirmedPos.positionAmt);
        const sameDirection =
          (side === 'LONG' && confirmedPos.positionAmt > 0) ||
          (side === 'SHORT' && confirmedPos.positionAmt < 0);
        if (sameDirection && Math.abs(absPos - actualQty) > actualQty * 0.005) {
          botLogger.warn(
            'ORDER',
            `Synced Futures entry qty for ${requestedSymbol}: order=${actualQty}, exchange=${absPos}`
          );
          actualQty = absPos;
          if (confirmedPos.entryPrice > 0 && order.avgPrice <= 0) {
            actualEntryPrice = confirmedPos.entryPrice;
          }
          actualEntryQuote = Number((actualQty * actualEntryPrice).toFixed(4));
        }
      }
    }

    let exchangeStopOrderId: string | null = null;
    let exchangeStopPrice: number | null = null;
    if (this.state.marketType === 'FUTURES' && !this.state.paperDryRun) {
      const emergencySlPrice =
        side === 'SHORT'
          ? actualEntryPrice * (1 + riskProfile.stopLossPercent / 100)
          : actualEntryPrice * (1 - riskProfile.stopLossPercent / 100);
      const stopCloseSide: SignalAction = side === 'LONG' ? 'SELL' : 'BUY';
      try {
        const stopRes = await binanceClient.placeFuturesStopLossOrder(
          requestedSymbol,
          stopCloseSide,
          emergencySlPrice,
          this.state.paperDryRun
        );
        if (stopRes) {
          exchangeStopOrderId = stopRes.orderId;
          exchangeStopPrice = stopRes.stopPrice;
          botLogger.info(
            'STOPLOSS',
            `Binance Exchange STOP_MARKET protection active #${stopRes.orderId} (${requestedSymbol} ${stopCloseSide} @ $${stopRes.stopPrice})`
          );
        }
      } catch (slErr) {
        const slMsg = slErr instanceof Error ? slErr.message : 'Unable to place exchange STOP_MARKET';
        botLogger.warn('STOPLOSS', `Exchange STOP_MARKET skipped (${slMsg}); 0ms server-side SL remains active.`);
      }
    }

    const newPos: OpenPosition = {
      symbol: requestedSymbol,
      marketType: this.state.marketType,
      positionSide: side,
      leverage: this.state.marketType === 'FUTURES' ? this.state.leverage : 1,
      heldQty: actualQty,
      entryPrice: actualEntryPrice,
      entryQuoteUsdt: actualEntryQuote,
      entryOrderId: order.orderId,
      entryTime: new Date(order.transactTime).toISOString(),
      stopLossPercent: riskProfile.stopLossPercent,
      partialTakeProfitPercent: riskProfile.partialTakeProfitPercent,
      takeProfitPercent: riskProfile.takeProfitPercent,
      partialTpTaken: false,
      partialTpRealizedUsdt: 0,
      trailingStopEnabled: true,
      trailingActivationPercent: riskProfile.trailingActivationPercent,
      trailingCallbackPercent: riskProfile.trailingCallbackPercent,
      highestPrice: actualEntryPrice,
      lowestPrice: actualEntryPrice,
      trailingArmed: false,
      profitLockTier: 0,
      exchangeStopOrderId,
      exchangeStopPrice,
      lastCheckedPrice: actualEntryPrice,
      lastStopLossCheckAt: nowIso,
    };

    this.getOpenPositions().push(newPos);
    this.livePricesBySymbol.set(requestedSymbol, { price: actualEntryPrice, at: Date.now() });
    this.lastRiskEvalPriceBySymbol.set(requestedSymbol, actualEntryPrice);
    if (requestedSymbol === this.state.symbol) {
      this.livePrice = actualEntryPrice;
    }
    this.state.lastCheckedPrice = actualEntryPrice;
    this.state.lastStopLossCheckAt = nowIso;
    this.state.lastSignalSummary = `${sourceLabel} OPEN ${side} ${requestedSymbol} @ ${actualEntryPrice.toFixed(4)} (qty ${actualQty})`;
    this.syncLegacyPositionFields(true);

    botLogger.info(
      'ORDER',
      `${side} filled [${order.mode} ${this.state.marketType}] orderId=${order.orderId} symbol=${requestedSymbol} qty=${actualQty} entryPrice=${actualEntryPrice.toFixed(4)} notional=${actualEntryQuote.toFixed(2)} USDT (open ${this.getOpenPositions().length}/${this.getMaxOpenPositions()})`
    );

    return { status: 'executed', action: orderSide, symbol: requestedSymbol, state: this.getState() };
  }

  private async evaluateRiskAtPrice(livePrice: number, expectedSymbol?: string): Promise<void> {
    if (this.getOpenPositions().length === 0 || this.isShuttingDown) {
      return;
    }
    const targetSymbol = (expectedSymbol || this.state.symbol).trim().toUpperCase();
    if (!this.hasOpenPosition(targetSymbol)) {
      return;
    }

    await this.runExclusive(async () => {
      const pos = this.findOpenPosition(targetSymbol);
      if (!pos || this.isShuttingDown) {
        return;
      }

      const nowIso = new Date().toISOString();
      pos.lastCheckedPrice = livePrice;
      pos.lastStopLossCheckAt = nowIso;
      this.livePricesBySymbol.set(pos.symbol, { price: livePrice, at: Date.now() });
      if (pos.symbol === this.state.symbol) {
        this.state.lastCheckedPrice = livePrice;
        this.state.lastStopLossCheckAt = nowIso;
      }

      const side: PositionSide = pos.positionSide;
      const prevHighest = pos.highestPrice || pos.entryPrice;
      const prevLowest = pos.lowestPrice || pos.entryPrice;
      const highestPrice = Math.max(prevHighest, livePrice);
      const lowestPrice = Math.min(prevLowest, livePrice);
      pos.highestPrice = highestPrice;
      pos.lowestPrice = lowestPrice;

      const prevPeakPrice = side === 'SHORT' ? prevLowest : prevHighest;
      const peakGainBefore =
        pos.entryPrice > 0
          ? side === 'SHORT'
            ? ((pos.entryPrice - prevPeakPrice) / pos.entryPrice) * 100
            : ((prevPeakPrice - pos.entryPrice) / pos.entryPrice) * 100
          : 0;
      const prevTier = pos.profitLockTier ?? (pos.trailingArmed ? 1 : 0);
      const peakPrice = side === 'SHORT' ? lowestPrice : highestPrice;
      const lock =
        pos.trailingStopEnabled && pos.entryPrice > 0
          ? computeProfitLock({
              side,
              entryPrice: pos.entryPrice,
              peakPrice,
              currentTier: prevTier,
              stopLossPercent: pos.stopLossPercent,
              trailingActivationPercent: pos.trailingActivationPercent,
              trailingCallbackPercent: pos.trailingCallbackPercent,
              feePercentPerSide: this.state.feePercentPerSide,
            })
          : null;

      if (lock && lock.tier > prevTier) {
        pos.profitLockTier = lock.tier;
        pos.trailingArmed = true;
        this.syncLegacyPositionFields(true);
        const lockedStr = lock.lockedGainPct !== null ? `+${lock.lockedGainPct.toFixed(2)}%` : 'fee-safe';
        const priceStr = lock.lockPrice !== null ? lock.lockPrice.toFixed(4) : '—';
        botLogger.info(
          'TAKEPROFIT',
          `Profit Lock ${lock.tier}/4 armed for ${side} ${pos.symbol} (+${lock.peakGainPct.toFixed(2)}% peak -> floor ${lockedStr} @ ${priceStr})`
        );
        this.emitChange();
      }

      const beFloorPct = Math.max(0.18, this.state.feePercentPerSide * 2 + 0.08);
      const breakevenPrice =
        side === 'SHORT'
          ? pos.entryPrice * (1 - beFloorPct / 100)
          : pos.entryPrice * (1 + beFloorPct / 100);
      const effectiveLockPrice =
        pos.trailingStopEnabled && pos.entryPrice > 0
          ? pos.partialTpTaken
            ? lock && lock.lockPrice !== null
              ? side === 'SHORT'
                ? Math.min(lock.lockPrice, breakevenPrice)
                : Math.max(lock.lockPrice, breakevenPrice)
              : breakevenPrice
            : lock && lock.tier >= 1
              ? lock.lockPrice
              : null
          : null;

      // Priority 1: Trailing Profit Lock / Post-TP1 Runner Floor (checked BEFORE SL/BE so profit locks never get degraded to BE/SL)
      if (effectiveLockPrice !== null) {
        const lockTriggered =
          side === 'SHORT' ? livePrice >= effectiveLockPrice : livePrice <= effectiveLockPrice;
        if (lockTriggered) {
          if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
            const execPrice = await binanceClient.getFuturesTickerPrice(pos.symbol).catch(() => livePrice);
            const execBreachedLock =
              side === 'SHORT' ? execPrice >= effectiveLockPrice : execPrice <= effectiveLockPrice;
            if (!execBreachedLock) {
              pos.lastCheckedPrice = execPrice;
              this.livePricesBySymbol.set(pos.symbol, { price: execPrice, at: Date.now() });
              this.lastRiskEvalPriceBySymbol.set(pos.symbol, execPrice);
              if (pos.symbol === this.state.symbol) {
                this.livePrice = execPrice;
                this.state.lastCheckedPrice = execPrice;
              }
              pos.highestPrice = side === 'LONG' ? Math.max(prevHighest, execPrice) : prevHighest;
              pos.lowestPrice = side === 'SHORT' ? Math.min(prevLowest, execPrice) : prevLowest;
              if (lock && lock.tier > prevTier) {
                pos.profitLockTier = prevTier;
                pos.trailingArmed = prevTier >= 1;
                this.syncLegacyPositionFields(true);
              }
              botLogger.warn(
                'TAKEPROFIT',
                `Held Trailing Lock on ${pos.symbol}: exchange price $${execPrice.toFixed(4)} is still safer than lock $${effectiveLockPrice.toFixed(4)}.`
              );
              return;
            }
          }
          const lockedStr = lock && lock.lockedGainPct !== null ? `+${lock.lockedGainPct.toFixed(2)}%` : `+${beFloorPct.toFixed(2)}%`;
          const lockTierLabel = lock ? Math.max(1, lock.tier) : Math.max(1, pos.profitLockTier ?? 1);
          const peakLabel = lock ? lock.peakGainPct.toFixed(2) : peakGainBefore.toFixed(2);
          botLogger.info(
            'TAKEPROFIT',
            `Profit Lock ${lockTierLabel}/4 triggered for ${side} ${pos.symbol}! Live=${livePrice.toFixed(4)} secured ${lockedStr} (Peak +${peakLabel}%)`
          );
          await this.closePositionBySymbol(pos.symbol, 'TRAILING_STOP');
          this.emitChange();
          return;
        }
      }

      // Priority 2: Hard Stop-Loss or Fee-Safe Breakeven Shield (only when no Profit Lock tier & no TP1 taken)
      const activeTier = lock ? Math.max(prevTier, lock.tier) : prevTier;
      const beArmPct = Math.max(0.60, pos.stopLossPercent * 0.90);
      const breakevenShieldArmed = !pos.partialTpTaken && activeTier === 0 && peakGainBefore >= beArmPct;
      const effectiveStopLossPct = breakevenShieldArmed ? -beFloorPct : pos.stopLossPercent;

      const stopTriggerPrice = breakevenShieldArmed
        ? breakevenPrice
        : side === 'SHORT'
          ? pos.entryPrice * (1 + pos.stopLossPercent / 100)
          : pos.entryPrice * (1 - pos.stopLossPercent / 100);

      const slTriggered =
        !pos.partialTpTaken &&
        activeTier === 0 &&
        (side === 'SHORT' ? livePrice >= stopTriggerPrice : livePrice <= stopTriggerPrice);
      if (slTriggered) {
        if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
          const execPrice = await binanceClient.getFuturesTickerPrice(pos.symbol).catch(() => livePrice);
          const confirmedSl = side === 'SHORT' ? execPrice >= stopTriggerPrice : execPrice <= stopTriggerPrice;
          if (!confirmedSl) {
            pos.lastCheckedPrice = execPrice;
            this.livePricesBySymbol.set(pos.symbol, { price: execPrice, at: Date.now() });
            this.lastRiskEvalPriceBySymbol.set(pos.symbol, execPrice);
            if (pos.symbol === this.state.symbol) {
              this.livePrice = execPrice;
              this.state.lastCheckedPrice = execPrice;
            }
            botLogger.warn(
              'STOPLOSS',
              `Skipped unconfirmed SL on ${pos.symbol}: WS=${livePrice.toFixed(4)}, FuturesTicker=${execPrice.toFixed(4)} (trigger=${stopTriggerPrice.toFixed(4)})`
            );
            this.syncLegacyPositionFields(false);
            return;
          }
        }
        botLogger.warn(
          'STOPLOSS',
          `${breakevenShieldArmed ? 'Breakeven-Shield ' : ''}Stop-Loss triggered for ${side} ${pos.symbol}! Live=${livePrice.toFixed(4)} crossed Trigger=${stopTriggerPrice.toFixed(4)} (${breakevenShieldArmed ? `+${beFloorPct.toFixed(2)}% BE` : `-${effectiveStopLossPct}%`})`
        );
        await this.closePositionBySymbol(pos.symbol, breakevenShieldArmed ? 'TRAILING_STOP' : 'STOP_LOSS');
        this.emitChange();
        return;
      }

      // Priority 3: Partial Take-Profit (50% Scale-Out at TP1 + move remaining 50% runner to fee-safe breakeven)
      const partialTpPct = pos.partialTakeProfitPercent ?? 0;
      if (!pos.partialTpTaken && partialTpPct > 0 && pos.heldQty > 0) {
        const tp1TargetPrice =
          side === 'SHORT'
            ? pos.entryPrice * (1 - partialTpPct / 100)
            : pos.entryPrice * (1 + partialTpPct / 100);
        const tp1Triggered = side === 'SHORT' ? livePrice <= tp1TargetPrice : livePrice >= tp1TargetPrice;
        if (tp1Triggered) {
          let confirmedExecPrice = livePrice;
          let confirmedTp1 = true;
          if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
            confirmedExecPrice = await binanceClient.getFuturesTickerPrice(pos.symbol).catch(() => livePrice);
            confirmedTp1 = side === 'SHORT' ? confirmedExecPrice <= tp1TargetPrice : confirmedExecPrice >= tp1TargetPrice;
            if (!confirmedTp1) {
              pos.lastCheckedPrice = confirmedExecPrice;
              this.livePricesBySymbol.set(pos.symbol, { price: confirmedExecPrice, at: Date.now() });
              this.lastRiskEvalPriceBySymbol.set(pos.symbol, confirmedExecPrice);
              if (pos.symbol === this.state.symbol) {
                this.livePrice = confirmedExecPrice;
                this.state.lastCheckedPrice = confirmedExecPrice;
              }
              pos.highestPrice = side === 'LONG' ? Math.max(prevHighest, confirmedExecPrice) : prevHighest;
              pos.lowestPrice = side === 'SHORT' ? Math.min(prevLowest, confirmedExecPrice) : prevLowest;
            }
          }
          if (confirmedTp1) {
            await this.executePartialTakeProfit(pos.symbol, confirmedExecPrice);
            this.emitChange();
            return;
          }
        }
      }

      // Priority 4: Full Take-Profit Target
      if (pos.takeProfitPercent > 0) {
        const tpTargetPrice =
          side === 'SHORT'
            ? pos.entryPrice * (1 - pos.takeProfitPercent / 100)
            : pos.entryPrice * (1 + pos.takeProfitPercent / 100);
        const tpTriggered = side === 'SHORT' ? livePrice <= tpTargetPrice : livePrice >= tpTargetPrice;
        if (tpTriggered) {
          if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
            const execPrice = await binanceClient.getFuturesTickerPrice(pos.symbol).catch(() => livePrice);
            const confirmedTp = side === 'SHORT' ? execPrice <= tpTargetPrice : execPrice >= tpTargetPrice;
            if (!confirmedTp) {
              pos.lastCheckedPrice = execPrice;
              this.livePricesBySymbol.set(pos.symbol, { price: execPrice, at: Date.now() });
              this.lastRiskEvalPriceBySymbol.set(pos.symbol, execPrice);
              if (pos.symbol === this.state.symbol) {
                this.livePrice = execPrice;
                this.state.lastCheckedPrice = execPrice;
              }
              pos.highestPrice = side === 'LONG' ? Math.max(prevHighest, execPrice) : prevHighest;
              pos.lowestPrice = side === 'SHORT' ? Math.min(prevLowest, execPrice) : prevLowest;
              botLogger.warn(
                'TAKEPROFIT',
                `Skipped unconfirmed TP on ${pos.symbol}: WS=${livePrice.toFixed(4)}, FuturesTicker=${execPrice.toFixed(4)} (target=${tpTargetPrice.toFixed(4)})`
              );
              this.syncLegacyPositionFields(false);
              return;
            }
          }
          botLogger.info(
            'TAKEPROFIT',
            `Take-Profit target hit for ${side} ${pos.symbol}! Live=${livePrice.toFixed(4)} reached Target=${tpTargetPrice.toFixed(4)} (+${pos.takeProfitPercent}%)`
          );
          await this.closePositionBySymbol(pos.symbol, 'TAKE_PROFIT');
          this.emitChange();
          return;
        }
      }

      this.syncLegacyPositionFields(false);
    });
  }

  private async executePartialTakeProfit(targetSymbol: string, triggerPrice: number): Promise<void> {
    const pos = this.findOpenPosition(targetSymbol);
    if (!pos || pos.partialTpTaken || pos.heldQty <= 0) {
      return;
    }

    const activeSymbol = pos.symbol;
    const activeSide: PositionSide = pos.positionSide;
    const heldQty = pos.heldQty;
    const entryPrice = pos.entryPrice;
    const closeSide: SignalAction = activeSide === 'LONG' ? 'SELL' : 'BUY';

    const filters = await binanceClient.getSymbolFilters(activeSymbol, pos.marketType).catch(() => null);
    if (!filters) {
      pos.partialTpTaken = true;
      this.syncLegacyPositionFields(true);
      return;
    }

    const halfQty = roundStepSize(heldQty * 0.5, filters.stepSize).numeric;
    const expectedRemQty = roundStepSize(heldQty - halfQty, filters.stepSize).numeric;
    const minQty = Number(filters.minQty) || 0;
    const minNotional = Math.max(5, Number(filters.minNotional) || 5);
    const refPx = triggerPrice > 0 ? triggerPrice : entryPrice;

    if (
      halfQty < minQty ||
      expectedRemQty < minQty ||
      halfQty * refPx < minNotional * 1.02 ||
      expectedRemQty * refPx < minNotional * 1.02
    ) {
      pos.partialTpTaken = true;
      this.syncLegacyPositionFields(true);
      botLogger.info(
        'TAKEPROFIT',
        `Partial TP1 skipped on ${activeSymbol}: 50% split (~$${(halfQty * refPx).toFixed(2)}) below Binance minNotional $${minNotional}; full 4-tier profit lock active.`
      );
      return;
    }

    const closeOrder =
      pos.marketType === 'FUTURES'
        ? await binanceClient.placeFuturesCloseOrder(activeSymbol, closeSide, halfQty, this.state.paperDryRun)
        : await binanceClient.placeMarketSell(activeSymbol, halfQty, this.state.paperDryRun);
    binanceClient.invalidateWalletCache();

    const closedQty = closeOrder.executedQty > 0 ? Math.min(heldQty, closeOrder.executedQty) : halfQty;
    const exitPrice = closeOrder.avgPrice > 0 ? closeOrder.avgPrice : refPx;
    let remainingQty = Math.max(0, roundStepSize(heldQty - closedQty, filters.stepSize).numeric);

    if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
      const confirmedPos = await binanceClient.getFuturesPosition(activeSymbol);
      if (confirmedPos) {
        remainingQty = Math.abs(confirmedPos.positionAmt);
      }
    }

    const feeRate = Math.max(0, this.state.feePercentPerSide) / 100;
    const effectiveQuoteIn = Number((closedQty * entryPrice).toFixed(4));
    const quoteOutUsdt = Number((closedQty * exitPrice).toFixed(4));
    const grossPnlUsdt =
      activeSide === 'SHORT'
        ? Number(((entryPrice - exitPrice) * closedQty).toFixed(4))
        : Number(((exitPrice - entryPrice) * closedQty).toFixed(4));
    const feeUsdt = Number(((effectiveQuoteIn + quoteOutUsdt) * feeRate).toFixed(4));
    const pnlUsdt = Number((grossPnlUsdt - feeUsdt).toFixed(4));
    const marginBase =
      pos.marketType === 'FUTURES' ? effectiveQuoteIn / Math.max(1, pos.leverage) : effectiveQuoteIn;
    const pnlPercent = marginBase > 0 ? Number(((pnlUsdt / marginBase) * 100).toFixed(2)) : 0;

    this.ensureDailyPnlWindow();
    this.state.dailyRealizedPnlUsdt = Number(((this.state.dailyRealizedPnlUsdt ?? 0) + pnlUsdt).toFixed(4));
    if (pnlUsdt >= 0) {
      this.state.consecutiveLosses = 0;
    }

    const trade: TradeRecord = {
      id: crypto.randomUUID(),
      symbol: activeSymbol,
      marketType: pos.marketType,
      positionSide: activeSide,
      leverage: pos.marketType === 'FUTURES' ? pos.leverage : 1,
      entryPrice,
      exitPrice,
      qty: closedQty,
      quoteInUsdt: effectiveQuoteIn,
      quoteOutUsdt,
      grossPnlUsdt,
      feeUsdt,
      pnlUsdt,
      pnlPercent,
      exitReason: 'PARTIAL_TP',
      buyOrderId: pos.entryOrderId || 'UNKNOWN',
      sellOrderId: closeOrder.orderId,
      mode: closeOrder.mode,
      openedAt: pos.entryTime || new Date().toISOString(),
      closedAt: new Date(closeOrder.transactTime).toISOString(),
    };

    this.state.totalTrades += 1;
    if (pnlUsdt >= 0) {
      this.state.winningTrades += 1;
    }
    this.state.totalPnlUsdt = Number((this.state.totalPnlUsdt + pnlUsdt).toFixed(4));
    this.state.tradeHistory.unshift(trade);
    if (this.state.tradeHistory.length > 100) {
      this.state.tradeHistory.length = 100;
    }

    if (remainingQty <= minQty * 0.5) {
      this.state.openPositions = this.getOpenPositions().filter((p) => p.symbol !== activeSymbol);
      this.syncLegacyPositionFields(true);
      return;
    }

    pos.heldQty = remainingQty;
    pos.entryQuoteUsdt = Number((remainingQty * entryPrice).toFixed(4));
    pos.partialTpTaken = true;
    pos.partialTpRealizedUsdt = pnlUsdt;
    pos.profitLockTier = Math.max(pos.profitLockTier ?? 0, 1) as ProfitLockTier;
    pos.trailingArmed = true;

    const breakevenPct = Math.max(0.18, this.state.feePercentPerSide * 2 + 0.08);
    const breakevenStopPrice =
      activeSide === 'SHORT'
        ? entryPrice * (1 - breakevenPct / 100)
        : entryPrice * (1 + breakevenPct / 100);

    if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
      if (pos.exchangeStopOrderId) {
        await binanceClient.cancelFuturesOrder(activeSymbol, pos.exchangeStopOrderId).catch(() => undefined);
      }
      pos.exchangeStopOrderId = null;
      pos.exchangeStopPrice = null;
      try {
        const beStop = await binanceClient.placeFuturesStopLossOrder(
          activeSymbol,
          closeSide,
          breakevenStopPrice,
          this.state.paperDryRun
        );
        if (beStop) {
          pos.exchangeStopOrderId = beStop.orderId;
          pos.exchangeStopPrice = beStop.stopPrice;
          botLogger.info(
            'STOPLOSS',
            `Moved exchange STOP_MARKET to fee-safe breakeven #${beStop.orderId} (${activeSymbol} @ $${beStop.stopPrice})`
          );
        }
      } catch (beErr) {
        const msg = beErr instanceof Error ? beErr.message : 'Unable to move exchange SL to breakeven';
        botLogger.warn('STOPLOSS', `Exchange breakeven SL skipped (${msg}); 0ms server-side breakeven floor active.`);
      }
    }

    this.state.lastSignalSummary = `PARTIAL_TP (50%) ${activeSide} ${activeSymbol} @ ${exitPrice.toFixed(4)} (${pnlUsdt >= 0 ? '+' : ''}${pnlUsdt.toFixed(2)} USDT locked; runner breakeven @ ${breakevenStopPrice.toFixed(4)})`;
    this.syncLegacyPositionFields(true);
    botLogger.info(
      'TAKEPROFIT',
      `Partial TP1 (50% = ${closedQty} ${activeSymbol}) locked ${pnlUsdt >= 0 ? '+' : ''}${pnlUsdt.toFixed(3)} USDT @ $${exitPrice.toFixed(4)} | Remaining ${remainingQty} runner moved to fee-safe breakeven ($${breakevenStopPrice.toFixed(4)})`
    );
  }

  async checkStopLoss(): Promise<void> {
    const positions = [...this.getOpenPositions()];
    if (positions.length === 0 || this.isShuttingDown) {
      return;
    }

    for (const pos of positions) {
      if (this.isShuttingDown || !this.hasOpenPosition(pos.symbol)) {
        continue;
      }
      try {
        const lastCheckMs = this.lastExchangeSlCheckBySymbol.get(pos.symbol) ?? 0;
        if (
          pos.marketType === 'FUTURES' &&
          !this.state.paperDryRun &&
          Date.now() - lastCheckMs >= 15_000
        ) {
          this.lastExchangeSlCheckBySymbol.set(pos.symbol, Date.now());
          if (pos.exchangeStopOrderId) {
            const slStatus = await binanceClient
              .getFuturesOrderStatus(pos.symbol, pos.exchangeStopOrderId)
              .catch(() => null);
            if (slStatus && slStatus.status === 'FILLED' && slStatus.executedQty > 0 && slStatus.avgPrice > 0) {
              await this.runExclusive(async () => {
                if (this.hasOpenPosition(pos.symbol)) {
                  botLogger.warn(
                    'STOPLOSS',
                    `Exchange STOP_MARKET #${pos.exchangeStopOrderId} filled on Binance (${pos.symbol}) @ $${slStatus.avgPrice.toFixed(4)}; syncing state.`
                  );
                  await this.closePositionBySymbol(pos.symbol, 'STOP_LOSS');
                  this.emitChange();
                }
              });
              continue;
            }
          }

          const exchangePos = await binanceClient.getFuturesPosition(pos.symbol);
          if (exchangePos && exchangePos.positionAmt === 0) {
            await this.runExclusive(async () => {
              if (this.hasOpenPosition(pos.symbol)) {
                botLogger.warn(
                  'STATE',
                  `Binance Futures position for ${pos.symbol} is already flat (0); reconciling local state.`
                );
                await this.closePositionBySymbol(pos.symbol, 'STOP_LOSS');
                this.emitChange();
              }
            });
            continue;
          }
        }

        const cachedTick = this.livePricesBySymbol.get(pos.symbol);
        const hasFreshWsTick =
          this.stream.isConnected() &&
          cachedTick !== undefined &&
          Date.now() - cachedTick.at < 12_000;

        const livePrice = hasFreshWsTick
          ? cachedTick!.price
          : pos.marketType === 'FUTURES'
            ? await binanceClient.getFuturesTickerPrice(pos.symbol, this.state.paperDryRun)
            : await binanceClient.getTickerPrice(pos.symbol);

        this.livePricesBySymbol.set(pos.symbol, { price: livePrice, at: Date.now() });
        if (pos.symbol === this.state.symbol) {
          this.livePrice = livePrice;
          if (!hasFreshWsTick) {
            this.lastTickAt = Date.now();
          }
        }
        await this.evaluateRiskAtPrice(livePrice, pos.symbol);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unknown risk/profit monitor error';
        botLogger.error('STOPLOSS', `Price check failed for ${pos.symbol}: ${msg}`);
      }
    }

    saveBotState(this.state);
  }

  async manualClosePosition(symbol?: string, closeAll = false): Promise<TradeRecord> {
    return this.runExclusive(async () => {
      const openList = [...this.getOpenPositions()];
      if (openList.length === 0) {
        throw new Error('No active open position to close.');
      }
      if (closeAll) {
        let lastClosed: TradeRecord | null = null;
        for (const pos of openList) {
          lastClosed = await this.closePositionBySymbol(pos.symbol, 'MANUAL');
        }
        this.emitChange();
        return lastClosed!;
      }

      const targetSymbol = symbol
        ? symbol.trim().toUpperCase()
        : (openList.find((p) => p.symbol === this.state.symbol)?.symbol ?? openList[0].symbol);
      if (!this.hasOpenPosition(targetSymbol)) {
        throw new Error(`No open position found for ${targetSymbol}.`);
      }
      const trade = await this.closePositionBySymbol(targetSymbol, 'MANUAL');
      this.emitChange();
      return trade;
    });
  }

  private async closePositionBySymbol(targetSymbol: string, exitReason: ExitReason): Promise<TradeRecord> {
    const pos = this.findOpenPosition(targetSymbol);
    if (!pos) {
      throw new Error(`Cannot close ${targetSymbol}: position not found.`);
    }

    const activeSymbol = pos.symbol;
    const activeSide: PositionSide = pos.positionSide;
    const heldQty = pos.heldQty;
    const entryPrice = pos.entryPrice;
    const entryQuoteUsdt = pos.entryQuoteUsdt;
    const buyOrderId = pos.entryOrderId || 'UNKNOWN';
    const openedAt = pos.entryTime || new Date().toISOString();
    const exchangeSlOrderId = pos.exchangeStopOrderId;
    const cachedPrice = this.livePricesBySymbol.get(activeSymbol)?.price ?? pos.lastCheckedPrice ?? this.livePrice;

    const closeSide: SignalAction = activeSide === 'LONG' ? 'SELL' : 'BUY';

    let closeOrder: Awaited<ReturnType<typeof binanceClient.placeFuturesCloseOrder>> | null = null;
    let resolvedExitReason: ExitReason = exitReason;

    if (pos.marketType === 'FUTURES' && !this.state.paperDryRun && exchangeSlOrderId) {
      const slStatus = await binanceClient
        .getFuturesOrderStatus(activeSymbol, exchangeSlOrderId)
        .catch(() => null);
      if (
        slStatus &&
        slStatus.status === 'FILLED' &&
        slStatus.executedQty >= heldQty * 0.95 &&
        slStatus.avgPrice > 0
      ) {
        resolvedExitReason = 'STOP_LOSS';
        closeOrder = {
          orderId: exchangeSlOrderId,
          symbol: activeSymbol,
          side: closeSide,
          executedQty: slStatus.executedQty,
          sellableQty: slStatus.executedQty,
          cummulativeQuoteQty:
            slStatus.cumQuote > 0 ? slStatus.cumQuote : Number((slStatus.executedQty * slStatus.avgPrice).toFixed(4)),
          avgPrice: slStatus.avgPrice,
          mode: binanceClient.getExecutionMode(false, 'FUTURES'),
          transactTime: slStatus.updateTime,
        };
      }
    }

    if (!closeOrder) {
      if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
        try {
          closeOrder = await binanceClient.placeFuturesCloseOrder(
            activeSymbol,
            closeSide,
            heldQty,
            this.state.paperDryRun
          );
        } catch (closeErr) {
          const posCheck = await binanceClient.getFuturesPosition(activeSymbol);
          if (posCheck && posCheck.positionAmt === 0) {
            const fallbackExit =
              (cachedPrice && cachedPrice > 0 ? cachedPrice : 0) ||
              (await binanceClient.getFuturesTickerPrice(activeSymbol).catch(() => entryPrice));
            botLogger.warn(
              'STATE',
              `Close order skipped because ${activeSymbol} is already flat on Binance; reconciling @ $${fallbackExit.toFixed(4)}.`
            );
            closeOrder = {
              orderId: `SYNC-FLAT-${Date.now()}`,
              symbol: activeSymbol,
              side: closeSide,
              executedQty: heldQty,
              sellableQty: heldQty,
              cummulativeQuoteQty: Number((heldQty * fallbackExit).toFixed(4)),
              avgPrice: fallbackExit,
              mode: binanceClient.getExecutionMode(false, 'FUTURES'),
              transactTime: Date.now(),
            };
          } else {
            throw closeErr;
          }
        }
      } else {
        closeOrder =
          pos.marketType === 'FUTURES'
            ? await binanceClient.placeFuturesCloseOrder(activeSymbol, closeSide, heldQty, this.state.paperDryRun)
            : await binanceClient.placeMarketSell(activeSymbol, heldQty, this.state.paperDryRun);
      }

      if (pos.marketType === 'FUTURES' && !this.state.paperDryRun) {
        if (exchangeSlOrderId) {
          await binanceClient.cancelFuturesOrder(activeSymbol, exchangeSlOrderId).catch(() => undefined);
        }
        await binanceClient.cancelAllFuturesOpenOrders(activeSymbol).catch(() => undefined);
      }
    }
    binanceClient.invalidateWalletCache();

    const exitPrice =
      closeOrder.avgPrice > 0
        ? closeOrder.avgPrice
        : cachedPrice && cachedPrice > 0
          ? cachedPrice
          : entryPrice;
    const closeQty = closeOrder.executedQty > 0 ? closeOrder.executedQty : heldQty;
    const feeRate = Math.max(0, this.state.feePercentPerSide) / 100;

    let recordedQty = closeQty;
    let effectiveQuoteIn = entryQuoteUsdt;
    let quoteOutUsdt = closeOrder.cummulativeQuoteQty;
    let grossPnlUsdt = 0;

    if (pos.marketType === 'FUTURES') {
      const matchedQty = heldQty > 0 ? Math.min(heldQty, closeQty) : closeQty;
      if (heldQty > 0 && Math.abs(closeQty - heldQty) > heldQty * 0.02) {
        botLogger.warn(
          'ORDER',
          `Futures close qty mismatch on ${activeSymbol}: held=${heldQty}, closed=${closeQty}; computing PnL strictly on matched ${matchedQty} units.`
        );
      }
      recordedQty = matchedQty;
      effectiveQuoteIn = Number((matchedQty * entryPrice).toFixed(4));
      quoteOutUsdt = Number((matchedQty * exitPrice).toFixed(4));
      grossPnlUsdt =
        activeSide === 'SHORT'
          ? Number(((entryPrice - exitPrice) * matchedQty).toFixed(4))
          : Number(((exitPrice - entryPrice) * matchedQty).toFixed(4));
    } else {
      const qtyRatio = heldQty > 0 && closeQty < heldQty * 0.98 ? closeQty / heldQty : 1;
      effectiveQuoteIn = Number((entryQuoteUsdt * qtyRatio).toFixed(4));
      grossPnlUsdt = Number((quoteOutUsdt - effectiveQuoteIn).toFixed(4));
    }

    const feeUsdt = Number(((effectiveQuoteIn + quoteOutUsdt) * feeRate).toFixed(4));
    const pnlUsdt = Number((grossPnlUsdt - feeUsdt).toFixed(4));
    const marginBase =
      pos.marketType === 'FUTURES' ? effectiveQuoteIn / Math.max(1, pos.leverage) : effectiveQuoteIn;
    const pnlPercent = marginBase > 0 ? Number(((pnlUsdt / marginBase) * 100).toFixed(2)) : 0;

    const combinedTradePnlUsdt = pos.partialTpTaken
      ? Number(((pos.partialTpRealizedUsdt ?? 0) + pnlUsdt).toFixed(4))
      : pnlUsdt;

    this.lastClosedAtBySymbol.set(activeSymbol, {
      atMs: Date.now(),
      side: activeSide,
      pnlUsdt: combinedTradePnlUsdt,
    });
    this.lastWatchlistScanAt = 0;

    if (combinedTradePnlUsdt < 0) {
      this.state.consecutiveLosses += 1;
      this.state.cooldownCandlesRemaining = this.state.autoRotateCoins ? 0 : 1;
    } else {
      this.state.consecutiveLosses = 0;
      this.state.cooldownCandlesRemaining = 0;
    }

    this.ensureDailyPnlWindow();
    this.state.dailyRealizedPnlUsdt = Number(((this.state.dailyRealizedPnlUsdt ?? 0) + pnlUsdt).toFixed(4));
    const dailyPnl = this.state.dailyRealizedPnlUsdt ?? 0;
    const maxDailyLoss = this.state.maxDailyLossUsdt ?? 3;
    const singleTradeLossThreshold = Math.max(2.0, marginBase * 0.25);

    if (pnlUsdt <= -singleTradeLossThreshold) {
      this.state.paused = true;
      this.state.pauseReason = `Abnormal single-trade loss guard triggered (${pnlUsdt.toFixed(2)} USDT / ${pnlPercent}% ROI)`;
      botLogger.warn('STATE', this.state.pauseReason);
    } else if (maxDailyLoss > 0 && dailyPnl <= -maxDailyLoss) {
      this.state.paused = true;
      this.state.pauseReason = `Daily max loss limit reached (${dailyPnl.toFixed(2)} / -${maxDailyLoss.toFixed(2)} USDT today)`;
      botLogger.warn('STATE', this.state.pauseReason);
    } else if (this.state.consecutiveLosses >= this.state.maxConsecutiveLosses) {
      // Calculate dollar drawdown across the active losing streak so 3 real Stop-Losses ALWAYS protect prior daily gains
      let streakLossUsdt = combinedTradePnlUsdt < 0 ? Math.abs(combinedTradePnlUsdt) : 0;
      const priorLossesToCheck = Math.max(0, this.state.consecutiveLosses - 1);
      for (let idx = 0; idx < Math.min(priorLossesToCheck, this.state.tradeHistory.length); idx++) {
        const prev = this.state.tradeHistory[idx];
        if (prev && prev.pnlUsdt < 0) {
          streakLossUsdt += Math.abs(prev.pnlUsdt);
        }
      }
      const significantStreakLoss = maxDailyLoss > 0 ? streakLossUsdt >= maxDailyLoss * 0.35 : streakLossUsdt >= 1.75;

      if (dailyPnl <= 0 || significantStreakLoss) {
        this.state.paused = true;
        this.state.pauseReason = `Auto-paused after ${this.state.consecutiveLosses} consecutive losses (-$${streakLossUsdt.toFixed(2)} streak drawdown; today ${dailyPnl >= 0 ? '+' : ''}${dailyPnl.toFixed(2)} USDT)`;
        botLogger.warn('STATE', this.state.pauseReason);
      } else if (this.state.consecutiveLosses >= this.state.maxConsecutiveLosses + 1) {
        this.state.paused = true;
        this.state.pauseReason = `Hard streak guard paused after ${this.state.consecutiveLosses} consecutive losing trades (today +${dailyPnl.toFixed(2)} USDT)`;
        botLogger.warn('STATE', this.state.pauseReason);
      } else {
        botLogger.warn(
          'STATE',
          `Profit Shield active: ${this.state.consecutiveLosses} small losses (-$${streakLossUsdt.toFixed(2)}), daily net PnL +${dailyPnl.toFixed(2)} USDT — allowing 1 guarded recovery chance.`
        );
      }
    }

    const trade: TradeRecord = {
      id: crypto.randomUUID(),
      symbol: activeSymbol,
      marketType: pos.marketType,
      positionSide: activeSide,
      leverage: pos.marketType === 'FUTURES' ? pos.leverage : 1,
      entryPrice,
      exitPrice,
      qty: recordedQty,
      quoteInUsdt: effectiveQuoteIn,
      quoteOutUsdt,
      grossPnlUsdt,
      feeUsdt,
      pnlUsdt,
      pnlPercent,
      exitReason: resolvedExitReason,
      buyOrderId,
      sellOrderId: closeOrder.orderId,
      mode: closeOrder.mode,
      openedAt,
      closedAt: new Date(closeOrder.transactTime).toISOString(),
    };

    // Remove only the closed position from openPositions; any other open positions stay alive
    this.state.openPositions = this.getOpenPositions().filter((p) => p.symbol !== activeSymbol);
    this.lastRiskEvalPriceBySymbol.delete(activeSymbol);
    this.lastExchangeSlCheckBySymbol.delete(activeSymbol);
    this.tickRiskBusySymbols.delete(activeSymbol);

    this.state.lastCheckedPrice = exitPrice;
    this.state.lastStopLossCheckAt = trade.closedAt;
    this.state.totalTrades += 1;
    if (pnlUsdt >= 0) {
      this.state.winningTrades += 1;
    }
    this.state.totalPnlUsdt = Number((this.state.totalPnlUsdt + pnlUsdt).toFixed(4));
    this.state.lastSignalSummary = `${resolvedExitReason} CLOSE ${activeSide} ${activeSymbol} @ ${exitPrice.toFixed(4)} (${pnlUsdt >= 0 ? '+' : ''}${pnlUsdt.toFixed(2)} USDT net)`;
    this.state.tradeHistory.unshift(trade);
    if (this.state.tradeHistory.length > 100) {
      this.state.tradeHistory.length = 100;
    }

    this.syncLegacyPositionFields(true);
    botLogger.info(
      'ORDER',
      `${activeSide} closed [${resolvedExitReason}] orderId=${closeOrder.orderId} symbol=${activeSymbol} exitPrice=${exitPrice.toFixed(4)} netPnl=${pnlUsdt >= 0 ? '+' : ''}${pnlUsdt.toFixed(2)} USDT (daily=${dailyPnl >= 0 ? '+' : ''}${dailyPnl.toFixed(2)}, fee=${feeUsdt.toFixed(4)}, ${pnlPercent}%) remainingOpen=${this.getOpenPositions().length}/${this.getMaxOpenPositions()}`
    );

    if (
      resolvedExitReason !== 'MANUAL' &&
      this.state.botRunning &&
      !this.state.paused &&
      this.state.autoStrategyEnabled &&
      this.hasOpenCapacity() &&
      !this.isShuttingDown
    ) {
      if (this.postCloseScanTimer) {
        clearTimeout(this.postCloseScanTimer);
      }
      this.postCloseScanTimer = setTimeout(() => {
        this.postCloseScanTimer = null;
        void this.runPostCloseWatchlistScan();
      }, 1500);
    }

    return trade;
  }

  async resumeBot(resetLossCounter = true): Promise<BotState> {
    return this.runExclusive(async () => {
      this.ensureDailyPnlWindow();
      if (resetLossCounter && (this.state.dailyRealizedPnlUsdt ?? 0) <= -(this.state.maxDailyLossUsdt ?? 3)) {
        this.state.dailyRealizedPnlUsdt = 0;
      }
      this.state.paused = false;
      this.state.pauseReason = null;
      this.state.cooldownCandlesRemaining = 0;
      if (resetLossCounter) {
        this.state.consecutiveLosses = 0;
      }
      saveBotState(this.state);
      botLogger.info('STATE', `Bot resumed by operator (resetLossCounter=${resetLossCounter})`);
      this.emitChange();
      return this.getState();
    });
  }

  async updateConfig(patch: ConfigUpdatePayload): Promise<BotState> {
    return this.runExclusive(async () => {
      let strategyChanged = false;

      if (patch.symbol !== undefined) {
        const cleanSymbol = patch.symbol.trim().toUpperCase();
        if (!/^[A-Z0-9]{4,20}$/.test(cleanSymbol)) {
          throw new Error('Symbol must be 4-20 uppercase alphanumeric characters (e.g., SOLUSDT).');
        }
        if (cleanSymbol !== this.state.symbol) {
          await binanceClient.getSymbolFilters(cleanSymbol, this.state.marketType);
          this.state.symbol = cleanSymbol;
          this.state.lastProcessedCandleTime = null;
          this.lastLiveEntryCandleCloseTime = null;
          this.indicatorSnapshot = null;
          this.livePrice = this.livePricesBySymbol.get(cleanSymbol)?.price ?? this.stream.getLastPrice(cleanSymbol) ?? null;
          this.syncLegacyPositionFields(false);
          strategyChanged = true;
        }
      }

      if (patch.timeframe !== undefined) {
        const tf = patch.timeframe.trim() as CandleTimeframe;
        if (!ALLOWED_TIMEFRAMES.has(tf)) {
          throw new Error('Timeframe must be one of 1m, 3m, 5m, 15m, 30m, 1h, 4h.');
        }
        if (tf !== this.state.timeframe) {
          this.state.timeframe = tf;
          this.state.lastProcessedCandleTime = null;
          this.lastLiveEntryCandleCloseTime = null;
          this.indicatorSnapshot = null;
          strategyChanged = true;
        }
      }

      if (patch.marketType !== undefined && patch.marketType !== this.state.marketType) {
        if (this.getOpenPositions().length > 0) {
          throw new Error('Close all open positions before switching Spot / Futures mode.');
        }
        if (patch.marketType === 'SPOT' || patch.marketType === 'FUTURES') {
          this.state.marketType = patch.marketType;
          this.livePrice = null;
          this.livePricesBySymbol.clear();
          this.lastRiskEvalPriceBySymbol.clear();
          strategyChanged = true;
        }
      }

      if (patch.quoteAmountUsdt !== undefined) {
        const amt = Number(patch.quoteAmountUsdt);
        if (!Number.isFinite(amt) || amt < 0.25 || amt > 100000) {
          throw new Error('Trade margin amount must be between 0.25 and 100,000 USDT.');
        }
        this.state.quoteAmountUsdt = Number(amt.toFixed(2));
      }

      if (patch.leverage !== undefined) {
        const lev = Math.floor(Number(patch.leverage));
        if (!Number.isFinite(lev) || lev < 1 || lev > 20) {
          throw new Error('Futures leverage must be between 1x and 20x.');
        }
        this.state.leverage = lev;
      }

      if (patch.maxDailyLossUsdt !== undefined) {
        const cap = Number(patch.maxDailyLossUsdt);
        if (!Number.isFinite(cap) || cap < 0.5 || cap > 10000) {
          throw new Error('Daily max loss limit must be between 0.50 and 10,000 USDT.');
        }
        this.state.maxDailyLossUsdt = Number(cap.toFixed(2));
      }

      if (patch.maxOpenPositions !== undefined) {
        const maxPos = Math.floor(Number(patch.maxOpenPositions));
        if (!Number.isFinite(maxPos) || maxPos < 1 || maxPos > 5) {
          throw new Error('Max concurrent open trades must be between 1 and 5.');
        }
        this.state.maxOpenPositions = maxPos;
      }

      if (patch.maxConsecutiveLosses !== undefined) {
        const maxLoss = Math.floor(Number(patch.maxConsecutiveLosses));
        if (!Number.isFinite(maxLoss) || maxLoss < 1 || maxLoss > 10) {
          throw new Error('Max consecutive losses must be between 1 and 10.');
        }
        this.state.maxConsecutiveLosses = maxLoss;
      }

      if (patch.paperDryRun !== undefined) {
        if (this.getOpenPositions().length > 0 && patch.paperDryRun !== this.state.paperDryRun) {
          throw new Error('Close all open positions before switching Paper / Live-Demo mode.');
        }
        const nextDryRun = Boolean(patch.paperDryRun);
        if (nextDryRun !== this.state.paperDryRun) {
          this.state.paperDryRun = nextDryRun;
          this.livePrice = null;
          this.livePricesBySymbol.clear();
          this.lastRiskEvalPriceBySymbol.clear();
          strategyChanged = true;
        }
      }

      if (patch.autoRotateCoins !== undefined) {
        this.state.autoRotateCoins = Boolean(patch.autoRotateCoins);
      }

      if (patch.newsEventTradingEnabled !== undefined) {
        this.state.newsEventTradingEnabled = Boolean(patch.newsEventTradingEnabled);
      }

      if (patch.watchlistSymbols !== undefined) {
        const rawUnique = Array.from(
          new Set(
            patch.watchlistSymbols
              .map((s) => (typeof s === 'string' ? s.trim().toUpperCase() : ''))
              .filter((s) => /^[A-Z0-9]{4,20}$/.test(s))
          )
        );
        const validChecks = await Promise.all(
          rawUnique.map(async (sym) => ({
            sym,
            ok: Boolean(await binanceClient.getSymbolFilters(sym, this.state.marketType).catch(() => null)),
          }))
        );
        const cleaned = validChecks.filter((c) => c.ok).map((c) => c.sym);
        if (cleaned.length === 0) {
          throw new Error('Watchlist must contain at least one valid Binance trading symbol.');
        }
        this.state.watchlistSymbols = cleaned;
      }

      saveBotState(this.state);
      botLogger.info(
        'STATE',
        `Configuration updated: ${this.state.symbol} (${this.state.timeframe}) · ${this.state.marketType} ${this.state.leverage}x · ${this.state.quoteAmountUsdt} USDT margin · MaxOpen ${this.getMaxOpenPositions()} · DailyLossMax $${this.state.maxDailyLossUsdt ?? 3} · autoRotate=${Boolean(this.state.autoRotateCoins)} · newsEvent=${this.state.newsEventTradingEnabled !== false}`
      );
      if (strategyChanged) {
        const extras = this.getOpenPositions()
          .map((p) => p.symbol)
          .filter((s) => s !== this.state.symbol);
        this.stream.reconfigure(
          this.state.symbol,
          this.state.timeframe,
          this.state.marketType,
          binanceClient.getExecutionMode(this.state.paperDryRun, this.state.marketType),
          extras
        );
        this.restartStrategyFallbackPoller();
      }
      this.emitChange();
      return this.getState();
    });
  }
}
