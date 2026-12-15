import type { Command } from 'commander';
import { transferStatusSchema } from '../schemas/history.schema.ts';
import { historyMenu, historyTable } from '../ui/menus/history.menu.ts';
import { isInteractive } from '#shared/ui/prompts.ts';
import { c, out } from '#shared/ui/theme.ts';
import { AppError } from '#shared/errors.ts';
import { reviewAndRun } from '../workflows/run-transfer.ts';
import { wholeNumber } from '#shared/cli/options.ts';
import { withBase, withContext } from './shared.ts';

interface ListOpts {
  remote?: string;
  status?: string;
  search?: string;
  limit?: number;
  json?: boolean;
}

export function registerHistory(program: Command): void {
  const history = program
    .command('history')
    .description('Transfer history. Interactive without a subcommand')
    .action(
      withContext(async (ctx) => {
        if (isInteractive()) return historyMenu(ctx);
        out.line(historyTable(ctx.history.list().slice(0, 20)));
      }),
    );

  history
    .command('list')
    .description('Print history (newest first)')
    .option('--remote <name>', 'only this remote')
    .option('--status <status>', 'success | failed | partial | cancelled')
    .option('--search <text>', 'match id, paths, remote or error')
    .option('--limit <n>', 'max entries', wholeNumber(1, 10000), 20)
    .option('--json', 'machine-readable output')
    .action(
      withBase(async (ctx, opts: ListOpts) => {
        const status = opts.status ? transferStatusSchema.parse(opts.status) : undefined;
        const list = ctx.history.list({ remote: opts.remote, status, text: opts.search }).slice(0, opts.limit);
        if (opts.json) out.line(JSON.stringify(list, null, 2));
        else if (list.length) out.line(historyTable(list));
        else out.line(c.dim('No matching transfers.'));
      }),
    );

  history
    .command('rerun <id>')
    .alias('retry')
    .description('Repeat or retry a transfer from history')
    .option('-y, --yes', 'skip the review screen')
    .action(
      withContext(async (ctx, id: string, opts: { yes?: boolean }) => {
        const entry = ctx.history.get(id);
        if (!entry)
          throw new AppError('INVALID_INPUT', `No history entry with id ${id}`, {
            hint: 'Run `rclone-manager history list`.',
          });
        const res = await reviewAndRun(ctx, entry.spec, {
          yes: opts.yes,
          ...(entry.profile ? { profile: entry.profile } : {}),
        });
        return res === null || res.status === 'success';
      }),
    );

  history
    .command('clear')
    .description('Delete all history entries (files are not affected)')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(
      withBase(async (ctx, opts: { yes?: boolean }) => {
        if (!opts.yes) {
          if (!isInteractive()) throw new AppError('NOT_INTERACTIVE', 'Refusing to clear history without --yes');
          const { confirm } = await import('@inquirer/prompts');
          if (!(await confirm({ message: 'Delete the whole transfer history?', default: false }))) return;
        }
        out.success(`Removed ${ctx.history.clear()} entries.`);
      }),
    );
}
