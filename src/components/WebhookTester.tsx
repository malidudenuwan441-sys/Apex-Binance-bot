import { useEffect, useState } from 'react';
import { Check, Copy, Send } from 'lucide-react';
import type { StatusResponse } from '../types';

interface WebhookTesterProps {
  token: string;
  status: StatusResponse;
  onSignalComplete: () => Promise<void>;
}

export function WebhookTester({ token, status, onSignalComplete }: WebhookTesterProps) {
  const [action, setAction] = useState<'BUY' | 'SELL'>('BUY');
  const [symbol, setSymbol] = useState(status.state.symbol);
  const [sending, setSending] = useState(false);
  const [responseJson, setResponseJson] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setSymbol(status.state.symbol);
  }, [status.state.symbol]);

  const webhookUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/webhook` : 'https://your-vps-domain/webhook';

  const tradingViewTemplate = JSON.stringify(
    {
      secret: 'YOUR_WEBHOOK_SECRET',
      action: '{{strategy.order.action}}',
      symbol: '{{ticker}}',
    },
    null,
    2
  );

  const curlExample = `curl -X POST ${webhookUrl} \\
  -H "Content-Type: application/json" \\
  -d '{"secret":"YOUR_WEBHOOK_SECRET","action":"${action}","symbol":"${symbol.toUpperCase()}"}'`;

  async function copyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // ignore clipboard failures
    }
  }

  async function handleSimulate(e: React.FormEvent) {
    e.preventDefault();
    setSending(true);
    setError(null);
    setResponseJson(null);

    try {
      const res = await fetch('/api/simulate-webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action,
          symbol: symbol.trim().toUpperCase(),
        }),
      });
      const data = await res.json();
      setResponseJson(JSON.stringify(data, null, 2));
      if (!res.ok) {
        setError(data.error || 'Signal failed');
      } else {
        await onSignalComplete();
      }
    } catch {
      setError('Failed to send signal to backend.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Interactive Signal Simulator */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Webhook Loop Tester</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
            Triggers the server-side TradingEngine directly using your authenticated session. Current mode:{' '}
            <span className="font-mono font-medium text-slate-700 dark:text-slate-200">{status.environment.executionMode}</span>.
            {!status.environment.hasBinanceCredentials && !status.state.paperDryRun && (
              <span className="text-amber-700 dark:text-amber-400">
                {' '}
                Enable Paper Dry-Run in Settings if testing without Binance API keys.
              </span>
            )}
          </p>

          <form onSubmit={handleSimulate} className="mt-5 space-y-4">
            <div>
              <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Signal Action</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setAction('BUY')}
                  className={`py-2 px-4 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
                    action === 'BUY'
                      ? 'bg-emerald-700 text-white border-emerald-700'
                      : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  BUY
                </button>
                <button
                  type="button"
                  onClick={() => setAction('SELL')}
                  className={`py-2 px-4 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
                    action === 'SELL'
                      ? 'bg-red-600 text-white border-red-600'
                      : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  SELL
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="test-symbol" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Binance {status.state.marketType === 'FUTURES' ? 'Futures' : 'Spot'} Symbol
              </label>
              <input
                id="test-symbol"
                type="text"
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.toUpperCase())}
                placeholder="BTCUSDT"
                required
                className="w-full px-3.5 py-2 text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:focus:ring-slate-400"
              />
            </div>

            <button
              type="submit"
              disabled={sending}
              className="inline-flex items-center justify-center gap-2 w-full py-2.5 px-4 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 transition-colors cursor-pointer rounded-lg"
            >
              <Send className="w-3.5 h-3.5" />
              {sending ? 'Executing...' : `Send ${action} Signal`}
            </button>
          </form>

          {error && (
            <div role="alert" className="mt-4 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg p-3">
              {error}
            </div>
          )}

          {responseJson && (
            <div className="mt-4">
              <div className="text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">Engine Response</div>
              <pre className="p-3.5 bg-slate-900 dark:bg-slate-950 text-slate-100 border border-slate-800 rounded-lg text-xs font-mono overflow-x-auto max-h-64">
                {responseJson}
              </pre>
            </div>
          )}
        </div>

        {/* TradingView Alert Payload Templates */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">TradingView Alert Setup</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Paste the Webhook URL and JSON message template into your TradingView Alert configuration.
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Webhook Endpoint URL</span>
              <button
                type="button"
                onClick={() => copyText('url', webhookUrl)}
                className="inline-flex items-center gap-1 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              >
                {copiedKey === 'url' ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'url' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg font-mono text-xs text-slate-800 dark:text-slate-200 break-all">
              {webhookUrl}
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">TradingView Alert Message (JSON)</span>
              <button
                type="button"
                onClick={() => copyText('tv', tradingViewTemplate)}
                className="inline-flex items-center gap-1 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              >
                {copiedKey === 'tv' ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'tv' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="p-3.5 bg-slate-900 dark:bg-slate-950 text-slate-100 border border-slate-800 rounded-lg text-xs font-mono overflow-x-auto">
              {tradingViewTemplate}
            </pre>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5">
              For custom Pine Script indicators without strategy orders, send <code className="font-mono">"action": "BUY"</code> on your buy alert and <code className="font-mono">"action": "SELL"</code> on your sell alert.
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">External cURL Verification</span>
              <button
                type="button"
                onClick={() => copyText('curl', curlExample)}
                className="inline-flex items-center gap-1 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              >
                {copiedKey === 'curl' ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'curl' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="p-3.5 bg-slate-900 dark:bg-slate-950 text-slate-100 border border-slate-800 rounded-lg text-xs font-mono overflow-x-auto">
              {curlExample}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
