import type { Command } from 'commander';
import type { AppContext } from '../app/context.ts';
import { entryLabel } from '../ui/browsers/listing.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, out } from '#shared/ui/theme.ts';
import { confirmDangerous, isInteractive } from '#shared/ui/prompts.ts';
import { AppError } from '#shared/errors.ts';
import { normalizeRemotePath, remoteBasename, remoteSpec } from '../utils/paths.ts';
import { resolveRemote } from '../workflows/transfer-workflows.ts';
import { withContext } from './shared.ts';

const REMOTE = ['-r, --remote <name>', 'remote name (default: the default remote, or asks)'] as const;

interface RemoteOption {
  remote?: string;
}

/** Quick commands use the default remote without asking. */
async function pick(ctx: AppContext, o: RemoteOption): Promise<string> {
  return resolveRemote(ctx, o.remote ?? ctx.settings.get().defaultRemote);
}

/** One-line file operations on any remote, for scripts and quick fixes. */
export function registerFiles(program: Command): void {
  program
    .command('ls [path]')
    .description('List a remote folder')
    .option(...REMOTE)
    .option('--json', 'machine-readable output')
    .action(
      withContext(async (ctx, path: string | undefined, o: RemoteOption & { json?: boolean }) => {
        const remote = await pick(ctx, o);
        const dir = path === undefined ? (ctx.settings.remoteMeta(remote).defaultDir ?? '') : normalizeRemotePath(path);
        const entries = await ctx.rfs.list(remote, dir);
        if (o.json) out.line(JSON.stringify(entries, null, 2));
        else if (entries.length) for (const e of entries) out.line(entryLabel(e));
        else out.line(c.dim('Empty folder.'));
      }),
    );

  program
    .command('mkdir <path>')
    .description('Create a remote folder (and its parents)')
    .option(...REMOTE)
    .action(
      withContext(async (ctx, path: string, o: RemoteOption) => {
        const remote = await pick(ctx, o);
        const p = normalizeRemotePath(path);
        await ctx.rfs.mkdir(remote, p);
        out.success(`Created ${remoteSpec(remote, p)}`);
      }),
    );

  for (const [cmd, mode, verb] of [
    ['mv', 'move', 'Moved'],
    ['cp', 'copy', 'Copied'],
  ] as const) {
    program
      .command(`${cmd} <from> <to>`)
      .description(`${mode === 'move' ? 'Move or rename' : 'Copy'} within a remote (never overwrites)`)
      .option(...REMOTE)
      .action(
        withContext(async (ctx, from: string, to: string, o: RemoteOption) => {
          const remote = await pick(ctx, o);
          const final = await withSpinner(mode === 'move' ? 'Moving' : 'Copying', () =>
            ctx.rfs.relocate(mode, remote, from, to),
          );
          out.success(`${verb} to ${remoteSpec(remote, final)}`);
        }),
      );
  }

  program
    .command('rm <path>')
    .description('Delete a remote file, or a folder with everything inside')
    .option(...REMOTE)
    .option('-y, --yes', 'do not ask for confirmation')
    .action(
      withContext(async (ctx, path: string, o: RemoteOption & { yes?: boolean }) => {
        const remote = await pick(ctx, o);
        const p = normalizeRemotePath(path);
        const name = remoteBasename(p);
        if (!name) throw new AppError('INVALID_INPUT', 'Refusing to delete the top folder');
        const item = await ctx.rfs.stat(remote, p);
        if (!item) throw new AppError('REMOTE_NOT_FOUND', `Not found on ${remote}: ${p}`);
        if (!o.yes) {
          if (!isInteractive())
            throw new AppError('NOT_INTERACTIVE', 'Deleting needs confirmation', { hint: 'Add --yes.' });
          const what = `${remoteSpec(remote, p)}${item.isDir ? ' and everything inside it' : ''}`;
          if (!(await confirmDangerous(`Delete ${what}?`, name))) throw new AppError('CANCELLED', 'Cancelled');
        }
        await (item.isDir ? ctx.rfs.purge(remote, p) : ctx.rfs.deleteFile(remote, p));
        out.success(`Deleted ${remoteSpec(remote, p)}`);
      }),
    );
}
