// Live progress display for files transferred in parallel: one line per active file plus a total line,
// redrawn in place on a terminal. Without a terminal (CI, piped output) it prints a line per
// finished file and the overall percentage every 10%.

import { stripVTControlCharacters } from 'node:util';
import { formatBytes, formatDuration } from '#shared/utils/format.ts';
import { c } from './theme.ts';

const SPIN = ['|', '/', '-', '\\'];
const tty = (): boolean => !!process.stdout.isTTY;
const width = (): number => Math.max(40, (process.stdout.columns || 100) - 1);

// A wrapped line would break the in-place redraw, so long lines lose their colors and get cut.
function fit(line: string, max: number): string {
  const plain = stripVTControlCharacters(line);
  return plain.length <= max ? line : plain.slice(0, max - 3) + '...';
}

/** Cut the middle of a long name so both the folder start and the file name stay readable. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 5) return text.slice(0, max);
  const keep = max - 3;
  const head = Math.ceil(keep * 0.35);
  return text.slice(0, head) + '...' + text.slice(text.length - (keep - head));
}

function bar(ratio: number, size: number): string {
  const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const filled = Math.floor(r * size);
  let fill = '='.repeat(filled);
  if (filled > 0 && filled < size) fill = fill.slice(0, -1) + '>';
  return `${c.dim('[')}${r >= 1 ? c.ok(fill) : c.accent(fill)}${' '.repeat(size - filled)}${c.dim(']')}`;
}

const percent = (ratio: number): string => `${Math.floor(Math.max(0, Math.min(1, ratio || 0)) * 100)}%`.padStart(4);

/** Transfer rate over the last ~5 seconds. */
class SpeedMeter {
  private samples: Array<[time: number, bytes: number]> = [];

  add(time: number, bytes: number): void {
    this.samples.push([time, bytes]);
    while (this.samples.length > 2 && time - this.samples[0]![0] > 5000) this.samples.shift();
  }

  bytesPerSecond(): number {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!first || !last) return 0;
    const [t0, b0] = first;
    const [t1, b1] = last;
    return t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
  }
}

interface ActiveFile {
  name: string;
  size: number;
  done: number;
}

export class FileProgress {
  private readonly totalFiles: number;
  private readonly totalBytes: number;
  private readonly active = new Map<string, ActiveFile>();
  private readonly meter = new SpeedMeter();
  private readonly timer: NodeJS.Timeout;
  private doneFiles = 0;
  private failedFiles = 0;
  private bytes = 0;
  /** Lines of the live block that are on screen now. */
  private drawn = 0;
  private frame = 0;
  private lastStep = 0;
  private stopped = false;

  private readonly restoreCursor = (): void => {
    process.stdout.write('\x1b[?25h');
  };

  constructor(total: { files: number; bytes: number }) {
    this.totalFiles = total.files;
    this.totalBytes = total.bytes;
    if (tty()) {
      process.stdout.write('\x1b[?25l'); // hide the cursor while redrawing
      process.once('exit', this.restoreCursor);
    }
    this.timer = setInterval(() => this.tick(), 200);
    this.tick();
  }

  start(id: string, name: string, size: number): void {
    this.active.set(id, { name, size, done: 0 });
  }

  add(id: string, bytes: number): void {
    const file = this.active.get(id);
    if (file) file.done += bytes;
    this.bytes += bytes;
  }

  /** A retry starts the file over: take back the bytes counted so far. */
  reset(id: string): void {
    const f = this.active.get(id);
    if (!f) return;
    this.bytes -= f.done;
    f.done = 0;
  }

  /** `line` is printed above the live block. */
  end(id: string, ok: boolean, line?: string): void {
    this.active.delete(id);
    if (ok) this.doneFiles++;
    else this.failedFiles++;
    if (line) this.log(line);
  }

  /** Print a permanent line above the live block. */
  log(line: string): void {
    this.clear();
    process.stdout.write(`${line}\n`);
    this.draw();
  }

  stop(): void {
    if (this.stopped) return;
    this.tick();
    this.stopped = true;
    clearInterval(this.timer);
    this.clear();
    if (tty()) {
      this.restoreCursor();
      process.off('exit', this.restoreCursor);
    }
  }

  private tick(): void {
    if (this.stopped) return;
    this.meter.add(Date.now(), this.bytes);
    this.frame++;
    if (tty()) {
      this.clear();
      this.draw();
    } else {
      const step = Math.floor(this.ratio() * 10);
      if (step > this.lastStep) {
        this.lastStep = step;
        process.stdout.write(`  ... ${step * 10}%  ${formatBytes(this.bytes)} / ${formatBytes(this.totalBytes)}\n`);
      }
    }
  }

  private ratio(): number {
    if (this.totalBytes) return this.bytes / this.totalBytes;
    return this.totalFiles ? (this.doneFiles + this.failedFiles) / this.totalFiles : 1;
  }

  private clear(): void {
    if (!this.drawn) return;
    process.stdout.write(`\x1b[${this.drawn}F\x1b[0J`); // up N lines, clear to the end of screen
    this.drawn = 0;
  }

  private draw(): void {
    if (!tty() || this.stopped) return;
    const max = width();
    const nameWidth = Math.max(12, Math.min(50, max - 50));
    const room = Math.max(1, (process.stdout.rows || 24) - 4);
    const files = [...this.active.values()];
    const lines = files.slice(0, room).map((f, i) => {
      const r = f.size ? f.done / f.size : 0;
      const spin = c.accent(SPIN[(this.frame + i) % SPIN.length]!);
      const sizes = c.dim(`${formatBytes(f.done)} / ${formatBytes(f.size)}`);
      return fit(
        `   ${spin} ${shorten(f.name, nameWidth).padEnd(nameWidth)} ${bar(r, 16)} ${percent(r)}  ${sizes}`,
        max,
      );
    });
    if (files.length > room) lines.push(c.dim(`     ... and ${files.length - room} more`));
    lines.push(fit(this.totalLine(), max));
    process.stdout.write(lines.join('\n') + '\n');
    this.drawn = lines.length;
  }

  private totalLine(): string {
    const r = this.ratio();
    const rate = this.meter.bytesPerSecond();
    const left = this.totalBytes - this.bytes;
    const eta = rate > 0 && left > 0 ? formatDuration((left / rate) * 1000) : '--';
    const sep = c.dim(' | ');
    const failed = this.failedFiles ? c.err(`  ${this.failedFiles} failed`) : '';
    return (
      `   ${c.bold('Total')} ${bar(r, 26)} ${c.bold(percent(r))}  ` +
      `${formatBytes(this.bytes)} / ${formatBytes(this.totalBytes)}${sep}${formatBytes(rate)}/s${sep}ETA ${eta}${sep}` +
      `${this.doneFiles}/${this.totalFiles} files${failed}`
    );
  }
}
