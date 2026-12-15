import type { AppError } from '#shared/errors.ts';
import { c, icon } from './theme.ts';

/** Message, technical detail, then the suggested fix. On stderr, so piped output stays clean. */
export function printAppError(err: AppError): void {
  process.stderr.write(`\n${c.err(`${icon.cross} ${err.message}`)}\n`);
  if (err.detail) process.stderr.write(`  ${c.dim(err.detail)}\n`);
  if (err.hint) process.stderr.write(`  ${c.warn('→')} ${err.hint}\n`);
  process.stderr.write('\n');
}
