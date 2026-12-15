import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFlag, usageError, wholeNumber } from '#shared/cli/options.ts';
import { createProgram, runAction, runProgram } from '#shared/cli/program.ts';
import { AppError } from '#shared/errors.ts';
import { withRetry } from '#shared/utils/retry.ts';

const argv = (...args: string[]): string[] => ['node', 'demo', ...args];

describe('program', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('exits with 2 for an unknown option and 0 for --help', async () => {
    await runProgram(createProgram('demo', 'Demo'), argv('--nope'));
    expect(process.exitCode).toBe(2);
    await runProgram(createProgram('demo', 'Demo'), argv('--help'));
    expect(process.exitCode).toBe(0);
  });

  it.each([
    ['usage mistakes', usageError('Missing'), 2],
    ['cancelling', new AppError('CANCELLED', 'Cancelled'), 130],
    ['other errors', new Error('boom'), 1],
  ])('maps %s to exit code', async (_name, error, code) => {
    await runAction(() => Promise.reject(error));
    expect(process.exitCode).toBe(code);
  });

  it('keeps the exit code an action returns', async () => {
    await runAction(async () => 130);
    expect(process.exitCode).toBe(130);
  });
});

describe('option parsers', () => {
  it('accepts whole numbers in the range only', () => {
    expect(wholeNumber(1, 32)('4')).toBe(4);
    for (const bad of ['0', '33', '1.5', 'x']) expect(() => wholeNumber(1, 32)(bad)).toThrow(/between 1 and 32/);
  });

  it('reads true, false and missing flags', () => {
    expect(['true', 'YES', '1', 'false', '0', '', undefined].map(parseFlag)).toEqual([
      true,
      true,
      true,
      false,
      false,
      undefined,
      undefined,
    ]);
  });
});

describe('withRetry', () => {
  it('tries again until it works', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok');
    await expect(withRetry(fn, { delayMs: 0 })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('gives up on errors that cannot be fixed by retrying', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('denied'));
    await expect(withRetry(fn, { delayMs: 0, isRetryable: () => false })).rejects.toThrow('denied');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
