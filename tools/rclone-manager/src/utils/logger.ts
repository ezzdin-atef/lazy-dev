import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';
const ORDER: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

/** Replace anything that looks like a credential in free text. Defence in depth: we never pass secrets around in text. */
export function redact(text: string): string {
  return text
    .replace(/((?:pass|password|secret|token|key_pem|key_file_pass)\s*[=:]\s*)("[^"]*"|\S+)/gi, '$1***')
    .replace(/(Authorization:\s*\w+\s+)\S+/gi, '$1***')
    .replace(/(RCLONE_CONFIG_PASS=)\S+/g, '$1***');
}

/** Append-only file logger. Output never goes to the terminal, so it cannot disturb the UI. */
class Logger {
  private file: string | undefined;
  private level: LogLevel = 'info';

  configure(dir: string, level: LogLevel): void {
    this.level = level;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.file = path.join(dir, 'rclone-manager.log');
      this.rotate();
    } catch {
      this.file = undefined;
    }
  }

  get path(): string | undefined {
    return this.file;
  }

  error(msg: string, extra?: unknown): void {
    this.write('error', msg, extra);
  }
  warn(msg: string, extra?: unknown): void {
    this.write('warn', msg, extra);
  }
  info(msg: string, extra?: unknown): void {
    this.write('info', msg, extra);
  }
  debug(msg: string, extra?: unknown): void {
    this.write('debug', msg, extra);
  }

  private write(level: LogLevel, msg: string, extra?: unknown): void {
    if (!this.file || ORDER[level] > ORDER[this.level]) return;
    let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
    if (extra !== undefined) {
      line += ` ${extra instanceof Error ? (extra.stack ?? extra.message) : JSON.stringify(extra)}`;
    }
    try {
      fs.appendFileSync(this.file, `${redact(line)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* logging must never break the app */
    }
  }

  private rotate(): void {
    if (!this.file) return;
    try {
      const { size } = fs.statSync(this.file);
      if (size > 5 * 1024 * 1024) fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      /* no file yet */
    }
  }
}

export const logger = new Logger();
