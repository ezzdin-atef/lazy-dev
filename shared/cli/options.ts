import { InvalidArgumentError } from 'commander';
import { AppError } from '#shared/errors.ts';

/** Argument parsers for commander options. */

export function wholeNumber(min: number, max: number) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new InvalidArgumentError(`Expected a whole number between ${min} and ${max}.`);
    return n;
  };
}

/** For options that can be repeated: --include a --include b */
export function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** A value is missing and nobody can be asked for it. */
export function usageError(message: string, hint = 'Run with --help to see every option.'): AppError {
  return new AppError('USAGE', message, { hint });
}

/** Defaults from the .env file of the current folder. Variables that are already set win. */
export function loadEnvFile(): void {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env file here */
  }
}

/** "true", "1", "yes", "on" -> true, other text -> false, empty or missing -> undefined. */
export function parseFlag(value: string | undefined): boolean | undefined {
  return value ? ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()) : undefined;
}
