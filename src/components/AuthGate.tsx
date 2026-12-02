import { useEffect, useState } from 'react';
import { Lock, Moon, ShieldAlert, ShieldCheck, Sun } from 'lucide-react';
import type { ThemeMode } from '../theme';

interface AuthGateProps {
  configured: boolean;
  envControlled: boolean;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onAuthenticated: (token: string) => void;
}

export function AuthGate({ configured, envControlled, theme, onToggleTheme, onAuthenticated }: AuthGateProps) {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockedSeconds, setLockedSeconds] = useState(0);

  useEffect(() => {
    if (lockedSeconds <= 0) {
      return;
    }
    const timer = setInterval(() => {
      setLockedSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [lockedSeconds]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (lockedSeconds > 0) {
      return;
    }
    setError(null);

    if (!configured && passcode.trim().length < 8) {
      setError('Choose a passcode of at least 8 characters.');
      return;
    }
    if (!configured && passcode !== confirmPasscode) {
      setError('Passcodes do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = configured ? '/api/auth/login' : '/api/auth/claim';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: passcode.trim() }),
      });
      const data = (await res.json()) as {
        token?: string;
        error?: string;
        retryAfterSeconds?: number;
      };
      if (typeof data.retryAfterSeconds === 'number' && data.retryAfterSeconds > 0) {
        setLockedSeconds(Math.ceil(data.retryAfterSeconds));
      }
      if (!res.ok || !data.token) {
        setError(data.error || 'Authentication failed.');
        return;
      }
      setPasscode('');
      onAuthenticated(data.token);
    } catch {
      setError('Unable to reach server. Verify the Express backend is running.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-[#0b0f17] text-slate-900 dark:text-slate-100 flex items-center justify-center px-4 py-12 transition-colors duration-150">
      <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8">
        <div className="flex items-start justify-between gap-3 mb-6">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 flex items-center justify-center shrink-0">
              {configured ? <Lock className="w-5 h-5" /> : <ShieldCheck className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100 truncate">
                {configured ? 'Operator Sign In' : 'Claim Operator Access'}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                ApexBinance Signal Bot · {envControlled ? 'Protected by ADMIN_PASSCODE' : 'Local Operator Console'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5 text-amber-400" /> : <Moon className="w-3.5 h-3.5" />}
            <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
          </button>
        </div>

        {!configured && (
          <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed mb-6">
            No <code className="font-mono text-xs bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded">ADMIN_PASSCODE</code> is set in
            environment variables yet. Create an operator passcode to lock this console before connecting keys or
            webhooks.
          </p>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="operator-passcode" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              {configured ? 'Operator Passcode' : 'New Operator Passcode (min 8 chars)'}
            </label>
            <input
              id="operator-passcode"
              type="password"
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder="Enter passcode"
              autoComplete={configured ? 'current-password' : 'new-password'}
              disabled={lockedSeconds > 0}
              required
              className="w-full px-3.5 py-2.5 text-sm bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:focus:ring-slate-400 focus:border-slate-900 dark:focus:border-slate-400 disabled:bg-slate-100 dark:disabled:bg-slate-800"
            />
          </div>

          {!configured && (
            <div>
              <label htmlFor="confirm-passcode" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Confirm Passcode
              </label>
              <input
                id="confirm-passcode"
                type="password"
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                placeholder="Re-enter passcode"
                autoComplete="new-password"
                disabled={lockedSeconds > 0}
                required
                className="w-full px-3.5 py-2.5 text-sm bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:focus:ring-slate-400 focus:border-slate-900 dark:focus:border-slate-400 disabled:bg-slate-100 dark:disabled:bg-slate-800"
              />
            </div>
          )}

          {lockedSeconds > 0 && (
            <div
              role="alert"
              className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg px-3 py-2.5"
            >
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" />
              <span>
                Security lockout active: wait{' '}
                <strong className="font-mono tabular-nums">{lockedSeconds}s</strong> before trying again.
              </span>
            </div>
          )}

          {error && lockedSeconds === 0 && (
            <div role="alert" className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2.5">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || lockedSeconds > 0}
            className="w-full py-2.5 px-4 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap rounded-lg"
          >
            {lockedSeconds > 0
              ? `Locked (${lockedSeconds}s)`
              : submitting
                ? 'Verifying...'
                : configured
                  ? 'Sign In to Console'
                  : 'Set Passcode & Open Console'}
          </button>
        </form>

        <p className="mt-5 text-[11px] text-slate-400 dark:text-slate-500 text-center">
          Protected with brute-force IP lockout &amp; rate limiting
        </p>
      </div>
    </div>
  );
}
