// Small shared helpers: identifier/literal quoting, formatting and console output.

import { readFileSync } from 'node:fs';

export const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';
export const ql = (s) => "'" + String(s).replace(/'/g, "''") + "'";
export const qn = (schema, name) => `${qi(schema)}.${qi(name)}`;

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// ---- colors (off when not a terminal, or with NO_COLOR; FORCE_COLOR turns them on) ----
const env = process.env;
const useColor = env.FORCE_COLOR ? env.FORCE_COLOR !== '0' : !!process.stdout.isTTY && !env.NO_COLOR && env.TERM !== 'dumb';
const paint = (open, close) => (s) => (useColor ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));
export const c = {
  bold: paint(1, 22),
  dim: paint(2, 22),
  red: paint(31, 39),
  green: paint(32, 39),
  yellow: paint(33, 39),
  cyan: paint(36, 39),
  magenta: paint(35, 39),
};

// ---- formatting ----
export const plural = (n, word, suffix = 's') => `${fmtNum(n)} ${word}${n === 1 ? '' : suffix}`;
export const fmtNum = (n) => Number(n).toLocaleString('en-US');

export function fmtDuration(ms) {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i++;
  }
  return `${bytes.toFixed(i ? 1 : 0)} ${units[i]}`;
}

// ---- output ----
// Every line has a 5-char label column so messages line up:
//   ==> Step title                          12:03:04
//       - info
//    ok done
//  warn something odd
// error it broke
const ts = () => new Date().toTimeString().slice(0, 8);
const label = (text, color) => color(text.padStart(5));

export const log = {
  step: (m) => console.log(`\n${c.cyan(c.bold('==>'))} ${c.bold(m)} ${c.dim(ts())}`),
  info: (m) => console.log(`${label('-', c.dim)} ${m}`),
  ok: (m) => console.log(`${label('ok', c.green)} ${m}`),
  warn: (m) => console.warn(`${label('warn', c.yellow)} ${m}`),
  error: (m) => console.error(`${label('error', c.red)} ${m}`),
  // Continuation line under the previous message (hints, file paths, ...)
  detail: (m) => console.log(`${' '.repeat(6)}${c.dim(m)}`),
};

export function banner(subtitle) {
  console.log(`\n${c.bold(c.cyan('pg-migrate'))} ${c.dim(`v${VERSION}`)}  ${c.dim(subtitle)}`);
}

// Section heading used by the wizard and the summary:  -- Title ------------  hint
export function section(title, hint) {
  const line = `-- ${title} `.padEnd(40, '-');
  console.log(`\n${c.magenta(c.bold(line))}${hint ? `  ${c.dim(hint)}` : ''}`);
}

// Aligned "key  value" rows. Rows with an empty key continue the previous value.
export function table(rows) {
  const width = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) console.log(`  ${c.dim(k.padEnd(width))}  ${v}`);
}
