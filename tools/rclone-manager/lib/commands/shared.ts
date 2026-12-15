import { InvalidArgumentError, type Command } from 'commander';
import { collect, wholeNumber } from '#shared/cli/options.ts';
import { runAction } from '#shared/cli/program.ts';
import { createBaseContext, createContext, type AppContext, type BaseContext } from '../app/context.ts';
import { reportError } from '../app/report-error.ts';

/** Error boundary of every command: rclone errors are explained and logged. */
export const runCommand = (action: () => Promise<void>): Promise<void> => runAction(action, reportError);

/** Wrap a command action that needs rclone. */
export function withContext<A extends unknown[]>(fn: (ctx: AppContext, ...args: A) => Promise<void | boolean>) {
  return (...args: A) =>
    runCommand(async () => {
      const ctx = await createContext();
      const ok = await fn(ctx, ...args);
      if (ok === false && !process.exitCode) process.exitCode = 1;
    });
}

/** Wrap a command action that only needs local app state. */
export function withBase<A extends unknown[]>(fn: (ctx: BaseContext, ...args: A) => Promise<void>) {
  return (...args: A) => runCommand(() => fn(createBaseContext(), ...args));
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
    .option('--streams <n>', 'parallel streams per file', wholeNumber(1, 64))
    .option('--transfers <n>', 'files transferred at the same time', wholeNumber(1, 64))
    .option('--checkers <n>', 'files checked at the same time', wholeNumber(1, 128))
    .option('--bwlimit <limit>', 'bandwidth limit, e.g. 10M')
    .option('--include <pattern>', 'only transfer matching files (repeatable)', collect)
    .option('--exclude <pattern>', 'skip matching files (repeatable)', collect)
    .option('--existing <mode>', 'existing files: different | skip | update | always')
    .option('--retries <n>', 'retry attempts', wholeNumber(0, 100))
    .option('-n, --dry-run', 'show what would be transferred without copying')
    .option('-y, --yes', 'skip the review screen and start immediately');
}
