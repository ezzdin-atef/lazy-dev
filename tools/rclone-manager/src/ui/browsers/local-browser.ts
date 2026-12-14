import { checkbox } from '@inquirer/prompts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BaseContext } from '../../app/context.js';
import { listDrives, listLocal, localParent, statLocal, type LocalEntry } from '../../services/filesystem.service.js';
import type { TransferEntry } from '../../schemas/transfer.schema.js';
import { AppError } from '../../utils/errors.js';
import { cleanLocalPath } from '../../utils/paths.js';
import { c, icon, out } from '../components/theme.js';
import { ask, choose, pageSize, searchChoose, type Choice } from '../prompts/common.js';
import { entryLabel, headerLine } from './listing.js';

export interface LocalSelection {
  /** Directory the entries live in. */
  base: string;
  /** Selected items inside base. Empty = the contents of base. */
  entries: TransferEntry[];
}

type Action =
  | { t: 'open'; path: string }
  | { t: 'file'; entry: LocalEntry }
  | { t: 'here' }
  | { t: 'multi' }
  | { t: 'up' }
  | { t: 'drives' }
  | { t: 'hidden' }
  | { t: 'type' }
  | { t: 'mkdir' }
  | { t: 'cancel' };

const cancelled = () => new AppError('CANCELLED', 'Cancelled');

/** Ask whether a chosen folder should be copied as a folder or just its contents. */
export async function folderOrContents(dir: string, destinationHint: string): Promise<LocalSelection> {
  const name = path.basename(dir) || dir;
  const mode = await choose(`How should "${name}" be copied?`, [
    {
      name: `The folder itself  ${c.dim(`→ ${destinationHint}/${name}/...`)}`,
      value: 'folder' as const,
    },
    { name: `Only its contents  ${c.dim(`→ ${destinationHint}/...`)}`, value: 'contents' as const },
  ]);
  if (mode === 'contents' || !localParent(dir)) return { base: dir, entries: [] };
  return { base: path.dirname(dir), entries: [{ name, isDir: true }] };
}

/** Turn a typed path into a selection (file → that file, folder → ask folder/contents). */
export async function selectionFromPath(p: string, destinationHint: string): Promise<LocalSelection> {
  const st = statLocal(p);
  if (!st)
    throw new AppError('LOCAL_NOT_FOUND', `Local path not found: ${p}`, {
      hint: 'Check the path, or browse to it instead.',
    });
  if (st.isDirectory()) return folderOrContents(p, destinationHint);
  return { base: path.dirname(p), entries: [{ name: path.basename(p), isDir: false }] };
}

function startDir(ctx: BaseContext, preferred?: string): string {
  for (const p of [preferred, ctx.settings.get().defaultLocalDir, process.cwd(), os.homedir()]) {
    if (p && statLocal(p)?.isDirectory()) return p;
  }
  return os.homedir();
}

async function pickDrive(): Promise<string | null> {
  const drives = listDrives();
  if (!drives.length) return null;
  return choose('Choose a drive', [
    ...drives.map((d) => ({ name: `${icon.drive} ${d}`, value: d })),
    { name: `${icon.back} Back`, value: '' },
  ]).then((v) => v || null);
}

/**
 * Interactive local file browser.
 *  - mode "source":    pick a file, several items, or a folder (upload source)
 *  - mode "directory": pick a folder (download destination); can create folders
 */
async function browse(
  ctx: BaseContext,
  mode: 'source' | 'directory',
  opts: { start?: string; message: string; destinationHint?: string },
): Promise<LocalSelection> {
  let dir = startDir(ctx, opts.start);
  for (;;) {
    const showHidden = ctx.settings.get().showHidden;
    let entries: LocalEntry[];
    try {
      entries = listLocal(dir, { showHidden });
    } catch (err) {
      out.fail(`Cannot open ${dir}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
      dir = localParent(dir) ?? os.homedir();
      continue;
    }
    if (mode === 'directory') entries = entries.filter((e) => e.isDir);

    const parent = localParent(dir);
    const pinned: Array<Choice<Action>> = [];
    if (mode === 'source') {
      pinned.push({ name: c.ok(`${icon.check} Use this folder`), value: { t: 'here' }, description: dir });
      if (entries.length > 1) pinned.push({ name: `☑  Pick several items in this folder…`, value: { t: 'multi' } });
    } else {
      pinned.push({ name: c.ok(`${icon.check} Download into this folder`), value: { t: 'here' }, description: dir });
      pinned.push({ name: `${icon.plus} Create a new folder here`, value: { t: 'mkdir' } });
    }
    if (parent) pinned.push({ name: `${icon.up}.. (parent folder)`, value: { t: 'up' }, description: parent });
    if (process.platform === 'win32') pinned.push({ name: `${icon.drive} Switch drive`, value: { t: 'drives' } });
    pinned.push({ name: `${icon.keyboard}Type or paste a path`, value: { t: 'type' } });
    pinned.push({ name: `${icon.eye}${showHidden ? 'Hide' : 'Show'} hidden files`, value: { t: 'hidden' } });

    const items: Array<Choice<Action>> = entries.map((e) => ({
      name: entryLabel(e),
      value: e.isDir ? { t: 'open', path: e.path } : { t: 'file', entry: e },
      keywords: e.name,
      disabled: e.error && !e.isDir ? e.error : false,
    }));

    const action = await searchChoose<Action>(
      `${opts.message}\n  ${headerLine(dir)}  ${c.dim('(type to search)')}`,
      items,
      {
        pinned,
        emptyText: 'Empty folder',
        pinnedBottom: [{ name: c.dim(`${icon.back} Cancel`), value: { t: 'cancel' } }],
      },
    );

    switch (action.t) {
      case 'open':
        dir = action.path;
        break;
      case 'up':
        dir = parent ?? dir;
        break;
      case 'drives': {
        const d = await pickDrive();
        if (d) dir = d;
        break;
      }
      case 'hidden':
        ctx.settings.update((s) => ({ ...s, showHidden: !s.showHidden }));
        break;
      case 'type': {
        const p = cleanLocalPath(await ask('Path (you can paste a Windows path):', { required: true }), dir);
        const st = statLocal(p);
        if (!st) {
          out.fail(`Not found: ${p}`);
        } else if (st.isDirectory()) {
          dir = p;
        } else if (mode === 'source') {
          return { base: path.dirname(p), entries: [{ name: path.basename(p), isDir: false }] };
        } else {
          dir = path.dirname(p);
        }
        break;
      }
      case 'mkdir': {
        const name = await ask('New folder name:', {
          required: true,
          validate: (v) => (/[<>:"/\\|?*]/.test(v) ? 'Folder names cannot contain < > : " / \\ | ? *' : true),
        });
        const p = path.join(dir, name);
        fs.mkdirSync(p, { recursive: true });
        out.success(`Created ${p}`);
        dir = p;
        break;
      }
      case 'file':
        return { base: dir, entries: [{ name: action.entry.name, isDir: false }] };
      case 'multi': {
        const picked = await checkbox<LocalEntry>({
          message: 'Select items (space to toggle, a = all, Enter to confirm)',
          pageSize: pageSize(),
          required: true,
          choices: entries.filter((e) => !e.error).map((e) => ({ name: entryLabel(e), value: e })),
        });
        return { base: dir, entries: picked.map((e) => ({ name: e.name, isDir: e.isDir })) };
      }
      case 'here':
        if (mode === 'directory') return { base: dir, entries: [] };
        return folderOrContents(dir, opts.destinationHint ?? 'destination');
      case 'cancel':
        throw cancelled();
    }
  }
}

/** Step 2 of the upload workflow: all the ways to pick what to upload. */
export async function pickLocalSource(ctx: BaseContext, destinationHint = 'destination'): Promise<LocalSelection> {
  const recent = ctx.settings.get().recent.sources.filter((p) => statLocal(p));
  const how = await choose<string>('What do you want to upload?', [
    { name: `${icon.browse} Browse files and folders`, value: 'browse' },
    { name: `${icon.keyboard}Type or paste a path`, value: 'type' },
    { name: `${icon.home} Current folder  ${c.dim(process.cwd())}`, value: 'cwd' },
    ...recent.map((p) => ({ name: `${icon.recent} ${p}`, value: `recent:${p}` })),
    { name: c.dim(`${icon.back} Cancel`), value: 'cancel' },
  ]);
  if (how === 'cancel') throw cancelled();
  if (how === 'browse') return browse(ctx, 'source', { message: 'Select what to upload', destinationHint });
  if (how === 'cwd') return folderOrContents(process.cwd(), destinationHint);
  if (how.startsWith('recent:')) return selectionFromPath(how.slice('recent:'.length), destinationHint);
  const p = cleanLocalPath(await ask('File or folder path:', { required: true }));
  return selectionFromPath(p, destinationHint);
}

/** Download destination picker. */
export async function pickLocalDirectory(ctx: BaseContext): Promise<string> {
  const s = ctx.settings.get();
  const recent = s.recent.localDestinations.filter((p) => statLocal(p)?.isDirectory());
  const how = await choose<string>('Where should the files be saved?', [
    { name: `${icon.browse} Browse folders`, value: 'browse' },
    { name: `${icon.home} Current folder  ${c.dim(process.cwd())}`, value: 'cwd' },
    ...(s.defaultLocalDir
      ? [{ name: `${icon.home} Default folder  ${c.dim(s.defaultLocalDir)}`, value: `recent:${s.defaultLocalDir}` }]
      : []),
    { name: `${icon.keyboard}Type or paste a path`, value: 'type' },
    ...recent.map((p) => ({ name: `${icon.recent} ${p}`, value: `recent:${p}` })),
    { name: c.dim(`${icon.back} Cancel`), value: 'cancel' },
  ]);
  if (how === 'cancel') throw cancelled();
  if (how === 'cwd') return process.cwd();
  if (how.startsWith('recent:')) return how.slice('recent:'.length);
  if (how === 'type') {
    const p = cleanLocalPath(await ask('Folder path (created if missing):', { required: true }));
    const st = statLocal(p);
    if (st && !st.isDirectory()) throw new AppError('INVALID_INPUT', `${p} is a file, not a folder`);
    return p;
  }
  return (await browse(ctx, 'directory', { message: 'Choose the download folder' })).base;
}
