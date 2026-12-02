import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface CommandBlockProps {
  id: string;
  title: string;
  description: string;
  code: string;
}

function CommandBlock({ title, description, code }: CommandBlockProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  }

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
      <div className="flex items-start justify-between gap-4 mb-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{description}</p>
        </div>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="mt-3 p-3.5 bg-slate-900 dark:bg-slate-950 text-slate-100 border border-slate-800 rounded-lg text-xs font-mono overflow-x-auto leading-relaxed">
        {code}
      </pre>
    </div>
  );
}

export function VpsDeployGuide() {
  return (
    <div className="space-y-6">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
          Oracle Cloud AMD VPS (Ubuntu 22.04 / 24.04) Deployment Checklist
        </h2>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
          This project is pre-configured with <code className="font-mono">ecosystem.config.cjs</code> for PM2 24/7
          process management, atomic <code className="font-mono">state.json</code> recovery, and Node 22 native
          TypeScript execution.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <CommandBlock
          id="step1"
          title="01. Install Node.js 22 LTS, PM2 & Nginx"
          description="Run on your Oracle Cloud Ubuntu AMD Micro instance."
          code={`sudo apt update && sudo apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs nginx certbot python3-certbot-nginx
sudo npm install -g pm2
node -v && pm2 -v`}
        />

        <CommandBlock
          id="step2"
          title="02. Configure .env & Build Production Bundle"
          description="Set Binance Spot Testnet first, verify orders, then switch BINANCE_BASE_URL to api.binance.com."
          code={`cp .env.example .env
nano .env
# Set BINANCE_API_KEY, BINANCE_API_SECRET, WEBHOOK_SECRET, ADMIN_PASSCODE
npm ci
npm run build`}
        />

        <CommandBlock
          id="step3"
          title="03. Start 24/7 with PM2 & Auto-Boot"
          description="Launches server.ts via ecosystem.config.cjs and persists startup across VPS reboots."
          code={`mkdir -p logs
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
# Run the sudo command printed by pm2 startup, then verify:
pm2 status && pm2 logs binance-signal-bot --lines 30`}
        />

        <CommandBlock
          id="step4"
          title="04. Open OCI Firewall & Enable HTTPS for TradingView"
          description="TradingView webhooks require standard ports 80/443. Open 80 & 443 in OCI VCN Security List too."
          code={`sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable

# Nginx reverse proxy (/etc/nginx/sites-available/binance-bot)
# proxy_pass http://127.0.0.1:3000;
sudo certbot --nginx -d bot.yourdomain.com`}
        />
      </div>
    </div>
  );
}
