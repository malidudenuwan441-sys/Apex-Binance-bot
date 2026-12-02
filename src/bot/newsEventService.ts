import { binanceClient } from './binanceClient.ts';
import type {
  EconomicEventItem,
  EventSpikeSignal,
  EventWindowMode,
  NewsEventSnapshot,
  NewsHeadlineItem,
  PositionSide,
  SignalAction,
} from './types.ts';

const BINANCE_LISTING_URL =
  'https://www.binance.com/bapi/composite/v1/public/cms/article/catalog/list/query?catalogId=48&pageNo=1&pageSize=10';
const BINANCE_DELIST_URL =
  'https://www.binance.com/bapi/composite/v1/public/cms/article/catalog/list/query?catalogId=161&pageNo=1&pageSize=8';
const COINDESK_RSS_URL = 'https://www.coindesk.com/arc/outboundfeeds/rss/';
const COINTELEGRAPH_RSS_URL = 'https://cointelegraph.com/rss';
const FOREX_FACTORY_CALENDAR_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

const CACHE_TTL_MS = 60_000;

const COIN_KEYWORDS: Array<{ coin: string; patterns: RegExp }> = [
  { coin: 'BTC', patterns: /\b(bitcoin|btc)\b/i },
  { coin: 'ETH', patterns: /\b(ethereum|eth|ether)\b/i },
  { coin: 'SOL', patterns: /\b(solana|sol)\b/i },
  { coin: 'XRP', patterns: /\b(xrp|ripple)\b/i },
  { coin: 'DOGE', patterns: /\b(dogecoin|doge)\b/i },
  { coin: 'ADA', patterns: /\b(cardano|ada)\b/i },
  { coin: 'BNB', patterns: /\b(bnb|binance coin)\b/i },
  { coin: 'AVAX', patterns: /\b(avalanche|avax)\b/i },
  { coin: 'SUI', patterns: /\b(sui)\b/i },
  { coin: 'LINK', patterns: /\b(chainlink|link)\b/i },
  { coin: 'TON', patterns: /\b(toncoin|ton)\b/i },
  { coin: 'PEPE', patterns: /\b(pepe)\b/i },
  { coin: 'ARB', patterns: /\b(arbitrum|arb)\b/i },
];

const BULLISH_TERMS: Array<{ re: RegExp; weight: number }> = [
  { re: /\bwill list\b|\bnew listing\b|\blaunch(?:es|ing)?\b|\badds?\s+trading\s+pair/i, weight: 3 },
  { re: /\betf\s+approv|\bspot\s+etf\b|\binflow|\baccumulat|\bwhale\s+buy/i, weight: 3 },
  { re: /\brate\s+cut|\bdovish\b|\bcooling\s+inflation|\blower\s+than\s+expected/i, weight: 2 },
  { re: /\bbreakout\b|\bsurge[sd]?\b|\brally\b|\bsoar[sd]?\b|\ball-time\s+high|\bath\b/i, weight: 2 },
  { re: /\bpartner(?:ship)?\b|\bupgrade\b|\badoption\b|\bapprov(?:ed|al)\b/i, weight: 1 },
];

const BEARISH_TERMS: Array<{ re: RegExp; weight: number }> = [
  { re: /\bwill delist\b|\bdelisting\b|\bremove\s+trading\s+pair/i, weight: 4 },
  { re: /\bhack(?:ed|er)?\b|\bexploit(?:ed)?\b|\bdrain(?:ed)?\b|\bbreach\b|\brug\s*pull/i, weight: 4 },
  { re: /\bsue[sd]?\b|\blawsuit\b|\bindict|\bban(?:ned|s)?\b|\bcrackdown\b|\bfraud\b/i, weight: 3 },
  { re: /\brate\s+hike|\bhawkish\b|\bhotter\s+cpi|\bhigher\s+inflation|\brecession/i, weight: 2 },
  { re: /\bcrash(?:es|ed)?\b|\bplunge[sd]?\b|\bdump[sd]?\b|\boutflow|\bliquidat(?:ion|ed)\b|\btariff/i, weight: 2 },
];

function decodeEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(re);
  return m ? decodeEntities(m[1]) : '';
}

function classifyHeadline(title: string): {
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  impactScore: number;
  coins: string[];
} {
  let bull = 0;
  let bear = 0;
  for (const item of BULLISH_TERMS) {
    if (item.re.test(title)) bull += item.weight;
  }
  for (const item of BEARISH_TERMS) {
    if (item.re.test(title)) bear += item.weight;
  }

  const coins: string[] = [];
  for (const ck of COIN_KEYWORDS) {
    if (ck.patterns.test(title)) {
      coins.push(ck.coin);
    }
  }
  if (coins.length === 0) {
    coins.push('MARKET');
  }

  const net = bull - bear;
  const sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    net >= 2 ? 'BULLISH' : net <= -2 ? 'BEARISH' : 'NEUTRAL';
  const impactScore = Math.min(100, Math.abs(net) * 24 + (coins[0] !== 'MARKET' ? 15 : 5));
  return { sentiment, impactScore, coins };
}

function parseRssItems(xml: string, source: 'CoinDesk' | 'Cointelegraph', limit = 8): NewsHeadlineItem[] {
  const items: NewsHeadlineItem[] = [];
  const matches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of matches.slice(0, limit)) {
    const title = extractTag(block, 'title');
    if (!title) continue;
    const url = extractTag(block, 'link') || undefined;
    const pubRaw = extractTag(block, 'pubDate');
    const pubMs = pubRaw ? Date.parse(pubRaw) : Date.now();
    const publishedAt = Number.isFinite(pubMs) ? new Date(pubMs).toISOString() : new Date().toISOString();
    const classified = classifyHeadline(title);
    items.push({
      id: `${source}:${title.slice(0, 48)}`,
      title,
      source,
      publishedAt,
      url,
      sentiment: classified.sentiment,
      coins: classified.coins,
      impactScore: classified.impactScore,
    });
  }
  return items;
}

class NewsEventService {
  private cache: NewsEventSnapshot | null = null;
  private lastFetchAt = 0;
  private spikeCache = new Map<string, { data: EventSpikeSignal; at: number }>();

  private async fetchBinanceCatalog(url: string, label: 'Binance Listing' | 'Binance Delisting'): Promise<NewsHeadlineItem[]> {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 ApexBinance/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        data?: {
          articles?: Array<{
            id?: number;
            code?: string;
            title?: string;
            releaseDate?: number;
          }>;
        };
      };
      const articles = json.data?.articles;
      if (!Array.isArray(articles)) return [];
      return articles
        .filter((a) => typeof a.title === 'string' && a.title.trim().length > 0)
        .slice(0, 8)
        .map((a) => {
          const title = a.title!.trim();
          const classified = classifyHeadline(title);
          // Official Binance listings/delistings carry extra weight
          const sentiment =
            label === 'Binance Delisting'
              ? 'BEARISH'
              : /will list|perpetual contract|launch/i.test(title)
                ? 'BULLISH'
                : classified.sentiment;
          const releaseMs = typeof a.releaseDate === 'number' && a.releaseDate > 0 ? a.releaseDate : Date.now();
          return {
            id: `binance:${a.id ?? title.slice(0, 32)}`,
            title,
            source: label,
            publishedAt: new Date(releaseMs).toISOString(),
            url: a.code ? `https://www.binance.com/en/support/announcement/${a.code}` : undefined,
            sentiment,
            coins: classified.coins,
            impactScore: Math.max(classified.impactScore, sentiment !== 'NEUTRAL' ? 85 : 50),
          };
        });
    } catch {
      return [];
    }
  }

  private async fetchRssFeed(url: string, source: 'CoinDesk' | 'Cointelegraph'): Promise<NewsHeadlineItem[]> {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 ApexBinance/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      const xml = await res.text();
      return parseRssItems(xml, source, 8);
    } catch {
      return [];
    }
  }

  private async fetchEconomicCalendar(): Promise<EconomicEventItem[]> {
    try {
      const res = await fetch(FOREX_FACTORY_CALENDAR_URL, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 ApexBinance/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      const rows = (await res.json()) as Array<{
        title?: string;
        country?: string;
        date?: string;
        impact?: string;
        forecast?: string;
        previous?: string;
      }>;
      if (!Array.isArray(rows)) return [];
      const now = Date.now();
      return rows
        .filter(
          (r) =>
            r.country === 'USD' &&
            (r.impact === 'High' || r.impact === 'Medium') &&
            typeof r.date === 'string' &&
            typeof r.title === 'string'
        )
        .map((r) => {
          const ms = Date.parse(r.date!);
          return {
            title: r.title!,
            country: r.country!,
            impact: (r.impact === 'High' ? 'High' : 'Medium') as 'High' | 'Medium',
            dateIso: Number.isFinite(ms) ? new Date(ms).toISOString() : r.date!,
            forecast: r.forecast || undefined,
            previous: r.previous || undefined,
            ms,
          };
        })
        .filter((r) => Number.isFinite(r.ms) && r.ms >= now - 4 * 3600_000 && r.ms <= now + 36 * 3600_000)
        .sort((a, b) => a.ms - b.ms)
        .slice(0, 8)
        .map(({ ms: _ms, ...rest }) => rest);
    } catch {
      return [];
    }
  }

  async getSnapshot(forceRefresh = false): Promise<NewsEventSnapshot> {
    if (!forceRefresh && this.cache && Date.now() - this.lastFetchAt < CACHE_TTL_MS) {
      return this.recomputeWindow(this.cache);
    }

    const [listings, delistings, coindesk, cointelegraph, economicEvents] = await Promise.all([
      this.fetchBinanceCatalog(BINANCE_LISTING_URL, 'Binance Listing'),
      this.fetchBinanceCatalog(BINANCE_DELIST_URL, 'Binance Delisting'),
      this.fetchRssFeed(COINDESK_RSS_URL, 'CoinDesk'),
      this.fetchRssFeed(COINTELEGRAPH_RSS_URL, 'Cointelegraph'),
      this.fetchEconomicCalendar(),
    ]);

    const seen = new Set<string>();
    const headlines = [...listings, ...delistings, ...coindesk, ...cointelegraph]
      .filter((h) => {
        const key = h.title.toLowerCase().slice(0, 64);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
      .slice(0, 14);

    // Aggregate recent headline bias (last 4 hours weighted higher)
    const now = Date.now();
    let scoreSum = 0;
    for (const h of headlines) {
      const ageHrs = Math.max(0, (now - Date.parse(h.publishedAt)) / 3600_000);
      if (ageHrs > 8 || h.sentiment === 'NEUTRAL') continue;
      const recencyWeight = ageHrs <= 1 ? 1.5 : ageHrs <= 3 ? 1.0 : 0.5;
      scoreSum += (h.sentiment === 'BULLISH' ? 1 : -1) * Math.round((h.impactScore / 25) * recencyWeight);
    }
    const overallBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
      scoreSum >= 3 ? 'BULLISH' : scoreSum <= -3 ? 'BEARISH' : 'NEUTRAL';

    const baseSnap: NewsEventSnapshot = {
      headlines,
      economicEvents,
      windowMode: 'NORMAL',
      activeEventTitle: null,
      activeEventDeltaMins: null,
      overallBias,
      lastSpike: null,
      fetchedAt: Date.now(),
    };

    this.cache = baseSnap;
    this.lastFetchAt = Date.now();
    return this.recomputeWindow(baseSnap);
  }

  private recomputeWindow(snap: NewsEventSnapshot): NewsEventSnapshot {
    const now = Date.now();
    let windowMode: EventWindowMode = 'NORMAL';
    let activeEventTitle: string | null = null;
    let activeEventDeltaMins: number | null = null;

    const highEvents = snap.economicEvents.filter((e) => e.impact === 'High');
    for (const ev of highEvents) {
      const evMs = Date.parse(ev.dateIso);
      if (!Number.isFinite(evMs)) continue;
      const diffMins = Math.round((evMs - now) / 60_000);
      // 0..12 mins BEFORE High-impact USD event -> Guard against fake stop-hunt wicks
      if (diffMins >= 0 && diffMins <= 12) {
        windowMode = 'PRE_EVENT_GUARD';
        activeEventTitle = ev.title;
        activeEventDeltaMins = diffMins;
        break;
      }
      // 2..20 mins AFTER High-impact USD event -> Post-Event Breakout Window
      if (diffMins <= -2 && diffMins >= -20) {
        windowMode = 'POST_EVENT_BREAKOUT';
        activeEventTitle = ev.title;
        activeEventDeltaMins = diffMins;
        break;
      }
    }

    return {
      ...snap,
      windowMode,
      activeEventTitle,
      activeEventDeltaMins,
    };
  }

  getCoinNewsGuard(
    snap: NewsEventSnapshot,
    symbol: string,
    side: PositionSide
  ): string | null {
    if (snap.windowMode === 'PRE_EVENT_GUARD' && snap.activeEventTitle) {
      return `Event Guard: High-impact USD event "${snap.activeEventTitle}" starts in ${snap.activeEventDeltaMins ?? 0}m — avoiding pre-news fake wicks.`;
    }

    const baseCoin = symbol.replace(/USDT$/i, '').toUpperCase();
    const now = Date.now();
    for (const h of snap.headlines) {
      const ageMins = (now - Date.parse(h.publishedAt)) / 60_000;
      if (ageMins > 90) continue;
      const affectsCoin = h.coins.includes(baseCoin);
      if (!affectsCoin) continue;

      if (side === 'LONG' && h.sentiment === 'BEARISH' && h.impactScore >= 75) {
        return `News Guard blocked LONG ${symbol}: breaking bearish headline (${h.source}: "${h.title.slice(0, 70)}")`;
      }
      if (side === 'SHORT' && h.sentiment === 'BULLISH' && h.impactScore >= 75) {
        return `News Guard blocked SHORT ${symbol}: breaking bullish headline (${h.source}: "${h.title.slice(0, 70)}")`;
      }
    }
    return null;
  }

  /**
   * Real-Time 1m News / Event Volatility Spike & Post-Wick Breakout Detector:
   * Catches sharp news/event breakouts cleanly AFTER fake-wick check + Taker flow alignment.
   */
  async evaluateEventSpike(symbol: string, newsSnap?: NewsEventSnapshot): Promise<EventSpikeSignal> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const cached = this.spikeCache.get(cleanSymbol);
    if (cached && Date.now() - cached.at < 6_000) {
      return cached.data;
    }

    const snap = newsSnap ?? (await this.getSnapshot());
    const [klines1m, ext] = await Promise.all([
      binanceClient.getKlines(cleanSymbol, '1m', 35),
      binanceClient.getExternalMarketSignals(cleanSymbol).catch(() => null),
    ]);

    if (klines1m.length < 24) {
      const empty: EventSpikeSignal = {
        symbol: cleanSymbol,
        signal: null,
        score: 0,
        volumeSpikeRatio: 1,
        movePct1m: 0,
        takerRatio: ext?.takerBuySellRatio ?? 1,
        triggerType: 'NONE',
        note: 'Insufficient 1m candles for event spike scan',
        detectedAt: Date.now(),
      };
      this.spikeCache.set(cleanSymbol, { data: empty, at: Date.now() });
      return empty;
    }

    const now = Date.now();
    const closed = klines1m.filter((k) => k.closeTime <= now);
    const lastClosed = closed[closed.length - 1];
    const prevClosed = closed[closed.length - 2];

    let avgVol = 0;
    const volLookback = Math.min(20, closed.length - 1);
    for (let i = closed.length - 1 - volLookback; i < closed.length - 1; i++) {
      avgVol += closed[i].volume;
    }
    avgVol = volLookback > 0 ? avgVol / volLookback : 1;

    const volRatio = avgVol > 0 ? Number((lastClosed.volume / avgVol).toFixed(2)) : 1;
    const prevVolRatio = avgVol > 0 ? Number((prevClosed.volume / avgVol).toFixed(2)) : 1;
    const avg2mVolRatio = Number(((volRatio + prevVolRatio) / 2).toFixed(2));
    const movePct = lastClosed.open > 0 ? ((lastClosed.close - lastClosed.open) / lastClosed.open) * 100 : 0;
    const move2mPct = prevClosed.open > 0 ? ((lastClosed.close - prevClosed.open) / prevClosed.open) * 100 : 0;
    const bar4Ago = closed[Math.max(0, closed.length - 4)];
    const move4mPct = bar4Ago.open > 0 ? ((lastClosed.close - bar4Ago.open) / bar4Ago.open) * 100 : 0;
    const range = Math.max(1e-9, lastClosed.high - lastClosed.low);
    const body = Math.abs(lastClosed.close - lastClosed.open);
    const bodyRatio = body / range;
    const upperWick = lastClosed.high - Math.max(lastClosed.open, lastClosed.close);
    const lowerWick = Math.min(lastClosed.open, lastClosed.close) - lastClosed.low;
    const taker = ext?.takerBuySellRatio ?? 1;

    const baseCoin = cleanSymbol.replace(/USDT$/i, '').toUpperCase();
    const breakingNewsBias = snap.headlines.find((h) => {
      const ageMins = (now - Date.parse(h.publishedAt)) / 60_000;
      return ageMins <= 45 && h.sentiment !== 'NEUTRAL' && (h.coins.includes(baseCoin) || h.coins.includes('MARKET'));
    });

    const isPostEventWindow = snap.windowMode === 'POST_EVENT_BREAKOUT';
    const minVolSpike = isPostEventWindow ? 2.0 : breakingNewsBias ? 2.1 : 2.4;
    const minMovePct = isPostEventWindow ? 0.18 : 0.22;

    let signal: SignalAction | null = null;
    let triggerType: EventSpikeSignal['triggerType'] = 'NONE';
    let score = 0;
    let note = `1m Vol ${volRatio.toFixed(1)}x · Move ${movePct >= 0 ? '+' : ''}${movePct.toFixed(2)}% · Taker ${taker.toFixed(2)}x`;

    if (snap.windowMode === 'PRE_EVENT_GUARD') {
      note = `Pre-event wick guard (${snap.activeEventTitle} in ${snap.activeEventDeltaMins}m)`;
    } else {
      // Case 1: Clean 1m Volume + Taker Aggression Surge (not an exhaustion wick)
      const cleanBullBody = movePct >= minMovePct && bodyRatio >= 0.52 && upperWick <= body * 0.42;
      const cleanBearBody = movePct <= -minMovePct && bodyRatio >= 0.52 && lowerWick <= body * 0.42;
      const heavyBullSweep = volRatio >= 2.8 && movePct >= 0.18 && bodyRatio >= 0.54 && upperWick <= body * 0.42 && taker >= 1.22;
      const heavyBearSweep = volRatio >= 2.8 && movePct <= -0.18 && bodyRatio >= 0.54 && lowerWick <= body * 0.42 && taker <= 0.80;

      const bullTakerOk = taker >= 1.12 || (breakingNewsBias?.sentiment === 'BULLISH' && taker >= 1.03);
      const bearTakerOk = taker <= 0.88 || (breakingNewsBias?.sentiment === 'BEARISH' && taker <= 0.97);

      // Avoid entering right into an extreme spike (> 1.8% in 1m or already > 1.1% cumulative 4m parabolic extension)
      const notParabolicExhausted = Math.abs(movePct) <= 1.8 && Math.abs(move4mPct) <= 1.10;
      if (notParabolicExhausted) {
        if ((volRatio >= minVolSpike && cleanBullBody && bullTakerOk) || heavyBullSweep) {
          signal = 'BUY';
          triggerType = isPostEventWindow ? 'POST_EVENT_BREAKOUT' : breakingNewsBias ? 'BREAKING_NEWS' : 'VOLUME_SURGE';
          score = Math.min(98, Math.round(74 + Math.min(16, volRatio * 2.8) + (breakingNewsBias ? 8 : 0)));
          note = `Event Surge LONG (${triggerType.replace(/_/g, ' ')}) · 1m Vol ${volRatio}x · +${movePct.toFixed(2)}% · Taker ${taker}x`;
        } else if ((volRatio >= minVolSpike && cleanBearBody && bearTakerOk) || heavyBearSweep) {
          signal = 'SELL';
          triggerType = isPostEventWindow ? 'POST_EVENT_BREAKOUT' : breakingNewsBias ? 'BREAKING_NEWS' : 'VOLUME_SURGE';
          score = Math.min(98, Math.round(74 + Math.min(16, volRatio * 2.8) + (breakingNewsBias ? 8 : 0)));
          note = `Event Surge SHORT (${triggerType.replace(/_/g, ' ')}) · 1m Vol ${volRatio}x · ${movePct.toFixed(2)}% · Taker ${taker}x`;
        } else if (
          // Case 2: Post-Wick Follow-Through (previous 1m candle spiked >= 2.6x, current 1m closes breaking past it cleanly)
          prevVolRatio >= 2.6 &&
          bodyRatio >= 0.52 &&
          volRatio >= 1.35
        ) {
          if (movePct >= 0.20 && lastClosed.close > prevClosed.high && bullTakerOk) {
            signal = 'BUY';
            triggerType = 'POST_EVENT_BREAKOUT';
            score = 84;
            note = `Post-Wick Breakout LONG · Prev Spike ${prevVolRatio}x + Follow ${volRatio}x (+${movePct.toFixed(2)}%)`;
          } else if (movePct <= -0.20 && lastClosed.close < prevClosed.low && bearTakerOk) {
            signal = 'SELL';
            triggerType = 'POST_EVENT_BREAKOUT';
            score = 84;
            note = `Post-Wick Breakdown SHORT · Prev Spike ${prevVolRatio}x + Follow ${volRatio}x (${movePct.toFixed(2)}%)`;
          }
        }

        // Case 3: 2-Minute Momentum Cascade (2 consecutive 1m bars pushing with >= 1.95x avg volume and holding near extreme)
        const cascadeMoveOk = Math.abs(move2mPct) >= 0.34 || (avg2mVolRatio >= 2.2 && Math.abs(move2mPct) >= 0.28);
        if (!signal && avg2mVolRatio >= 1.95 && cascadeMoveOk && Math.abs(move2mPct) <= 2.0) {
          const high2m = Math.max(prevClosed.high, lastClosed.high);
          const low2m = Math.min(prevClosed.low, lastClosed.low);
          const range2m = Math.max(1e-9, high2m - low2m);
          const closePos2m = (lastClosed.close - low2m) / range2m;
          const strongTakerRequired = Math.abs(move2mPct) < 0.36 ? 1.18 : 1.10;
          const strongBearTakerRequired = Math.abs(move2mPct) < 0.36 ? 0.84 : 0.90;
          if (
            move2mPct > 0 &&
            prevClosed.close > prevClosed.open &&
            lastClosed.close > lastClosed.open &&
            closePos2m >= 0.72 &&
            taker >= strongTakerRequired
          ) {
            signal = 'BUY';
            triggerType = 'VOLUME_SURGE';
            score = Math.min(92, Math.round(78 + Math.min(10, avg2mVolRatio * 2.2)));
            note = `2m Momentum Surge LONG · 2m +${move2mPct.toFixed(2)}% · AvgVol ${avg2mVolRatio}x · Taker ${taker}x`;
          } else if (
            move2mPct < 0 &&
            prevClosed.close < prevClosed.open &&
            lastClosed.close < lastClosed.open &&
            closePos2m <= 0.28 &&
            taker <= strongBearTakerRequired
          ) {
            signal = 'SELL';
            triggerType = 'VOLUME_SURGE';
            score = Math.min(92, Math.round(78 + Math.min(10, avg2mVolRatio * 2.2)));
            note = `2m Momentum Drop SHORT · 2m ${move2mPct.toFixed(2)}% · AvgVol ${avg2mVolRatio}x · Taker ${taker}x`;
          }
        }
      }
    }

    const result: EventSpikeSignal = {
      symbol: cleanSymbol,
      signal,
      score,
      volumeSpikeRatio: volRatio,
      movePct1m: Number(movePct.toFixed(3)),
      takerRatio: taker,
      triggerType,
      note,
      detectedAt: Date.now(),
    };

    this.spikeCache.set(cleanSymbol, { data: result, at: Date.now() });
    return result;
  }
}

export const newsEventService = new NewsEventService();
