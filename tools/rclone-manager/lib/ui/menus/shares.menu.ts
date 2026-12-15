import { search } from '@inquirer/prompts';
import type { AppContext } from '../../app/context.ts';
import { NextcloudClient } from '../../services/nextcloud/client.ts';
import { accountPath, type NextcloudConnection } from '../../services/nextcloud/location.ts';
import {
  canReshare,
  describePermissions,
  parseExpiry,
  permissionBits,
  type Share,
  type Sharee,
  type ShareRole,
} from '../../services/nextcloud/shares.ts';
import { AppError } from '#shared/errors.ts';
import { toAppError } from '../../utils/rclone-errors.ts';
import { copyToClipboard } from '#shared/utils/clipboard.ts';
import { displayRemotePath, remoteBasename, remoteParent } from '../../utils/paths.ts';
import { entryLabel, headerLine } from '../browsers/listing.ts';
import { listOrFallback, RemoteLister } from '../browsers/remote-browser.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { makeTable } from '#shared/ui/table.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import {
  ask,
  askYesNo,
  choose,
  isInteractive,
  pageSize,
  pause,
  searchChoose,
  type Choice,
} from '#shared/ui/prompts.ts';
import { connectNextcloud } from '../prompts/nextcloud-form.ts';

export interface CloudSession {
  remote: string;
  conn: NextcloudConnection;
  client: NextcloudClient;
}

/** Find the Nextcloud remote to use: the given one, the default, the only one, or ask. */
export async function openCloud(ctx: AppContext, explicit?: string): Promise<CloudSession> {
  let remote = explicit;
  if (!remote) {
    const clouds = (await ctx.remotes.list()).filter((r) => r.nextcloud).map((r) => r.name);
    const def = ctx.settings.get().defaultRemote;
    if (def && clouds.includes(def)) remote = def;
    else if (clouds.length === 1) remote = clouds[0];
    else if (!isInteractive())
      throw new AppError('NOT_INTERACTIVE', clouds.length ? 'Which Nextcloud?' : 'No Nextcloud is connected', {
        hint: clouds.length
          ? `Pass --remote with one of: ${clouds.join(', ')}`
          : 'Run `rclone-manager connect <server address>` first.',
      });
    else if (clouds.length)
      remote = await choose(
        'Which Nextcloud?',
        clouds.map((n) => ({ name: n, value: n })),
      );
    else remote = (await connectNextcloud(ctx)).name;
  }
  const conn = await ctx.remotes.nextcloud(remote!);
  return { remote: remote!, conn, client: new NextcloudClient(conn) };
}

export function sharesTable(shares: Share[], incoming = false): string {
  const t = makeTable(['Id', 'Item', incoming ? 'From' : 'Shared with', 'Can', 'Expires']);
  for (const s of shares) {
    const who = incoming ? s.owner : `${s.withLabel}${s.kind === 'group' ? c.dim(' (group)') : ''}`;
    const expires = s.expires ?? c.dim('never');
    t.push([s.id, `${s.path}${s.isDir ? '/' : ''}`, who, describePermissions(s.permissions), expires]);
  }
  return t.toString();
}

async function pickSharee(client: NextcloudClient): Promise<Sharee> {
  return search<Sharee>({
    message: 'Share with (type a name, username or group)',
    pageSize: pageSize(),
    validate: (v) => (v ? true : 'Pick someone from the list'),
    source: async (term, { signal }) => {
      const q = term?.trim() ?? '';
      if (q.length < 2) return [];
      // Wait for a pause in typing before asking the server.
      await new Promise((r) => setTimeout(r, 250));
      if (signal.aborted) return [];
      return (await client.searchSharees(q)).map((s) => ({
        name: `${s.kind === 'group' ? '👥' : '👤'} ${s.label}  ${c.dim(s.extra && s.extra !== s.id ? `${s.id} · ${s.extra}` : s.id)}`,
        value: s,
      }));
    },
  });
}

async function askRole(isDir: boolean, current?: ShareRole): Promise<ShareRole> {
  return choose<ShareRole>(
    'They can',
    [
      { name: 'View and download', value: 'view' },
      { name: isDir ? 'Edit: add, change and delete files inside' : 'Edit', value: 'edit' },
    ],
    { default: current ?? 'view' },
  );
}

async function askExpiry(current?: string): Promise<string> {
  const v = await ask('Expires (2027-01-31, 30d, or none):', {
    default: current ?? 'none',
    validate: (x) => {
      try {
        parseExpiry(x);
        return true;
      } catch (err) {
        return toAppError(err).message;
      }
    },
  });
  return parseExpiry(v);
}

async function addShare(cloud: CloudSession, path: string, isDir: boolean): Promise<void> {
  const sharee = await pickSharee(cloud.client);
  const role = await askRole(isDir);
  const expires = await askExpiry();
  const note = await ask('Note for them (optional):');
  const share = await withSpinner('Sharing', () =>
    cloud.client.createShare({ path, sharee, permissions: permissionBits(role, isDir), expires, note }),
  );
  out.success(`Shared ${path} with ${c.bold(share.withLabel)} ${c.dim(`(${describePermissions(share.permissions)})`)}`);
  out.line(`  ${c.dim('Link for them:')} ${c.path(share.link)}`);
}

async function manageShare(cloud: CloudSession, initial: Share): Promise<void> {
  let share = initial;
  for (;;) {
    const action = await choose<string>(
      `${share.path} → ${share.withLabel}  ${c.dim(`${describePermissions(share.permissions)}${share.expires ? ` · until ${share.expires}` : ''}`)}`,
      [
        { name: `${icon.pencil}Change permissions`, value: 'role' },
        { name: `${icon.recent} Change expiry`, value: 'expiry' },
        { name: `${icon.clipboard} Copy link`, value: 'link' },
        { name: c.err(`${icon.trash}Stop sharing`), value: 'remove' },
        { name: c.dim(`${icon.back} Back`), value: 'back' },
      ],
    );
    if (action === 'back') return;
    if (action === 'link') {
      if (await copyToClipboard(share.link)) out.success(`Copied ${c.path(share.link)}`);
      else out.line(share.link);
    } else if (action === 'remove') {
      if (!(await askYesNo(`Stop sharing ${share.path} with ${share.withLabel}?`, false))) continue;
      await withSpinner('Removing', () => cloud.client.deleteShare(share.id), { success: 'No longer shared' });
      return;
    } else {
      const patch =
        action === 'role'
          ? {
              permissions: permissionBits(
                await askRole(share.isDir, share.permissions === 1 ? 'view' : 'edit'),
                share.isDir,
                canReshare(share.permissions),
              ),
            }
          : { expires: await askExpiry(share.expires) };
      share = await withSpinner('Updating', () => cloud.client.updateShare(share.id, patch), { success: 'Updated' });
    }
  }
}

/** Pick a share from a list, or run one of the extra actions. */
async function shareList(cloud: CloudSession, path?: string, isDir = false): Promise<void> {
  for (;;) {
    const shares = await withSpinner('Reading shares', () => cloud.client.listShares(path ? { path } : {}));
    const items: Array<Choice<Share | 'add' | 'back'>> = shares.map((s) => ({
      name: `${path ? '' : `${s.path} → `}${s.withLabel}  ${c.dim(`${describePermissions(s.permissions)}${s.expires ? ` · until ${s.expires}` : ''}`)}`,
      value: s,
      keywords: `${s.path} ${s.withId}`,
    }));
    const pick = await searchChoose<Share | 'add' | 'back'>(path ? `Sharing ${path}` : 'Shared by me', items, {
      pinned: path ? [{ name: `${icon.plus} Share with someone`, value: 'add' }] : [],
      emptyText: path ? 'Not shared with anyone yet' : 'You have not shared anything',
      pinnedBottom: [{ name: c.dim(`${icon.back} Back`), value: 'back' }],
    });
    if (pick === 'back') return;
    if (pick === 'add') await addShare(cloud, path!, isDir);
    else await manageShare(cloud, pick);
  }
}

/** Sharing screen for one item, opened from the remote browser. */
export async function shareItem(
  ctx: AppContext,
  remote: string,
  item: { path: string; isDir: boolean },
): Promise<void> {
  const cloud = await openCloud(ctx, remote);
  await shareList(cloud, accountPath(cloud.conn, item.path), item.isDir);
}

/** Browse to the item to share. */
async function pickItem(ctx: AppContext, remote: string): Promise<{ path: string; isDir: boolean }> {
  const lister = new RemoteLister(ctx, remote);
  let dir = ctx.settings.remoteMeta(remote).defaultDir ?? '';
  for (;;) {
    const listed = await listOrFallback(lister, dir);
    dir = listed.dir;
    const parent = remoteParent(dir);
    const pick = await searchChoose<{ path: string; isDir: boolean; use?: boolean } | null>(
      `What do you want to share?\n  ${headerLine(`${remote}:${displayRemotePath(dir)}`)}`,
      listed.entries.map((e) => ({ name: entryLabel(e), value: { path: e.path, isDir: e.isDir }, keywords: e.name })),
      {
        pinned:
          parent === null
            ? []
            : [
                {
                  name: c.ok(`${icon.check} Share this folder (${remoteBasename(dir)})`),
                  value: { path: dir, isDir: true, use: true },
                },
                { name: `${icon.up}.. (parent)`, value: { path: parent, isDir: true } },
              ],
        emptyText: 'Empty folder',
        pinnedBottom: [{ name: c.dim(`${icon.back} Cancel`), value: null }],
      },
    );
    if (!pick) throw new AppError('CANCELLED', 'Cancelled');
    if (pick.use || !pick.isDir) return pick;
    dir = pick.path;
  }
}

export async function sharesMenu(ctx: AppContext, remote?: string): Promise<void> {
  const cloud = await openCloud(ctx, remote);
  for (;;) {
    const action = await choose<string>(`🤝 Sharing on ${cloud.remote}`, [
      { name: `${icon.plus} Share a file or folder`, value: 'add' },
      { name: `${icon.upload} Shared by me`, value: 'mine' },
      { name: `${icon.download} Shared with me`, value: 'incoming' },
      { name: c.dim(`${icon.back} Back`), value: 'back' },
    ]);
    if (action === 'back') return;
    if (action === 'mine') await shareList(cloud);
    else if (action === 'incoming') {
      const shares = await withSpinner('Reading shares', () => cloud.client.listShares({ incoming: true }));
      out.line(shares.length ? sharesTable(shares, true) : c.dim('  Nothing is shared with you.'));
      await pause();
    } else {
      const item = await pickItem(ctx, cloud.remote);
      await shareList(cloud, accountPath(cloud.conn, item.path), item.isDir);
    }
  }
}
