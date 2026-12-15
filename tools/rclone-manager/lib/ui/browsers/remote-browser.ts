import { checkbox } from '@inquirer/prompts';
import type { AppContext } from '../../app/context.ts';
import type { RemoteEntry } from '../../services/remote-fs.service.ts';
import type { TransferEntry } from '../../schemas/transfer.schema.ts';
import { AppError } from '#shared/errors.ts';
import {
  displayRemotePath,
  joinRemote,
  normalizeRemotePath,
  remoteBasename,
  remoteParent,
  remoteSpec,
} from '../../utils/paths.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { ask, choose, pageSize, searchChoose, type Choice } from '#shared/ui/prompts.ts';
import { entryLabel, headerLine } from './listing.ts';

export interface RemoteSelection {
  base: string;
  entries: TransferEntry[];
}

const cancelled = () => new AppError('CANCELLED', 'Cancelled');

/** Caches directory listings for one browsing session. */
export class RemoteLister {
  private cache = new Map<string, RemoteEntry[]>();
  private readonly ctx: AppContext;
  readonly remote: string;

  constructor(ctx: AppContext, remote: string) {
    this.ctx = ctx;
    this.remote = remote;
  }

  async list(dir: string, refresh = false): Promise<RemoteEntry[]> {
    const key = normalizeRemotePath(dir);
    if (!refresh && this.cache.has(key)) return this.cache.get(key)!;
    const entries = await withSpinner(`Listing ${remoteSpec(this.remote, displayRemotePath(key))}`, () =>
      this.ctx.rfs.list(this.remote, key),
    );
    this.cache.set(key, entries);
    return entries;
  }

  invalidate(dir?: string): void {
    if (dir === undefined) this.cache.clear();
    else this.cache.delete(normalizeRemotePath(dir));
  }
}

/** False on WebDAV, where the login directory already is the top. */
export async function hasFilesystemRoot(ctx: AppContext, remote: string): Promise<boolean> {
  return (await ctx.remotes.get(remote)).type !== 'webdav';
}

/** List a directory; if it does not exist, fall back to its parent (or the login directory). */
export async function listOrFallback(
  lister: RemoteLister,
  dir: string,
  refresh = false,
): Promise<{ dir: string; entries: RemoteEntry[] }> {
  let current = normalizeRemotePath(dir);
  for (;;) {
    try {
      return { dir: current, entries: await lister.list(current, refresh) };
    } catch (err) {
      if (err instanceof AppError && err.code === 'REMOTE_NOT_FOUND' && current !== '') {
        out.warn(`${displayRemotePath(current)} does not exist, showing the parent instead.`);
        current = remoteParent(current) ?? '';
        continue;
      }
      throw err;
    }
  }
}

type DirAction =
  | { t: 'open'; path: string }
  | { t: 'here' }
  | { t: 'up' }
  | { t: 'mkdir' }
  | { t: 'type' }
  | { t: 'goto'; path: string }
  | { t: 'refresh' }
  | { t: 'cancel' };

/** Step 3 of the upload workflow: pick the remote destination directory without typing paths. */
export async function pickRemoteDirectory(
  ctx: AppContext,
  remote: string,
  opts: { start?: string; message?: string } = {},
): Promise<string> {
  const lister = new RemoteLister(ctx, remote);
  const meta = ctx.settings.remoteMeta(remote);
  const recent = ctx.settings
    .get()
    .recent.remotePaths.filter((r) => r.remote === remote)
    .map((r) => r.path);

  let dir = opts.start ?? meta.defaultDir ?? '';
  // Offer quick picks first when there is something to offer.
  if (opts.start === undefined && (recent.length || meta.defaultDir)) {
    const quick = await choose<string>(opts.message ?? `Destination on ${remote}`, [
      { name: `${icon.browse} Browse ${remote}`, value: '\u0000browse' },
      ...(meta.defaultDir
        ? [{ name: `${icon.home} Default directory  ${c.path(meta.defaultDir)}`, value: `=${meta.defaultDir}` }]
        : []),
      ...recent.map((p) => ({ name: `${icon.recent} ${displayRemotePath(p)}`, value: `=${p}` })),
      { name: `${icon.keyboard}Type a path`, value: '\u0000type' },
      { name: c.dim(`${icon.back} Cancel`), value: '\u0000cancel' },
    ]);
    if (quick === '\u0000cancel') throw cancelled();
    if (quick.startsWith('=')) return normalizeRemotePath(quick.slice(1));
    if (quick === '\u0000type')
      return normalizeRemotePath(
        await ask('Remote path (absolute like /var/www, or relative to the login directory):', { required: true }),
      );
  }

  const hasRoot = await hasFilesystemRoot(ctx, remote);
  let refresh = false;
  for (;;) {
    const listed = await listOrFallback(lister, dir, refresh);
    refresh = false;
    dir = listed.dir;
    const dirs = listed.entries.filter((e) => e.isDir);
    const fileCount = listed.entries.length - dirs.length;
    const parent = remoteParent(dir);

    const pinned: Array<Choice<DirAction>> = [
      {
        name: c.ok(`${icon.check} Use this directory`),
        value: { t: 'here' },
        description: remoteSpec(remote, displayRemotePath(dir)),
      },
      { name: `${icon.plus} Create a new directory here`, value: { t: 'mkdir' } },
    ];
    if (parent !== null)
      pinned.push({ name: `${icon.up}.. (parent)`, value: { t: 'up' }, description: displayRemotePath(parent) });
    else if (dir === '' && hasRoot)
      pinned.push({ name: `${icon.up}/ (filesystem root)`, value: { t: 'goto', path: '/' } });
    if (meta.defaultDir && normalizeRemotePath(meta.defaultDir) !== dir) {
      pinned.push({
        name: `${icon.home} Default directory`,
        value: { t: 'goto', path: meta.defaultDir },
        description: meta.defaultDir,
      });
    }
    if (dir !== '') pinned.push({ name: `${icon.home} Login directory (~)`, value: { t: 'goto', path: '' } });
    pinned.push({ name: `${icon.keyboard}Type a path`, value: { t: 'type' } });
    pinned.push({ name: `${icon.refresh} Refresh`, value: { t: 'refresh' } });

    const items: Array<Choice<DirAction>> = dirs.map((e) => ({
      name: entryLabel(e),
      value: { t: 'open', path: e.path },
      keywords: e.name,
    }));
    const location = `${remote}:${displayRemotePath(dir)}${fileCount ? c.dim(`  (${fileCount} file(s) hidden)`) : ''}`;
    const action = await searchChoose<DirAction>(
      `${opts.message ?? 'Choose the destination'}\n  ${headerLine(location)}`,
      items,
      {
        pinned,
        emptyText: 'No sub-directories',
        pinnedBottom: [{ name: c.dim(`${icon.back} Cancel`), value: { t: 'cancel' } }],
      },
    );

    switch (action.t) {
      case 'open':
      case 'goto':
        dir = action.path;
        break;
      case 'up':
        dir = parent ?? '';
        break;
      case 'here':
        return dir;
      case 'refresh':
        refresh = true;
        break;
      case 'type':
        dir = normalizeRemotePath(await ask('Remote path:', { required: true, default: dir }));
        break;
      case 'mkdir': {
        const name = await ask('New directory name:', {
          required: true,
          validate: (v) => (v.includes('/') ? 'Use a single name without /' : true),
        });
        const p = joinRemote(dir, name);
        await withSpinner(`Creating ${p}`, () => ctx.rfs.mkdir(remote, p), {
          success: `Created ${remoteSpec(remote, p)}`,
        });
        lister.invalidate(dir);
        dir = p;
        break;
      }
      case 'cancel':
        throw cancelled();
    }
  }
}

type SrcAction =
  | { t: 'open'; path: string }
  | { t: 'file'; entry: RemoteEntry }
  | { t: 'here' }
  | { t: 'multi' }
  | { t: 'up' }
  | { t: 'goto'; path: string }
  | { t: 'type' }
  | { t: 'refresh' }
  | { t: 'cancel' };

/** Download workflow: pick one file, several items, or a whole folder on the remote. */
export async function pickRemoteSources(ctx: AppContext, remote: string, start?: string): Promise<RemoteSelection> {
  const lister = new RemoteLister(ctx, remote);
  const meta = ctx.settings.remoteMeta(remote);
  const hasRoot = await hasFilesystemRoot(ctx, remote);
  let dir = start ?? meta.defaultDir ?? '';
  let refresh = false;
  for (;;) {
    const listed = await listOrFallback(lister, dir, refresh);
    refresh = false;
    dir = listed.dir;
    const parent = remoteParent(dir);
    const pinned: Array<Choice<SrcAction>> = [
      {
        name: c.ok(`${icon.check} Download this directory`),
        value: { t: 'here' },
        description: remoteSpec(remote, displayRemotePath(dir)),
      },
    ];
    if (listed.entries.length > 1) pinned.push({ name: '☑  Pick several items here…', value: { t: 'multi' } });
    if (parent !== null)
      pinned.push({ name: `${icon.up}.. (parent)`, value: { t: 'up' }, description: displayRemotePath(parent) });
    else if (dir === '' && hasRoot)
      pinned.push({ name: `${icon.up}/ (filesystem root)`, value: { t: 'goto', path: '/' } });
    pinned.push({ name: `${icon.keyboard}Type a path`, value: { t: 'type' } });
    pinned.push({ name: `${icon.refresh} Refresh`, value: { t: 'refresh' } });

    const items: Array<Choice<SrcAction>> = listed.entries.map((e) => ({
      name: entryLabel(e),
      value: e.isDir ? { t: 'open', path: e.path } : { t: 'file', entry: e },
      keywords: e.name,
    }));
    const action = await searchChoose<SrcAction>(
      `Select what to download\n  ${headerLine(`${remote}:${displayRemotePath(dir)}`)}`,
      items,
      {
        pinned,
        emptyText: 'Empty directory',
        pinnedBottom: [{ name: c.dim(`${icon.back} Cancel`), value: { t: 'cancel' } }],
      },
    );
    switch (action.t) {
      case 'open':
      case 'goto':
        dir = action.path;
        break;
      case 'up':
        dir = parent ?? '';
        break;
      case 'refresh':
        refresh = true;
        break;
      case 'type': {
        const p = normalizeRemotePath(await ask('Remote path:', { required: true, default: dir }));
        const st = await withSpinner('Checking path', () => ctx.rfs.stat(remote, p));
        if (!st) out.fail(`Not found: ${p}`);
        else if (st.isDir) dir = p;
        else return { base: remoteParent(p) ?? '', entries: [{ name: remoteBasename(p), isDir: false }] };
        break;
      }
      case 'file':
        return { base: dir, entries: [{ name: action.entry.name, isDir: false }] };
      case 'multi': {
        const picked = await checkbox<RemoteEntry>({
          message: 'Select items (space to toggle, a = all, Enter to confirm)',
          pageSize: pageSize(),
          required: true,
          choices: listed.entries.map((e) => ({ name: entryLabel(e), value: e })),
        });
        return { base: dir, entries: picked.map((e) => ({ name: e.name, isDir: e.isDir })) };
      }
      case 'here': {
        const name = remoteBasename(dir);
        if (!name || parent === null) return { base: dir, entries: [] };
        const mode = await choose(`How should "${name}" be downloaded?`, [
          { name: `The folder itself  ${c.dim(`→ <local folder>/${name}/...`)}`, value: 'folder' as const },
          { name: `Only its contents  ${c.dim('→ <local folder>/...')}`, value: 'contents' as const },
        ]);
        return mode === 'contents' ? { base: dir, entries: [] } : { base: parent, entries: [{ name, isDir: true }] };
      }
      case 'cancel':
        throw cancelled();
    }
  }
}
