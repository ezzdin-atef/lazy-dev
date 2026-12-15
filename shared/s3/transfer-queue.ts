import { FileProgress } from '#shared/ui/file-progress.ts';
import { c } from '#shared/ui/theme.ts';
import { formatBytes, formatDuration } from '#shared/utils/format.ts';
import { withRetry } from '#shared/utils/retry.ts';
import { explainS3Error, isRetryable } from './errors.ts';

export interface QueueItem {
  key: string;
  size: number;
}

export interface FailedItem<T> {
  item: T;
  message: string;
}

export interface QueueResult<T> {
  done: T[];
  failed: Array<FailedItem<T>>;
  /** Stopped with Ctrl+C. */
  cancelled: boolean;
  durationMs: number;
}

export interface QueueOptions<T> {
  items: T[];
  /** Files at the same time. */
  jobs: number;
  /** How a file is called on screen. */
  label: (item: T) => string;
  /** Transfer one file. It is tried again after network and server errors. */
  transfer: (item: T, io: { signal: AbortSignal; onBytes: (bytes: number) => void }) => Promise<void>;
  /** Runs after a file arrived. Returns a note for its line, e.g. "(moved)". */
  afterEach?: (item: T, signal: AbortSignal) => Promise<string>;
  /** Used to explain errors. */
  endpoint?: string | undefined;
}

/** Run transfers in parallel with a live display. Ctrl+C stops cleanly; a second Ctrl+C quits at once. */
export async function runTransferQueue<T extends QueueItem>(opts: QueueOptions<T>): Promise<QueueResult<T>> {
  const { items, jobs, label } = opts;
  const started = Date.now();
  const progress = new FileProgress({ files: items.length, bytes: items.reduce((sum, f) => sum + f.size, 0) });
  const controller = new AbortController();
  const { signal } = controller;
  const done: T[] = [];
  const failed: Array<FailedItem<T>> = [];

  const onInterrupt = (): void => {
    if (signal.aborted) process.exit(130);
    controller.abort();
  };
  process.on('SIGINT', onInterrupt);

  const runOne = async (item: T): Promise<void> => {
    const itemStarted = Date.now();
    progress.start(item.key, label(item), item.size);
    try {
      await withRetry(() => opts.transfer(item, { signal, onBytes: (bytes) => progress.add(item.key, bytes) }), {
        signal,
        isRetryable,
        onRetry: (err, attempt) => {
          progress.reset(item.key);
          progress.log(
            `${c.warn('retry')} ${label(item)} ${c.dim(`(${explainS3Error(err).message}, attempt ${attempt + 1}/3)`)}`,
          );
        },
      });
    } catch (err) {
      if (signal.aborted) return progress.end(item.key, false);
      const { message, hint } = explainS3Error(err, { endpoint: opts.endpoint, pathStyle: true });
      failed.push({ item, message });
      const details = [message, hint].filter(Boolean).map((line) => `\n    ${c.dim(line!)}`);
      return progress.end(item.key, false, `${c.err('✖')} ${label(item)}${details.join('')}`);
    }
    done.push(item);
    const note = opts.afterEach ? ` ${await opts.afterEach(item, signal)}` : '';
    const took = c.dim(`${formatBytes(item.size)} in ${formatDuration(Date.now() - itemStarted)}`);
    progress.end(item.key, true, `${c.ok('✔')} ${label(item)}  ${took}${note}`);
  };

  const waiting = items.values();
  const worker = async (): Promise<void> => {
    for (const item of waiting) {
      if (signal.aborted) return;
      await runOne(item);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, worker));
  } finally {
    progress.stop();
    process.off('SIGINT', onInterrupt);
  }
  return { done, failed, cancelled: signal.aborted, durationMs: Date.now() - started };
}
