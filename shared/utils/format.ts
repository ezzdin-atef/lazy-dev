import { stripVTControlCharacters } from 'node:util';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Human readable byte count using binary multiples (1 KB = 1024 B), like rclone. */
export function formatBytes(bytes: number | null | undefined, decimals = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(decimals)} ${UNITS[unit]}`;
}

export function formatSpeed(bytesPerSecond: number | null | undefined): string {
  if (!bytesPerSecond || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '-';
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 4m 12s, 1h 02m 03s, 12s */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '-';
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${pad(m)}m ${pad(s)}s`;
  return `${s}s`;
}

export function formatDate(value: string | Date | undefined): string {
  if (!value) return '-';
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return '-';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const SIZE_RE = /^\s*(\d+(?:\.\d+)?)\s*([kmgtp]?)(i?b?)?\s*$/i;

/** Parse "64M", "1.5G", "512k", "100" (bytes) into a byte count. Returns null when invalid. */
export function parseSize(input: string): number | null {
  const m = SIZE_RE.exec(input);
  if (!m) return null;
  const num = Number(m[1]);
  const exp = ['', 'k', 'm', 'g', 't', 'p'].indexOf((m[2] ?? '').toLowerCase());
  return Math.round(num * 1024 ** exp);
}

/** Validates rclone SizeSuffix values such as 64M, 256Mi, 1G, 32k. */
export function isRcloneSize(input: string): boolean {
  return /^\d+(\.\d+)?([KMGTP]i?|[kmgtp]|B|b)?$/.test(input.trim()) || input.trim() === 'off';
}

/** Validates rclone Duration values such as 10s, 1m30s, 5m, 1h. */
export function isRcloneDuration(input: string): boolean {
  return /^(\d+(\.\d+)?(ns|us|µs|ms|s|m|h|d|w|M|y))+$/.test(input.trim()) || input.trim() === '0';
}

/** Validates rclone --bwlimit values: "10M", "off", or a timetable like "08:00,512k 19:00,off". */
export function isBwLimit(input: string): boolean {
  const v = input.trim();
  if (v === '' || v === 'off') return true;
  return v
    .split(/\s+/)
    .every((part) =>
      /^((\w{3}-)?\d{2}:\d{2},)?(\d+(\.\d+)?[BKMGTP]?i?|off)(:(\d+(\.\d+)?[BKMGTP]?i?|off))?$/i.test(part),
    );
}

/** Visible width of a terminal string: ignores ANSI codes and counts wide glyphs (emoji, CJK) as 2. */
export function displayWidth(text: string): number {
  const plain = stripVTControlCharacters(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0xfe0f || cp === 0x200d || (cp >= 0x300 && cp <= 0x36f)) continue;
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x2600 && cp <= 0x27bf && cp !== 0x2714 && cp !== 0x2716)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

/** Truncate a (possibly coloured) string to a visible width, adding an ellipsis. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (displayWidth(text) <= width) return text;
  const plain = stripVTControlCharacters(text);
  let out = '';
  let w = 0;
  for (const ch of plain) {
    const cw = displayWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** Truncate keeping the end of the string (useful for long paths). */
export function truncateStart(text: string, width: number): string {
  const plain = stripVTControlCharacters(text);
  if (displayWidth(plain) <= width) return plain;
  const chars = [...plain];
  let out = '';
  let w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i] ?? '';
    const cw = displayWidth(ch);
    if (w + cw > width - 1) break;
    out = ch + out;
    w += cw;
  }
  return `…${out}`;
}

export function padEnd(text: string, width: number): string {
  const w = displayWidth(text);
  return w >= width ? text : text + ' '.repeat(width - w);
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

export function pluralize(n: number, word: string, plural = `${word}s`): string {
  return `${formatCount(n)} ${n === 1 ? word : plural}`;
}
