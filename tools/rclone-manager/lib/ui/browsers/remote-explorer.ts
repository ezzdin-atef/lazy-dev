import type { AppContext } from '../../app/context.ts';
import type { RemoteEntry } from '../../services/remote-fs.service.ts';
import { copyToClipboard } from '#shared/utils/clipboard.ts';
import { formatBytes, formatDate } from '#shared/utils/format.ts';
import { displayRemotePath, joinRemote, normalizeRemotePath, remoteParent, remoteSpec } from '../../utils/paths.ts';
import { downloadItems, uploadInto } from '../../workflows/transfer-workflows.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { keyValueTable } from '#shared/ui/table.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { reportError } from '../../app/report-error.ts';
import { ask, choose, confirmDangerous, pause, searchChoose, type Choice } from '#shared/ui/prompts.ts';
import { isCancel } from '#shared/errors.ts';
import { entryLabel, headerLine } from './listing.ts';
import { hasFilesystemRoot, listOrFallback, pickRemoteDirectory, RemoteLister } from './remote-browser.ts';
import { openUrl } from '#shared/utils/open-url.ts';
import { accountPath } from '../../services/nextcloud/location.ts';
import { shareItem } from '../menus/shares.menu.ts';
import { checkbox } from '@inquirer/prompts';

type Action =
  | { t: 'entry'; entry: RemoteEntry }
  | { t: 'up' }
  | { t: 'root' }
  | { t: 'home' }
  | { t: 'upload' }
  | { t: 'downloadHere' }
  | { t: 'multi' }
  | { t: 'mkdir' }
  | { t: 'refresh' }
  | { t: 'copy' }
  | { t: 'web' }
  | { t: 'type' }
  | { t: 'exit' };

function fileType(e: RemoteEntry): string {
  if (e.isDir) return 'Directory';
  return e.mimeType && e.mimeType !== 'application/octet-stream' ? e.mimeType : 'File';
}

async function copyPath(remote: string, p: string): Promise<void> {
  const text = remoteSpec(remote, displayRemotePath(p) === '~' ? '' : p);
  if (await copyToClipboard(text)) out.success(`Copied ${c.path(text)}`);
  else out.warn(`No clipboard tool found. Path: ${text}`);
}

/** Full remote file explorer: navigate, transfer, create, rename, delete, details, copy path. */
export async function exploreRemote(ctx: AppContext, remote: string, start?: string): Promise<void> {
  const lister = new RemoteLister(ctx, remote);
  const cloud = (await ctx.remotes.get(remote)).nextcloud;
  const hasRoot = await hasFilesystemRoot(ctx, remote);
  const shareAction = cloud ? [{ name: '🤝 Share…', value: 'share' }] : [];
  const relocateActions = [
    { name: `${icon.folder} Move to…`, value: 'move' },
    { name: `${icon.plus} Copy to…`, value: 'copyTo' },
  ];
  let dir = start ?? ctx.settings.remoteMeta(remote).defaultDir ?? '';
  let refresh = false;
  for (;;) {
    let listed;
    try {
      listed = await listOrFallback(lister, dir, refresh);
    } catch (err) {
      reportError(err);
      return;
    }
    refresh = false;
    dir = listed.dir;
    const parent = remoteParent(dir);
    const pinned: Array<Choice<Action>> = [];
    if (parent !== null) pinned.push({ name: `${icon.up}.. (parent)`, value: { t: 'up' } });
    else if (dir === '' && hasRoot) pinned.push({ name: `${icon.up}/ (filesystem root)`, value: { t: 'root' } });
    if (dir !== '') pinned.push({ name: `${icon.home} Login directory (~)`, value: { t: 'home' } });

    const items: Array<Choice<Action>> = listed.entries.map((e) => ({
      name: entryLabel(e),
      value: { t: 'entry', entry: e },
      keywords: e.name,
    }));
    const bottom: Array<Choice<Action>> = [
      { name: `${icon.upload} Upload into this directory`, value: { t: 'upload' } },
      { name: `${icon.download} Download this directory`, value: { t: 'downloadHere' } },
      ...(listed.entries.length > 1
        ? [{ name: `☑  Select several items (download / delete)…`, value: { t: 'multi' } as Action }]
        : []),
      { name: `${icon.plus} New directory`, value: { t: 'mkdir' } },
      { name: `${icon.refresh} Refresh`, value: { t: 'refresh' } },
      { name: `${icon.clipboard} Copy this path`, value: { t: 'copy' } },
      ...(cloud ? [{ name: '🌐 Open in the browser', value: { t: 'web' } as Action }] : []),
      { name: `${icon.keyboard}Go to path`, value: { t: 'type' } },
      { name: c.dim(`${icon.back} Back to menu`), value: { t: 'exit' } },
    ];
    const totalSize = listed.entries.reduce((s, e) => s + (e.isDir ? 0 : e.size), 0);
    const files = listed.entries.filter((e) => !e.isDir).length;
    const action = await searchChoose<Action>(
      `${icon.browse} ${headerLine(`${remote}:${displayRemotePath(dir)}`)}  ${c.dim(`${listed.entries.length - files} dirs · ${files} files · ${formatBytes(totalSize)}`)}`,
      items,
      { pinned, emptyText: 'Empty directory', pinnedBottom: bottom },
    );

    try {
      switch (action.t) {
        case 'exit':
          return;
        case 'up':
          dir = parent ?? '';
          break;
        case 'root':
          dir = '/';
          break;
        case 'home':
          dir = '';
          break;
        case 'refresh':
          refresh = true;
          break;
        case 'copy':
          await copyPath(remote, dir);
          break;
        case 'web': {
          const url = `${cloud!.base}/index.php/apps/files/?dir=${encodeURIComponent(accountPath(cloud!, dir))}`;
          if (!(await openUrl(url))) out.line(url);
          break;
        }
        case 'type':
          dir = normalizeRemotePath(await ask('Go to remote path:', { default: dir }));
          break;
        case 'mkdir': {
          const name = await ask('New directory name:', {
            required: true,
            validate: (v) => (v.includes('/') ? 'Use a single name' : true),
          });
          const p = joinRemote(dir, name);
          await withSpinner(`Creating ${p}`, () => ctx.rfs.mkdir(remote, p), { success: `Created ${p}` });
          lister.invalidate(dir);
          break;
        }
        case 'upload':
          await uploadInto(ctx, remote, dir);
          lister.invalidate(dir);
          await pause();
          break;
        case 'downloadHere':
          await downloadItems(ctx, remote, dir, []);
          await pause();
          break;
        case 'multi': {
          const picked = await checkbox<RemoteEntry>({
            message: 'Select items (space to toggle, a = all)',
            required: true,
            choices: listed.entries.map((e) => ({ name: entryLabel(e), value: e })),
          });
          const what = await choose<string>(`${picked.length} item(s) selected`, [
            { name: `${icon.download} Download`, value: 'download' },
            { name: c.err(`${icon.trash}Delete`), value: 'delete' },
            { name: c.dim(`${icon.back} Back`), value: 'back' },
          ]);
          if (what === 'download') {
            await downloadItems(
              ctx,
              remote,
              dir,
              picked.map((e) => ({ name: e.name, isDir: e.isDir })),
            );
            await pause();
          } else if (what === 'delete') {
            out.warn(`About to permanently delete ${picked.length} item(s) from ${remote}:`);
            for (const e of picked) out.line(`  ${e.isDir ? c.dir(`${e.name}/ (and everything inside)`) : e.name}`);
            if (await confirmDangerous('This cannot be undone. Delete them?', `delete ${picked.length}`)) {
              for (const e of picked) {
                await withSpinner(`Deleting ${e.name}`, () =>
                  e.isDir ? ctx.rfs.purge(remote, e.path) : ctx.rfs.deleteFile(remote, e.path),
                );
              }
              out.success(`Deleted ${picked.length} item(s).`);
              lister.invalidate(dir);
            } else out.info('Nothing deleted.');
          }
          break;
        }
        case 'entry': {
          const e = action.entry;
          if (e.isDir) {
            const what = await choose<string>(`${icon.folder} ${e.name}/`, [
              { name: `${icon.browse} Open`, value: 'open' },
              { name: `${icon.download} Download`, value: 'download' },
              { name: `${icon.upload} Upload into it`, value: 'upload' },
              ...shareAction,
              { name: `${icon.pencil}Rename`, value: 'rename' },
              ...relocateActions,
              { name: `${icon.details} Details`, value: 'details' },
              { name: `${icon.clipboard} Copy path`, value: 'copy' },
              { name: c.err(`${icon.trash}Delete (with everything inside)`), value: 'delete' },
              { name: c.dim(`${icon.back} Back`), value: 'back' },
            ]);
            if (what === 'open') dir = e.path;
            else await entryAction(ctx, lister, remote, dir, e, what);
          } else {
            const what = await choose<string>(`${icon.file} ${e.name}`, [
              { name: `${icon.download} Download`, value: 'download' },
              ...shareAction,
              { name: `${icon.pencil}Rename`, value: 'rename' },
              ...relocateActions,
              { name: `${icon.details} Details`, value: 'details' },
              { name: `${icon.clipboard} Copy path`, value: 'copy' },
              { name: c.err(`${icon.trash}Delete`), value: 'delete' },
              { name: c.dim(`${icon.back} Back`), value: 'back' },
            ]);
            await entryAction(ctx, lister, remote, dir, e, what);
          }
          break;
        }
      }
    } catch (err) {
      if (isCancel(err)) out.info('Cancelled.');
      else reportError(err);
    }
  }
}

async function entryAction(
  ctx: AppContext,
  lister: RemoteLister,
  remote: string,
  dir: string,
  e: RemoteEntry,
  what: string,
): Promise<void> {
  switch (what) {
    case 'download':
      await downloadItems(ctx, remote, dir, [{ name: e.name, isDir: e.isDir }]);
      await pause();
      return;
    case 'upload':
      await uploadInto(ctx, remote, e.path);
      lister.invalidate(e.path);
      await pause();
      return;
    case 'rename': {
      const newName = await ask(`Rename "${e.name}" to:`, {
        required: true,
        default: e.name,
        validate: (v) => (v.includes('/') ? 'Use a name without /' : true),
      });
      if (newName === e.name) return;
      await withSpinner('Renaming', () => ctx.rfs.rename(remote, e.path, newName), {
        success: `Renamed to ${newName}`,
      });
      lister.invalidate(dir);
      return;
    }
    case 'share':
      await shareItem(ctx, remote, e);
      return;
    case 'move':
    case 'copyTo': {
      const mode = what === 'move' ? 'move' : 'copy';
      const target = await pickRemoteDirectory(ctx, remote, { start: dir, message: `${mode} "${e.name}" to` });
      const final = await withSpinner(mode === 'move' ? 'Moving' : 'Copying', () =>
        ctx.rfs.relocate(mode, remote, e.path, target && `${target}/`),
      );
      out.success(`${mode === 'move' ? 'Moved' : 'Copied'} to ${remoteSpec(remote, final)}`);
      lister.invalidate();
      return;
    }
    case 'details':
      out.line(
        keyValueTable([
          ['Name', e.name],
          ['Type', fileType(e)],
          ['Size', e.isDir ? c.dim('-') : `${formatBytes(e.size)} (${e.size.toLocaleString()} bytes)`],
          ['Modified', formatDate(e.modTime)],
          ['Path', remoteSpec(remote, e.path)],
        ]),
      );
      if (e.isDir) {
        const sz = await withSpinner('Measuring directory', () => ctx.rfs.size(remoteSpec(remote, e.path))).catch(
          () => null,
        );
        if (sz) out.line(`  ${c.dim('Contains')} ${sz.count} file(s), ${formatBytes(sz.bytes)}`);
      }
      await pause();
      return;
    case 'copy':
      await copyPath(remote, e.path);
      return;
    case 'delete': {
      out.warn(`Permanently delete ${remoteSpec(remote, e.path)}${e.isDir ? ' and everything inside it' : ''}?`);
      if (!(await confirmDangerous('This cannot be undone. Continue?', e.name))) {
        out.info('Nothing deleted.');
        return;
      }
      await withSpinner(
        `Deleting ${e.name}`,
        () => (e.isDir ? ctx.rfs.purge(remote, e.path) : ctx.rfs.deleteFile(remote, e.path)),
        {
          success: `Deleted ${e.name}`,
        },
      );
      lister.invalidate(dir);
      return;
    }
    default:
      return;
  }
}
