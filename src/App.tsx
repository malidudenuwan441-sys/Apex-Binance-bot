import { useCallback, useEffect, useState } from 'react';
import { Activity, LogOut, Moon, Server, Sun, Webhook } from 'lucide-react';
import { AuthGate } from './components/AuthGate';
import { OverviewPanel } from './components/OverviewPanel';
import { VpsDeployGuide } from './components/VpsDeployGuide';
import { WebhookTester } from './components/WebhookTester';
import { useTheme } from './theme';
import type { CandleTimeframe, StartBotResult, StatusResponse } from './types';

type ActiveTab = 'overview' | 'webhook' | 'deploy';

interface AuthState {
  loading: boolean;
  configured: boolean;
  envControlled: boolean;
  token: string | null;
}

export default function App() {
  const [auth, setAuth] = useState<AuthState>({
    loading: true,
    configured: false,
    envControlled: false,
    token: null,
  });
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const { theme, toggleTheme } = useTheme();

  useEffect(() => {
    let cancelled = false;
    async function checkAuthStatus() {
      try {
        const res = await fetch('/api/auth/status');
        const data = (await res.json()) as {
          configured: boolean;
          envControlled: boolean;
        };
        if (!cancelled) {
          setAuth({
            loading: false,
            configured: Boolean(data.configured),
            envControlled: Boolean(data.envControlled),
            token: null,
          });
        }
      } catch {
        if (!cancelled) {
          setAuth((prev) => ({ ...prev, loading: false }));
        }
      }
    }
    void checkAuthStatus();
    return () => {
      cancelled = true;
    };
  }, []);

  const fetchStatus = useCallback(async () => {
    if (!auth.token) {
      return;
    }
    try {
      const res = await fetch('/api/status', {
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      if (res.status === 401) {
        setAuth((prev) => ({ ...prev, token: null }));
        return;
      }
      if (!res.ok) {
        setStatusError('Unable to fetch bot status.');
        return;
      }
      const data = (await res.json()) as StatusResponse;
      setStatus(data);
      setStatusError(null);
    } catch {
      setStatusError('Connection to bot server interrupted.');
    }
  }, [auth.token]);

  // 0ms Real-Time Server-Sent Events stream backed by Binance WebSocket ticks
  useEffect(() => {
    if (!auth.token) {
      return;
    }

    let aborted = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const controller = new AbortController();

    async function connectStream() {
      try {
        const res = await fetch('/api/stream', {
          headers: { Authorization: `Bearer ${auth.token}` },
          signal: controller.signal,
        });

        if (res.status === 401) {
          setAuth((prev) => ({ ...prev, token: null }));
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error('Stream unavailable');
        }

        setStatusError(null);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const rawEvent = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const dataLines = rawEvent
              .split('\n')
              .filter((line) => line.startsWith('data: '))
              .map((line) => line.slice(6));

            if (dataLines.length > 0) {
              try {
                const parsed = JSON.parse(dataLines.join('\n')) as StatusResponse;
                setStatus(parsed);
                setStatusError(null);
              } catch {
                // ignore partial/malformed frame
              }
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      } catch {
        if (!aborted) {
          void fetchStatus();
        }
      }

      if (!aborted) {
        reconnectTimer = setTimeout(() => {
          void connectStream();
        }, 1000);
      }
    }

    void connectStream();

    return () => {
      aborted = true;
      controller.abort();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
      }
    };
  }, [auth.token, fetchStatus]);

  async function handleStartBot() {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/bot/start', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      const data = (await res.json()) as Partial<StartBotResult> & { error?: string };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to start bot');
      } else if (data.actionSummary) {
        setActionBanner(data.actionSummary);
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleStopBot() {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/bot/stop', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      const data = (await res.json()) as {
        closedTrade?: { symbol?: string; positionSide?: string; pnlUsdt?: number } | null;
        closedTrades?: Array<{ symbol?: string; positionSide?: string; pnlUsdt?: number }>;
        error?: string;
      };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to stop bot');
      } else if (data.closedTrades && data.closedTrades.length > 1) {
        const net = data.closedTrades.reduce((acc, t) => acc + Number(t.pnlUsdt ?? 0), 0);
        setActionBanner(
          `Bot stopped and closed ${data.closedTrades.length} positions (${net >= 0 ? '+' : ''}${net.toFixed(3)} USDT net).`
        );
      } else if (data.closedTrade) {
        const pnl = Number(data.closedTrade.pnlUsdt ?? 0);
        setActionBanner(
          `Bot stopped and closed ${data.closedTrade.symbol || ''} ${data.closedTrade.positionSide || 'open'} position (${pnl >= 0 ? '+' : ''}${pnl.toFixed(3)} USDT net).`
        );
      } else {
        setActionBanner('Bot stopped cleanly. No open position.');
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleTogglePause() {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/bot/toggle-pause', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      const data = (await res.json()) as { state?: { paused: boolean }; error?: string };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to toggle pause');
      } else if (data.state) {
        setActionBanner(
          data.state.paused
            ? 'Bot paused: new entries blocked (real-time SL/TP stays active).'
            : 'Bot resumed: autonomous engine watching live stream.'
        );
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleResetBot() {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/bot/reset', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to reset bot');
      } else {
        setActionBanner('Bot reset complete: locks, stuck state & logs cleared (PnL, daily guard & trade ledger preserved).');
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleClearHistory() {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/bot/clear-history', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to clear trade history');
      } else {
        setActionBanner('Trade history cleared: closed trade ledger & cumulative PnL counters reset.');
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleResetRiskGuard() {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/bot/reset-risk-guard', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to reset autonomous risk guard');
      } else {
        setActionBanner('Autonomous Risk Guard reset: consecutive losses & daily PnL cap cleared.');
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleResume() {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    try {
      await fetch('/api/resume', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ resetLossCounter: true }),
      });
      setActionBanner('Bot resumed and consecutive loss counter reset.');
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleManualClose(symbol?: string, closeAll = false) {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/close-position', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ symbol, closeAll }),
      });
      const data = (await res.json()) as {
        trade?: { symbol?: string; pnlUsdt?: number };
        error?: string;
      };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to close position');
      } else if (closeAll) {
        setActionBanner('Closed all active open positions at market price.');
      } else if (data.trade) {
        const pnl = Number(data.trade.pnlUsdt ?? 0);
        setActionBanner(
          `Closed ${data.trade.symbol || symbol || 'open'} position (${pnl >= 0 ? '+' : ''}${pnl.toFixed(3)} USDT net).`
        );
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleUpdateConfig(patch: {
    symbol?: string;
    timeframe?: CandleTimeframe;
    quoteAmountUsdt?: number;
    leverage?: number;
    autoRotateCoins?: boolean;
    newsEventTradingEnabled?: boolean;
    watchlistSymbols?: string[];
    maxDailyLossUsdt?: number;
    maxOpenPositions?: number;
  }) {
    if (!auth.token) {
      return;
    }
    setActionLoading(true);
    setStatusError(null);
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify(patch),
      });
      const data = (await res.json()) as {
        state?: {
          symbol: string;
          timeframe: CandleTimeframe;
          quoteAmountUsdt: number;
          leverage: number;
          autoRotateCoins?: boolean;
          newsEventTradingEnabled?: boolean;
          maxDailyLossUsdt?: number;
          maxOpenPositions?: number;
        };
        error?: string;
      };
      if (!res.ok) {
        setStatusError(data.error || 'Failed to update trade settings');
      } else if (data.state) {
        const dailyCapLabel =
          data.state.maxDailyLossUsdt !== undefined
            ? ` · Daily Loss Max $${Number(data.state.maxDailyLossUsdt).toFixed(2)}`
            : '';
        const maxOpenLabel =
          data.state.maxOpenPositions !== undefined
            ? ` · Max ${data.state.maxOpenPositions} Open`
            : '';
        setActionBanner(
          `${data.state.symbol} (${data.state.timeframe}) · ${data.state.quoteAmountUsdt} USDT margin · ${data.state.leverage}x (${(data.state.quoteAmountUsdt * data.state.leverage).toFixed(2)} USDT order)${dailyCapLabel}${maxOpenLabel} · Auto-Rotate ${data.state.autoRotateCoins ? 'ON' : 'OFF'} · News/Event ${data.state.newsEventTradingEnabled !== false ? 'ON' : 'OFF'}`
        );
      }
      await fetchStatus();
    } finally {
      setActionLoading(false);
    }
  }

  if (auth.loading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-[#0b0f17] flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
        Connecting to bot server...
      </div>
    );
  }

  if (!auth.token) {
    return (
      <AuthGate
        configured={auth.configured}
        envControlled={auth.envControlled}
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={(token) =>
          setAuth((prev) => ({ ...prev, configured: true, token }))
        }
      />
    );
  }

  const navItems: Array<{ id: ActiveTab; label: string; icon: typeof Activity }> = [
    { id: 'overview', label: 'Overview', icon: Activity },
    { id: 'webhook', label: 'Webhook & Signals', icon: Webhook },
    { id: 'deploy', label: 'Oracle VPS Guide', icon: Server },
  ];

  const activeTitle =
    activeTab === 'overview'
      ? 'Autonomous Bot Console'
      : activeTab === 'webhook'
        ? 'TradingView Webhook'
        : 'Oracle Cloud VPS Setup';

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-[#0b0f17] text-slate-900 dark:text-slate-100 flex flex-col lg:flex-row transition-colors duration-150">
      {/* Sidebar Navigation (240px on desktop) */}
      <aside className="w-full lg:w-60 bg-white dark:bg-slate-900 border-b lg:border-b-0 lg:border-r border-slate-200 dark:border-slate-800 shrink-0 flex flex-col justify-between">
        <div>
          <div className="h-16 px-5 flex items-center border-b border-slate-200 dark:border-slate-800">
            <span className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap">
              ApexBinance
            </span>
          </div>

          <nav aria-label="Primary" className="p-3 flex lg:flex-col gap-1 overflow-x-auto">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`flex items-center gap-2.5 px-3 py-2 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="hidden lg:block p-4 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
          {status ? (
            <div className="space-y-1">
              <div className="font-medium text-slate-700 dark:text-slate-200">
                {status.environment.executionMode} · {status.state.symbol}
              </div>
              <div className="font-mono tabular-nums">
                {(() => {
                  const openList = status.state.openPositions ?? [];
                  const openCount = openList.length > 0 ? openList.length : status.state.inPosition ? 1 : 0;
                  const maxOpen = status.state.maxOpenPositions ?? 3;
                  if (!status.state.botRunning) return 'Status: Stopped';
                  if (status.state.paused) return 'Status: Paused';
                  if (openCount > 1) return `Status: ${openCount}/${maxOpen} Open`;
                  if (openCount === 1) return `Status: ${openList[0]?.positionSide || status.state.positionSide || 'LONG'} Open`;
                  return 'Status: Autonomous';
                })()}
              </div>
              <div className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                {status.market.streamConnected ? 'WS Feed: 0ms Live' : 'WS Feed: Syncing'}
              </div>
            </div>
          ) : (
            <div>Loading runtime...</div>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 px-4 sm:px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2 text-sm min-w-0">
            <span className="text-slate-400 dark:text-slate-500">Console</span>
            <span className="text-slate-300 dark:text-slate-600">/</span>
            <h1 className="font-semibold text-slate-900 dark:text-slate-100 truncate">{activeTitle}</h1>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              {theme === 'dark' ? <Sun className="w-3.5 h-3.5 text-amber-400" /> : <Moon className="w-3.5 h-3.5" />}
              <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setAuth((prev) => ({ ...prev, token: null }));
                setStatus(null);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              Lock
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto">
          {statusError && (
            <div role="alert" className="mb-6 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3">
              {statusError}
            </div>
          )}

          {!status ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8 space-y-4">
              <div className="h-5 w-48 bg-slate-100 dark:bg-slate-800 rounded" />
              <div className="h-24 w-full bg-slate-100 dark:bg-slate-800 rounded" />
            </div>
          ) : (
            <>
              {activeTab === 'overview' && (
                <OverviewPanel
                  status={status}
                  theme={theme}
                  actionBanner={actionBanner}
                  onStart={handleStartBot}
                  onStop={handleStopBot}
                  onTogglePause={handleTogglePause}
                  onReset={handleResetBot}
                  onClearHistory={handleClearHistory}
                  onResetRiskGuard={handleResetRiskGuard}
                  onResume={handleResume}
                  onManualClose={handleManualClose}
                  onUpdateConfig={handleUpdateConfig}
                  onRefresh={fetchStatus}
                  actionLoading={actionLoading}
                />
              )}
              {activeTab === 'webhook' && (
                <WebhookTester
                  token={auth.token}
                  status={status}
                  onSignalComplete={fetchStatus}
                />
              )}
              {activeTab === 'deploy' && <VpsDeployGuide />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
