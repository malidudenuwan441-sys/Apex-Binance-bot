import { useEffect, useState } from 'react';
import { Lock, ShieldAlert, ShieldCheck } from 'lucide-react';

interface AuthGateProps {
  configured: boolean;
  envControlled: boolean;
  onAuthenticated: (token: string) => void;
}

export function AuthGate({ configured, envControlled, onAuthenticated }: AuthGateProps) {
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
    <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
            {configured ? <Lock className="w-5 h-5" /> : <ShieldCheck className="w-5 h-5" />}
          </div>
          <div>
            <h1 className="text-lg font-semibold text-slate-900">
              {configured ? 'Operator Sign In' : 'Claim Operator Access'}
            </h1>
            <p className="text-xs text-slate-500">
              ApexBinance Signal Bot · {envControlled ? 'Protected by ADMIN_PASSCODE' : 'Local Operator Console'}
            </p>
          </div>
        </div>

        {!configured && (
          <p className="text-sm text-slate-600 leading-relaxed mb-6">
            No <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">ADMIN_PASSCODE</code> is set in
            environment variables yet. Create an operator passcode to lock this console before connecting keys or
            webhooks.
          </p>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="operator-passcode" className="block text-xs font-medium text-slate-700 mb-1.5">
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
              className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900 focus:border-slate-900 disabled:bg-slate-100"
            />
          </div>

          {!configured && (
            <div>
              <label htmlFor="confirm-passcode" className="block text-xs font-medium text-slate-700 mb-1.5">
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
                className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900 focus:border-slate-900 disabled:bg-slate-100"
              />
            </div>
          )}

          {lockedSeconds > 0 && (
            <div
              role="alert"
              className="flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5"
            >
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
              <span>
                Security lockout active: wait{' '}
                <strong className="font-mono tabular-nums">{lockedSeconds}s</strong> before trying again.
              </span>
            </div>
          )}

          {error && lockedSeconds === 0 && (
            <div role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2.5">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || lockedSeconds > 0}
            className="w-full py-2.5 px-4 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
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

        <p className="mt-5 text-[11px] text-slate-400 text-center">
          Protected with brute-force IP lockout &amp; rate limiting
        </p>
      </div>
    </div>
  );
}
