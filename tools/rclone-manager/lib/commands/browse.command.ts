import type { Command } from 'commander';
import { exploreRemote } from '../ui/browsers/remote-explorer.ts';
import { requireInteractive } from '../ui/prompts/common.ts';
import { pickRemote } from '../ui/prompts/remote-picker.ts';
import { normalizeRemotePath } from '../utils/paths.ts';
import { withContext } from './shared.ts';

export function registerBrowse(program: Command): void {
  program
    .command('browse [remote] [path]')
    .description('Explore files on a remote: download, upload, rename, delete, copy paths')
    .action(
      withContext(async (ctx, remote?: string, p?: string) => {
        requireInteractive('The remote browser');
        const name = remote ?? (await pickRemote(ctx, { message: 'Browse which server?' }));
        await ctx.remotes.get(name);
        await exploreRemote(ctx, name, p === undefined ? undefined : normalizeRemotePath(p));
      }),
    );
}
