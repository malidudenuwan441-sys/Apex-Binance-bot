import type { MarketType, TradingViewRating, TradingViewSignalSnapshot } from './types.ts';

const TV_SCANNER_URL = 'https://scanner.tradingview.com/crypto/scan';
const TV_CACHE_TTL_MS = 30_000;

export function scoreToTradingViewRating(score: number): TradingViewRating {
  if (!Number.isFinite(score)) return 'NEUTRAL';
  if (score >= 0.5) return 'STRONG_BUY';
  if (score >= 0.1) return 'BUY';
  if (score <= -0.5) return 'STRONG_SELL';
  if (score <= -0.1) return 'SELL';
  return 'NEUTRAL';
}

interface TvScanRow {
  s: string;
  d: Array<number | null>;
}

interface TvScanResponse {
  totalCount?: number;
  data?: TvScanRow[];
}

class TradingViewClient {
  private cache = new Map<string, TradingViewSignalSnapshot>();

  async getSignals(symbol: string, marketType: MarketType = 'FUTURES'): Promise<TradingViewSignalSnapshot | null> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const cacheKey = `${marketType}:${cleanSymbol}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < TV_CACHE_TTL_MS) {
      return cached;
    }

    const primaryTicker = marketType === 'FUTURES' ? `BINANCE:${cleanSymbol}.P` : `BINANCE:${cleanSymbol}`;
    const fallbackTicker = marketType === 'FUTURES' ? `BINANCE:${cleanSymbol}` : `BINANCE:${cleanSymbol}.P`;

    try {
      const res = await fetch(TV_SCANNER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: {
            tickers: [primaryTicker, fallbackTicker],
            query: { types: [] },
          },
          columns: [
            'Recommend.All|5',
            'Recommend.MA|5',
            'Recommend.Other|5',
            'Recommend.All|15',
            'Recommend.All|60',
          ],
        }),
        signal: AbortSignal.timeout(5000),
      });

      if (!res.ok) {
        return cached ?? null;
      }

      const json = (await res.json()) as TvScanResponse;
      const rows = Array.isArray(json.data) ? json.data : [];
      const row = rows.find((r) => r.s === primaryTicker) || rows.find((r) => r.s === fallbackTicker) || rows[0];
      if (!row || !Array.isArray(row.d)) {
        return cached ?? null;
      }

      const score5m = Number(row.d[0] ?? 0);
      const maScore5m = Number(row.d[1] ?? 0);
      const oscScore5m = Number(row.d[2] ?? 0);
      const score15m = Number(row.d[3] ?? 0);
      const score1h = Number(row.d[4] ?? 0);

      const snapshot: TradingViewSignalSnapshot = {
        ticker: row.s,
        rating5m: scoreToTradingViewRating(score5m),
        score5m: Number(score5m.toFixed(2)),
        maRating5m: scoreToTradingViewRating(maScore5m),
        oscRating5m: scoreToTradingViewRating(oscScore5m),
        rating15m: scoreToTradingViewRating(score15m),
        score15m: Number(score15m.toFixed(2)),
        rating1h: scoreToTradingViewRating(score1h),
        score1h: Number(score1h.toFixed(2)),
        fetchedAt: Date.now(),
      };

      this.cache.set(cacheKey, snapshot);
      return snapshot;
    } catch {
      return cached ?? null;
    }
  }
}

export const tradingViewClient = new TradingViewClient();
