// Live progress display for parallel downloads: one line per active file plus a total line,
// redrawn in place on a terminal. Without a terminal (CI, piped output) it prints a line per
// finished file and the overall percentage every 10%.

import { c, fmtBytes, fmtDuration } from './util.js';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SPIN = ['|', '/', '-', '\\'];
const tty = () => !!process.stdout.isTTY;
const width = () => Math.max(40, (process.stdout.columns || 100) - 1);

// A wrapped line would break the in-place redraw, so long lines lose their colors and get cut.
function fit(line, max = width()) {
  const plain = line.replace(ANSI, '');
  return plain.length <= max ? line : plain.slice(0, max - 3) + '...';
}

// Cut the middle of a long name so both the folder start and the file name stay readable.
export function shorten(text, max) {
  if (text.length <= max) return text;
  if (max <= 5) return text.slice(0, max);
  const keep = max - 3;
  const head = Math.ceil(keep * 0.35);
  return text.slice(0, head) + '...' + text.slice(text.length - (keep - head));
}

export function bar(ratio, size) {
  const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const filled = Math.floor(r * size);
  let fill = '='.repeat(filled);
  if (filled > 0 && filled < size) fill = fill.slice(0, -1) + '>';
  return `${c.dim('[')}${r >= 1 ? c.green(fill) : c.cyan(fill)}${' '.repeat(size - filled)}${c.dim(']')}`;
}

const pct = (ratio) => `${Math.floor(Math.max(0, Math.min(1, ratio || 0)) * 100)}%`.padStart(4);

// Transfer rate over the last ~5 seconds.
class Meter {
  samples = [];
  add(time, bytes) {
    this.samples.push([time, bytes]);
    while (this.samples.length > 2 && time - this.samples[0][0] > 5000) this.samples.shift();
  }
  rate() {
    if (this.samples.length < 2) return 0;
    const [t0, b0] = this.samples[0];
    const [t1, b1] = this.samples.at(-1);
    return t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
  }
}

export class Progress {
  constructor({ files, bytes }) {
    this.totalFiles = files;
    this.totalBytes = bytes;
    this.doneFiles = 0;
    this.failed = 0;
    this.bytes = 0;
    this.active = new Map(); // id -> { name, size, done }
    this.meter = new Meter();
    this.drawn = 0;
    this.frame = 0;
    this.lastStep = 0;
    this.stopped = false;
    this.restoreCursor = () => process.stdout.write('\x1b[?25h');
    if (tty()) {
      process.stdout.write('\x1b[?25l'); // hide the cursor while redrawing
      process.once('exit', this.restoreCursor);
    }
    this.timer = setInterval(() => this.tick(), 200);
    this.tick();
  }

  start(id, name, size) {
    this.active.set(id, { name, size, done: 0 });
  }

  add(id, n) {
    const f = this.active.get(id);
    if (f) f.done += n;
    this.bytes += n;
  }

  // A retry starts the file over: take back the bytes counted so far.
  reset(id) {
    const f = this.active.get(id);
    if (!f) return;
    this.bytes -= f.done;
    f.done = 0;
  }

  // line: message printed above the live block (null = nothing).
  end(id, line, { ok = true } = {}) {
    this.active.delete(id);
    if (ok) this.doneFiles++;
    else this.failed++;
    if (line) this.log(line);
  }

  // Print a permanent line above the live block.
  log(line) {
    this.clear();
    console.log(line);
    this.draw();
  }

  stop() {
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

  tick() {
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
        console.log(`  ... ${step * 10}%  ${fmtBytes(this.bytes)} / ${fmtBytes(this.totalBytes)}`);
      }
    }
  }

  ratio() {
    if (this.totalBytes) return this.bytes / this.totalBytes;
    return this.totalFiles ? (this.doneFiles + this.failed) / this.totalFiles : 1;
  }

  clear() {
    if (!this.drawn) return;
    process.stdout.write(`\x1b[${this.drawn}F\x1b[0J`); // up N lines, clear to the end of screen
    this.drawn = 0;
  }

  draw() {
    if (!tty() || this.stopped) return;
    const max = width();
    const nameWidth = Math.max(12, Math.min(50, max - 50));
    const room = Math.max(1, (process.stdout.rows || 24) - 4);
    const files = [...this.active.values()];
    const lines = files.slice(0, room).map((f, i) => {
      const r = f.size ? f.done / f.size : 0;
      const spin = c.cyan(SPIN[(this.frame + i) % SPIN.length]);
      const sizes = c.dim(`${fmtBytes(f.done)} / ${fmtBytes(f.size)}`);
      return fit(`   ${spin} ${shorten(f.name, nameWidth).padEnd(nameWidth)} ${bar(r, 16)} ${pct(r)}  ${sizes}`, max);
    });
    if (files.length > room) lines.push(c.dim(`     ... and ${files.length - room} more`));
    lines.push(fit(this.totalLine(), max));
    process.stdout.write(lines.join('\n') + '\n');
    this.drawn = lines.length;
  }

  totalLine() {
    const r = this.ratio();
    const rate = this.meter.rate();
    const left = this.totalBytes - this.bytes;
    const eta = rate > 0 && left > 0 ? fmtDuration((left / rate) * 1000) : '--';
    const sep = c.dim(' | ');
    const failed = this.failed ? c.red(`  ${this.failed} failed`) : '';
    return (
      `   ${c.bold('Total')} ${bar(r, 26)} ${c.bold(pct(r))}  ` +
      `${fmtBytes(this.bytes)} / ${fmtBytes(this.totalBytes)}${sep}${fmtBytes(rate)}/s${sep}ETA ${eta}${sep}` +
      `${this.doneFiles}/${this.totalFiles} files${failed}`
    );
  }
}

// One-line spinner for waits of unknown length (listing a big bucket).
export function spinner(text) {
  if (!tty()) {
    console.log(`  ${text}`);
    return { update() {}, stop: (final) => final && console.log(final) };
  }
  let i = 0;
  let current = text;
  const render = () => process.stdout.write(`\r\x1b[2K  ${c.cyan(SPIN[i++ % SPIN.length])} ${current}`);
  render();
  const timer = setInterval(render, 100);
  return {
    update: (t) => (current = t),
    stop(final) {
      clearInterval(timer);
      process.stdout.write('\r\x1b[2K');
      if (final) console.log(final);
    },
  };
}
