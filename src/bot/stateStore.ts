import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { botLogger } from './logger.ts';
import type { BotState, CandleTimeframe, MarketType, OpenPosition, ProfitLockTier } from './types.ts';

const ALLOWED_TIMEFRAMES = new Set<CandleTimeframe>(['1m', '3m', '5m', '15m', '30m', '1h', '4h']);
const LEGACY_DEFAULT_WATCHLIST = ['SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'BNBUSDT'];
export const DEFAULT_WATCHLIST_SYMBOLS = [
  'SOLUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'BNBUSDT',
  'ETHUSDT',
  'SUIUSDT',
  'LINKUSDT',
  'AVAXUSDT',
  'NEARUSDT',
  '1000PEPEUSDT',
  'ENAUSDT',
];

const STATE_FILE = process.env.STATE_FILE
  ? path.resolve(process.env.STATE_FILE)
  : path.resolve(process.cwd(), 'state.json');
const STATE_TMP_FILE = `${STATE_FILE}.tmp`;
const AUTH_FILE = process.env.AUTH_FILE
  ? path.resolve(process.env.AUTH_FILE)
  : path.resolve(process.cwd(), '.auth.json');
const AUTH_TMP_FILE = `${AUTH_FILE}.tmp`;

interface StoredAuthRecord {
  salt: string;
  hash: string;
  claimedAt: string;
}

export function getDefaultBotState(): BotState {
  const rawMarket = (process.env.MARKET_TYPE || 'FUTURES').trim().toUpperCase();
  const marketType: MarketType = rawMarket === 'SPOT' ? 'SPOT' : 'FUTURES';
  const rawLeverage = Number(process.env.FUTURES_LEVERAGE) || (marketType === 'FUTURES' ? 5 : 1);
  const leverage = Math.max(1, Math.min(20, Math.floor(rawLeverage)));
  const quoteAmountUsdt = Number(process.env.QUOTE_AMOUNT_USDT) || (marketType === 'FUTURES' ? 1.5 : 25);
  const stopLossPercent = Number(process.env.STOP_LOSS_PERCENT) || 2;
  const rawTakeProfit = process.env.TAKE_PROFIT_PERCENT !== undefined ? Number(process.env.TAKE_PROFIT_PERCENT) : 1.5;
  const takeProfitPercent = Number.isFinite(rawTakeProfit) && rawTakeProfit >= 0 ? rawTakeProfit : 1.5;
  const trailingStopEnabled = process.env.TRAILING_STOP_ENABLED !== 'false';
  const trailingActivationPercent = Number(process.env.TRAILING_ACTIVATION_PERCENT) || 0.45;
  const trailingCallbackPercent = Number(process.env.TRAILING_CALLBACK_PERCENT) || 0.28;
  const rawFee = process.env.FEE_PERCENT_PER_SIDE !== undefined ? Number(process.env.FEE_PERCENT_PER_SIDE) : 0.05;
  const feePercentPerSide = Number.isFinite(rawFee) && rawFee >= 0 ? rawFee : 0.05;
  const maxConsecutiveLosses = Number(process.env.MAX_CONSECUTIVE_LOSSES) || 3;
  const maxOpenPositions = Math.max(1, Math.min(5, Math.floor(Number(process.env.MAX_OPEN_POSITIONS) || 3)));
  const stopLossPollMs = Number(process.env.STOP_LOSS_POLL_MS) || 10000;
  const defaultSymbol = (process.env.DEFAULT_SYMBOL || (marketType === 'FUTURES' ? 'SOLUSDT' : 'BTCUSDT')).trim().toUpperCase();
  const paperDryRun = process.env.PAPER_DRY_RUN === 'true';
  const botRunning = process.env.BOT_AUTO_START === 'true';
  const rawTf = (process.env.STRATEGY_TIMEFRAME || '5m').trim() as CandleTimeframe;
  const timeframe: CandleTimeframe = ALLOWED_TIMEFRAMES.has(rawTf) ? rawTf : '5m';

  return {
    botRunning,
    inPosition: false,
    openPositions: [],
    maxOpenPositions,
    marketType,
    positionSide: null,
    leverage,
    paused: false,
    pauseReason: null,
    symbol: /^[A-Z0-9]{4,20}$/.test(defaultSymbol) ? defaultSymbol : 'BTCUSDT',
    heldQty: 0,
    entryPrice: 0,
    entryQuoteUsdt: 0,
    entryOrderId: null,
    entryTime: null,
    consecutiveLosses: 0,
    maxConsecutiveLosses: Math.max(1, Math.floor(maxConsecutiveLosses)),
    stopLossPercent: Math.max(0.1, stopLossPercent),
    partialTakeProfitPercent: 0,
    takeProfitPercent,
    partialTpTaken: false,
    partialTpRealizedUsdt: 0,
    trailingStopEnabled,
    trailingActivationPercent: Math.max(0.05, trailingActivationPercent),
    trailingCallbackPercent: Math.max(0.05, trailingCallbackPercent),
    feePercentPerSide,
    highestPrice: null,
    lowestPrice: null,
    trailingArmed: false,
    profitLockTier: 0,
    exchangeStopOrderId: null,
    exchangeStopPrice: null,
    cooldownCandlesRemaining: 0,
    quoteAmountUsdt: Math.max(0.25, Number(quoteAmountUsdt.toFixed(2))),
    maxDailyLossUsdt: Math.max(0.5, Number((Number(process.env.MAX_DAILY_LOSS_USDT) || 3).toFixed(2))),
    dailyLossDate: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsdt: 0,
    stopLossPollMs: Math.max(2000, Math.floor(stopLossPollMs)),
    autoStrategyEnabled: true,
    timeframe,
    autoRotateCoins: true,
    newsEventTradingEnabled: true,
    watchlistSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    lastProcessedCandleTime: null,
    lastZoneColor: null,
    paperDryRun,
    lastSignalAt: null,
    lastSignalSummary: null,
    lastStopLossCheckAt: null,
    lastCheckedPrice: null,
    totalTrades: 0,
    winningTrades: 0,
    totalPnlUsdt: 0,
    tradeHistory: [],
  };
}

export function syncLegacyFieldsFromPositions(state: BotState): void {
  const positions = Array.isArray(state.openPositions) ? state.openPositions : [];
  state.openPositions = positions;
  state.inPosition = positions.length > 0;
  const primary = positions.find((p) => p.symbol === state.symbol) ?? positions[0] ?? null;

  if (!primary) {
    state.positionSide = null;
    state.heldQty = 0;
    state.entryPrice = 0;
    state.entryQuoteUsdt = 0;
    state.entryOrderId = null;
    state.entryTime = null;
    state.highestPrice = null;
    state.lowestPrice = null;
    state.trailingArmed = false;
    state.profitLockTier = 0;
    state.partialTpTaken = false;
    state.partialTpRealizedUsdt = 0;
    state.exchangeStopOrderId = null;
    state.exchangeStopPrice = null;
    return;
  }

  state.positionSide = primary.positionSide;
  state.heldQty = primary.heldQty;
  state.entryPrice = primary.entryPrice;
  state.entryQuoteUsdt = primary.entryQuoteUsdt;
  state.entryOrderId = primary.entryOrderId;
  state.entryTime = primary.entryTime;
  state.stopLossPercent = primary.stopLossPercent;
  state.partialTakeProfitPercent = primary.partialTakeProfitPercent;
  state.takeProfitPercent = primary.takeProfitPercent;
  state.partialTpTaken = primary.partialTpTaken;
  state.partialTpRealizedUsdt = primary.partialTpRealizedUsdt;
  state.trailingStopEnabled = primary.trailingStopEnabled;
  state.trailingActivationPercent = primary.trailingActivationPercent;
  state.trailingCallbackPercent = primary.trailingCallbackPercent;
  state.highestPrice = primary.highestPrice;
  state.lowestPrice = primary.lowestPrice;
  state.trailingArmed = primary.trailingArmed;
  state.profitLockTier = primary.profitLockTier;
  state.exchangeStopOrderId = primary.exchangeStopOrderId;
  state.exchangeStopPrice = primary.exchangeStopPrice;
}

function normalizeOpenPosition(raw: Partial<OpenPosition>, defaults: BotState): OpenPosition | null {
  const cleanSym = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
  const heldQty = Number(raw.heldQty) || 0;
  const entryPrice = Number(raw.entryPrice) || 0;
  if (!/^[A-Z0-9]{4,20}$/.test(cleanSym) || heldQty <= 0 || entryPrice <= 0) {
    return null;
  }
  const trailingArmed = Boolean(raw.trailingArmed);
  const profitLockTier = Math.max(
    0,
    Math.min(4, Number(raw.profitLockTier) || (trailingArmed ? 1 : 0))
  ) as ProfitLockTier;

  return {
    symbol: cleanSym,
    marketType: raw.marketType === 'SPOT' ? 'SPOT' : defaults.marketType,
    positionSide: raw.positionSide === 'SHORT' ? 'SHORT' : 'LONG',
    leverage: Math.max(1, Math.min(20, Math.floor(Number(raw.leverage) || defaults.leverage))),
    heldQty,
    entryPrice,
    entryQuoteUsdt: Number(raw.entryQuoteUsdt) > 0 ? Number(raw.entryQuoteUsdt) : Number((heldQty * entryPrice).toFixed(4)),
    entryOrderId: raw.entryOrderId ?? null,
    entryTime: raw.entryTime || new Date().toISOString(),
    stopLossPercent:
      typeof raw.stopLossPercent === 'number' && Number.isFinite(raw.stopLossPercent) && raw.stopLossPercent > 0
        ? raw.stopLossPercent
        : defaults.stopLossPercent,
    partialTakeProfitPercent:
      typeof raw.partialTakeProfitPercent === 'number' && Number.isFinite(raw.partialTakeProfitPercent)
        ? raw.partialTakeProfitPercent
        : defaults.partialTakeProfitPercent ?? 0,
    takeProfitPercent:
      typeof raw.takeProfitPercent === 'number' && Number.isFinite(raw.takeProfitPercent) && raw.takeProfitPercent >= 0
        ? raw.takeProfitPercent
        : defaults.takeProfitPercent,
    partialTpTaken: Boolean(raw.partialTpTaken),
    partialTpRealizedUsdt: Number(raw.partialTpRealizedUsdt) || 0,
    trailingStopEnabled: typeof raw.trailingStopEnabled === 'boolean' ? raw.trailingStopEnabled : defaults.trailingStopEnabled,
    trailingActivationPercent:
      typeof raw.trailingActivationPercent === 'number' && Number.isFinite(raw.trailingActivationPercent)
        ? raw.trailingActivationPercent
        : defaults.trailingActivationPercent,
    trailingCallbackPercent:
      typeof raw.trailingCallbackPercent === 'number' && Number.isFinite(raw.trailingCallbackPercent)
        ? raw.trailingCallbackPercent
        : defaults.trailingCallbackPercent,
    highestPrice:
      typeof raw.highestPrice === 'number' && Number.isFinite(raw.highestPrice) && raw.highestPrice > 0
        ? raw.highestPrice
        : entryPrice,
    lowestPrice:
      typeof raw.lowestPrice === 'number' && Number.isFinite(raw.lowestPrice) && raw.lowestPrice > 0
        ? raw.lowestPrice
        : entryPrice,
    trailingArmed,
    profitLockTier,
    exchangeStopOrderId: raw.exchangeStopOrderId ?? null,
    exchangeStopPrice:
      typeof raw.exchangeStopPrice === 'number' && Number.isFinite(raw.exchangeStopPrice)
        ? raw.exchangeStopPrice
        : null,
    lastCheckedPrice:
      typeof raw.lastCheckedPrice === 'number' && Number.isFinite(raw.lastCheckedPrice)
        ? raw.lastCheckedPrice
        : null,
    lastStopLossCheckAt: raw.lastStopLossCheckAt ?? null,
  };
}

function atomicWriteJson(targetPath: string, tmpPath: string, payload: unknown): void {
  const serialized = JSON.stringify(payload, null, 2);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}

export function loadBotState(): BotState {
  const defaults = getDefaultBotState();

  if (!fs.existsSync(STATE_FILE)) {
    atomicWriteJson(STATE_FILE, STATE_TMP_FILE, defaults);
    botLogger.info('STATE', 'Initialized fresh state.json from environment defaults');
    return defaults;
  }

  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<BotState>;

    const merged: BotState = {
      ...defaults,
      ...parsed,
      tradeHistory: Array.isArray(parsed.tradeHistory) ? parsed.tradeHistory.slice(0, 100) : [],
    };

    const rawOpen = Array.isArray(parsed.openPositions) ? parsed.openPositions : [];
    const seenSymbols = new Set<string>();
    const normalizedPositions: OpenPosition[] = [];
    for (const item of rawOpen) {
      const cleanPos = normalizeOpenPosition(item, merged);
      if (cleanPos && !seenSymbols.has(cleanPos.symbol)) {
        seenSymbols.add(cleanPos.symbol);
        normalizedPositions.push(cleanPos);
      }
    }

    // Migrate legacy single open position into openPositions if needed
    if (normalizedPositions.length === 0 && merged.inPosition && merged.heldQty > 0 && merged.entryPrice > 0) {
      const migrated = normalizeOpenPosition(
        {
          symbol: merged.symbol,
          marketType: merged.marketType,
          positionSide: merged.positionSide || 'LONG',
          leverage: merged.leverage,
          heldQty: merged.heldQty,
          entryPrice: merged.entryPrice,
          entryQuoteUsdt: merged.entryQuoteUsdt,
          entryOrderId: merged.entryOrderId,
          entryTime: merged.entryTime || new Date().toISOString(),
          stopLossPercent: merged.stopLossPercent,
          partialTakeProfitPercent: merged.partialTakeProfitPercent ?? 0,
          takeProfitPercent: merged.takeProfitPercent,
          partialTpTaken: Boolean(merged.partialTpTaken),
          partialTpRealizedUsdt: Number(merged.partialTpRealizedUsdt) || 0,
          trailingStopEnabled: merged.trailingStopEnabled,
          trailingActivationPercent: merged.trailingActivationPercent,
          trailingCallbackPercent: merged.trailingCallbackPercent,
          highestPrice: merged.highestPrice ?? merged.entryPrice,
          lowestPrice: merged.lowestPrice ?? merged.entryPrice,
          trailingArmed: merged.trailingArmed,
          profitLockTier: (merged.profitLockTier ?? (merged.trailingArmed ? 1 : 0)) as ProfitLockTier,
          exchangeStopOrderId: merged.exchangeStopOrderId ?? null,
          exchangeStopPrice: merged.exchangeStopPrice ?? null,
          lastCheckedPrice: merged.lastCheckedPrice ?? null,
          lastStopLossCheckAt: merged.lastStopLossCheckAt ?? null,
        },
        merged
      );
      if (migrated) {
        normalizedPositions.push(migrated);
      }
    }

    merged.openPositions = normalizedPositions;
    merged.maxOpenPositions = Math.max(
      1,
      Math.min(5, Math.floor(Number(merged.maxOpenPositions) || defaults.maxOpenPositions || 3))
    );
    syncLegacyFieldsFromPositions(merged);

    // Autonomous algorithm preserves operator-selected timeframe if valid
    merged.autoStrategyEnabled = true;
    merged.timeframe = ALLOWED_TIMEFRAMES.has(merged.timeframe) ? merged.timeframe : defaults.timeframe;
    merged.cooldownCandlesRemaining = Math.max(0, Number(merged.cooldownCandlesRemaining) || 0);
    merged.leverage = Math.max(1, Math.min(20, Math.floor(Number(merged.leverage) || 1)));
    merged.quoteAmountUsdt = Math.max(0.25, Number((Number(merged.quoteAmountUsdt) || 1.5).toFixed(2)));
    merged.maxDailyLossUsdt = Math.max(0.5, Number((Number(merged.maxDailyLossUsdt) || 3).toFixed(2)));
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (merged.dailyLossDate !== todayUtc) {
      merged.dailyLossDate = todayUtc;
      merged.dailyRealizedPnlUsdt = 0;
    } else {
      merged.dailyRealizedPnlUsdt = Number((Number(merged.dailyRealizedPnlUsdt) || 0).toFixed(4));
    }

    // Lift stale consecutive-loss pause if today's net realized PnL is positive and streak is below emergency cap
    if (
      merged.paused &&
      merged.pauseReason &&
      /Auto-paused after \d+ consecutive losing trades/i.test(merged.pauseReason) &&
      (merged.dailyRealizedPnlUsdt ?? 0) > 0 &&
      merged.consecutiveLosses < merged.maxConsecutiveLosses * 2
    ) {
      merged.paused = false;
      merged.pauseReason = null;
      botLogger.info(
        'STATE',
        `Profit Shield lifted stale consecutive-loss pause on startup (today net PnL +${(merged.dailyRealizedPnlUsdt ?? 0).toFixed(2)} USDT).`
      );
    }

    merged.autoRotateCoins = typeof merged.autoRotateCoins === 'boolean' ? merged.autoRotateCoins : true;
    merged.newsEventTradingEnabled =
      typeof merged.newsEventTradingEnabled === 'boolean' ? merged.newsEventTradingEnabled : true;
    const rawList = Array.isArray(merged.watchlistSymbols) ? merged.watchlistSymbols : DEFAULT_WATCHLIST_SYMBOLS;
    const cleanList = Array.from(
      new Set(
        rawList
          .map((s) => (typeof s === 'string' ? s.trim().toUpperCase() : ''))
          .filter((s) => /^[A-Z0-9]{4,20}$/.test(s))
      )
    );
    const isExactLegacyDefault =
      cleanList.length === LEGACY_DEFAULT_WATCHLIST.length &&
      LEGACY_DEFAULT_WATCHLIST.every((sym, idx) => cleanList[idx] === sym);
    merged.watchlistSymbols =
      cleanList.length === 0 || isExactLegacyDefault ? [...DEFAULT_WATCHLIST_SYMBOLS] : cleanList;

    botLogger.info(
      'STATE',
      `Loaded state.json (market=${merged.marketType}, open=${merged.openPositions.length}/${merged.maxOpenPositions}, focus=${merged.symbol}, paused=${merged.paused}, consecutiveLosses=${merged.consecutiveLosses})`
    );
    return merged;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    botLogger.error('STATE', `Failed to parse state.json (${message}); backing up and resetting to defaults`);
    try {
      const backupPath = `${STATE_FILE}.corrupt.${Date.now()}`;
      fs.copyFileSync(STATE_FILE, backupPath);
    } catch {
      // Best-effort backup
    }
    atomicWriteJson(STATE_FILE, STATE_TMP_FILE, defaults);
    return defaults;
  }
}

export function saveBotState(state: BotState): void {
  atomicWriteJson(STATE_FILE, STATE_TMP_FILE, state);
}

export function hasClaimedAdminPasscode(): boolean {
  return fs.existsSync(AUTH_FILE);
}

export function claimAdminPasscode(passcode: string): boolean {
  if (fs.existsSync(AUTH_FILE)) {
    return false;
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(passcode, salt, 64).toString('hex');
  const record: StoredAuthRecord = {
    salt,
    hash,
    claimedAt: new Date().toISOString(),
  };
  atomicWriteJson(AUTH_FILE, AUTH_TMP_FILE, record);
  return true;
}

export function verifyClaimedAdminPasscode(passcode: string): boolean {
  if (!fs.existsSync(AUTH_FILE)) {
    return false;
  }
  try {
    const raw = fs.readFileSync(AUTH_FILE, 'utf8');
    const record = JSON.parse(raw) as StoredAuthRecord;
    if (!record.salt || !record.hash) {
      return false;
    }
    const derived = crypto.scryptSync(passcode, record.salt, 64);
    const stored = Buffer.from(record.hash, 'hex');
    if (derived.length !== stored.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, stored);
  } catch {
    return false;
  }
}
