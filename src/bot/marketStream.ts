import { EventEmitter } from 'node:events';
import type { KlineCandle } from './billWilliams.ts';
import { botLogger } from './logger.ts';
import type { CandleTimeframe, ExecutionMode, MarketType } from './types.ts';

const SPOT_WS_HOSTS = [
  'wss://data-stream.binance.vision',
  'wss://stream.binance.com:9443',
];

const FUTURES_LIVE_WS_HOSTS = [
  'wss://fstream.binance.com',
];

const FUTURES_TESTNET_WS_HOSTS = [
  'wss://fstream.binancefuture.com',
  'wss://stream.binancefuture.com',
];

export interface LiveTickEvent {
  symbol: string;
  price: number;
  eventTime: number;
}

export interface LiveKlineEvent {
  symbol: string;
  timeframe: CandleTimeframe;
  candle: KlineCandle;
  isClosed: boolean;
}

/**
 * Connects directly to Binance WebSocket streams (@miniTicker + @kline_<tf>)
 * matching the active execution venue (Spot vs Live Futures vs Testnet/Demo Futures)
 * so real-time SL/TP/Trailing protection never triggers off a different market's price.
 */
export class MarketStream extends EventEmitter {
  private ws: WebSocket | null = null;
  private symbol = 'BTCUSDT';
  private extraSymbols: string[] = [];
  private timeframe: CandleTimeframe = '5m';
  private marketType: MarketType = 'FUTURES';
  private executionMode: ExecutionMode = 'TESTNET';
  private hostIndex = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private connected = false;
  private lastPrice: number | null = null;
  private lastTickAt: number | null = null;
  private lastPacketAt = 0;
  private latestFormingCandle: KlineCandle | null = null;
  private currentConnKey = '';
  private pricesBySymbol = new Map<string, { price: number; at: number }>();

  private getWsHosts(): string[] {
    if (this.marketType === 'FUTURES') {
      return this.executionMode === 'TESTNET' ? FUTURES_TESTNET_WS_HOSTS : FUTURES_LIVE_WS_HOSTS;
    }
    return SPOT_WS_HOSTS;
  }

  private normalizeExtras(focusSymbol: string, extras: string[] = []): string[] {
    return Array.from(
      new Set(
        extras
          .map((s) => s.trim().toUpperCase())
          .filter((s) => /^[A-Z0-9]{4,20}$/.test(s) && s !== focusSymbol)
      )
    ).sort();
  }

  start(
    symbol: string,
    timeframe: CandleTimeframe,
    marketType: MarketType = 'FUTURES',
    executionMode: ExecutionMode = 'TESTNET',
    extraSymbols: string[] = []
  ): void {
    this.stopped = false;
    this.symbol = symbol.trim().toUpperCase();
    this.extraSymbols = this.normalizeExtras(this.symbol, extraSymbols);
    this.timeframe = timeframe;
    this.marketType = marketType;
    this.executionMode = executionMode;
    this.hostIndex = 0;
    this.startWatchdog();
    this.connect();
  }

  setExtraSymbols(extraSymbols: string[]): void {
    const normalized = this.normalizeExtras(this.symbol, extraSymbols);
    if (
      normalized.length === this.extraSymbols.length &&
      normalized.every((s, idx) => s === this.extraSymbols[idx])
    ) {
      return;
    }
    this.extraSymbols = normalized;
    if (!this.stopped) {
      this.cleanupSocket();
      this.connect();
    }
  }

  reconfigure(
    symbol: string,
    timeframe: CandleTimeframe,
    marketType: MarketType = this.marketType,
    executionMode: ExecutionMode = this.executionMode,
    extraSymbols?: string[]
  ): void {
    const clean = symbol.trim().toUpperCase();
    const nextExtras = extraSymbols !== undefined ? this.normalizeExtras(clean, extraSymbols) : this.normalizeExtras(clean, this.extraSymbols);
    const sameExtras =
      nextExtras.length === this.extraSymbols.length &&
      nextExtras.every((s, idx) => s === this.extraSymbols[idx]);

    if (
      clean === this.symbol &&
      timeframe === this.timeframe &&
      marketType === this.marketType &&
      executionMode === this.executionMode &&
      sameExtras &&
      this.ws
    ) {
      return;
    }
    const focusChanged = clean !== this.symbol || timeframe !== this.timeframe || marketType !== this.marketType || executionMode !== this.executionMode;
    this.symbol = clean;
    this.extraSymbols = nextExtras;
    this.timeframe = timeframe;
    this.marketType = marketType;
    this.executionMode = executionMode;
    this.hostIndex = 0;
    if (focusChanged) {
      this.lastPrice = this.pricesBySymbol.get(clean)?.price ?? null;
      this.latestFormingCandle = null;
    }
    if (!this.stopped) {
      this.cleanupSocket();
      this.connect();
    }
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.cleanupSocket();
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
    }
    this.watchdogTimer = setInterval(() => {
      if (this.stopped || !this.connected || this.lastPacketAt <= 0) {
        return;
      }
      if (Date.now() - this.lastPacketAt > 25_000) {
        botLogger.warn(
          'SYSTEM',
          `Live WebSocket stream stalled (>25s silent on ${this.symbol}); forcing reconnect.`
        );
        this.cleanupSocket();
        this.emit('status', { connected: false });
        this.scheduleReconnect();
      }
    }, 10_000);
    this.watchdogTimer.unref?.();
  }

  isConnected(): boolean {
    return this.connected;
  }

  getLastPrice(symbol?: string): number | null {
    if (symbol) {
      const clean = symbol.trim().toUpperCase();
      return this.pricesBySymbol.get(clean)?.price ?? (clean === this.symbol ? this.lastPrice : null);
    }
    return this.lastPrice;
  }

  getLastTickAt(): number | null {
    return this.lastTickAt;
  }

  getLatestFormingCandle(): KlineCandle | null {
    return this.latestFormingCandle;
  }

  private cleanupSocket(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    this.connected = false;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const hosts = this.getWsHosts();
    this.hostIndex = (this.hostIndex + 1) % hosts.length;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 1500);
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }
    this.cleanupSocket();

    const connSymbol = this.symbol;
    const connExtras = [...this.extraSymbols];
    const connTimeframe = this.timeframe;
    const connKey = `${connSymbol}:${connTimeframe}:${this.marketType}:${this.executionMode}:${connExtras.join(',')}`;
    this.currentConnKey = connKey;

    const symLower = connSymbol.toLowerCase();
    const streams = [
      `${symLower}@miniTicker`,
      `${symLower}@kline_${connTimeframe}`,
      ...connExtras.map((s) => `${s.toLowerCase()}@miniTicker`),
    ];
    const hosts = this.getWsHosts();
    const host = hosts[this.hostIndex % hosts.length];
    const url = `${host}/stream?streams=${streams.join('/')}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws || connKey !== this.currentConnKey) return;
        this.connected = true;
        this.lastPacketAt = Date.now();
        this.emit('status', { connected: true });
        const trackedLabel = connExtras.length > 0 ? `${connSymbol} + ${connExtras.join(',')}` : connSymbol;
        botLogger.info(
          'SYSTEM',
          `Live WebSocket connected (${host.replace('wss://', '')} · ${trackedLabel} ${connTimeframe} · ${this.marketType} ${this.executionMode})`
        );
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws || connKey !== this.currentConnKey) return;
        this.lastPacketAt = Date.now();
        try {
          const rawText = typeof event.data === 'string' ? event.data : String(event.data);
          const packet = JSON.parse(rawText) as { stream?: string; data?: Record<string, unknown> };
          const payload = packet.data;
          if (!payload) return;

          const payloadSym =
            typeof payload.s === 'string' && payload.s.trim().length > 0
              ? payload.s.trim().toUpperCase()
              : connSymbol;

          if (payload.e === '24hrMiniTicker') {
            const price = Number(payload.c);
            const eventTime = Number(payload.E) || Date.now();
            if (Number.isFinite(price) && price > 0) {
              this.pricesBySymbol.set(payloadSym, { price, at: eventTime });
              if (payloadSym === this.symbol) {
                this.lastPrice = price;
                this.lastTickAt = eventTime;
              }
              const tick: LiveTickEvent = { symbol: payloadSym, price, eventTime };
              this.emit('tick', tick);
            }
          } else if (payload.e === 'kline' && payload.k && typeof payload.k === 'object') {
            const k = payload.k as Record<string, unknown>;
            const kSym =
              typeof k.s === 'string' && k.s.trim().length > 0 ? k.s.trim().toUpperCase() : payloadSym;
            if (kSym !== this.symbol) return;
            const candle: KlineCandle = {
              openTime: Number(k.t),
              open: Number(k.o),
              high: Number(k.h),
              low: Number(k.l),
              close: Number(k.c),
              volume: Number(k.v),
              closeTime: Number(k.T),
            };
            const isClosed = Boolean(k.x);
            if (Number.isFinite(candle.close) && candle.close > 0) {
              this.pricesBySymbol.set(kSym, { price: candle.close, at: Date.now() });
              this.lastPrice = candle.close;
              this.lastTickAt = Date.now();
              this.latestFormingCandle = isClosed ? null : candle;
              const klineEvent: LiveKlineEvent = {
                symbol: kSym,
                timeframe: connTimeframe,
                candle,
                isClosed,
              };
              this.emit('kline', klineEvent);
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.emit('status', { connected: false });
        this.scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.scheduleReconnect();
      });
    } catch {
      this.scheduleReconnect();
    }
  }
}
