import { InvalidArgumentError, type Command } from 'commander';
import { accountPath } from '../services/nextcloud/location.ts';
import {
  canReshare,
  describePermissions,
  matchSharee,
  parseExpiry,
  permissionBits,
  type Share,
  type Sharee,
  type ShareRole,
} from '../services/nextcloud/shares.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, out } from '#shared/ui/theme.ts';
import { openCloud, shareItem, sharesMenu, sharesTable } from '../ui/menus/shares.menu.ts';
import { requireInteractive } from '#shared/ui/prompts.ts';
import { AppError } from '#shared/errors.ts';
import { collect } from '#shared/cli/options.ts';
import { withContext } from './shared.ts';

const REMOTE = ['-r, --remote <name>', 'Nextcloud remote (default: the default or only one)'] as const;

function roleArg(v: string): ShareRole {
  if (v !== 'view' && v !== 'edit') throw new InvalidArgumentError('Expected view or edit.');
  return v;
}

function printShared(s: Share): void {
  const until = s.expires ? ` until ${s.expires}` : '';
  out.success(
    `${s.path} → ${c.bold(s.withLabel)}  ${c.dim(`${describePermissions(s.permissions)}${until} · id ${s.id}`)}`,
  );
  out.line(`  ${c.path(s.link)}`);
}

interface AddOptions {
  remote?: string;
  with?: string[];
  group?: string[];
  can: ShareRole;
  reshare?: boolean;
  expires?: string;
  note?: string;
}

export function registerShare(program: Command): void {
  const share = program
    .command('share')
    .description('Share Nextcloud files with colleagues. Interactive menu without a subcommand')
    .action(
      withContext(async (ctx) => {
        requireInteractive('The sharing menu');
        await sharesMenu(ctx);
      }),
    );

  share
    .command('add <path>')
    .description('Share a file or folder (asks who when --with and --group are missing)')
    .option('-w, --with <user>', 'username, email or exact full name (repeatable)', collect)
    .option('-g, --group <group>', 'group (repeatable)', collect)
    .option('-c, --can <role>', 'view or edit', roleArg, 'view')
    .option('--reshare', 'let them share it further')
    .option('-e, --expires <when>', 'end date, e.g. 2027-01-31 or 30d')
    .option('--note <text>', 'message for them')
    .option(...REMOTE)
    .addHelpText(
      'after',
      `
Examples:
  rclone-manager share add Reports/q4.pdf --with sara.ali
  rclone-manager share add Builds --group Developers --can edit --expires 30d`,
    )
    .action(
      withContext(async (ctx, path: string, opts: AddOptions) => {
        const expires = opts.expires === undefined ? undefined : parseExpiry(opts.expires);
        const cloud = await openCloud(ctx, opts.remote);
        const item = await withSpinner('Checking the item', () => ctx.rfs.stat(cloud.remote, path));
        if (!item) throw new AppError('REMOTE_NOT_FOUND', `Not found on ${cloud.remote}: ${path}`);
        if (!opts.with?.length && !opts.group?.length) {
          requireInteractive('Choosing who to share with');
          await shareItem(ctx, cloud.remote, { path, isDir: item.isDir });
          return;
        }
        // Resolve everyone first, so a typo in one name shares with nobody.
        const sharees: Sharee[] = [];
        for (const u of opts.with ?? []) sharees.push(matchSharee(await cloud.client.searchSharees(u, ['user']), u));
        for (const g of opts.group ?? []) sharees.push(matchSharee(await cloud.client.searchSharees(g, ['group']), g));
        for (const sharee of sharees) {
          printShared(
            await cloud.client.createShare({
              path: accountPath(cloud.conn, path),
              sharee,
              permissions: permissionBits(opts.can, item.isDir, opts.reshare),
              expires,
              note: opts.note,
            }),
          );
        }
      }),
    );

  share
    .command('list [path]')
    .description('List what you share, optionally for one item')
    .option('--incoming', 'list what others share with you')
    .option('--json', 'machine-readable output')
    .option(...REMOTE)
    .action(
      withContext(async (ctx, path: string | undefined, o: { incoming?: boolean; json?: boolean; remote?: string }) => {
        if (path !== undefined && o.incoming)
          throw new AppError('INVALID_INPUT', 'Use either a path or --incoming, not both');
        const cloud = await openCloud(ctx, o.remote);
        const shares = await cloud.client.listShares({
          ...(path === undefined ? {} : { path: accountPath(cloud.conn, path) }),
          ...(o.incoming ? { incoming: true } : {}),
        });
        if (o.json) out.line(JSON.stringify(shares, null, 2));
        else out.line(shares.length ? sharesTable(shares, o.incoming) : c.dim('No shares.'));
      }),
    );

  share
    .command('update <id>')
    .description('Change permissions, expiry or note (ids come from `share list`)')
    .option('-c, --can <role>', 'view or edit', roleArg)
    .option('--reshare', 'let them share it further')
    .option('--no-reshare', 'do not let them share it further')
    .option('-e, --expires <when>', 'end date, 30d, or none')
    .option('--note <text>', 'message for them')
    .option(...REMOTE)
    .action(
      withContext(
        async (
          ctx,
          id: string,
          o: { can?: ShareRole; reshare?: boolean; expires?: string; note?: string; remote?: string },
        ) => {
          if (o.can === undefined && o.reshare === undefined && o.expires === undefined && o.note === undefined)
            throw new AppError('INVALID_INPUT', 'Nothing to change', {
              hint: 'Pass --can, --reshare, --no-reshare, --expires or --note.',
            });
          const expires = o.expires === undefined ? undefined : parseExpiry(o.expires);
          const cloud = await openCloud(ctx, o.remote);
          let permissions: number | undefined;
          if (o.can !== undefined || o.reshare !== undefined) {
            const now = await cloud.client.getShare(id);
            const role = o.can ?? (now.permissions & ~16 & ~1 ? 'edit' : 'view');
            permissions = permissionBits(role, now.isDir, o.reshare ?? canReshare(now.permissions));
          }
          printShared(await cloud.client.updateShare(id, { permissions, expires, note: o.note }));
        },
      ),
    );

  share
    .command('remove <id>')
    .description('Stop sharing (the file itself is not touched)')
    .option(...REMOTE)
    .action(
      withContext(async (ctx, id: string, o: { remote?: string }) => {
        const cloud = await openCloud(ctx, o.remote);
        const s = await cloud.client.getShare(id);
        await cloud.client.deleteShare(id);
        out.success(`${s.path} is no longer shared with ${s.withLabel}`);
      }),
    );
}
