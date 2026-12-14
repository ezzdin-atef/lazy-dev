import { InvalidArgumentError, type Command } from 'commander';
import { createBaseContext, createContext, type AppContext, type BaseContext } from '../app/context.js';
import { isCancel } from '../utils/errors.js';
import { c, out, printError } from '../ui/components/theme.js';

/** Error boundary for every command: friendly errors, exit codes, Ctrl+C = 130. */
export async function guard(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (isCancel(err)) {
      out.line(c.dim('Cancelled.'));
      process.exitCode = 130;
      return;
    }
    printError(err);
    process.exitCode = 1;
  }
}

/** Wrap a command action that needs rclone. */
export function withContext<A extends unknown[]>(fn: (ctx: AppContext, ...args: A) => Promise<void | boolean>) {
  return (...args: A) =>
    guard(async () => {
      const ctx = await createContext();
      const ok = await fn(ctx, ...args);
      if (ok === false && !process.exitCode) process.exitCode = 1;
    });
}

/** Wrap a command action that only needs local app state. */
export function withBase<A extends unknown[]>(fn: (ctx: BaseContext, ...args: A) => Promise<void>) {
  return (...args: A) => guard(() => fn(createBaseContext(), ...args));
}

export function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function intArg(min: number, max: number) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new InvalidArgumentError(`Expected a whole number between ${min} and ${max}.`);
    return n;
  };
}

export function intList(value: string): number[] {
  const list = value.split(',').map((v) => Number(v.trim()));
  if (list.some((n) => !Number.isInteger(n) || n < 1 || n > 64))
    throw new InvalidArgumentError('Expected a list like 1,4,8');
  return list;
}

export function addTransferOptions(cmd: Command): Command {
  return cmd
    .option('-r, --remote <name>', 'remote name (quotes for names with spaces)')
    .option(
      '-s, --source <path>',
      'source path; repeat for several items in the same folder. Trailing slash = folder contents',
      collect,
    )
    .option('-d, --destination <path>', 'destination path')
    .option(
      '-p, --preset <name>',
      'transfer preset (Standard, Fast, "High Performance", "Maximum Performance", or custom)',
    )
    .option('--streams <n>', 'parallel streams per file', intArg(1, 64))
    .option('--transfers <n>', 'files transferred at the same time', intArg(1, 64))
    .option('--checkers <n>', 'files checked at the same time', intArg(1, 128))
    .option('--bwlimit <limit>', 'bandwidth limit, e.g. 10M')
    .option('--include <pattern>', 'only transfer matching files (repeatable)', collect)
    .option('--exclude <pattern>', 'skip matching files (repeatable)', collect)
    .option('--existing <mode>', 'existing files: different | skip | update | always')
    .option('--retries <n>', 'retry attempts', intArg(0, 100))
    .option('-n, --dry-run', 'show what would be transferred without copying')
    .option('-y, --yes', 'skip the review screen and start immediately');
}
