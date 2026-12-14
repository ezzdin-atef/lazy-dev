import cliProgress from 'cli-progress';
import { effectiveTotal, percent, type TransferState } from '../../services/transfer.service.ts';
import { formatBytes, formatDuration, formatSpeed, truncate, truncateStart } from '../../utils/format.ts';
import { progressBar, renderBox } from '../components/box.ts';
import { c } from '../components/theme.ts';

export interface DashboardInfo {
  title: string;
  remote: string;
  source: string;
  destination: string;
  preset: string;
  streams: number;
  transfers: number;
  dryRun: boolean;
}

const ACTIVE_ROWS = 3;
const ESC = '\x1b[';

/**
 * Live transfer view. In a terminal it redraws a fixed-height box in place (one write per frame,
 * no full-screen clears, so no flicker). In narrow terminals it falls back to a single progress
 * line, and when output is not a terminal (CI, logs) it prints a plain status line every few seconds.
 */
export class TransferDashboard {
  private state: TransferState | undefined;
  private lastLines = 0;
  private timer: NodeJS.Timeout | undefined;
  private lastRender = 0;
  private lastPlain = 0;
  private bar: cliProgress.SingleBar | undefined;
  private readonly tty = Boolean(process.stdout.isTTY);
  private readonly onResize = () => {
    // Line wrapping changed: clear the screen once and draw again from the top.
    if (this.lastLines > 0) process.stdout.write(`${ESC}2J${ESC}H`);
    this.lastLines = 0;
    this.render(true);
  };
  cancelRequested = false;

  private readonly info: DashboardInfo;

  constructor(info: DashboardInfo) {
    this.info = info;
  }

  private get compact(): boolean {
    return (process.stdout.columns || 80) < 50 || (process.stdout.rows || 30) < 24;
  }

  start(): void {
    if (!this.tty) {
      process.stdout.write(`${this.info.title}: ${this.info.source} -> ${this.info.destination}\n`);
      return;
    }
    if (this.compact) {
      this.bar = new cliProgress.SingleBar(
        {
          format: '{bar} {percentage}% | {done} | {speed} | ETA {eta_formatted}',
          hideCursor: true,
          clearOnComplete: false,
        },
        cliProgress.Presets.shades_classic,
      );
      this.bar.start(100, 0, { done: '-', speed: '-' });
    } else {
      process.stdout.write(`${ESC}?25l`);
      process.stdout.on('resize', this.onResize);
      this.render(true);
    }
    this.timer = setInterval(() => this.render(true), 1000);
  }

  update(state: TransferState): void {
    this.state = state;
    this.render(false);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (!this.tty) return;
    if (this.bar) {
      this.bar.stop();
      return;
    }
    this.render(true);
    process.stdout.off('resize', this.onResize);
    process.stdout.write(`${ESC}?25h`);
  }

  private render(force: boolean): void {
    const now = Date.now();
    const s = this.state;
    if (!this.tty) {
      if (s && (force || now - this.lastPlain > 5000) && now - this.lastPlain > 4000) {
        this.lastPlain = now;
        process.stdout.write(
          `${percent(s).toFixed(0).padStart(3)}%  ${formatBytes(s.bytes)} / ${formatBytes(effectiveTotal(s))}  ` +
            `${formatSpeed(s.speed)}  ETA ${s.etaSeconds === null ? '-' : formatDuration(s.etaSeconds * 1000)}\n`,
        );
      }
      return;
    }
    if (!force && now - this.lastRender < 150) return;
    this.lastRender = now;

    if (this.bar) {
      if (s) {
        this.bar.update(Math.round(percent(s)), {
          done: `${formatBytes(s.bytes)}/${formatBytes(effectiveTotal(s))}`,
          speed: formatSpeed(s.speed),
        });
      }
      return;
    }

    const lines = this.frame();
    let buf = '';
    if (this.lastLines > 0) buf += `${ESC}${this.lastLines}A\r`;
    buf += lines.map((l) => `${l}${ESC}K`).join('\n');
    buf += `\n${ESC}J`;
    process.stdout.write(buf);
    this.lastLines = lines.length;
  }

  private frame(): string[] {
    const cols = process.stdout.columns || 80;
    const width = Math.min(cols - 1, 78);
    const inner = width - 4;
    const valueWidth = inner - 13;
    const s = this.state;
    const i = this.info;
    const elapsed = s ? s.elapsedMs : 0;
    const pct = s ? percent(s) : 0;
    const total = s ? effectiveTotal(s) : 0;
    const totalFiles = s ? Math.max(s.totalTransfers, s.expectedFiles) : 0;

    const barWidth = Math.max(10, valueWidth - 6);
    const active: string[] = [];
    for (let n = 0; n < ACTIVE_ROWS; n++) {
      const a = s?.active[n];
      if (!a) {
        active.push(n === 0 ? c.dim(s && s.bytes > 0 && pct >= 100 ? 'Finishing…' : 'Waiting for rclone…') : '');
        continue;
      }
      const meta = ` ${String(a.percentage).padStart(3)}% ${formatSpeed(a.speed).padStart(11)}`;
      active.push(`${c.accent('›')} ${truncate(a.name, inner - meta.length - 3)}${c.dim(meta)}`);
    }
    if (s && s.active.length > ACTIVE_ROWS)
      active[ACTIVE_ROWS - 1] = c.dim(`… and ${s.active.length - ACTIVE_ROWS + 1} more`);

    const failed = s ? Math.max(s.failedFiles.length, s.errors) : 0;
    const box = renderBox(
      `${i.title}${i.dryRun ? '  (dry run)' : ''}`,
      [
        [
          ['Remote', i.remote],
          ['Source', truncateStart(i.source, valueWidth)],
          ['Destination', truncateStart(i.destination, valueWidth)],
          ['Preset', `${i.preset} ${c.dim(`· ${i.streams} stream(s) · ${i.transfers} parallel file(s)`)}`],
        ],
        [
          ['Progress', `${progressBar(pct, barWidth)} ${pct.toFixed(0).padStart(3)}%`],
          ['Transferred', `${formatBytes(s?.bytes ?? 0)} / ${formatBytes(total)}`],
          ['Speed', formatSpeed(s?.speed)],
          ['Average', formatSpeed(s?.avgSpeed)],
          ['Elapsed', formatDuration(elapsed)],
          [
            'Remaining',
            s?.etaSeconds === null || s?.etaSeconds === undefined ? '-' : formatDuration(s.etaSeconds * 1000),
          ],
          [
            'Files',
            `${s?.transfersDone ?? 0} / ${totalFiles || '?'} done  ${c.dim(`· ${s?.active.length ?? 0} active · ${Math.max(0, totalFiles - (s?.transfersDone ?? 0))} left`)}`,
          ],
          ['Failed', failed ? c.err(String(failed)) : '0'],
          ['Retries', String(s?.retries ?? 0)],
        ],
        active,
      ],
      width,
    );
    box.push(
      c.dim(this.cancelRequested ? 'Cancelling… (press Ctrl+C again to force)' : 'Press Ctrl+C to cancel safely.'),
    );
    return box;
  }
}
