import type { Command } from 'commander';
import { createRemoteInteractive } from '../ui/prompts/remote-form.js';
import { isInteractive, requireInteractive } from '../ui/prompts/common.js';
import { printRemoteDetails, remoteActions, remotesMenu, remotesTable } from '../ui/menus/remotes.menu.js';
import { testRemote } from '../ui/menus/test.menu.js';
import { out } from '../ui/components/theme.js';
import { withContext } from './shared.js';

export function registerRemotes(program: Command): void {
  const remotes = program
    .command('remotes')
    .description('Manage remote servers (rclone config). Interactive menu without a subcommand')
    .action(
      withContext(async (ctx) => {
        if (isInteractive()) return remotesMenu(ctx);
        out.line(remotesTable(ctx, await ctx.remotes.list()));
      }),
    );

  remotes
    .command('list')
    .description('List configured remotes')
    .option('--json', 'machine-readable output (secrets are never included)')
    .action(
      withContext(async (ctx, opts: { json?: boolean }) => {
        const list = await ctx.remotes.list();
        if (opts.json) {
          out.line(
            JSON.stringify(
              list.map((r) => ({
                name: r.name,
                type: r.type,
                host: r.host,
                port: r.port,
                user: r.user,
                ...ctx.settings.remoteMeta(r.name),
              })),
              null,
              2,
            ),
          );
        } else {
          out.line(remotesTable(ctx, list));
        }
      }),
    );

  remotes
    .command('show <name>')
    .description('Show a remote (passwords and keys are hidden)')
    .action(withContext(async (ctx, name: string) => printRemoteDetails(ctx, name)));

  remotes
    .command('test <name>')
    .description('Test SSH connectivity, login and directory access')
    .option('--write', 'also test write access with a temporary file')
    .action(
      withContext(async (ctx, name: string, opts: { write?: boolean }) =>
        testRemote(ctx, name, { writeTest: opts.write }),
      ),
    );

  remotes
    .command('create')
    .description('Create a new SFTP remote (guided)')
    .action(
      withContext(async (ctx) => {
        requireInteractive('Creating a remote');
        const name = await createRemoteInteractive(ctx);
        await remoteActions(ctx, name);
      }),
    );

  remotes
    .command('manage <name>')
    .description('Edit, rename, test, browse or delete one remote')
    .action(
      withContext(async (ctx, name: string) => {
        requireInteractive('Managing a remote');
        await ctx.remotes.get(name);
        await remoteActions(ctx, name);
      }),
    );
}
