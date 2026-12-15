import { AppError } from '#shared/errors.ts';
import { printAppError } from '#shared/ui/print-error.ts';
import { logger } from '../utils/logger.ts';
import { toAppError } from '../utils/rclone-errors.ts';

/** Explain any error in plain words (rclone's included) and keep the technical part in the log file. */
export function reportError(err: unknown): void {
  const e = toAppError(err);
  logger.error(`${e.code}: ${e.message}`, e.detail ?? (err instanceof AppError ? undefined : err));
  printAppError(e);
}
