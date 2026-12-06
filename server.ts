import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { binanceClient } from './src/bot/binanceClient.ts';
import { BruteForceGuard, getClientIp, sleepAuthDelay } from './src/bot/authSecurity.ts';
import { botLogger } from './src/bot/logger.ts';
import {
  claimAdminPasscode,
  hasClaimedAdminPasscode,
  verifyClaimedAdminPasscode,
} from './src/bot/stateStore.ts';
import { TradingEngine } from './src/bot/tradingEngine.ts';
import type { ConfigUpdatePayload } from './src/bot/tradingEngine.ts';
import type { WebhookPayload } from './src/bot/types.ts';

const authBruteGuard = new BruteForceGuard({
  maxFailures: 5,
  failureWindowMs: 15 * 60_000,
  burstLimit: 15,
  burstWindowMs: 60_000,
  enableGlobalShield: true,
});

const webhookBruteGuard = new BruteForceGuard({
  maxFailures: 10,
  failureWindowMs: 10 * 60_000,
  burstLimit: 30,
  burstWindowMs: 60_000,
  enableGlobalShield: false,
});

const PORT = Number(process.env.PORT) || 3000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SIGNING_KEY = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const engine = new TradingEngine();
engine.start();

function timingSafeMatch(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function createSessionToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(16).toString('hex');
  const payload = Buffer.from(JSON.stringify({ exp: expiresAt, nonce })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payload).digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

function verifySessionToken(token: string | undefined): boolean {
  if (!token || !token.includes('.')) {
    return false;
  }
  const [payload, sig] = token.split('.');
  if (!payload || !sig) {
    return false;
  }
  const expectedSig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payload).digest('base64url');
  if (!timingSafeMatch(sig, expectedSig)) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function extractBearer(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return undefined;
  }
  return header.slice('Bearer '.length).trim();
}

function isEnvPasscodeSet(): boolean {
  return Boolean(process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length > 0);
}

function verifyWebhookSecret(req: Request): { ok: boolean; status: number; error?: string } {
  const configuredSecret = (process.env.WEBHOOK_SECRET || '').trim();
  if (!configuredSecret) {
    return {
      ok: false,
      status: 503,
      error: 'WEBHOOK_SECRET is not configured on the server',
    };
  }

  const bodySecret =
    req.body && typeof req.body === 'object' && typeof (req.body as WebhookPayload).secret === 'string'
      ? (req.body as WebhookPayload).secret!.trim()
      : '';
  const headerSecret =
    typeof req.headers['x-webhook-secret'] === 'string' ? req.headers['x-webhook-secret'].trim() : '';

  const candidate = bodySecret || headerSecret;
  if (!candidate || !timingSafeMatch(candidate, configuredSecret)) {
    return { ok: false, status: 401, error: 'Unauthorized: invalid webhook secret' };
  }

  return { ok: true, status: 200 };
}

function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearer(req);
  if (!verifySessionToken(token)) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
}

async function createApp(): Promise<express.Express> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  // Public health endpoint for PM2 / Oracle Cloud load balancer / uptime probes
  app.get('/health', (_req: Request, res: Response) => {
    const state = engine.getState();
    res.json({
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      botRunning: state.botRunning,
      marketType: state.marketType,
      inPosition: state.inPosition,
      openCount: state.openPositions?.length ?? (state.inPosition ? 1 : 0),
      maxOpenPositions: state.maxOpenPositions ?? 3,
      positionSide: state.positionSide,
      paused: state.paused,
      symbol: state.symbol,
      autoStrategyEnabled: state.autoStrategyEnabled,
      timeframe: state.timeframe,
      executionMode: binanceClient.getExecutionMode(state.paperDryRun, state.marketType),
      timestamp: new Date().toISOString(),
    });
  });

  // TradingView Alert Webhook Endpoint
  app.post('/webhook', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const guard = webhookBruteGuard.checkAllowed(clientIp, false);
    if (!guard.allowed) {
      res.setHeader('Retry-After', String(guard.retryAfterSeconds));
      res.status(429).json({ ok: false, error: guard.reason, retryAfterSeconds: guard.retryAfterSeconds });
      return;
    }

    const auth = verifyWebhookSecret(req);
    if (!auth.ok) {
      if (auth.status === 401) {
        webhookBruteGuard.recordFailure(clientIp, false);
      }
      botLogger.warn('WEBHOOK', `Rejected webhook request from ${clientIp}: ${auth.error}`);
      res.status(auth.status).json({ ok: false, error: auth.error });
      return;
    }
    webhookBruteGuard.recordSuccess(clientIp);

    try {
      const payload = (req.body || {}) as WebhookPayload;
      const result = await engine.handleWebhook(payload);
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook processing failed';
      botLogger.error('WEBHOOK', `Webhook error: ${msg}`);
      const statusCode = msg.startsWith('Invalid ') ? 400 : 500;
      res.status(statusCode).json({ ok: false, error: msg });
    }
  });

  // Resume Endpoint (accepts Admin Bearer token OR WEBHOOK_SECRET for CLI/cURL automation)
  app.post('/resume', async (req: Request, res: Response) => {
    const hasBearer = verifySessionToken(extractBearer(req));
    if (!hasBearer) {
      const clientIp = getClientIp(req);
      const guard = webhookBruteGuard.checkAllowed(clientIp, false);
      if (!guard.allowed) {
        res.setHeader('Retry-After', String(guard.retryAfterSeconds));
        res.status(429).json({ ok: false, error: guard.reason, retryAfterSeconds: guard.retryAfterSeconds });
        return;
      }
      const webhookAuth = verifyWebhookSecret(req);
      if (!webhookAuth.ok) {
        webhookBruteGuard.recordFailure(clientIp, false);
        res.status(401).json({ ok: false, error: 'Provide a valid Bearer session token or webhook secret' });
        return;
      }
      webhookBruteGuard.recordSuccess(clientIp);
    }

    const resetLossCounter = req.body?.resetLossCounter !== false;
    const state = await engine.resumeBot(resetLossCounter);
    res.json({ ok: true, state });
  });

  // Auth status & bootstrap/login for the monitoring console
  app.get('/api/auth/status', (req: Request, res: Response) => {
    const envControlled = isEnvPasscodeSet();
    const configured = envControlled || hasClaimedAdminPasscode();
    const authenticated = verifySessionToken(extractBearer(req));
    res.json({ configured, envControlled, authenticated });
  });

  app.post('/api/auth/claim', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const guard = authBruteGuard.checkAllowed(clientIp, true);
    if (!guard.allowed) {
      res.setHeader('Retry-After', String(guard.retryAfterSeconds));
      res.status(429).json({ error: guard.reason, retryAfterSeconds: guard.retryAfterSeconds });
      return;
    }

    if (isEnvPasscodeSet() || hasClaimedAdminPasscode()) {
      res.status(409).json({ error: 'Operator passcode is already configured' });
      return;
    }
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (passcode.length < 8) {
      await sleepAuthDelay(350);
      res.status(400).json({ error: 'Passcode must be at least 8 characters' });
      return;
    }
    const claimed = claimAdminPasscode(passcode);
    if (!claimed) {
      res.status(409).json({ error: 'Operator passcode was already claimed' });
      return;
    }
    authBruteGuard.recordSuccess(clientIp);
    const session = createSessionToken();
    botLogger.info('SYSTEM', 'Initial operator passcode claimed via dashboard setup');
    res.json({ ok: true, ...session });
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const guard = authBruteGuard.checkAllowed(clientIp, true);
    if (!guard.allowed) {
      res.setHeader('Retry-After', String(guard.retryAfterSeconds));
      res.status(429).json({ error: guard.reason, retryAfterSeconds: guard.retryAfterSeconds });
      return;
    }

    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (!passcode) {
      res.status(400).json({ error: 'Passcode is required' });
      return;
    }

    let valid = false;
    if (isEnvPasscodeSet()) {
      valid = timingSafeMatch(passcode, process.env.ADMIN_PASSCODE!.trim());
    } else if (hasClaimedAdminPasscode()) {
      valid = verifyClaimedAdminPasscode(passcode);
    } else {
      res.status(400).json({ error: 'Operator passcode has not been configured yet' });
      return;
    }

    if (!valid) {
      await sleepAuthDelay(350);
      const failure = authBruteGuard.recordFailure(clientIp, true);
      botLogger.warn(
        'SYSTEM',
        failure.locked
          ? `Blocked passcode login attempts from ${clientIp} for ${failure.retryAfterSeconds}s after repeated failures`
          : `Failed passcode login attempt from ${clientIp} (${failure.remainingAttempts} left before lockout)`
      );
      if (failure.locked) {
        res.setHeader('Retry-After', String(failure.retryAfterSeconds));
        res.status(429).json({
          error: `Too many wrong passcodes. Login locked for ${failure.retryAfterSeconds}s.`,
          retryAfterSeconds: failure.retryAfterSeconds,
        });
        return;
      }
      res.status(401).json({
        error: `Incorrect passcode (${failure.remainingAttempts} attempt${failure.remainingAttempts === 1 ? '' : 's'} remaining before temporary lock).`,
        remainingAttempts: failure.remainingAttempts,
      });
      return;
    }

    authBruteGuard.recordSuccess(clientIp);
    const session = createSessionToken();
    res.json({ ok: true, ...session });
  });

  async function buildStatusPayload() {
    const state = engine.getState();
    const liveInfo = engine.getLiveMarketInfo();
    let livePrice: number | null = liveInfo.livePrice;
    let priceError: string | null = null;
    let symbolFilters = null;
    let wallet = null;

    try {
      const [filters, indicator, fetchedPrice, fetchedWallet, news] = await Promise.all([
        binanceClient.getSymbolFilters(state.symbol, state.marketType),
        engine.refreshIndicatorPreview(),
        livePrice === null
          ? state.marketType === 'FUTURES'
            ? binanceClient.getFuturesTickerPrice(state.symbol, state.paperDryRun)
            : binanceClient.getTickerPrice(state.symbol)
          : Promise.resolve(livePrice),
        binanceClient.getWalletBalance(state.marketType, state.paperDryRun).catch(() => null),
        engine.getLiveNewsSnapshot().catch(() => null),
      ]);
      livePrice = fetchedPrice;
      symbolFilters = filters;
      wallet = fetchedWallet;

      return {
        state,
        openSummary: engine.getOpenPositionsSummary(),
        indicator: indicator || engine.getIndicatorSnapshot(),
        wallet,
        news,
        market: {
          symbol: state.symbol,
          livePrice,
          priceError,
          streamConnected: liveInfo.streamConnected,
          lastTickAt: liveInfo.lastTickAt,
          filters: symbolFilters,
        },
        environment: {
          executionMode: binanceClient.getExecutionMode(state.paperDryRun, state.marketType),
          binanceBaseUrl:
            state.marketType === 'FUTURES' ? binanceClient.getFuturesBaseUrl() : binanceClient.getBaseUrl(),
          hasBinanceCredentials: binanceClient.hasCredentials(state.marketType),
          hasWebhookSecret: Boolean((process.env.WEBHOOK_SECRET || '').trim()),
          uptimeSeconds: Math.floor(process.uptime()),
          nodeVersion: process.version,
        },
        logs: botLogger.getRecent(80),
      };
    } catch (err) {
      priceError = err instanceof Error ? err.message : 'Unable to reach Binance ticker API';
    }

    return {
      state,
      openSummary: engine.getOpenPositionsSummary(),
      indicator: engine.getIndicatorSnapshot(),
      wallet: await binanceClient.getWalletBalance(state.marketType, state.paperDryRun).catch(() => null),
      news: engine.getNewsEventSnapshot(),
      market: {
        symbol: state.symbol,
        livePrice,
        priceError,
        streamConnected: liveInfo.streamConnected,
        lastTickAt: liveInfo.lastTickAt,
        filters: symbolFilters,
      },
      environment: {
        executionMode: binanceClient.getExecutionMode(state.paperDryRun, state.marketType),
        binanceBaseUrl:
          state.marketType === 'FUTURES' ? binanceClient.getFuturesBaseUrl() : binanceClient.getBaseUrl(),
        hasBinanceCredentials: binanceClient.hasCredentials(state.marketType),
        hasWebhookSecret: Boolean((process.env.WEBHOOK_SECRET || '').trim()),
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
      },
      logs: botLogger.getRecent(80),
    };
  }

  // Protected Monitoring & Control APIs
  app.get('/api/status', requireAdminAuth, async (_req: Request, res: Response) => {
    const payload = await buildStatusPayload();
    res.json(payload);
  });

  // Real-time 0ms Server-Sent Events Stream (Bearer-protected)
  app.get('/api/stream', requireAdminAuth, async (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let flushing = false;
    let queued = false;

    const pushFrame = async () => {
      if (closed) return;
      if (flushing) {
        queued = true;
        return;
      }
      flushing = true;
      try {
        const state = engine.getState();
        const liveInfo = engine.getLiveMarketInfo();
        const snapshot = engine.getIndicatorSnapshot();
        const [filters, wallet, news] = await Promise.all([
          binanceClient.getSymbolFilters(state.symbol, state.marketType).catch(() => null),
          binanceClient.getWalletBalance(state.marketType, state.paperDryRun).catch(() => null),
          engine.getLiveNewsSnapshot().catch(() => null),
        ]);
        if (closed) return;

        const payload = {
          state,
          openSummary: engine.getOpenPositionsSummary(),
          indicator: snapshot,
          wallet,
          news,
          market: {
            symbol: state.symbol,
            livePrice: liveInfo.livePrice,
            priceError: null,
            streamConnected: liveInfo.streamConnected,
            lastTickAt: liveInfo.lastTickAt,
            filters,
          },
          environment: {
            executionMode: binanceClient.getExecutionMode(state.paperDryRun, state.marketType),
            binanceBaseUrl:
              state.marketType === 'FUTURES' ? binanceClient.getFuturesBaseUrl() : binanceClient.getBaseUrl(),
            hasBinanceCredentials: binanceClient.hasCredentials(state.marketType),
            hasWebhookSecret: Boolean((process.env.WEBHOOK_SECRET || '').trim()),
            uptimeSeconds: Math.floor(process.uptime()),
            nodeVersion: process.version,
          },
          logs: botLogger.getRecent(80),
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // ignore transient stream write errors
      } finally {
        flushing = false;
        if (queued && !closed) {
          queued = false;
          void pushFrame();
        }
      }
    };

    const onChange = () => {
      void pushFrame();
    };

    engine.on('change', onChange);
    // Initial full snapshot immediately
    const initial = await buildStatusPayload();
    if (!closed) {
      res.write(`data: ${JSON.stringify(initial)}\n\n`);
    }

    const heartbeat = setInterval(() => {
      if (!closed) {
        res.write(': heartbeat\n\n');
      }
    }, 20000);

    req.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      engine.off('change', onChange);
    });
  });

  app.post('/api/bot/start', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const result = await engine.startBot();
      res.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start bot';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/bot/stop', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const result = await engine.stopBot();
      res.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to stop bot';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/bot/toggle-pause', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const state = await engine.togglePause();
      res.json({ ok: true, state });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to toggle pause state';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/bot/reset', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const state = await engine.resetBot();
      res.json({ ok: true, state });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to reset bot state';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/bot/clear-history', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const state = await engine.clearTradeHistory();
      res.json({ ok: true, state });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to clear trade history';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/bot/reset-risk-guard', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const state = await engine.resetRiskGuard();
      res.json({ ok: true, state });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to reset autonomous risk guard';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/resume', requireAdminAuth, async (req: Request, res: Response) => {
    const resetLossCounter = req.body?.resetLossCounter !== false;
    const state = await engine.resumeBot(resetLossCounter);
    res.json({ ok: true, state });
  });

  app.post('/api/config', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const patch = (req.body || {}) as ConfigUpdatePayload;
      const state = await engine.updateConfig(patch);
      res.json({ ok: true, state });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid configuration';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/close-position', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol.trim().toUpperCase() : undefined;
      const closeAll = req.body?.closeAll === true;
      const trade = await engine.manualClosePosition(symbol || undefined, closeAll);
      res.json({ ok: true, trade, state: engine.getState() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to close position';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/simulate-webhook', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const payload = (req.body || {}) as WebhookPayload;
      const result = await engine.handleWebhook({
        action: payload.action,
        symbol: payload.symbol,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook test failed';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  // Frontend serving (Vite dev middleware in dev, static dist/ in production)
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Production bundle not found. Run npm run build first.');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  return app;
}

const app = await createApp();
const server = app.listen(PORT, '0.0.0.0', () => {
  botLogger.info('SYSTEM', `Binance Trading Bot server listening on http://0.0.0.0:${PORT}`);
});

function gracefulShutdown(signal: string): void {
  botLogger.info('SYSTEM', `Received ${signal}; shutting down gracefully...`);
  engine.stop();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
