import { setTimeout as sleep } from 'node:timers/promises';

export interface RetryOptions {
  attempts?: number;
  signal?: AbortSignal;
  isRetryable?: (err: unknown) => boolean;
  /** Called before each new attempt. `attempt` is the number of the attempt that failed. */
  onRetry?: (err: unknown, attempt: number) => void;
  /** Pause after the first failure; it grows with each attempt. */
  delayMs?: number;
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { attempts = 3, signal, isRetryable = () => true, onRetry, delayMs = 1000 } = opts;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted || attempt >= attempts || !isRetryable(err)) throw err;
      onRetry?.(err, attempt);
      await sleep(delayMs * attempt);
    }
  }
}
