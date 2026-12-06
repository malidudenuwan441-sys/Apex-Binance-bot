export type SignalAction = 'BUY' | 'SELL';
export type ExitReason = 'SIGNAL' | 'STOP_LOSS' | 'TAKE_PROFIT' | 'PARTIAL_TP' | 'TRAILING_STOP' | 'MANUAL';
export type ExecutionMode = 'LIVE' | 'TESTNET' | 'PAPER';
export type MarketType = 'SPOT' | 'FUTURES';
export type PositionSide = 'LONG' | 'SHORT';
export type CandleTimeframe = '1m' | '3m' | '5m' | '15m' | '30m' | '1h' | '4h';
export type ZoneColor = 'GREEN' | 'GREY' | 'RED';
export type MarketRegime = 'TRENDING_UP' | 'TRENDING_DOWN' | 'CHOPPY' | 'LOW_VOLATILITY';
export type ProfitLockTier = 0 | 1 | 2 | 3 | 4;

export interface IndicatorBar {
  closeTime: number;
  closePrice: number;
  ao: number;
  ac: number;
  zone: ZoneColor;
  signal: SignalAction | null;
}

export interface ChartCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  emaFast?: number;
  emaSlow?: number;
}

export interface AutoRiskProfile {
  stopLossPercent: number;
  partialTakeProfitPercent: number;
  takeProfitPercent: number;
  trailingActivationPercent: number;
  trailingCallbackPercent: number;
}

export interface HistoricalEdgeStats {
  candlesAnalyzed: number;
  trades: number;
  wins: number;
  winRate: number;
  netPnlPct: number;
}

export interface ExternalMarketSignals {
  symbol: string;
  topTraderLongPct: number;
  topTraderShortPct: number;
  topTraderRatio: number;
  takerBuySellRatio: number;
  fundingRatePct: number;
  openInterestValueUsd?: number | null;
  openInterestChangePct?: number | null;
  openInterestTrend?: 'RISING' | 'FALLING' | 'FLAT' | null;
  fearGreedValue: number | null;
  fearGreedLabel: string | null;
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  consensusScore: number;
  summary: string;
  fetchedAt: number;
}

export type TradingViewRating = 'STRONG_BUY' | 'BUY' | 'NEUTRAL' | 'SELL' | 'STRONG_SELL';

export interface TradingViewSignalSnapshot {
  ticker: string;
  rating5m: TradingViewRating;
  score5m: number;
  maRating5m: TradingViewRating;
  oscRating5m: TradingViewRating;
  rating15m: TradingViewRating;
  score15m: number;
  rating1h: TradingViewRating;
  score1h: number;
  fetchedAt: number;
}

export type EventWindowMode = 'NORMAL' | 'PRE_EVENT_GUARD' | 'POST_EVENT_BREAKOUT';

export interface NewsHeadlineItem {
  id: string;
  title: string;
  source: 'Binance Listing' | 'Binance Delisting' | 'CoinDesk' | 'Cointelegraph';
  publishedAt: string;
  url?: string;
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  coins: string[];
  impactScore: number;
}

export interface EconomicEventItem {
  title: string;
  country: string;
  impact: 'High' | 'Medium';
  dateIso: string;
  forecast?: string;
  previous?: string;
}

export interface EventSpikeSignal {
  symbol: string;
  signal: SignalAction | null;
  score: number;
  volumeSpikeRatio: number;
  movePct1m: number;
  takerRatio: number;
  triggerType: 'BREAKING_NEWS' | 'POST_EVENT_BREAKOUT' | 'VOLUME_SURGE' | 'NONE';
  note: string;
  detectedAt: number;
}

export interface NewsEventSnapshot {
  headlines: NewsHeadlineItem[];
  economicEvents: EconomicEventItem[];
  windowMode: EventWindowMode;
  activeEventTitle: string | null;
  activeEventDeltaMins: number | null;
  overallBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  lastSpike: EventSpikeSignal | null;
  fetchedAt: number;
}

export interface IndicatorSnapshot {
  symbol: string;
  timeframe: CandleTimeframe;
  macroTimeframe: CandleTimeframe;
  currentZone: ZoneColor;
  previousZone: ZoneColor;
  ao: number;
  ac: number;
  rsi: number;
  atrPercent: number;
  adx?: number;
  volumeRatio?: number;
  signalScore?: number;
  supportLevel?: number | null;
  resistanceLevel?: number | null;
  historicalStats?: HistoricalEdgeStats;
  externalSignals?: ExternalMarketSignals | null;
  tradingView?: TradingViewSignalSnapshot | null;
  emaFast: number;
  emaSlow: number;
  vwap?: number | null;
  vwapDistancePct?: number | null;
  macroTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  regime: MarketRegime;
  autoRisk: AutoRiskProfile;
  decisionNote: string;
  lastClosedPrice: number;
  lastCandleCloseTime: number;
  pendingSignal: SignalAction | null;
  liveSignal?: SignalAction | null;
  formingCloseTime: number | null;
  formingOpenPrice: number | null;
  formingClosePrice: number | null;
  formingZone: ZoneColor | null;
  recentBars: IndicatorBar[];
  chartCandles: ChartCandle[];
  evaluatedAt: string;
  error: string | null;
}

export interface TradeRecord {
  id: string;
  symbol: string;
  marketType: MarketType;
  positionSide: PositionSide;
  leverage: number;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  quoteInUsdt: number;
  quoteOutUsdt: number;
  grossPnlUsdt?: number;
  feeUsdt?: number;
  pnlUsdt: number;
  pnlPercent: number;
  exitReason: ExitReason;
  buyOrderId: string;
  sellOrderId: string;
  mode: ExecutionMode;
  openedAt: string;
  closedAt: string;
}

export interface OpenPosition {
  symbol: string;
  marketType: MarketType;
  positionSide: PositionSide;
  leverage: number;
  heldQty: number;
  entryPrice: number;
  entryQuoteUsdt: number;
  entryOrderId: string | null;
  entryTime: string;
  stopLossPercent: number;
  partialTakeProfitPercent: number;
  takeProfitPercent: number;
  partialTpTaken: boolean;
  partialTpRealizedUsdt: number;
  trailingStopEnabled: boolean;
  trailingActivationPercent: number;
  trailingCallbackPercent: number;
  highestPrice: number;
  lowestPrice: number;
  trailingArmed: boolean;
  profitLockTier: ProfitLockTier;
  exchangeStopOrderId: string | null;
  exchangeStopPrice: number | null;
  lastCheckedPrice: number | null;
  lastStopLossCheckAt: string | null;
  livePrice?: number | null;
  unrealizedPnlUsdt?: number | null;
  unrealizedPnlPct?: number | null;
  marginUsdt?: number;
  estFeeUsdt?: number;
}

export interface OpenPositionsSummary {
  count: number;
  maxOpenPositions: number;
  totalMarginUsdt: number;
  totalNotionalUsdt: number;
  totalUnrealizedPnlUsdt: number;
  totalUnrealizedRoePct: number;
  totalEstFeesUsdt: number;
}

export interface BotState {
  botRunning: boolean;
  inPosition: boolean;
  openPositions?: OpenPosition[];
  maxOpenPositions?: number;
  marketType: MarketType;
  positionSide: PositionSide | null;
  leverage: number;
  paused: boolean;
  pauseReason: string | null;
  symbol: string;
  heldQty: number;
  entryPrice: number;
  entryQuoteUsdt: number;
  entryOrderId: string | null;
  entryTime: string | null;
  consecutiveLosses: number;
  maxConsecutiveLosses: number;
  stopLossPercent: number;
  partialTakeProfitPercent?: number;
  takeProfitPercent: number;
  partialTpTaken?: boolean;
  partialTpRealizedUsdt?: number;
  trailingStopEnabled: boolean;
  trailingActivationPercent: number;
  trailingCallbackPercent: number;
  feePercentPerSide: number;
  highestPrice: number | null;
  lowestPrice: number | null;
  trailingArmed: boolean;
  profitLockTier?: ProfitLockTier;
  exchangeStopOrderId?: string | null;
  exchangeStopPrice?: number | null;
  cooldownCandlesRemaining: number;
  quoteAmountUsdt: number;
  maxDailyLossUsdt?: number;
  dailyLossDate?: string;
  dailyRealizedPnlUsdt?: number;
  stopLossPollMs: number;
  autoStrategyEnabled: boolean;
  timeframe: CandleTimeframe;
  autoRotateCoins?: boolean;
  newsEventTradingEnabled?: boolean;
  watchlistSymbols?: string[];
  lastProcessedCandleTime: number | null;
  lastZoneColor: ZoneColor | null;
  paperDryRun: boolean;
  lastSignalAt: string | null;
  lastSignalSummary: string | null;
  lastStopLossCheckAt: string | null;
  lastCheckedPrice: number | null;
  totalTrades: number;
  winningTrades: number;
  totalPnlUsdt: number;
  tradeHistory: TradeRecord[];
}

export interface SymbolFilters {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  stepSize: string;
  tickSize?: string;
  minQty: string;
  maxQty: string;
  minNotional: string;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  category: 'WEBHOOK' | 'ORDER' | 'STOPLOSS' | 'TAKEPROFIT' | 'STATE' | 'SYSTEM';
  message: string;
}

export interface WalletBalanceSnapshot {
  asset: string;
  totalBalance: number;
  availableBalance: number;
  unrealizedPnl: number;
  marginBalance: number;
  marketType: MarketType;
  mode: ExecutionMode;
  fetchedAt: number;
  error: string | null;
}

export interface StatusResponse {
  state: BotState;
  openSummary?: OpenPositionsSummary;
  indicator: IndicatorSnapshot | null;
  wallet?: WalletBalanceSnapshot | null;
  news?: NewsEventSnapshot | null;
  market: {
    symbol: string;
    livePrice: number | null;
    priceError: string | null;
    streamConnected: boolean;
    lastTickAt: number | null;
    filters: SymbolFilters | null;
  };
  environment: {
    executionMode: ExecutionMode;
    binanceBaseUrl: string;
    hasBinanceCredentials: boolean;
    hasWebhookSecret: boolean;
    uptimeSeconds: number;
    nodeVersion: string;
  };
  logs: LogEntry[];
}

export interface StartBotResult {
  actionSummary: string;
  executedSignal: SignalAction | null;
  state: BotState;
  indicator: IndicatorSnapshot | null;
}
