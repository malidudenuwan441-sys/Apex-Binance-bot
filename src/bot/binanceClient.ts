import crypto from 'node:crypto';
import { botLogger } from './logger.ts';
import type {
  ExecutionMode,
  ExternalMarketSignals,
  OrderExecutionResult,
  SymbolFilters,
  WalletBalanceSnapshot,
} from './types.ts';

const ALLOWED_BINANCE_HOSTS = new Set([
  'https://testnet.binance.vision',
  'https://demo-api.binance.com',
  'https://api.binance.com',
  'https://api1.binance.com',
  'https://api2.binance.com',
  'https://api3.binance.com',
  'https://data-api.binance.vision',
]);

const PUBLIC_FALLBACK_URL = 'https://data-api.binance.vision';
const FILTER_CACHE_TTL_MS = 15 * 60 * 1000;

interface BinanceOrderFill {
  price: string;
  qty: string;
  commission: string;
  commissionAsset: string;
}

interface BinanceOrderResponse {
  symbol: string;
  orderId: number;
  transactTime: number;
  executedQty: string;
  cummulativeQuoteQty: string;
  status: string;
  fills?: BinanceOrderFill[];
}

interface BinanceExchangeInfoFilter {
  filterType: string;
  minQty?: string;
  maxQty?: string;
  stepSize?: string;
  tickSize?: string;
  minNotional?: string;
  notional?: string;
}

export interface BtcCrashGuardStatus {
  crashLongBlocked: boolean;
  surgeShortBlocked: boolean;
  btcTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  change1Pct: number;
  change3Pct: number;
  change6Pct: number;
  btcPrice: number;
  checkedAt: number;
}

interface BinanceExchangeInfoSymbol {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  filters: BinanceExchangeInfoFilter[];
}

export function getStepPrecision(stepSize: string): number {
  const trimmed = stepSize.replace(/0+$/, '');
  const dotIndex = trimmed.indexOf('.');
  if (dotIndex === -1) {
    return 0;
  }
  return trimmed.length - dotIndex - 1;
}

/**
 * Floors a quantity to an exact multiple of Binance LOT_SIZE stepSize
 * using integer arithmetic to eliminate IEEE-754 floating-point drift.
 */
export function roundStepSize(quantity: number, stepSize: string): { numeric: number; formatted: string } {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { numeric: 0, formatted: '0' };
  }

  const precision = getStepPrecision(stepSize);
  const scale = 10 ** precision;
  const stepInt = Math.round(Number(stepSize) * scale);

  if (!Number.isFinite(stepInt) || stepInt <= 0) {
    const formatted = quantity.toFixed(precision);
    return { numeric: Number(formatted), formatted };
  }

  // Add tiny epsilon inside floor only after scaling? No, floor strictly so we never exceed available balance
  const qtyInt = Math.floor(quantity * scale + 1e-9);
  const flooredInt = Math.floor(qtyInt / stepInt) * stepInt;
  const numeric = flooredInt / scale;
  const formatted = numeric.toFixed(precision);

  return { numeric: Number(formatted), formatted };
}

export function ceilStepSize(quantity: number, stepSize: string): { numeric: number; formatted: string } {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { numeric: 0, formatted: '0' };
  }

  const precision = getStepPrecision(stepSize);
  const scale = 10 ** precision;
  const stepInt = Math.round(Number(stepSize) * scale);

  if (!Number.isFinite(stepInt) || stepInt <= 0) {
    const formatted = quantity.toFixed(precision);
    return { numeric: Number(formatted), formatted };
  }

  const qtyInt = Math.ceil(quantity * scale - 1e-9);
  const ceiledInt = Math.ceil(qtyInt / stepInt) * stepInt;
  const numeric = ceiledInt / scale;
  const formatted = numeric.toFixed(precision);

  return { numeric: Number(formatted), formatted };
}

const ALLOWED_FUTURES_HOSTS = new Set([
  'https://testnet.binancefuture.com',
  'https://demo-fapi.binance.com',
  'https://fapi.binance.com',
]);

interface BinanceFuturesOrderResponse {
  symbol: string;
  orderId: number;
  updateTime: number;
  executedQty: string;
  cumQuote: string;
  avgPrice: string;
  status: string;
}

export class BinanceClient {
  private filterCache = new Map<string, SymbolFilters>();
  private btcGuardCache: BtcCrashGuardStatus | null = null;
  private externalSignalCache = new Map<string, ExternalMarketSignals>();
  private fearGreedCache: { value: number; label: string; fetchedAt: number } | null = null;
  private walletCache = new Map<string, WalletBalanceSnapshot>();
  private activeSymbolsCache = new Map<string, { symbols: string[]; fetchedAt: number }>();

  getBaseUrl(): string {
    const raw = (process.env.BINANCE_BASE_URL || 'https://testnet.binance.vision').trim().replace(/\/+$/, '');
    if (!ALLOWED_BINANCE_HOSTS.has(raw)) {
      botLogger.warn('SYSTEM', `Unexpected BINANCE_BASE_URL "${raw}", falling back to https://testnet.binance.vision`);
      return 'https://testnet.binance.vision';
    }
    return raw;
  }

  getFuturesBaseUrl(): string {
    const raw = (process.env.BINANCE_FUTURES_BASE_URL || 'https://demo-fapi.binance.com')
      .trim()
      .replace(/\/+$/, '');
    if (!ALLOWED_FUTURES_HOSTS.has(raw)) {
      botLogger.warn(
        'SYSTEM',
        `Unexpected BINANCE_FUTURES_BASE_URL "${raw}", falling back to https://demo-fapi.binance.com`
      );
      return 'https://demo-fapi.binance.com';
    }
    return raw;
  }

  getExecutionMode(paperDryRun: boolean, marketType: 'SPOT' | 'FUTURES' = 'SPOT'): ExecutionMode {
    if (paperDryRun) {
      return 'PAPER';
    }
    if (marketType === 'FUTURES') {
      const url = this.getFuturesBaseUrl();
      return url.includes('testnet') || url.includes('demo') ? 'TESTNET' : 'LIVE';
    }
    const spotUrl = this.getBaseUrl();
    return spotUrl.includes('testnet') || spotUrl.includes('demo') ? 'TESTNET' : 'LIVE';
  }

  hasCredentials(marketType: 'SPOT' | 'FUTURES' = 'SPOT'): boolean {
    if (marketType === 'FUTURES') {
      const key = (process.env.BINANCE_FUTURES_API_KEY || process.env.BINANCE_API_KEY || '').trim();
      const secret = (process.env.BINANCE_FUTURES_API_SECRET || process.env.BINANCE_API_SECRET || '').trim();
      return key.length > 0 && secret.length > 0;
    }
    const key = (process.env.BINANCE_API_KEY || '').trim();
    const secret = (process.env.BINANCE_API_SECRET || '').trim();
    return key.length > 0 && secret.length > 0;
  }

  private getCredentials(marketType: 'SPOT' | 'FUTURES' = 'SPOT'): { apiKey: string; apiSecret: string } {
    if (marketType === 'FUTURES') {
      const apiKey = (process.env.BINANCE_FUTURES_API_KEY || process.env.BINANCE_API_KEY || '').trim();
      const apiSecret = (process.env.BINANCE_FUTURES_API_SECRET || process.env.BINANCE_API_SECRET || '').trim();
      if (!apiKey || !apiSecret) {
        throw new Error(
          'BINANCE_FUTURES_API_KEY and BINANCE_FUTURES_API_SECRET are required for Futures when PAPER_DRY_RUN is false'
        );
      }
      return { apiKey, apiSecret };
    }

    const apiKey = (process.env.BINANCE_API_KEY || '').trim();
    const apiSecret = (process.env.BINANCE_API_SECRET || '').trim();
    if (!apiKey || !apiSecret) {
      throw new Error('BINANCE_API_KEY and BINANCE_API_SECRET are required when PAPER_DRY_RUN is false');
    }
    return { apiKey, apiSecret };
  }

  private signQuery(params: Record<string, string | number>, apiSecret: string): string {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      search.append(k, String(v));
    }
    const queryString = search.toString();
    const signature = crypto.createHmac('sha256', apiSecret).update(queryString).digest('hex');
    return `${queryString}&signature=${signature}`;
  }

  private async fetchPublicJson<T>(pathAndQuery: string): Promise<T> {
    // Always read market candles/prices from real Binance market data endpoints
    // so indicators & Paper Dry-Run never suffer from thin Testnet sandbox spikes.
    const configured = this.getBaseUrl();
    const primaryUrl =
      configured.includes('testnet') ? `${PUBLIC_FALLBACK_URL}${pathAndQuery}` : `${configured}${pathAndQuery}`;

    const res = await fetch(primaryUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(8000),
    });

    if (res.ok) {
      return (await res.json()) as T;
    }

    if (res.status === 451 && !primaryUrl.startsWith(PUBLIC_FALLBACK_URL)) {
      const fallbackUrl = `${PUBLIC_FALLBACK_URL}${pathAndQuery}`;
      const fallbackRes = await fetch(fallbackUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      });
      if (fallbackRes.ok) {
        return (await fallbackRes.json()) as T;
      }
      const errText = await fallbackRes.text();
      throw new Error(`Binance market API error (${fallbackRes.status}): ${errText}`);
    }

    const errText = await res.text();
    throw new Error(`Binance public API error (${res.status}): ${errText}`);
  }

  private async fetchSignedJson<T>(
    method: 'GET' | 'POST' | 'DELETE',
    endpointPath: string,
    params: Record<string, string | number>,
    marketType: 'SPOT' | 'FUTURES' = 'SPOT'
  ): Promise<T> {
    const { apiKey, apiSecret } = this.getCredentials(marketType);
    const signedPayload = this.signQuery(
      {
        ...params,
        recvWindow: 5000,
        timestamp: Date.now(),
      },
      apiSecret
    );

    const baseUrl = marketType === 'FUTURES' ? this.getFuturesBaseUrl() : this.getBaseUrl();
    const url =
      method === 'GET' || method === 'DELETE'
        ? `${baseUrl}${endpointPath}?${signedPayload}`
        : `${baseUrl}${endpointPath}`;

    const res = await fetch(url, {
      method,
      headers: {
        'X-MBX-APIKEY': apiKey,
        ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: method === 'POST' ? signedPayload : undefined,
      signal: AbortSignal.timeout(10000),
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text
    }

    if (!res.ok) {
      const binanceMsg =
        parsed && typeof parsed === 'object' && 'msg' in parsed
          ? `${(parsed as { code?: number; msg: string }).code ?? res.status}: ${(parsed as { msg: string }).msg}`
          : text;
      throw new Error(`Binance ${marketType} API error (${res.status}): ${binanceMsg}`);
    }

    return parsed as T;
  }

  async getTickerPrice(symbol: string): Promise<number> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const data = await this.fetchPublicJson<{ symbol: string; price: string }>(
      `/api/v3/ticker/price?symbol=${encodeURIComponent(cleanSymbol)}`
    );
    const price = Number(data.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Invalid ticker price returned for ${cleanSymbol}`);
    }
    return price;
  }

  async getKlines(
    symbol: string,
    interval: string,
    limit = 100,
    marketType: 'SPOT' | 'FUTURES' = 'SPOT',
    paperDryRun = false
  ): Promise<
    Array<{
      openTime: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      closeTime: number;
    }>
  > {
    const cleanSymbol = symbol.trim().toUpperCase();
    const safeLimit = Math.max(50, Math.min(500, Math.floor(limit)));
    let raw: Array<Array<string | number>> | null = null;

    if (marketType === 'FUTURES') {
      const execMode = this.getExecutionMode(paperDryRun, 'FUTURES');
      const futuresHosts = ['https://fapi.binance.com'];
      if (execMode === 'TESTNET') {
        futuresHosts.push(this.getFuturesBaseUrl());
      }
      for (const futuresHost of futuresHosts) {
        const futuresUrl = `${futuresHost}/fapi/v1/klines?symbol=${encodeURIComponent(cleanSymbol)}&interval=${encodeURIComponent(interval)}&limit=${safeLimit}`;
        try {
          const res = await fetch(futuresUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(8000),
          });
          if (res.ok) {
            raw = (await res.json()) as Array<Array<string | number>>;
            break;
          }
        } catch {
          // Try fallback host / public mirror
        }
      }
    }

    if (!raw) {
      raw = await this.fetchPublicJson<Array<Array<string | number>>>(
        `/api/v3/klines?symbol=${encodeURIComponent(cleanSymbol)}&interval=${encodeURIComponent(interval)}&limit=${safeLimit}`
      );
    }

    return raw.map((row) => ({
      openTime: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: Number(row[6]),
    }));
  }

  async getFuturesTickerPrice(symbol: string, paperDryRun = false): Promise<number> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const futuresHost = paperDryRun ? 'https://fapi.binance.com' : this.getFuturesBaseUrl();
    try {
      const res = await fetch(
        `${futuresHost}/fapi/v1/ticker/price?symbol=${encodeURIComponent(cleanSymbol)}`,
        { method: 'GET', signal: AbortSignal.timeout(6000) }
      );
      if (res.ok) {
        const data = (await res.json()) as { price?: string };
        const price = Number(data.price);
        if (Number.isFinite(price) && price > 0) {
          return price;
        }
      }
    } catch {
      // Fallback to Spot ticker below
    }
    return this.getTickerPrice(cleanSymbol);
  }

  async getSymbolFilters(symbol: string, marketType: 'SPOT' | 'FUTURES' = 'SPOT'): Promise<SymbolFilters> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const cacheKey = `${marketType}:${cleanSymbol}`;
    const cached = this.filterCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < FILTER_CACHE_TTL_MS) {
      return cached;
    }

    if (marketType === 'FUTURES') {
      let symbols: BinanceExchangeInfoSymbol[] = [];
      const endpoints = [
        `${this.getFuturesBaseUrl()}/fapi/v1/exchangeInfo`,
        'https://fapi.binance.com/fapi/v1/exchangeInfo',
      ];
      for (const endpoint of endpoints) {
        try {
          const res = await fetch(endpoint, { method: 'GET', signal: AbortSignal.timeout(8000) });
          if (res.ok) {
            const info = (await res.json()) as { symbols?: BinanceExchangeInfoSymbol[] };
            if (Array.isArray(info.symbols) && info.symbols.length > 0) {
              symbols = info.symbols;
              break;
            }
          }
        } catch {
          // Try next endpoint
        }
      }

      const sym = symbols.find((s) => s.symbol === cleanSymbol);
      if (!sym || sym.status !== 'TRADING') {
        throw new Error(`Futures symbol ${cleanSymbol} is not available or not currently TRADING on Binance`);
      }

      const lotFilter =
        sym.filters.find((f) => f.filterType === 'MARKET_LOT_SIZE') ||
        sym.filters.find((f) => f.filterType === 'LOT_SIZE');
      const priceFilter = sym.filters.find((f) => f.filterType === 'PRICE_FILTER');
      const notionalFilter =
        sym.filters.find((f) => f.filterType === 'MIN_NOTIONAL') ||
        sym.filters.find((f) => f.filterType === 'NOTIONAL');

      const filters: SymbolFilters = {
        symbol: sym.symbol,
        baseAsset: sym.baseAsset,
        quoteAsset: sym.quoteAsset,
        stepSize: lotFilter?.stepSize || '0.001',
        tickSize: priceFilter?.tickSize || '0.01',
        minQty: lotFilter?.minQty || '0.001',
        maxQty: lotFilter?.maxQty || '1000',
        minNotional: notionalFilter?.notional || notionalFilter?.minNotional || '50',
        fetchedAt: Date.now(),
      };

      this.filterCache.set(cacheKey, filters);
      return filters;
    }

    const info = await this.fetchPublicJson<{ symbols: BinanceExchangeInfoSymbol[] }>(
      `/api/v3/exchangeInfo?symbol=${encodeURIComponent(cleanSymbol)}`
    );

    const sym = info.symbols?.[0];
    if (!sym || sym.status !== 'TRADING') {
      throw new Error(`Symbol ${cleanSymbol} is not available or not currently TRADING on Binance`);
    }

    const lotFilter = sym.filters.find((f) => f.filterType === 'LOT_SIZE');
    const priceFilter = sym.filters.find((f) => f.filterType === 'PRICE_FILTER');
    const notionalFilter =
      sym.filters.find((f) => f.filterType === 'NOTIONAL') ||
      sym.filters.find((f) => f.filterType === 'MIN_NOTIONAL');

    const filters: SymbolFilters = {
      symbol: sym.symbol,
      baseAsset: sym.baseAsset,
      quoteAsset: sym.quoteAsset,
      stepSize: lotFilter?.stepSize || '0.00001000',
      tickSize: priceFilter?.tickSize || '0.01',
      minQty: lotFilter?.minQty || '0.00001000',
      maxQty: lotFilter?.maxQty || '9000',
      minNotional: notionalFilter?.minNotional || notionalFilter?.notional || '5.00000000',
      fetchedAt: Date.now(),
    };

    this.filterCache.set(cacheKey, filters);
    return filters;
  }

  async placeMarketBuy(symbol: string, quoteOrderQty: number, paperDryRun: boolean): Promise<OrderExecutionResult> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const filters = await this.getSymbolFilters(cleanSymbol);
    const minNotional = Number(filters.minNotional);

    if (quoteOrderQty < minNotional) {
      throw new Error(
        `Order amount ${quoteOrderQty} USDT is below Binance MIN_NOTIONAL (${minNotional} ${filters.quoteAsset}) for ${cleanSymbol}`
      );
    }

    if (paperDryRun) {
      const livePrice = await this.getTickerPrice(cleanSymbol);
      const rawQty = quoteOrderQty / livePrice;
      const { numeric: executedQty } = roundStepSize(rawQty, filters.stepSize);
      if (executedQty < Number(filters.minQty)) {
        throw new Error(`Calculated buy quantity ${executedQty} is below minQty ${filters.minQty}`);
      }
      const actualQuote = Number((executedQty * livePrice).toFixed(4));
      return {
        orderId: `PAPER-BUY-${Date.now()}`,
        symbol: cleanSymbol,
        side: 'BUY',
        executedQty,
        sellableQty: executedQty,
        cummulativeQuoteQty: actualQuote,
        avgPrice: livePrice,
        mode: 'PAPER',
        transactTime: Date.now(),
      };
    }

    const order = await this.fetchSignedJson<BinanceOrderResponse>(
      'POST',
      '/api/v3/order',
      {
        symbol: cleanSymbol,
        side: 'BUY',
        type: 'MARKET',
        quoteOrderQty: quoteOrderQty.toFixed(2),
      },
      'SPOT'
    );

    const executedQty = Number(order.executedQty);
    const cummulativeQuoteQty = Number(order.cummulativeQuoteQty);
    if (!Number.isFinite(executedQty) || executedQty <= 0) {
      throw new Error(`Binance BUY order ${order.orderId} returned zero executedQty`);
    }

    let baseCommission = 0;
    if (Array.isArray(order.fills)) {
      for (const fill of order.fills) {
        if (fill.commissionAsset === filters.baseAsset) {
          baseCommission += Number(fill.commission) || 0;
        }
      }
    }

    const netQty = Math.max(0, executedQty - baseCommission);
    const { numeric: sellableQty } = roundStepSize(netQty, filters.stepSize);
    const avgPrice = cummulativeQuoteQty / executedQty;

    return {
      orderId: String(order.orderId),
      symbol: cleanSymbol,
      side: 'BUY',
      executedQty,
      sellableQty: sellableQty > 0 ? sellableQty : executedQty,
      cummulativeQuoteQty,
      avgPrice,
      mode: this.getExecutionMode(false, 'SPOT'),
      transactTime: order.transactTime || Date.now(),
    };
  }

  async placeMarketSell(symbol: string, rawQty: number, paperDryRun: boolean): Promise<OrderExecutionResult> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const [filters, livePrice] = await Promise.all([
      this.getSymbolFilters(cleanSymbol),
      this.getTickerPrice(cleanSymbol),
    ]);

    const { numeric: roundedQty, formatted: formattedQty } = roundStepSize(rawQty, filters.stepSize);
    const minQty = Number(filters.minQty);
    const maxQty = Number(filters.maxQty);
    const minNotional = Number(filters.minNotional);

    if (roundedQty < minQty) {
      throw new Error(
        `Sell quantity ${formattedQty} is below Binance LOT_SIZE minQty (${filters.minQty}) for ${cleanSymbol}`
      );
    }
    if (roundedQty > maxQty) {
      throw new Error(
        `Sell quantity ${formattedQty} exceeds Binance LOT_SIZE maxQty (${filters.maxQty}) for ${cleanSymbol}`
      );
    }

    const estimatedNotional = roundedQty * livePrice;
    if (estimatedNotional < minNotional) {
      throw new Error(
        `Estimated sell notional ${estimatedNotional.toFixed(2)} ${filters.quoteAsset} is below MIN_NOTIONAL (${minNotional}) for ${cleanSymbol}`
      );
    }

    if (paperDryRun) {
      const quoteOut = Number((roundedQty * livePrice).toFixed(4));
      return {
        orderId: `PAPER-SELL-${Date.now()}`,
        symbol: cleanSymbol,
        side: 'SELL',
        executedQty: roundedQty,
        sellableQty: roundedQty,
        cummulativeQuoteQty: quoteOut,
        avgPrice: livePrice,
        mode: 'PAPER',
        transactTime: Date.now(),
      };
    }

    const order = await this.fetchSignedJson<BinanceOrderResponse>(
      'POST',
      '/api/v3/order',
      {
        symbol: cleanSymbol,
        side: 'SELL',
        type: 'MARKET',
        quantity: formattedQty,
      },
      'SPOT'
    );

    const executedQty = Number(order.executedQty);
    const cummulativeQuoteQty = Number(order.cummulativeQuoteQty);
    const avgPrice = executedQty > 0 ? cummulativeQuoteQty / executedQty : livePrice;

    return {
      orderId: String(order.orderId),
      symbol: cleanSymbol,
      side: 'SELL',
      executedQty,
      sellableQty: executedQty,
      cummulativeQuoteQty,
      avgPrice,
      mode: this.getExecutionMode(false, 'SPOT'),
      transactTime: order.transactTime || Date.now(),
    };
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async settleFuturesOrder(
    symbol: string,
    initialOrder: BinanceFuturesOrderResponse,
    targetQty: number,
    fallbackPrice: number
  ): Promise<{
    order: BinanceFuturesOrderResponse;
    executedQty: number;
    avgPrice: number;
    cumQuote: number;
  }> {
    const cleanSymbol = symbol.trim().toUpperCase();
    let order = initialOrder;
    const isTerminal = (st: string): boolean => st === 'FILLED' || st === 'CANCELED' || st === 'EXPIRED' || st === 'REJECTED';

    const delays = [150, 250, 400, 600];
    for (const delayMs of delays) {
      const qtyNow = Number(order.executedQty) || 0;
      const avgNow = Number(order.avgPrice) || 0;
      const done =
        (order.status === 'FILLED' && qtyNow > 0 && (avgNow > 0 || Number(order.cumQuote) > 0)) ||
        (qtyNow >= targetQty * 0.999 && avgNow > 0);
      if (done || (isTerminal(order.status) && order.status !== 'FILLED')) {
        break;
      }
      await this.sleep(delayMs);
      try {
        order = await this.fetchSignedJson<BinanceFuturesOrderResponse>(
          'GET',
          '/fapi/v1/order',
          { symbol: cleanSymbol, orderId: String(order.orderId) },
          'FUTURES'
        );
      } catch {
        break;
      }
    }

    const executedQty = Number(order.executedQty) || 0;
    if (!Number.isFinite(executedQty) || executedQty <= 0) {
      throw new Error(
        `Binance Futures order ${order.orderId} (${cleanSymbol}) returned zero executedQty (status=${order.status})`
      );
    }

    const rawAvg = Number(order.avgPrice) || 0;
    const rawCum = Number(order.cumQuote) || 0;
    const avgPrice = rawAvg > 0 ? rawAvg : rawCum > 0 ? rawCum / executedQty : fallbackPrice;
    const expectedQuote = executedQty * avgPrice;
    const cumQuote =
      rawCum > 0 && expectedQuote > 0 && Math.abs(rawCum - expectedQuote) <= expectedQuote * 0.05
        ? rawCum
        : Number(expectedQuote.toFixed(4));

    return { order, executedQty, avgPrice, cumQuote };
  }

  async setFuturesLeverage(symbol: string, leverage: number): Promise<void> {
    await this.fetchSignedJson(
      'POST',
      '/fapi/v1/leverage',
      {
        symbol: symbol.trim().toUpperCase(),
        leverage: Math.max(1, Math.min(20, Math.floor(leverage))),
      },
      'FUTURES'
    );
  }

  async getFuturesPosition(symbol: string): Promise<{
    symbol: string;
    positionAmt: number;
    entryPrice: number;
    markPrice: number;
    unrealizedProfit: number;
  } | null> {
    if (!this.hasCredentials('FUTURES')) {
      return null;
    }
    const cleanSymbol = symbol.trim().toUpperCase();
    try {
      const rows = await this.fetchSignedJson<
        Array<{
          symbol?: string;
          positionSide?: string;
          positionAmt?: string;
          entryPrice?: string;
          markPrice?: string;
          unRealizedProfit?: string;
        }>
      >('GET', '/fapi/v2/positionRisk', { symbol: cleanSymbol }, 'FUTURES');

      const list = Array.isArray(rows) ? rows : [];
      const row =
        list.find((r) => r.symbol === cleanSymbol && (!r.positionSide || r.positionSide === 'BOTH')) ||
        list.find((r) => r.symbol === cleanSymbol);

      if (!row) {
        return {
          symbol: cleanSymbol,
          positionAmt: 0,
          entryPrice: 0,
          markPrice: 0,
          unrealizedProfit: 0,
        };
      }

      return {
        symbol: cleanSymbol,
        positionAmt: Number(row.positionAmt) || 0,
        entryPrice: Number(row.entryPrice) || 0,
        markPrice: Number(row.markPrice) || 0,
        unrealizedProfit: Number(row.unRealizedProfit) || 0,
      };
    } catch {
      return null;
    }
  }

  async cancelAllFuturesOpenOrders(symbol: string): Promise<void> {
    if (!this.hasCredentials('FUTURES')) {
      return;
    }
    await this.fetchSignedJson(
      'DELETE',
      '/fapi/v1/allOpenOrders',
      { symbol: symbol.trim().toUpperCase() },
      'FUTURES'
    );
  }

  async placeFuturesOpenOrder(
    symbol: string,
    side: 'BUY' | 'SELL',
    marginUsdt: number,
    leverage: number,
    paperDryRun: boolean
  ): Promise<OrderExecutionResult> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const [filters, livePrice] = await Promise.all([
      this.getSymbolFilters(cleanSymbol, 'FUTURES'),
      this.getFuturesTickerPrice(cleanSymbol),
    ]);

    const minNotional = Math.max(5, Number(filters.minNotional) || 50);
    const effectiveNotional = marginUsdt * Math.max(1, leverage);
    const safeMinNotional = minNotional * 1.04;
    const targetNotional = Math.max(effectiveNotional, safeMinNotional);

    let sized = roundStepSize(targetNotional / livePrice, filters.stepSize);
    if (sized.numeric * livePrice < safeMinNotional || sized.numeric < Number(filters.minQty)) {
      sized = ceilStepSize(Math.max(Number(filters.minQty), safeMinNotional / livePrice), filters.stepSize);
    }

    const roundedQty = sized.numeric;
    const formattedQty = sized.formatted;

    if (effectiveNotional < minNotional) {
      botLogger.info(
        'ORDER',
        `Futures ${cleanSymbol} min notional is ${minNotional} USDT; sized order to ${formattedQty} ${filters.baseAsset} (~${(roundedQty * livePrice).toFixed(2)} USDT).`
      );
    }

    if (roundedQty < Number(filters.minQty)) {
      throw new Error(`Calculated Futures quantity ${formattedQty} is below minQty ${filters.minQty}`);
    }

    if (paperDryRun) {
      const actualQuote = Number((roundedQty * livePrice).toFixed(4));
      return {
        orderId: `PAPER-FUT-${side}-${Date.now()}`,
        symbol: cleanSymbol,
        side,
        executedQty: roundedQty,
        sellableQty: roundedQty,
        cummulativeQuoteQty: actualQuote,
        avgPrice: livePrice,
        mode: 'PAPER',
        transactTime: Date.now(),
      };
    }

    await this.setFuturesLeverage(cleanSymbol, leverage);

    const rawOrder = await this.fetchSignedJson<BinanceFuturesOrderResponse>(
      'POST',
      '/fapi/v1/order',
      {
        symbol: cleanSymbol,
        side,
        type: 'MARKET',
        quantity: formattedQty,
        newOrderRespType: 'RESULT',
      },
      'FUTURES'
    );

    const { order, executedQty, avgPrice, cumQuote } = await this.settleFuturesOrder(
      cleanSymbol,
      rawOrder,
      roundedQty,
      livePrice
    );

    return {
      orderId: String(order.orderId),
      symbol: cleanSymbol,
      side,
      executedQty,
      sellableQty: executedQty,
      cummulativeQuoteQty: cumQuote,
      avgPrice,
      mode: this.getExecutionMode(false, 'FUTURES'),
      transactTime: order.updateTime || Date.now(),
    };
  }

  async placeFuturesCloseOrder(
    symbol: string,
    closeSide: 'BUY' | 'SELL',
    rawQty: number,
    paperDryRun: boolean
  ): Promise<OrderExecutionResult> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const [filters, livePrice] = await Promise.all([
      this.getSymbolFilters(cleanSymbol, 'FUTURES'),
      this.getFuturesTickerPrice(cleanSymbol),
    ]);

    const { numeric: roundedQty, formatted: formattedQty } = roundStepSize(rawQty, filters.stepSize);
    if (roundedQty < Number(filters.minQty)) {
      throw new Error(`Close quantity ${formattedQty} is below minQty ${filters.minQty}`);
    }

    if (paperDryRun) {
      const quoteOut = Number((roundedQty * livePrice).toFixed(4));
      return {
        orderId: `PAPER-FUT-CLOSE-${closeSide}-${Date.now()}`,
        symbol: cleanSymbol,
        side: closeSide,
        executedQty: roundedQty,
        sellableQty: roundedQty,
        cummulativeQuoteQty: quoteOut,
        avgPrice: livePrice,
        mode: 'PAPER',
        transactTime: Date.now(),
      };
    }

    const rawOrder = await this.fetchSignedJson<BinanceFuturesOrderResponse>(
      'POST',
      '/fapi/v1/order',
      {
        symbol: cleanSymbol,
        side: closeSide,
        type: 'MARKET',
        quantity: formattedQty,
        reduceOnly: 'true',
        newOrderRespType: 'RESULT',
      },
      'FUTURES'
    );

    const { order, executedQty, avgPrice, cumQuote } = await this.settleFuturesOrder(
      cleanSymbol,
      rawOrder,
      roundedQty,
      livePrice
    );

    return {
      orderId: String(order.orderId),
      symbol: cleanSymbol,
      side: closeSide,
      executedQty,
      sellableQty: executedQty,
      cummulativeQuoteQty: cumQuote,
      avgPrice,
      mode: this.getExecutionMode(false, 'FUTURES'),
      transactTime: order.updateTime || Date.now(),
    };
  }

  async getAccountBalances(assets: string[]): Promise<Record<string, { free: number; locked: number }>> {
    if (!this.hasCredentials('SPOT')) {
      return {};
    }
    const account = await this.fetchSignedJson<{
      balances: Array<{ asset: string; free: string; locked: string }>;
    }>('GET', '/api/v3/account', {}, 'SPOT');

    const wanted = new Set(assets.map((a) => a.toUpperCase()));
    const result: Record<string, { free: number; locked: number }> = {};
    for (const b of account.balances || []) {
      if (wanted.has(b.asset)) {
        result[b.asset] = {
          free: Number(b.free),
          locked: Number(b.locked),
        };
      }
    }
    return result;
  }

  async placeFuturesStopLossOrder(
    symbol: string,
    closeSide: 'BUY' | 'SELL',
    rawStopPrice: number,
    paperDryRun: boolean
  ): Promise<{ orderId: string; stopPrice: number } | null> {
    if (paperDryRun || !this.hasCredentials('FUTURES')) {
      return null;
    }
    const cleanSymbol = symbol.trim().toUpperCase();
    const filters = await this.getSymbolFilters(cleanSymbol, 'FUTURES');
    const tickSize = filters.tickSize || '0.01';
    const rounded = roundStepSize(rawStopPrice, tickSize);
    if (rounded.numeric <= 0) {
      return null;
    }

    const order = await this.fetchSignedJson<{ orderId: number; stopPrice?: string }>(
      'POST',
      '/fapi/v1/order',
      {
        symbol: cleanSymbol,
        side: closeSide,
        type: 'STOP_MARKET',
        stopPrice: rounded.formatted,
        closePosition: 'true',
        workingType: 'MARK_PRICE',
      },
      'FUTURES'
    );

    return {
      orderId: String(order.orderId),
      stopPrice: Number(order.stopPrice) || rounded.numeric,
    };
  }

  async cancelFuturesOrder(symbol: string, orderId: string): Promise<void> {
    if (!orderId || !this.hasCredentials('FUTURES')) {
      return;
    }
    await this.fetchSignedJson(
      'DELETE',
      '/fapi/v1/order',
      {
        symbol: symbol.trim().toUpperCase(),
        orderId,
      },
      'FUTURES'
    );
  }

  async getFuturesOrderStatus(
    symbol: string,
    orderId: string
  ): Promise<{ status: string; executedQty: number; avgPrice: number; cumQuote: number; updateTime: number } | null> {
    if (!orderId || !this.hasCredentials('FUTURES')) {
      return null;
    }
    const order = await this.fetchSignedJson<BinanceFuturesOrderResponse>(
      'GET',
      '/fapi/v1/order',
      {
        symbol: symbol.trim().toUpperCase(),
        orderId,
      },
      'FUTURES'
    );
    const executedQty = Number(order.executedQty) || 0;
    const rawCum = Number(order.cumQuote) || 0;
    const rawAvg = Number(order.avgPrice) || 0;
    const avgPrice = rawAvg > 0 ? rawAvg : rawCum > 0 && executedQty > 0 ? rawCum / executedQty : 0;
    const cumQuote = rawCum > 0 ? rawCum : executedQty > 0 && avgPrice > 0 ? Number((executedQty * avgPrice).toFixed(4)) : 0;
    return {
      status: order.status,
      executedQty,
      avgPrice,
      cumQuote,
      updateTime: Number(order.updateTime) || Date.now(),
    };
  }

  async getBookSpread(
    symbol: string,
    marketType: 'SPOT' | 'FUTURES' = 'FUTURES'
  ): Promise<{ bid: number; ask: number; spreadPct: number } | null> {
    const cleanSymbol = symbol.trim().toUpperCase();
    try {
      let data: { bidPrice?: string; askPrice?: string };
      if (marketType === 'FUTURES') {
        const res = await fetch(
          `${this.getFuturesBaseUrl()}/fapi/v1/ticker/bookTicker?symbol=${encodeURIComponent(cleanSymbol)}`,
          { method: 'GET', signal: AbortSignal.timeout(4000) }
        );
        if (!res.ok) return null;
        data = (await res.json()) as { bidPrice?: string; askPrice?: string };
      } else {
        data = await this.fetchPublicJson<{ bidPrice?: string; askPrice?: string }>(
          `/api/v3/ticker/bookTicker?symbol=${encodeURIComponent(cleanSymbol)}`
        );
      }
      const bid = Number(data.bidPrice);
      const ask = Number(data.askPrice);
      if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || ask < bid) {
        return null;
      }
      const mid = (bid + ask) / 2;
      const spreadPct = Number((((ask - bid) / mid) * 100).toFixed(4));
      return { bid, ask, spreadPct };
    } catch {
      return null;
    }
  }

  async getBtcCrashGuardStatus(): Promise<BtcCrashGuardStatus> {
    if (this.btcGuardCache && Date.now() - this.btcGuardCache.checkedAt < 20_000) {
      return this.btcGuardCache;
    }
    try {
      const klines = await this.getKlines('BTCUSDT', '5m', 50);
      const len = klines.length;
      if (len >= 4) {
        const latest = klines[len - 1];
        const prev3 = klines[len - 4];
        const prev6 = klines[Math.max(0, len - 7)];
        const change1Pct = latest.open > 0 ? ((latest.close - latest.open) / latest.open) * 100 : 0;
        const change3Pct = prev3.open > 0 ? ((latest.close - prev3.open) / prev3.open) * 100 : 0;
        const change6Pct = prev6.open > 0 ? ((latest.close - prev6.open) / prev6.open) * 100 : 0;

        let btcTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
        if (len >= 20) {
          const closes = klines.map((k) => k.close);
          const k20 = 2 / 21;
          let ema20 = closes.slice(0, 20).reduce((a, b) => a + b, 0) / 20;
          for (let i = 20; i < closes.length; i++) {
            ema20 = closes[i] * k20 + ema20 * (1 - k20);
          }
          const ema50 = closes.reduce((a, b) => a + b, 0) / closes.length;
          if (latest.close < ema20 && ema20 < ema50 && change6Pct <= -0.22) {
            btcTrend = 'BEARISH';
          } else if (latest.close > ema20 && ema20 > ema50 && change6Pct >= 0.22) {
            btcTrend = 'BULLISH';
          }
        }

        const status: BtcCrashGuardStatus = {
          crashLongBlocked: change1Pct <= -0.55 || change3Pct <= -0.8,
          surgeShortBlocked: change1Pct >= 0.65 || change3Pct >= 0.9,
          btcTrend,
          change1Pct: Number(change1Pct.toFixed(2)),
          change3Pct: Number(change3Pct.toFixed(2)),
          change6Pct: Number(change6Pct.toFixed(2)),
          btcPrice: latest.close,
          checkedAt: Date.now(),
        };
        this.btcGuardCache = status;
        return status;
      }
    } catch {
      // Fail-open if BTC ticker momentarily unavailable
    }
    return {
      crashLongBlocked: false,
      surgeShortBlocked: false,
      btcTrend: 'NEUTRAL',
      change1Pct: 0,
      change3Pct: 0,
      change6Pct: 0,
      btcPrice: 0,
      checkedAt: Date.now(),
    };
  }

  private async getFearGreedIndex(): Promise<{ value: number; label: string } | null> {
    if (this.fearGreedCache && Date.now() - this.fearGreedCache.fetchedAt < 10 * 60_000) {
      return { value: this.fearGreedCache.value, label: this.fearGreedCache.label };
    }
    try {
      const res = await fetch('https://api.alternative.me/fng/?limit=1', {
        method: 'GET',
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: Array<{ value?: string; value_classification?: string }>;
      };
      const first = json.data?.[0];
      const value = Number(first?.value);
      if (Number.isFinite(value)) {
        const label = first?.value_classification || 'Neutral';
        this.fearGreedCache = { value, label, fetchedAt: Date.now() };
        return { value, label };
      }
    } catch {
      // ignore transient Fear & Greed outage
    }
    return this.fearGreedCache
      ? { value: this.fearGreedCache.value, label: this.fearGreedCache.label }
      : null;
  }

  async getExternalMarketSignals(symbol: string): Promise<ExternalMarketSignals> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const cached = this.externalSignalCache.get(cleanSymbol);
    if (cached && Date.now() - cached.fetchedAt < 60_000) {
      return cached;
    }

    const [topRes, takerRes, fundingRes, oiRes, fng] = await Promise.all([
      fetch(
        `https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=${encodeURIComponent(cleanSymbol)}&period=5m&limit=1`,
        { method: 'GET', signal: AbortSignal.timeout(4500) }
      )
        .then((r) => (r.ok ? (r.json() as Promise<Array<{ longAccount?: string; shortAccount?: string; longShortRatio?: string }>>) : []))
        .catch(() => []),
      fetch(
        `https://fapi.binance.com/futures/data/takerlongshortRatio?symbol=${encodeURIComponent(cleanSymbol)}&period=5m&limit=1`,
        { method: 'GET', signal: AbortSignal.timeout(4500) }
      )
        .then((r) => (r.ok ? (r.json() as Promise<Array<{ buySellRatio?: string }>>) : []))
        .catch(() => []),
      fetch(
        `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(cleanSymbol)}`,
        { method: 'GET', signal: AbortSignal.timeout(4500) }
      )
        .then((r) => (r.ok ? (r.json() as Promise<{ lastFundingRate?: string }>) : null))
        .catch(() => null),
      fetch(
        `https://fapi.binance.com/futures/data/openInterestHist?symbol=${encodeURIComponent(cleanSymbol)}&period=5m&limit=6`,
        { method: 'GET', signal: AbortSignal.timeout(4500) }
      )
        .then((r) =>
          r.ok
            ? (r.json() as Promise<Array<{ sumOpenInterest?: string; sumOpenInterestValue?: string }>>)
            : []
        )
        .catch(() => []),
      this.getFearGreedIndex(),
    ]);

    const topRow = Array.isArray(topRes) ? topRes[topRes.length - 1] : undefined;
    const takerRow = Array.isArray(takerRes) ? takerRes[takerRes.length - 1] : undefined;

    const topTraderLongPct = topRow?.longAccount ? Number((Number(topRow.longAccount) * 100).toFixed(1)) : 50;
    const topTraderShortPct = topRow?.shortAccount ? Number((Number(topRow.shortAccount) * 100).toFixed(1)) : 50;
    const topTraderRatio = topRow?.longShortRatio ? Number(Number(topRow.longShortRatio).toFixed(2)) : 1;
    const takerBuySellRatio = takerRow?.buySellRatio ? Number(Number(takerRow.buySellRatio).toFixed(2)) : 1;
    const fundingRatePct = fundingRes?.lastFundingRate
      ? Number((Number(fundingRes.lastFundingRate) * 100).toFixed(4))
      : 0;

    let openInterestValueUsd: number | null = null;
    let openInterestChangePct: number | null = null;
    let openInterestTrend: ExternalMarketSignals['openInterestTrend'] = null;
    if (Array.isArray(oiRes) && oiRes.length >= 2) {
      const firstOi = Number(oiRes[0]?.sumOpenInterest);
      const lastOiRow = oiRes[oiRes.length - 1];
      const lastOi = Number(lastOiRow?.sumOpenInterest);
      const lastOiVal = Number(lastOiRow?.sumOpenInterestValue);
      if (Number.isFinite(lastOiVal) && lastOiVal > 0) {
        openInterestValueUsd = Math.round(lastOiVal);
      }
      if (Number.isFinite(firstOi) && firstOi > 0 && Number.isFinite(lastOi) && lastOi > 0) {
        openInterestChangePct = Number((((lastOi - firstOi) / firstOi) * 100).toFixed(2));
        openInterestTrend =
          openInterestChangePct >= 0.22 ? 'RISING' : openInterestChangePct <= -0.22 ? 'FALLING' : 'FLAT';
      }
    }

    let consensusScore = 0;

    // 1. Real-time 5m Taker Buy/Sell Aggression (±45)
    if (takerBuySellRatio >= 1.2) consensusScore += 45;
    else if (takerBuySellRatio >= 1.07) consensusScore += 22;
    else if (takerBuySellRatio <= 0.82) consensusScore -= 45;
    else if (takerBuySellRatio <= 0.95) consensusScore -= 22;

    // 2. Binance Top Trader Positioning (±16, dampened when opposing live taker flow or falling OI)
    const liveSellersActive = takerBuySellRatio < 0.98;
    const liveBuyersActive = takerBuySellRatio > 1.02;
    if (topTraderRatio >= 1.5) consensusScore += liveSellersActive ? 6 : 16;
    else if (topTraderRatio >= 1.2) consensusScore += liveSellersActive ? 3 : 8;
    else if (topTraderRatio <= 0.68) consensusScore -= liveBuyersActive ? 6 : 16;
    else if (topTraderRatio <= 0.85) consensusScore -= liveBuyersActive ? 3 : 8;

    // 3. Futures Open Interest (OI) Trend Confirmation (±12)
    // Rising OI + aggressive taker flow confirms genuine trend participation; falling OI signals short-covering/unwind
    if (openInterestTrend === 'RISING') {
      if (takerBuySellRatio >= 1.07) consensusScore += 12;
      else if (takerBuySellRatio <= 0.93) consensusScore -= 12;
    } else if (openInterestChangePct !== null && openInterestChangePct <= -0.5) {
      if (consensusScore > 6) consensusScore -= 6;
      else if (consensusScore < -6) consensusScore += 6;
    }

    // 4. Funding Rate Crowding Filter (±15)
    if (fundingRatePct >= 0.06) consensusScore -= 15;
    else if (fundingRatePct <= -0.04) consensusScore += 15;

    // 5. Crypto Fear & Greed Sentiment (±10, only mild extreme FOMO caution)
    if (fng) {
      if (fng.value >= 78) consensusScore -= 10;
      else if (fng.value <= 15 && takerBuySellRatio >= 1.05) consensusScore += 5;
    }

    consensusScore = Math.max(-100, Math.min(100, consensusScore));
    const bias: ExternalMarketSignals['bias'] =
      consensusScore >= 20 ? 'BULLISH' : consensusScore <= -20 ? 'BEARISH' : 'NEUTRAL';

    const oiPart =
      openInterestChangePct !== null
        ? ` · OI ${openInterestChangePct >= 0 ? '+' : ''}${openInterestChangePct.toFixed(2)}% (${openInterestTrend})`
        : '';
    const fngPart = fng ? ` · F&G ${fng.value} (${fng.label})` : '';
    const summary = `TopTraders ${topTraderLongPct}%L/${topTraderShortPct}%S (${topTraderRatio}x) · TakerFlow ${takerBuySellRatio}x${oiPart} · Funding ${fundingRatePct >= 0 ? '+' : ''}${fundingRatePct.toFixed(4)}%${fngPart}`;

    const signal: ExternalMarketSignals = {
      symbol: cleanSymbol,
      topTraderLongPct,
      topTraderShortPct,
      topTraderRatio,
      takerBuySellRatio,
      fundingRatePct,
      openInterestValueUsd,
      openInterestChangePct,
      openInterestTrend,
      fearGreedValue: fng?.value ?? null,
      fearGreedLabel: fng?.label ?? null,
      bias,
      consensusScore,
      summary,
      fetchedAt: Date.now(),
    };

    this.externalSignalCache.set(cleanSymbol, signal);
    return signal;
  }

  invalidateWalletCache(): void {
    this.walletCache.clear();
  }

  async getWalletBalance(
    marketType: 'SPOT' | 'FUTURES' = 'FUTURES',
    paperDryRun = false
  ): Promise<WalletBalanceSnapshot | null> {
    if (paperDryRun || !this.hasCredentials(marketType)) {
      return null;
    }

    const cacheKey = marketType;
    const cached = this.walletCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 12_000) {
      return cached;
    }

    const mode = this.getExecutionMode(false, marketType);
    try {
      if (marketType === 'FUTURES') {
        const acct = await this.fetchSignedJson<{
          totalWalletBalance?: string;
          availableBalance?: string;
          totalUnrealizedProfit?: string;
          totalMarginBalance?: string;
          assets?: Array<{
            asset?: string;
            walletBalance?: string;
            availableBalance?: string;
            unrealizedProfit?: string;
            marginBalance?: string;
          }>;
        }>('GET', '/fapi/v2/account', {}, 'FUTURES');

        const usdt = Array.isArray(acct.assets)
          ? acct.assets.find((a) => a.asset === 'USDT')
          : undefined;

        const totalBalance = Number(usdt?.walletBalance ?? acct.totalWalletBalance ?? 0);
        const availableBalance = Number(usdt?.availableBalance ?? acct.availableBalance ?? 0);
        const unrealizedPnl = Number(usdt?.unrealizedProfit ?? acct.totalUnrealizedProfit ?? 0);
        const marginBalance = Number(usdt?.marginBalance ?? acct.totalMarginBalance ?? totalBalance);

        const snap: WalletBalanceSnapshot = {
          asset: 'USDT',
          totalBalance: Number.isFinite(totalBalance) ? totalBalance : 0,
          availableBalance: Number.isFinite(availableBalance) ? availableBalance : 0,
          unrealizedPnl: Number.isFinite(unrealizedPnl) ? unrealizedPnl : 0,
          marginBalance: Number.isFinite(marginBalance) ? marginBalance : 0,
          marketType,
          mode,
          fetchedAt: Date.now(),
          error: null,
        };
        this.walletCache.set(cacheKey, snap);
        return snap;
      }

      const balances = await this.getAccountBalances(['USDT']);
      const usdt = balances.USDT || { free: 0, locked: 0 };
      const total = usdt.free + usdt.locked;
      const snap: WalletBalanceSnapshot = {
        asset: 'USDT',
        totalBalance: total,
        availableBalance: usdt.free,
        unrealizedPnl: 0,
        marginBalance: total,
        marketType,
        mode,
        fetchedAt: Date.now(),
        error: null,
      };
      this.walletCache.set(cacheKey, snap);
      return snap;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to fetch Binance wallet balance';
      if (cached) {
        return { ...cached, error: msg };
      }
      return {
        asset: 'USDT',
        totalBalance: 0,
        availableBalance: 0,
        unrealizedPnl: 0,
        marginBalance: 0,
        marketType,
        mode,
        fetchedAt: Date.now(),
        error: msg,
      };
    }
  }

  async getTopActiveUsdtSymbols(marketType: 'SPOT' | 'FUTURES' = 'FUTURES', limit = 12): Promise<string[]> {
    const cached = this.activeSymbolsCache.get(marketType);
    if (cached && Date.now() - cached.fetchedAt < 60_000) {
      return cached.symbols.slice(0, limit);
    }

    const liquidCryptoUniverse = new Set([
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'SUIUSDT',
      'LINKUSDT',
      'AVAXUSDT',
      'NEARUSDT',
      '1000PEPEUSDT',
      'PEPEUSDT',
      'ENAUSDT',
      'WIFUSDT',
      'TAOUSDT',
      'OPUSDT',
      'ARBUSDT',
      'APTUSDT',
      'ONDOUSDT',
      'AAVEUSDT',
      'LTCUSDT',
      'TONUSDT',
      'BCHUSDT',
      'HYPEUSDT',
      'ZECUSDT',
      'FILUSDT',
      'INJUSDT',
      'SEIUSDT',
      'TIAUSDT',
      'RENDERUSDT',
      'FETUSDT',
      'UNIUSDT',
    ]);

    const fallbackMajors = [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'SUIUSDT',
      'AVAXUSDT',
      'NEARUSDT',
      '1000PEPEUSDT',
      'ENAUSDT',
      'WIFUSDT',
      'INJUSDT',
      'UNIUSDT',
      'ZECUSDT',
    ];

    try {
      const endpoint =
        marketType === 'FUTURES'
          ? 'https://fapi.binance.com/fapi/v1/ticker/24hr'
          : `${PUBLIC_FALLBACK_URL}/api/v3/ticker/24hr`;
      const res = await fetch(endpoint, { method: 'GET', signal: AbortSignal.timeout(6000) });
      if (!res.ok) {
        return cached ? cached.symbols.slice(0, limit) : fallbackMajors.slice(0, limit);
      }

      const rows = (await res.json()) as Array<{
        symbol?: string;
        priceChangePercent?: string;
        quoteVolume?: string;
      }>;
      if (!Array.isArray(rows)) {
        return cached ? cached.symbols.slice(0, limit) : fallbackMajors.slice(0, limit);
      }

      const minQuoteVol = marketType === 'FUTURES' ? 40_000_000 : 15_000_000;
      const scored = rows
        .map((row) => {
          const symbol = (row.symbol || '').trim().toUpperCase();
          const chg = Number(row.priceChangePercent);
          const qVol = Number(row.quoteVolume);
          return { symbol, absChg: Math.abs(chg), qVol };
        })
        .filter(
          (item) =>
            liquidCryptoUniverse.has(item.symbol) &&
            Number.isFinite(item.absChg) &&
            Number.isFinite(item.qVol) &&
            item.qVol >= minQuoteVol
        )
        .sort((a, b) => {
          const scoreA = Math.max(0.5, a.absChg) * Math.log10(Math.max(10, a.qVol));
          const scoreB = Math.max(0.5, b.absChg) * Math.log10(Math.max(10, b.qVol));
          return scoreB - scoreA;
        })
        .slice(0, Math.max(limit, 18))
        .map((item) => item.symbol);

      const finalList = scored.length > 0 ? scored : fallbackMajors;
      this.activeSymbolsCache.set(marketType, { symbols: finalList, fetchedAt: Date.now() });
      return finalList.slice(0, limit);
    } catch {
      return cached ? cached.symbols.slice(0, limit) : fallbackMajors.slice(0, limit);
    }
  }
}

export const binanceClient = new BinanceClient();
