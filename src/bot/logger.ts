import crypto from 'node:crypto';
import type { LogCategory, LogEntry, LogLevel } from './types.ts';

const MAX_LOGS = 200;

class BotLogger {
  private entries: LogEntry[] = [];

  log(level: LogLevel, category: LogCategory, message: string): LogEntry {
    const entry: LogEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      level,
      category,
      message,
    };

    this.entries.unshift(entry);
    if (this.entries.length > MAX_LOGS) {
      this.entries.length = MAX_LOGS;
    }

    const line = `[${entry.timestamp}] [${level}] [${category}] ${message}`;
    if (level === 'ERROR') {
      console.error(line);
    } else if (level === 'WARN') {
      console.warn(line);
    } else {
      console.log(line);
    }

    return entry;
  }

  info(category: LogCategory, message: string): LogEntry {
    return this.log('INFO', category, message);
  }

  warn(category: LogCategory, message: string): LogEntry {
    return this.log('WARN', category, message);
  }

  error(category: LogCategory, message: string): LogEntry {
    return this.log('ERROR', category, message);
  }

  getRecent(limit = 100): LogEntry[] {
    return this.entries.slice(0, Math.max(1, Math.min(limit, MAX_LOGS)));
  }

  clear(): void {
    this.entries = [];
  }
}

export const botLogger = new BotLogger();
