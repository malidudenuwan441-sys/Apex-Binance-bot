import { EventEmitter } from 'node:events';
import type { KlineCandle } from './billWilliams.ts';
import { botLogger } from './logger.ts';
import type { CandleTimeframe } from './types.ts';

const WS_HOSTS = [
  'wss://data-stream.binance.vision',
  'wss://stream.binance.com:9443',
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
 * Connects directly to Binance public WebSocket streams (@miniTicker + @kline_<tf>)
 * so live market prices, forming candles, SL/TP/Trailing protection, and UI updates
 * execute with sub-second (~0ms polling) latency.
 */
export class MarketStream extends EventEmitter {
  private ws: WebSocket | null = null;
  private symbol = 'BTCUSDT';
  private timeframe: CandleTimeframe = '5m';
  private hostIndex = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private connected = false;
  private lastPrice: number | null = null;
  private lastTickAt: number | null = null;
  private latestFormingCandle: KlineCandle | null = null;

  start(symbol: string, timeframe: CandleTimeframe): void {
    this.stopped = false;
    this.symbol = symbol.trim().toUpperCase();
    this.timeframe = timeframe;
    this.connect();
  }

  reconfigure(symbol: string, timeframe: CandleTimeframe): void {
    const clean = symbol.trim().toUpperCase();
    if (clean === this.symbol && timeframe === this.timeframe && this.ws) {
      return;
    }
    this.symbol = clean;
    this.timeframe = timeframe;
    this.lastPrice = null;
    this.latestFormingCandle = null;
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
    this.cleanupSocket();
  }

  isConnected(): boolean {
    return this.connected;
  }

  getLastPrice(): number | null {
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
    this.hostIndex = (this.hostIndex + 1) % WS_HOSTS.length;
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

    const symLower = this.symbol.toLowerCase();
    const host = WS_HOSTS[this.hostIndex];
    const url = `${host}/stream?streams=${symLower}@miniTicker/${symLower}@kline_${this.timeframe}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.emit('status', { connected: true });
        botLogger.info('SYSTEM', `Live WebSocket connected (${host.replace('wss://', '')} · ${this.symbol} ${this.timeframe})`);
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        try {
          const rawText = typeof event.data === 'string' ? event.data : String(event.data);
          const packet = JSON.parse(rawText) as { stream?: string; data?: Record<string, unknown> };
          const payload = packet.data;
          if (!payload) return;

          if (payload.e === '24hrMiniTicker') {
            const price = Number(payload.c);
            const eventTime = Number(payload.E) || Date.now();
            if (Number.isFinite(price) && price > 0) {
              this.lastPrice = price;
              this.lastTickAt = eventTime;
              const tick: LiveTickEvent = { symbol: this.symbol, price, eventTime };
              this.emit('tick', tick);
            }
          } else if (payload.e === 'kline' && payload.k && typeof payload.k === 'object') {
            const k = payload.k as Record<string, unknown>;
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
              this.lastPrice = candle.close;
              this.lastTickAt = Date.now();
              this.latestFormingCandle = isClosed ? null : candle;
              const klineEvent: LiveKlineEvent = {
                symbol: this.symbol,
                timeframe: this.timeframe,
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
